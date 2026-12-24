//! Windows-only implementations of the platform services that had macOS
//! specific code paths in Weterm 1.1.0: local CPU/memory/network/process
//! monitoring, local file metadata, the default local folder, and
//! destination-safe renames.

use std::collections::HashMap;
use std::ffi::{c_void, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, FILETIME, HLOCAL, INVALID_HANDLE_VALUE};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    FreeMibTable, GetIfTable2, IF_TYPE_SOFTWARE_LOOPBACK, IF_TYPE_TUNNEL, MIB_IF_TABLE2,
};
use windows_sys::Win32::NetworkManagement::Ndis::IfOperStatusUp;
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    GROUP_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
};
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, MOVEFILE_WRITE_THROUGH,
};
use windows_sys::Win32::System::Com::CoTaskMemFree;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
    TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{
    GetProcessTimes, GetSystemTimes, OpenProcess, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ,
};
use windows_sys::Win32::UI::Shell::{SHGetKnownFolderPath, FOLDERID_Desktop};

use super::ProcessInfo;

fn filetime_to_u64(value: FILETIME) -> u64 {
    ((value.dwHighDateTime as u64) << 32) | value.dwLowDateTime as u64
}

fn zero_filetime() -> FILETIME {
    FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    }
}

/// Host CPU usage from GetSystemTimes. `previous` stores
/// `[idle, kernel, user, 0]` in Windows FILETIME units (100 ns).
pub fn cpu_percent(previous: &mut Option<[u64; 4]>) -> f64 {
    let (mut idle, mut kernel, mut user) = (zero_filetime(), zero_filetime(), zero_filetime());
    if unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) } == 0 {
        return 0.0;
    }
    let current = [
        filetime_to_u64(idle),
        filetime_to_u64(kernel),
        filetime_to_u64(user),
        0,
    ];
    let percent = match previous {
        Some(old) => {
            // Kernel time includes idle time on Windows.
            let idle_delta = current[0].saturating_sub(old[0]);
            let kernel_delta = current[1].saturating_sub(old[1]);
            let user_delta = current[2].saturating_sub(old[2]);
            let total = kernel_delta.saturating_add(user_delta);
            if total == 0 {
                0.0
            } else {
                let busy = total.saturating_sub(idle_delta.min(total));
                100.0 * busy as f64 / total as f64
            }
        }
        None => 0.0,
    };
    *previous = Some(current);
    percent.clamp(0.0, 100.0)
}

/// Physical memory `(used_gb, total_gb)`.
pub fn memory_gb() -> (f64, f64) {
    let mut status: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return (0.0, 0.0);
    }
    let gib = 1024.0 * 1024.0 * 1024.0;
    let total = status.ullTotalPhys as f64 / gib;
    let used = status.ullTotalPhys.saturating_sub(status.ullAvailPhys) as f64 / gib;
    (used, total)
}

/// Sum received/transmitted octets over up, non-loopback, non-tunnel
/// interfaces. Windows exposes the same counters as Task Manager uses.
pub fn network_bytes() -> (u64, u64) {
    let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    if unsafe { GetIfTable2(&mut table) } != 0 || table.is_null() {
        return (0, 0);
    }
    let (rx, tx) = unsafe {
        let table_ref = &*table;
        let rows = std::slice::from_raw_parts(table_ref.Table.as_ptr(), table_ref.NumEntries as usize);
        let mut rx = 0u64;
        let mut tx = 0u64;
        for row in rows {
            if row.OperStatus != IfOperStatusUp {
                continue;
            }
            if row.Type == IF_TYPE_SOFTWARE_LOOPBACK || row.Type == IF_TYPE_TUNNEL {
                continue;
            }
            rx = rx.saturating_add(row.InOctets);
            tx = tx.saturating_add(row.OutOctets);
        }
        FreeMibTable(table as *const c_void);
        (rx, tx)
    };
    (rx, tx)
}

struct ProcessSample {
    cpu_ticks: u64,
    sampled_at: Instant,
}

static PROCESS_SAMPLES: OnceLock<Mutex<HashMap<u32, ProcessSample>>> = OnceLock::new();


/// Live process snapshot, sorted by CPU usage. Percentages can exceed 100 on
/// multi-core machines, matching `ps %cpu` semantics used by the macOS build.
pub fn top_processes(limit: usize) -> Vec<ProcessInfo> {
    let mut result = Vec::new();
    let total_memory = memory_gb().1 * 1024.0 * 1024.0 * 1024.0;
    let now = Instant::now();
    let samples = PROCESS_SAMPLES.get_or_init(|| Mutex::new(HashMap::new()));
    let Ok(mut previous) = samples.lock() else {
        return result;
    };
    let mut next_samples: HashMap<u32, ProcessSample> = HashMap::new();

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return result;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut has_entry = Process32FirstW(snapshot, &mut entry) != 0;
        while has_entry {
            let pid = entry.th32ProcessID;
            let name_end = entry
                .szExeFile
                .iter()
                .position(|&ch| ch == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..name_end]);

            let process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
            if !process.is_null() {
                let (mut creation, mut exit, mut kernel, mut user) =
                    (zero_filetime(), zero_filetime(), zero_filetime(), zero_filetime());
                if GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user) != 0 {
                    let cpu_ticks = filetime_to_u64(kernel).saturating_add(filetime_to_u64(user));
                    let cpu_percent = previous
                        .get(&pid)
                        .map(|old| {
                            let elapsed = now.duration_since(old.sampled_at).as_secs_f64();
                            if elapsed > 0.0 {
                                cpu_ticks.saturating_sub(old.cpu_ticks) as f64
                                    / 10_000_000.0
                                    / elapsed
                                    * 100.0
                            } else {
                                0.0
                            }
                        })
                        .unwrap_or(0.0);
                    let mut counters: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
                    counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
                    let mem_percent = if total_memory > 0.0
                        && GetProcessMemoryInfo(process, &mut counters, counters.cb) != 0
                    {
                        100.0 * counters.WorkingSetSize as f64 / total_memory
                    } else {
                        0.0
                    };
                    if !name.is_empty() {
                        result.push(ProcessInfo {
                            pid,
                            name,
                            cpu_percent: (cpu_percent * 10.0).round() / 10.0,
                            mem_percent: (mem_percent * 10.0).round() / 10.0,
                        });
                    }
                    next_samples.insert(
                        pid,
                        ProcessSample {
                            cpu_ticks,
                            sampled_at: now,
                        },
                    );
                }
                CloseHandle(process);
            }
            has_entry = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }

    *previous = next_samples;
    result.sort_by(|a, b| {
        b.cpu_percent
            .partial_cmp(&a.cpu_percent)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.mem_percent
                    .partial_cmp(&a.mem_percent)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    result.truncate(limit);
    result
}

/// Permission column equivalent for local files. Windows ACLs do not map to
/// POSIX mode bits, so expose the high-level attributes the UI needs: link,
/// directory, read-only, or writable file. A leading `l` keeps symlink badges
/// and drag handling identical to the macOS build.
pub fn permission_string(meta: &std::fs::Metadata, is_dir: bool, is_link: bool) -> String {
    if is_link {
        "lrwxrwxrwx".into()
    } else if is_dir {
        "drwxr-xr-x".into()
    } else if meta.permissions().readonly() {
        "-r--r--r--".into()
    } else {
        "-rw-r--r--".into()
    }
}

fn sid_to_string(sid: PSID) -> Option<String> {
    if sid.is_null() {
        return None;
    }
    let mut buffer: *mut u16 = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut buffer) } == 0 || buffer.is_null() {
        return None;
    }
    let mut len = 0usize;
    unsafe {
        while *buffer.add(len) != 0 {
            len += 1;
        }
        let value = OsString::from_wide(std::slice::from_raw_parts(buffer, len))
            .to_string_lossy()
            .into_owned();
        LocalFree(buffer as HLOCAL);
        Some(value)
    }
}

/// Local file owner/group as Windows SIDs (the numeric UID/GID equivalent of
/// the macOS file listing).
pub fn owner_and_group(path: &Path) -> (String, String) {
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut owner: PSID = std::ptr::null_mut();
    let mut group: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let error = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION,
            &mut owner,
            &mut group,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if error != 0 {
        return ("-".into(), "-".into());
    }
    let result = (
        sid_to_string(owner).unwrap_or_else(|| "-".into()),
        sid_to_string(group).unwrap_or_else(|| "-".into()),
    );
    if !descriptor.is_null() {
        unsafe {
            LocalFree(descriptor as HLOCAL);
        }
    }
    result
}

/// Desktop known folder (honours OneDrive/folder redirection, unlike a
/// hard-coded `%USERPROFILE%\\Desktop`).
pub fn desktop_dir() -> Option<String> {
    let mut buffer: *mut u16 = std::ptr::null_mut();
    let result = unsafe { SHGetKnownFolderPath(&FOLDERID_Desktop, 0, std::ptr::null_mut(), &mut buffer) };
    if result < 0 || buffer.is_null() {
        return None;
    }
    let mut len = 0usize;
    unsafe {
        while *buffer.add(len) != 0 {
            len += 1;
        }
        let value = OsString::from_wide(std::slice::from_raw_parts(buffer, len))
            .to_string_lossy()
            .into_owned();
        CoTaskMemFree(buffer as *const c_void);
        Some(value)
    }
}

/// Move a freshly-written staging file to a destination that must not already
/// exist. MoveFileExW without MOVEFILE_REPLACE_EXISTING closes the same
/// check-then-rename race that macOS closes with renameatx_np(RENAME_EXCL).
pub fn rename_noreplace(source: &Path, destination: &Path) -> Result<(), String> {
    super::file_ops::ensure_destination_absent(destination)?;
    let source_w: Vec<u16> = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let destination_w: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let result = unsafe {
        MoveFileExW(
            source_w.as_ptr(),
            destination_w.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(std::io::Error::last_os_error().to_string())
    } else {
        Ok(())
    }
}
