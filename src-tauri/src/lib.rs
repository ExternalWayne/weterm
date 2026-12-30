#[cfg(any(target_os = "macos", target_os = "ios"))]
mod desktop_link;
mod file_ops;
#[cfg(target_os = "ios")]
mod ios_folder_picker;
#[cfg(any(target_os = "ios", all(target_os = "macos", not(test))))]
mod ios_keychain;
mod sftp_manager;
mod ssh_manager;
#[cfg(target_os = "windows")]
mod windows_support;
#[cfg(target_os = "windows")]
mod windows_drag_out;

use serde::{Deserialize, Serialize};
use ssh_manager::{HostKeyProbe, HostKeyTrustManager, SftpSession, SshManager, SshRoute, TransferManager};
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::ffi::{c_char, c_void, CStr, CString};
#[cfg(target_os = "macos")]
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(target_os = "macos")]
use std::time::Duration;
use std::time::Instant;
use tauri::async_runtime;
#[cfg(any(desktop, target_os = "ios"))]
use tauri::Manager;
use tauri::{AppHandle, Emitter, State};

#[cfg(target_os = "macos")]
#[repr(C)]
struct NativePromiseItem {
    name: *const c_char,
    is_directory: i32,
    context: *mut c_void,
    write: Option<unsafe extern "C" fn(*mut c_void, *const c_char, *mut c_char, usize) -> i32>,
    release: Option<unsafe extern "C" fn(*mut c_void)>,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn weterm_begin_file_promise_drag(
        window: *mut c_void,
        items: *const NativePromiseItem,
        count: usize,
    ) -> i32;
    fn weterm_render_sf_symbol_png(
        symbol_name: *const c_char,
        point_size: u32,
        output: *mut u8,
        output_capacity: usize,
        required_size: *mut usize,
    ) -> i32;
    #[cfg(test)]
    fn weterm_test_write_file_promise(
        destination_url: *const c_char,
        item: *const NativePromiseItem,
        error: *mut c_char,
        error_capacity: usize,
    ) -> i32;
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SavedConnection {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_type: String,
    #[serde(default)]
    pub key_path: Option<String>,
    /// Whether the password is stored in macOS Keychain (not in this file)
    #[serde(default)]
    pub has_keychain_secret: bool,
    /// Optional session management metadata (group folder, favorite, recency, order).
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub favorite: Option<bool>,
    #[serde(default)]
    pub last_used: Option<u64>,
    #[serde(default)]
    pub order: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct LocalFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub permissions: String,
    pub modified: String,
    pub owner: String,
    pub group: String,
}

/// Three separate SFTP/session pools so terminal I/O, quick file ops and
/// long transfers never contend with each other.
struct AppState {
    connections: Mutex<SshManager>,
    host_key_trust: HostKeyTrustManager,
    transfers: Arc<Mutex<TransferManager>>,
    quick: Arc<Mutex<TransferManager>>,
    cancel_tokens: Mutex<HashMap<String, Arc<AtomicBool>>>,
    transfer_sessions: Arc<Mutex<HashMap<String, String>>>,
    active_transfers: Arc<Mutex<usize>>, // max 2 concurrent (queued)
    local_cpu_ticks: Mutex<Option<[u64; 4]>>, // previous local CPU ticks baseline
    remote_cpu_ticks: Mutex<HashMap<String, Vec<u64>>>, // per-session previous CPU ticks
    remote_network_prev: Mutex<HashMap<String, (u64, u64, Instant)>>, // per-session network deltas
}

#[cfg(target_os = "macos")]
struct NativeDownloadContext {
    state: Arc<AppState>,
    app: AppHandle,
    session: Arc<SftpSession>,
    session_id: String,
    transfer_id: String,
    remote_path: String,
    name: String,
    is_dir: bool,
}

#[cfg(target_os = "macos")]
unsafe extern "C" fn release_native_download_context(context: *mut c_void) {
    if !context.is_null() {
        drop(Box::from_raw(context as *mut NativeDownloadContext));
    }
}

#[cfg(target_os = "macos")]
unsafe extern "C" fn write_native_download_promise(
    context: *mut c_void,
    destination: *const c_char,
    error_buffer: *mut c_char,
    error_capacity: usize,
) -> i32 {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        if context.is_null() || destination.is_null() {
            return Err("The Finder file-promise destination is invalid".to_string());
        }
        let context = &*(context as *const NativeDownloadContext);
        let destination = CStr::from_ptr(destination)
            .to_str()
            .map_err(|e| format!("Invalid destination path: {e}"))?;
        run_native_promise_download(context, destination)
    }))
    .unwrap_or_else(|_| Err("Finder download failed unexpectedly".into()));
    match result {
        Ok(()) => 0,
        Err(error) => {
            if !error_buffer.is_null() && error_capacity > 0 {
                let bytes = error.as_bytes();
                let count = bytes.len().min(error_capacity - 1);
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), error_buffer as *mut u8, count);
                *error_buffer.add(count) = 0;
            }
            -1
        }
    }
}

#[cfg(target_os = "macos")]
fn run_native_promise_download(context: &NativeDownloadContext, destination: &str) -> Result<(), String> {
    let destination = destination.trim_end_matches('/');
    if destination.is_empty() {
        return Err("Finder supplied an invalid destination path".to_string());
    }
    let destination_path = std::path::Path::new(destination);
    let parent = destination_path
        .parent()
        .ok_or_else(|| "Finder supplied a destination without a parent directory".to_string())?;
    if !std::fs::metadata(parent)
        .map_err(|e| format!("Cannot access Finder destination {}: {e}", parent.display()))?
        .is_dir()
    {
        return Err(format!("Finder destination is not a directory: {}", parent.display()));
    }
    let name = destination_path
        .file_name()
        .ok_or_else(|| "Finder supplied an invalid promised filename".to_string())?
        .to_string_lossy()
        .into_owned();
    file_ops::validate_name(&name)?;

    let transfer = TransferItemData {
        id: context.transfer_id.clone(),
        name: format!("{} → {}", context.remote_path, destination_path.display()),
        src_path: context.remote_path.clone(),
        dst_path: destination.to_string(),
        session_id: context.session_id.clone(),
    };
    let _ = context.app.emit("native-transfer-started", serde_json::json!({
        "id": transfer.id,
        "name": transfer.name,
        "direction": "download",
        "written": 0,
        "total": 0,
        "speed": 0,
        "eta": 0,
        "status": "waiting",
        "srcPath": transfer.src_path,
        "dstPath": transfer.dst_path,
        "sessionId": transfer.session_id,
    }));

    let token = ensure_cancel_token(&context.state.cancel_tokens, &context.transfer_id)?;
    context
        .state
        .transfer_sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(context.transfer_id.clone(), context.session_id.clone());
    let active = Arc::clone(&context.state.active_transfers);
    let result = match wait_for_slot(&active, &token) {
        Ok(_slot) => TransferManager::download_to_new_destination(
            &context.session,
            &context.remote_path,
            destination,
            context.is_dir,
            &context.transfer_id,
            &context.app,
            &token,
        ),
        Err(error) => Err(error),
    };
    let error = result.as_ref().err().cloned().unwrap_or_default();
    let _ = context.app.emit("transfer-complete", serde_json::json!({
        "id": context.transfer_id,
        "success": result.is_ok(),
        "error": error,
    }));
    if let Ok(mut sessions) = context.state.transfer_sessions.lock() {
        sessions.remove(&context.transfer_id);
    }
    if let Ok(mut tokens) = context.state.cancel_tokens.lock() {
        tokens.remove(&context.transfer_id);
    }
    result.map(|_| ())
}

#[cfg(target_os = "macos")]
struct TransferItemData {
    id: String,
    name: String,
    src_path: String,
    dst_path: String,
    session_id: String,
}

// ── Credential storage ──
//
// macOS: every Keychain operation goes through Apple's `/usr/bin/security`
// CLI. Items created by the CLI trust the Apple-signed `security` tool, so
// their ACL keeps working after Weterm is rebuilt or replaced. The old
// `security-framework` path created items whose ACL was bound to Weterm's
// ad-hoc cdhash; every new build then triggered a macOS Keychain password
// prompt (and a second prompt for the SSH password after the read failed).
//
// Windows: credentials go to the Windows Credential Manager via
// CredWriteW/CredReadW/CredDeleteW (advapi32). Generic credentials persist
// per machine and across upgrades, mirroring the macOS v2 semantics.

#[cfg(target_os = "macos")]
const KEYCHAIN_CLI: &str = "/usr/bin/security";
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "com.weterm.ssh";
#[cfg(any(target_os = "macos", target_os = "ios"))]
const KEYCHAIN_SERVICE_V2: &str = "com.weterm.ssh.v2";
#[cfg(target_os = "macos")]
const KEYCHAIN_TIMEOUT: Duration = Duration::from_secs(15);

#[cfg(any(target_os = "macos", target_os = "ios", test))]
fn keychain_account(username: &str, host: &str, port: u16) -> String {
    format!("{}@[{}]:{}", username, host, port)
}

#[cfg(any(target_os = "macos", test))]
fn legacy_keychain_account(username: &str, host: &str) -> String {
    format!("{}@{}", username, host)
}

#[cfg(any(target_os = "macos", test))]
fn decode_keychain_password(mut bytes: Vec<u8>) -> Result<String, String> {
    // `security -w` terminates the password with a single newline. Strip only
    // that line ending so passwords containing spaces are preserved.
    if bytes.ends_with(b"\n") {
        bytes.pop();
        if bytes.ends_with(b"\r") {
            bytes.pop();
        }
    }
    String::from_utf8(bytes).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn run_security_command(args: &[&str]) -> Result<std::process::Output, String> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(KEYCHAIN_CLI)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Keychain helper: {e}"))?;
    let deadline = Instant::now() + KEYCHAIN_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return child
                    .wait_with_output()
                    .map_err(|e| format!("Keychain helper: {e}"));
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Keychain request timed out".into());
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Keychain helper: {e}"));
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn keychain_find(service: &str, account: &str) -> Result<Option<String>, String> {
    let out = run_security_command(&["find-generic-password", "-s", service, "-a", account, "-w"])?;
    if out.status.success() {
        return decode_keychain_password(out.stdout).map(Some);
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.code() == Some(44) || stderr.contains("could not be found") {
        return Ok(None);
    }
    let detail = stderr.trim();
    Err(if detail.is_empty() {
        "Keychain lookup failed".into()
    } else {
        format!("Keychain lookup failed: {detail}")
    })
}

#[cfg(target_os = "macos")]
fn keychain_delete_item(service: &str, account: &str) -> Result<(), String> {
    let out = run_security_command(&["delete-generic-password", "-s", service, "-a", account])?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.status.code() == Some(44) || stderr.contains("could not be found") {
        return Ok(());
    }
    let detail = stderr.trim();
    Err(if detail.is_empty() {
        "Keychain delete failed".into()
    } else {
        format!("Keychain delete failed: {detail}")
    })
}

#[cfg(target_os = "macos")]
fn saved_connections_for_keychain() -> Vec<SavedConnection> {
    connections_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn save_to_keychain(username: &str, host: &str, port: u16, password: &str) -> Result<(), String> {
    let account = keychain_account(username, host, port);
    let out = run_security_command(&[
        "add-generic-password",
        "-U",
        "-s",
        KEYCHAIN_SERVICE_V2,
        "-a",
        &account,
        "-w",
        password,
    ])?;
    if out.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    let detail = stderr.trim();
    Err(if detail.is_empty() {
        "Keychain save failed".into()
    } else {
        format!("Keychain save: {detail}")
    })
}

#[cfg(target_os = "macos")]
fn get_from_keychain(username: &str, host: &str, port: u16) -> Result<String, String> {
    let account = keychain_account(username, host, port);
    if let Some(password) = keychain_find(KEYCHAIN_SERVICE_V2, &account)? {
        return Ok(password);
    }

    // Older releases stored the password under `username@host` using the same
    // `/usr/bin/security` CLI. Those entries stay readable across builds, so
    // use them once and copy the password into the versioned service.
    let saved = saved_connections_for_keychain();
    let matching: Vec<_> = saved
        .iter()
        .filter(|c| c.host == host && c.username == username)
        .collect();
    if matching.len() == 1 && matching[0].port == port {
        let legacy = legacy_keychain_account(username, host);
        if let Some(password) = keychain_find(KEYCHAIN_SERVICE, &legacy)? {
            let _ = save_to_keychain(username, host, port, &password);
            return Ok(password);
        }
    }

    Err("Password not found in Keychain".into())
}

#[cfg(target_os = "windows")]
mod windows_credentials {
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_MAX_CREDENTIAL_BLOB_SIZE,
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn credential_target(username: &str, host: &str, port: u16) -> String {
        format!("Weterm (SSH)/{}@[{}]:{}", username, host, port)
    }

    fn last_error_message() -> String {
        format!("Windows Credential Manager error {}", std::io::Error::last_os_error())
    }

    pub fn save(username: &str, host: &str, port: u16, password: &str) -> Result<(), String> {
        let mut blob = password.as_bytes().to_vec();
        if blob.len() > CRED_MAX_CREDENTIAL_BLOB_SIZE as usize {
            return Err(format!(
                "Password is too long for Windows Credential Manager ({} bytes, maximum {})",
                blob.len(),
                CRED_MAX_CREDENTIAL_BLOB_SIZE
            ));
        }
        let mut target = wide(&credential_target(username, host, port));
        let mut user = wide(username);
        let credential = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            Comment: std::ptr::null_mut(),
            LastWritten: Default::default(),
            CredentialBlobSize: blob.len() as u32,
            CredentialBlob: if blob.is_empty() { std::ptr::null_mut() } else { blob.as_mut_ptr() },
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: user.as_mut_ptr(),
        };
        // CredWriteW creates or replaces the entry with the same target name.
        // Do not delete the previous value first: a failed write must keep it.
        let written = unsafe { CredWriteW(&credential, 0) };
        if written == 0 {
            return Err(last_error_message());
        }
        Ok(())
    }

    pub fn get(username: &str, host: &str, port: u16) -> Result<String, String> {
        let target = wide(&credential_target(username, host, port));
        let mut credential: *mut CREDENTIALW = std::ptr::null_mut();
        let status = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) };
        if status == 0 {
            let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if code == ERROR_NOT_FOUND as i32 {
                return Err("Password not found in Windows Credential Manager".into());
            }
            return Err(last_error_message());
        }
        let result = unsafe {
            if credential.is_null() {
                Err("Windows Credential Manager returned no data".into())
            } else {
                let credential_ref = &*credential;
                if credential_ref.CredentialBlobSize == 0 {
                    Ok(String::new())
                } else if credential_ref.CredentialBlob.is_null() {
                    Err("Stored credential has no password data".into())
                } else {
                    let bytes = std::slice::from_raw_parts(
                        credential_ref.CredentialBlob,
                        credential_ref.CredentialBlobSize as usize,
                    );
                    String::from_utf8(bytes.to_vec())
                        .map_err(|e| format!("Decode stored password: {e}"))
                }
            }
        };
        if !credential.is_null() {
            unsafe { CredFree(credential as *const std::ffi::c_void) };
        }
        result
    }

    pub fn delete(username: &str, host: &str, port: u16) -> Result<(), String> {
        let target = wide(&credential_target(username, host, port));
        let status = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if status == 0 {
            let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if code != ERROR_NOT_FOUND as i32 {
                return Err(last_error_message());
            }
        }
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn save_to_keychain(username: &str, host: &str, port: u16, password: &str) -> Result<(), String> {
    windows_credentials::save(username, host, port, password)
}

#[cfg(target_os = "windows")]
fn get_from_keychain(username: &str, host: &str, port: u16) -> Result<String, String> {
    windows_credentials::get(username, host, port)
}

#[cfg(target_os = "windows")]
fn delete_from_keychain(username: &str, host: &str, port: u16) -> Result<(), String> {
    windows_credentials::delete(username, host, port)
}

#[cfg(target_os = "macos")]
fn delete_from_keychain(username: &str, host: &str, port: u16) -> Result<(), String> {
    let account = keychain_account(username, host, port);
    keychain_delete_item(KEYCHAIN_SERVICE_V2, &account)?;

    // Remove the legacy host-only entry only when no other saved endpoint still
    // uses the same username and host (the legacy key does not include a port).
    let saved = saved_connections_for_keychain();
    let same_user_host = saved
        .iter()
        .filter(|c| c.host == host && c.username == username)
        .count();
    if same_user_host == 0 {
        let _ = keychain_delete_item(KEYCHAIN_SERVICE, &legacy_keychain_account(username, host));
    }
    Ok(())
}

#[cfg(target_os = "ios")]
fn save_to_keychain(username: &str, host: &str, port: u16, password: &str) -> Result<(), String> {
    ios_keychain::save(KEYCHAIN_SERVICE_V2, &keychain_account(username, host, port), password)
}

#[cfg(target_os = "ios")]
fn get_from_keychain(username: &str, host: &str, port: u16) -> Result<String, String> {
    ios_keychain::get(KEYCHAIN_SERVICE_V2, &keychain_account(username, host, port))
}

#[cfg(target_os = "ios")]
fn delete_from_keychain(username: &str, host: &str, port: u16) -> Result<(), String> {
    ios_keychain::delete(KEYCHAIN_SERVICE_V2, &keychain_account(username, host, port))
}

/// Canonical home directory. Windows prefers USERPROFILE because tools such
/// as Git Bash may export a POSIX-style HOME; macOS keeps HOME first.
fn home_dir() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        std::env::var("USERPROFILE")
            .ok()
            .or_else(|| std::env::var("HOME").ok())
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::env::var("HOME")
            .ok()
            .or_else(|| std::env::var("USERPROFILE").ok())
    }
}

fn data_dir() -> Result<std::path::PathBuf, String> {
    if let Ok(path) = std::env::var("WETERM_DATA_DIR") {
        return Ok(path.into());
    }
    let home = home_dir().ok_or("No HOME")?;
    #[cfg(target_os = "ios")]
    {
        // iOS apps are sandboxed; keep state under Application Support rather
        // than a hidden directory in the container root.
        Ok(std::path::Path::new(&home).join("Library/Application Support/Weterm"))
    }
    #[cfg(not(target_os = "ios"))]
    Ok(std::path::Path::new(&home).join(".weterm"))
}

fn connections_path() -> Result<std::path::PathBuf, String> {
    let dir = data_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("connections.json"))
}

/// Preserve a corrupt state file beside the original so the app can recover
/// with defaults without silently destroying the user's data.
fn backup_corrupt_file(path: &std::path::Path) -> Option<std::path::PathBuf> {
    let file_name = path.file_name()?.to_string_lossy();
    let backup = path.with_file_name(format!(
        "{}.corrupt-{}",
        file_name,
        file_ops::unique_suffix()
    ));
    match std::fs::rename(path, &backup) {
        Ok(()) => {
            eprintln!("Backed up unreadable file to {}", backup.display());
            Some(backup)
        }
        Err(error) => {
            eprintln!(
                "Could not back up unreadable file {}: {error}",
                path.display()
            );
            None
        }
    }
}

#[tauri::command]
async fn save_connections(_app: AppHandle, list: Vec<SavedConnection>) -> Result<(), String> {
    let p = connections_path()?;
    let s = serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?;
    file_ops::atomic_write(&p, s.as_bytes())?;
    #[cfg(target_os = "macos")]
    _app.state::<Arc<desktop_link::host::Host>>().saved_changed().await;
    Ok(())
}

#[tauri::command]
async fn load_connections() -> Result<Vec<SavedConnection>, String> {
    let p = connections_path()?;
    if !p.exists() {
        return Ok(Vec::new());
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    match serde_json::from_str(&s) {
        Ok(list) => Ok(list),
        Err(error) => {
            eprintln!("Ignoring corrupt connections file: {error}");
            backup_corrupt_file(&p);
            Ok(Vec::new())
        }
    }
}

// ── SSH host-key confirmation ──

async fn ssh_route(_app: &AppHandle, desktop_id: Option<String>, _host: &str, _port: u16) -> Result<SshRoute, String> {
    let Some(_id) = desktop_id else { return Ok(SshRoute::Direct); };
    #[cfg(target_os = "ios")]
    {
        let route = _app.state::<Arc<desktop_link::phone::Phone>>().route(&_id, _host, _port).await?;
        Ok(SshRoute::Desktop(Arc::new(route)))
    }
    #[cfg(not(target_os = "ios"))]
    Err("Desktop routing is only supported on iOS".into())
}

#[tauri::command]
async fn ssh_probe_host_key(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    host: String,
    port: u16,
    desktop_id: Option<String>,
) -> Result<HostKeyProbe, String> {
    if host.trim().is_empty() || port == 0 {
        return Err("Invalid SSH host or port".into());
    }
    let state = state.inner().clone();
    let route = ssh_route(&app, desktop_id, &host, port).await?;
    async_runtime::spawn_blocking(move || state.host_key_trust.probe(&host, port, &route))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_confirm_host_key(
    state: State<'_, Arc<AppState>>,
    challenge_id: String,
    accept: bool,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || state.host_key_trust.confirm(&challenge_id, accept))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sf_symbol_png(app: AppHandle, symbol_name: String, point_size: u32) -> Result<String, String> {
    if symbol_name.len() > 80
        || !symbol_name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    {
        return Err("Invalid SF Symbol name".into());
    }
    let point_size = point_size.clamp(8, 64);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, symbol_name, point_size);
        Err("SF Symbols are available only on macOS".into())
    }
    #[cfg(target_os = "macos")]
    {
        let symbol = CString::new(symbol_name).map_err(|e| e.to_string())?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let mut png = vec![0u8; 64 * 1024];
            let mut required_size = 0usize;
            let result = unsafe {
                weterm_render_sf_symbol_png(
                    symbol.as_ptr(), point_size, png.as_mut_ptr(), png.len(), &mut required_size,
                )
            };
            let value = if result != 0 {
                Err(format!("SF Symbol is unavailable: {}", symbol.to_string_lossy()))
            } else {
                png.truncate(required_size);
                Ok(format!("data:image/png;base64,{}", encode_base64(&png)))
            };
            let _ = sender.send(value);
        }).map_err(|e| format!("Could not render SF Symbol on the main thread: {e}"))?;
        async_runtime::spawn_blocking(move || {
            receiver
                .recv_timeout(Duration::from_secs(5))
                .map_err(|e| format!("SF Symbol render timed out: {e}"))?
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[cfg(target_os = "macos")]
fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        output.push(TABLE[a >> 2] as char);
        output.push(TABLE[((a & 3) << 4) | (b >> 4)] as char);
        output.push(if chunk.len() > 1 { TABLE[((b & 15) << 2) | (c >> 6)] as char } else { '=' });
        output.push(if chunk.len() > 2 { TABLE[c & 63] as char } else { '=' });
    }
    output
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
struct NativePromiseRequest {
    remote_path: String,
    name: String,
    is_dir: bool,
    transfer_id: String,
}

#[tauri::command]
async fn start_native_file_promise_drag(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    session_id: String,
    files: Vec<NativePromiseRequest>,
) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, app, session_id, files);
        Err("Native Finder file promises are available only on macOS".into())
    }
    #[cfg(target_os = "macos")]
    {
        if files.is_empty() {
            return Err("No remote files were selected for Finder drag".into());
        }
        let state = state.inner().clone();
        let session = state
            .transfers
            .lock()
            .map_err(|e| e.to_string())?
            .get(&session_id)?;
        let window = app
            .get_webview_window("main")
            .ok_or_else(|| "Main window is not available".to_string())?;
        let ns_window = window.ns_window().map_err(|e| e.to_string())? as usize;
        let contexts: Vec<_> = files
            .into_iter()
            .map(|file| {
                file_ops::validate_name(&file.name)?;
                if file.remote_path.is_empty() || file.transfer_id.is_empty() {
                    return Err("Invalid file-promise transfer details".to_string());
                }
                Ok(NativeDownloadContext {
                    state: state.clone(),
                    app: app.clone(),
                    session: session.clone(),
                    session_id: session_id.clone(),
                    transfer_id: file.transfer_id,
                    remote_path: file.remote_path,
                    name: file.name,
                    is_dir: file.is_dir,
                })
            })
            .collect::<Result<_, String>>()?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let names: Vec<CString> = contexts
                .iter()
                .map(|context| CString::new(context.name.as_str()).expect("validated filename"))
                .collect();
            let pointers: Vec<usize> = contexts
                .into_iter()
                .map(|context| Box::into_raw(Box::new(context)) as usize)
                .collect();
            let items: Vec<NativePromiseItem> = names
                .iter()
                .zip(pointers.iter())
                .map(|(name, context)| NativePromiseItem {
                    name: name.as_ptr(),
                    is_directory: if unsafe { &*(*context as *const NativeDownloadContext) }.is_dir { 1 } else { 0 },
                    context: *context as *mut c_void,
                    write: Some(write_native_download_promise),
                    release: Some(release_native_download_context),
                })
                .collect();
            let started = unsafe { weterm_begin_file_promise_drag(ns_window as *mut c_void, items.as_ptr(), items.len()) };
            let _ = sender.send(started);
        }).map_err(|e| format!("Could not start Finder drag on the main thread: {e}"))?;
        let started = async_runtime::spawn_blocking(move || {
            receiver
                .recv_timeout(Duration::from_secs(8))
                .map_err(|e| format!("Finder drag start timed out: {e}"))
        })
        .await
        .map_err(|e| e.to_string())??;
        if started != 1 {
            return Err("macOS could not start a file-promise drag session".into());
        }
        Ok(())
    }
}

/// Windows drag-out: synchronously stage the requested remote files into a
/// temp directory, run the blocking OLE drag loop (DoDragDrop) on the main
/// thread, then remove the staging directory. Everything happens inside this
/// command so the frontend cannot start the drag before downloads finish.
/// Progress for each staged file is emitted as regular transfer-progress /
/// transfer-complete events so the task panel stays live.
#[cfg(target_os = "windows")]
#[tauri::command]
async fn start_windows_drag_out(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    session_id: String,
    files: Vec<NativePromiseRequest>,
) -> Result<(), String> {
    use file_ops::unique_suffix;

    if files.is_empty() {
        return Err("No files were selected for the drag".into());
    }
    if files.len() > 128 {
        return Err("Too many files for a single drag operation".into());
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window is not available".to_string())?;

    let sess = {
        let mgr = state.transfers.lock().map_err(|e| e.to_string())?;
        mgr.get(&session_id)?
    };
    let stage_dir = data_dir()?
        .join("cache")
        .join(format!("drag-{}", unique_suffix()));
    std::fs::create_dir_all(&stage_dir).map_err(|e| format!("Create staging folder: {e}"))?;

    let mut staged_paths: Vec<std::path::PathBuf> = Vec::new();
    let mut failure: Option<String> = None;
    for file in &files {
        if failure.is_some() {
            break;
        }
        // Same guard the macOS file-promise path uses: reject empty names,
        // path separators and control characters before joining them onto
        // the staging directory.
        if let Err(error) = file_ops::validate_name(&file.name) {
            failure = Some(format!("{}: {error}", file.name));
            break;
        }
        let token = ensure_cancel_token(&state.cancel_tokens, &file.transfer_id)?;
        state
            .transfer_sessions
            .lock()
            .map_err(|e| e.to_string())?
            .insert(file.transfer_id.clone(), session_id.clone());
        let destination = stage_dir.join(&file.name);
        // Register the task in the panel before downloading, exactly like the
        // macOS file-promise path does; without this the progress/completion
        // events below have no matching item and the panel stays empty while
        // the staging download runs.
        let _ = app.emit(
            "native-transfer-started",
            serde_json::json!({
                "id": file.transfer_id,
                "name": format!("{} → {}", file.remote_path, destination.display()),
                "direction": "download",
                "written": 0,
                "total": 0,
                "speed": 0,
                "eta": 0,
                "status": "waiting",
                "srcPath": file.remote_path,
                "dstPath": destination.to_string_lossy(),
                "sessionId": session_id,
            }),
        );
        let result = async_runtime::spawn_blocking({
            let sess = Arc::clone(&sess);
            let app = app.clone();
            let token = Arc::clone(&token);
            let remote = file.remote_path.clone();
            let destination = destination.clone();
            let transfer_id = file.transfer_id.clone();
            let is_dir = file.is_dir;
            move || {
                if is_dir {
                    TransferManager::download_dir(&sess, &remote, &destination.to_string_lossy(), &transfer_id, &app, &token)
                } else {
                    TransferManager::download(&sess, &remote, &destination.to_string_lossy(), &transfer_id, &app, &token, false)
                }
            }
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|inner| inner);
        let _ = app.emit(
            "transfer-complete",
            serde_json::json!({
                "id": file.transfer_id,
                "success": result.is_ok(),
                "error": result.as_ref().err().cloned().unwrap_or_default(),
            }),
        );
        if let Ok(mut tokens) = state.cancel_tokens.lock() {
            tokens.remove(&file.transfer_id);
        }
        if let Ok(mut sessions) = state.transfer_sessions.lock() {
            sessions.remove(&file.transfer_id);
        }
        match result {
            Ok(_) => staged_paths.push(destination),
            Err(error) => failure = Some(error),
        }
    }

    if let Some(error) = failure {
        file_ops::remove_local_item(&stage_dir);
        return Err(error);
    }

    // Run the modal drag loop on the main thread; DoDragDrop blocks until the
    // user drops or cancels. No timeout: a long drag is a valid interaction.
    let (sender, receiver) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
    let drag_paths = staged_paths.clone();
    app.run_on_main_thread(move || {
        let _ = sender.send(windows_drag_out::run_file_drag(&drag_paths));
    })
    .map_err(|e| format!("Could not start the drag on the main thread: {e}"))?;
    let drag_result = async_runtime::spawn_blocking(move || {
        receiver
            .recv()
            .map_err(|e| format!("Drag loop ended unexpectedly: {e}"))?
    })
    .await
    .map_err(|e| e.to_string())?;
    let _ = window; // window validated above; drag uses the thread's message loop

    file_ops::remove_local_item(&stage_dir);
    drag_result
}

// ── Terminal commands (connections lock) ──

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn ssh_connect(
    app: AppHandle,
    desktop_id: Option<String>,
    state: State<'_, Arc<AppState>>,
    id: String,
    host: String,
    port: u16,
    username: String,
    password: Option<String>,
    key_path: Option<String>,
) -> Result<String, String> {
    let route = ssh_route(&app, desktop_id, &host, port).await?;
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        if host.trim().is_empty() || username.trim().is_empty() || port == 0 {
            return Err("Invalid connection details".into());
        }
        let connection = SshManager::create_connection(
            &host, port, &username, password.as_deref(), key_path.as_deref(), &route,
        )?;
        // Sessions aren't published until all three have opened. On error
        // dropping the locals releases only this attempt's resources.
        let (sftp_sess, quick_sess) = SftpSession::connect_pair(
            &host, port, &username, password.as_deref(), key_path.as_deref(), &route,
        )?;
        // Shell banners and chrooted SFTP roots can differ from `echo ~`.
        let home = quick_sess
            .sftp()?
            .realpath(std::path::Path::new("."))
            .map_err(|e| format!("Cannot resolve SFTP home directory: {e}"))?
            .to_string_lossy()
            .into_owned();
        state
            .transfers
            .lock()
            .map_err(|e| e.to_string())?
            .add(&id, sftp_sess);
        state
            .quick
            .lock()
            .map_err(|e| e.to_string())?
            .add(&id, quick_sess);
        state
            .connections
            .lock()
            .map_err(|e| e.to_string())?
            .add(&id, connection);
        Ok(home)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_disconnect(state: State<'_, Arc<AppState>>, id: String) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        // Cancel every transfer belonging to this session first.
        let tids: Vec<String> = {
            let map = state.transfer_sessions.lock().map_err(|e| e.to_string())?;
            map.iter()
                .filter(|(_, sid)| *sid == &id)
                .map(|(tid, _)| tid.clone())
                .collect()
        };
        for tid in &tids {
            let tokens = state.cancel_tokens.lock().map_err(|e| e.to_string())?;
            if let Some(token) = tokens.get(tid) {
                token.store(true, Ordering::SeqCst);
            }
        }
        {
            let mut map = state.transfer_sessions.lock().map_err(|e| e.to_string())?;
            for tid in &tids {
                map.remove(tid);
            }
        }
        state
            .connections
            .lock()
            .map_err(|e| e.to_string())?
            .disconnect(&id)?;
        state
            .transfers
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&id);
        state.quick.lock().map_err(|e| e.to_string())?.remove(&id);
        // Clean up remote CPU ticks to prevent memory leak
        state
            .remote_cpu_ticks
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&id);
        state
            .remote_network_prev
            .lock()
            .map_err(|e| e.to_string())?
            .remove(&id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_execute(
    state: State<'_, Arc<AppState>>,
    id: String,
    command: String,
) -> Result<String, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        sess.execute(&command)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_terminal_write(
    state: State<'_, Arc<AppState>>,
    id: String,
    data: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let conn = state
            .connections
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)?;
        let result = conn.lock().map_err(|e| e.to_string())?.shell_write(&data);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_terminal_read(state: State<'_, Arc<AppState>>, id: String) -> Result<String, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let conn = state
            .connections
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)?;
        let result = conn.lock().map_err(|e| e.to_string())?.shell_read();
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn ssh_terminal_resize(
    state: State<'_, Arc<AppState>>,
    id: String,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let conn = state
            .connections
            .lock()
            .map_err(|e| e.to_string())?
            .get(&id)?;
        let result = conn
            .lock()
            .map_err(|e| e.to_string())?
            .resize_pty(cols, rows);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Quick SFTP ops (dedicated quick session — never touches terminal or transfers) ──

#[tauri::command]
async fn sftp_list_files(
    state: State<'_, Arc<AppState>>,
    id: String,
    path: String,
) -> Result<Vec<sftp_manager::FileEntry>, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        sftp_manager::do_list_files(&sftp, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Transfer commands (dedicated SFTP connection, never blocks terminal) ──

/// Expand ~ and ~/ in paths. Returns the resolved path with HOME substituted.
fn resolve_tilde(path: &str) -> String {
    if path == "~" {
        return home_dir().unwrap_or_else(|| ".".into());
    }
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        let mut expanded = std::path::PathBuf::from(home_dir().unwrap_or_else(|| ".".into()));
        for component in rest.split(['/', '\\']).filter(|part| !part.is_empty()) {
            expanded.push(component);
        }
        return expanded.to_string_lossy().into_owned();
    }
    path.to_string()
}

/// Expand ~ in local paths and ensure parent directories exist.
fn expand_local(path: &str) -> Result<String, String> {
    let expanded = resolve_tilde(path);
    if let Some(parent) = std::path::Path::new(&expanded).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
    }
    Ok(expanded)
}

#[tauri::command]
async fn sftp_download(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let state = state.inner().clone();
    // Create cancel token before spawning thread (so frontend can cancel immediately)
    let local_expanded = expand_local(&local_path)?;
    let sess = {
        let mgr = state.transfers.lock().map_err(|e| e.to_string())?;
        mgr.get(&id)?
    };
    let active = Arc::clone(&state.active_transfers);
    let tid = transfer_id.clone();
    let rp = remote_path.clone();
    let le = local_expanded.clone();
    state
        .transfer_sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(transfer_id.clone(), id.clone());
    let ts_sessions = Arc::clone(&state.transfer_sessions);

    let token = ensure_cancel_token(&state.cancel_tokens, &transfer_id)?;
    let token_state = state.clone();
    std::thread::spawn(move || {
        // Wait for queue slot inside the background thread (non-blocking for Tauri)
        let _guard = match wait_for_slot(&active, &token) {
            Ok(g) => g,
            Err(e) => {
                let _ = app.emit(
                    "transfer-complete",
                    serde_json::json!({
                        "id": tid, "success": false, "error": e,
                    }),
                );
                let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
                let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
                return;
            }
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            TransferManager::download(&sess, &rp, &le, &tid, &app, &token, overwrite.unwrap_or(false))
        }));
        let final_result = match result {
            Ok(r) => r,
            Err(_) => Err("Transfer thread panicked".into()),
        };
        let _ = app.emit(
            "transfer-complete",
            serde_json::json!({
                "id": tid,
                "success": final_result.is_ok(),
                "error": final_result.as_ref().err().map(|e| e.as_str()).unwrap_or(""),
            }),
        );
        let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
        let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
    });

    Ok(())
}

/// Launch an upload in a background thread. Command returns immediately.
#[tauri::command]
async fn sftp_upload(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let local_expanded = expand_local(&local_path)?;
    let sess = {
        let mgr = state.transfers.lock().map_err(|e| e.to_string())?;
        mgr.get(&id)?
    };
    let active = Arc::clone(&state.active_transfers);
    let tid = transfer_id.clone();
    let rp = remote_path.clone();
    let le = local_expanded.clone();
    state
        .transfer_sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(transfer_id.clone(), id.clone());
    let ts_sessions = Arc::clone(&state.transfer_sessions);

    let token = ensure_cancel_token(&state.cancel_tokens, &transfer_id)?;
    let token_state = state.clone();
    std::thread::spawn(move || {
        let _guard = match wait_for_slot(&active, &token) {
            Ok(g) => g,
            Err(e) => {
                let _ = app.emit(
                    "transfer-complete",
                    serde_json::json!({
                        "id": tid, "success": false, "error": e,
                    }),
                );
                let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
                let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
                return;
            }
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            TransferManager::upload(&sess, &le, &rp, &tid, &app, &token, overwrite.unwrap_or(false))
        }));
        let final_result = match result {
            Ok(r) => r,
            Err(_) => Err("Transfer thread panicked".into()),
        };
        let _ = app.emit(
            "transfer-complete",
            serde_json::json!({
                "id": tid,
                "success": final_result.is_ok(),
                "error": final_result.as_ref().err().map(|e| e.as_str()).unwrap_or(""),
            }),
        );
        let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
        let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
    });

    Ok(())
}

/// Folder download (recursive). Command returns immediately.
#[tauri::command]
async fn sftp_download_dir(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    let lp = expand_local(&local_path)?;
    let sess = {
        let mgr = state.transfers.lock().map_err(|e| e.to_string())?;
        mgr.get(&id)?
    };
    let active = Arc::clone(&state.active_transfers);
    let tid = transfer_id.clone();
    let rp = remote_path.clone();
    state
        .transfer_sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(transfer_id.clone(), id.clone());
    let ts_sessions = Arc::clone(&state.transfer_sessions);
    let token = ensure_cancel_token(&state.cancel_tokens, &transfer_id)?;
    let token_state = state.clone();
    std::thread::spawn(move || {
        let _guard = match wait_for_slot(&active, &token) {
            Ok(g) => g,
            Err(e) => {
                let _ = app.emit(
                    "transfer-complete",
                    serde_json::json!({
                        "id": tid, "success": false, "error": e,
                    }),
                );
                let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
                let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
                return;
            }
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            TransferManager::download_dir(&sess, &rp, &lp, &tid, &app, &token)
        }));
        let final_result = match result {
            Ok(r) => r,
            Err(_) => Err("Transfer thread panicked".into()),
        };
        let _ = app.emit(
            "transfer-complete",
            serde_json::json!({
                "id": tid, "success": final_result.is_ok(),
                "error": final_result.as_ref().err().map(|e| e.as_str()).unwrap_or(""),
            }),
        );
        let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
        let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
    });
    Ok(())
}

/// Folder upload (recursive). Command returns immediately.
#[tauri::command]
async fn sftp_upload_dir(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    local_path: String,
    remote_path: String,
    transfer_id: String,
    exclusive_root: Option<bool>,
) -> Result<(), String> {
    let state = state.inner().clone();
    let lp = expand_local(&local_path)?;
    let exclusive_root = exclusive_root.unwrap_or(true);
    #[cfg(target_os = "ios")]
    let staged_upload_guard = ios_folder_picker::StagedUploadGuard::new(&lp);
    let sess = {
        let mgr = state.transfers.lock().map_err(|e| e.to_string())?;
        mgr.get(&id)?
    };
    let active = Arc::clone(&state.active_transfers);
    let tid = transfer_id.clone();
    let rp = remote_path.clone();
    state
        .transfer_sessions
        .lock()
        .map_err(|e| e.to_string())?
        .insert(transfer_id.clone(), id.clone());
    let ts_sessions = Arc::clone(&state.transfer_sessions);
    let token = ensure_cancel_token(&state.cancel_tokens, &transfer_id)?;
    let token_state = state.clone();
    std::thread::spawn(move || {
        let _guard = match wait_for_slot(&active, &token) {
            Ok(g) => g,
            Err(e) => {
                let _ = app.emit(
                    "transfer-complete",
                    serde_json::json!({
                        "id": tid, "success": false, "error": e,
                    }),
                );
                let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
                let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
                #[cfg(target_os = "ios")]
                ios_folder_picker::cleanup_if_staged(&lp);
                return;
            }
        };
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            TransferManager::upload_dir(&sess, &lp, &rp, &tid, &app, &token, exclusive_root)
        }));
        let final_result = match result {
            Ok(r) => r,
            Err(_) => Err("Transfer thread panicked".into()),
        };
        #[cfg(target_os = "ios")]
        ios_folder_picker::cleanup_if_staged(&lp);
        let _ = app.emit(
            "transfer-complete",
            serde_json::json!({
                "id": tid, "success": final_result.is_ok(),
                "error": final_result.as_ref().err().map(|e| e.as_str()).unwrap_or(""),
            }),
        );
        let _ = ts_sessions.lock().map(|mut m| m.remove(&tid));
        let _ = token_state.cancel_tokens.lock().map(|mut m| m.remove(&tid));
    });
    #[cfg(target_os = "ios")]
    staged_upload_guard.disarm();
    Ok(())
}

/// RAII guard: decrements the active transfer count on drop (panic-safe).
struct TransferGuard {
    active: Arc<Mutex<usize>>,
}
impl Drop for TransferGuard {
    fn drop(&mut self) {
        if let Ok(mut count) = self.active.lock() {
            *count = count.saturating_sub(1);
        }
    }
}

/// Wait for a transfer slot (max 2 concurrent). Safe to call from any thread.
/// Polls every 250ms. Returns a guard that decrements the count on drop.
fn wait_for_slot(
    active: &Arc<Mutex<usize>>,
    token: &Arc<AtomicBool>,
) -> Result<TransferGuard, String> {
    loop {
        if token.load(Ordering::SeqCst) {
            return Err("Cancelled before start".into());
        }
        let acquired = {
            let mut count = active.lock().map_err(|e| e.to_string())?;
            if *count < 2 {
                *count += 1;
                true
            } else {
                false
            }
        };
        if acquired {
            return Ok(TransferGuard {
                active: Arc::clone(active),
            });
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
}

/// Get or create a cancel token for a transfer (returns before thread spawn).
fn ensure_cancel_token(
    tokens: &Mutex<HashMap<String, Arc<AtomicBool>>>,
    transfer_id: &str,
) -> Result<Arc<AtomicBool>, String> {
    let mut map = tokens.lock().map_err(|e| e.to_string())?;
    Ok(map
        .entry(transfer_id.to_string())
        .or_insert_with(|| Arc::new(AtomicBool::new(false)))
        .clone())
}

#[tauri::command]
async fn cancel_transfer(
    state: State<'_, Arc<AppState>>,
    transfer_id: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let tokens = state.cancel_tokens.lock().map_err(|e| e.to_string())?;
        if let Some(token) = tokens.get(&transfer_id) {
            token.store(true, Ordering::SeqCst);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// macOS CPU ticks come from Mach host_statistics; kern.cp_times is a BSD-only sysctl.
#[cfg(target_os = "macos")]
fn get_cpu_percent(previous: &mut Option<[u64; 4]>) -> f64 {
    unsafe extern "C" {
        fn mach_port_deallocate(
            task: libc::mach_port_t,
            name: libc::mach_port_t,
        ) -> libc::kern_return_t;
    }
    let mut info = libc::host_cpu_load_info { cpu_ticks: [0; 4] };
    let mut count = libc::HOST_CPU_LOAD_INFO_COUNT;
    // SAFETY: info is a four-word HOST_CPU_LOAD_INFO buffer and count matches its size.
    #[allow(deprecated)]
    let result = unsafe {
        let host = libc::mach_host_self();
        let status = libc::host_statistics(
            host,
            libc::HOST_CPU_LOAD_INFO,
            &mut info as *mut _ as *mut i32,
            &mut count,
        );
        mach_port_deallocate(libc::mach_task_self(), host);
        status
    };
    if result != 0 {
        return 0.0;
    }
    let current = info.cpu_ticks.map(u64::from);
    let percent = (*previous)
        .map(|old| {
            let delta: Vec<u64> = current
                .iter()
                .zip(old)
                .map(|(new, old)| new.wrapping_sub(old))
                .collect();
            let total: u64 = delta.iter().sum();
            if total == 0 {
                0.0
            } else {
                100.0 * (total - delta[libc::CPU_STATE_IDLE as usize]) as f64 / total as f64
            }
        })
        .unwrap_or(0.0);
    *previous = Some(current);
    percent
}

#[cfg(target_os = "windows")]
fn get_cpu_percent(previous: &mut Option<[u64; 4]>) -> f64 {
    windows_support::cpu_percent(previous)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn get_cpu_percent(previous: &mut Option<[u64; 4]>) -> f64 {
    let _ = previous;
    0.0
}

/// Local physical memory `(used_gb, total_gb)`.
#[cfg(target_os = "macos")]
fn local_memory_gb() -> Option<(f64, f64)> {
    let used = Command::new("sh")
        .arg("-c")
        .arg("vm_stat 2>/dev/null | awk 'NR==1 {gsub(/[^0-9]/,\"\",$8); p=$8} /Pages active/ {a=int($NF)} /Pages wired down/ {w=int($NF)} END {printf \"%.1f\", (a+w)*p/1073741824}'")
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok())?;
    let total = Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok())
        .map(|bytes| bytes / 1073741824.0)?;
    Some((used, total))
}

#[cfg(target_os = "windows")]
fn local_memory_gb() -> Option<(f64, f64)> {
    let (used, total) = windows_support::memory_gb();
    if total > 0.0 {
        Some((used, total))
    } else {
        None
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn local_memory_gb() -> Option<(f64, f64)> {
    None
}

#[tauri::command]
async fn get_system_info(state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let cpu = {
            let mut previous = state.local_cpu_ticks.lock().map_err(|e| e.to_string())?;
            format!("{:.1}", get_cpu_percent(&mut previous))
        };
        let (mem, total_mem) = match local_memory_gb() {
            Some((used, total)) => (format!("{:.1}", used), format!("{:.1}", total)),
            None => ("--".to_string(), "--".to_string()),
        };
        Ok(format!("{}|{}|{}", cpu, mem, total_mem))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Read network interface byte counters (macOS: en* interfaces, Windows:
/// up non-loopback/non-tunnel interfaces).
#[cfg(target_os = "macos")]
fn get_local_network_bytes() -> (u64, u64) {
    let out = Command::new("sh")
        .arg("-c")
        .arg("netstat -ibn 2>/dev/null | awk '/^en[0-9]+ / && $3 ~ /^<Link/ {rx+=$7;tx+=$10} END{printf \"%d %d\",rx,tx}'")
        .output().ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let mut parts = out.split_whitespace();
    let rx: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let tx: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    (rx, tx)
}

#[cfg(target_os = "windows")]
fn get_local_network_bytes() -> (u64, u64) {
    windows_support::network_bytes()
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn get_local_network_bytes() -> (u64, u64) {
    (0, 0)
}

fn parse_ps_output(raw: &str) -> Vec<ProcessInfo> {
    let mut procs = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let pid: u32 = match parts.next().and_then(|s| s.parse().ok()) {
            Some(v) => v,
            None => continue,
        };
        let cpu: f64 = match parts.next().and_then(|s| s.parse().ok()) {
            Some(v) => v,
            None => continue,
        };
        let mem: f64 = match parts.next().and_then(|s| s.parse().ok()) {
            Some(v) => v,
            None => continue,
        };
        let name = parts.collect::<Vec<_>>().join(" ");
        procs.push(ProcessInfo {
            pid,
            name,
            cpu_percent: cpu,
            mem_percent: mem,
        });
    }
    procs
}

#[cfg(target_os = "macos")]
fn local_top_processes() -> Vec<ProcessInfo> {
    let ps_raw = Command::new("sh")
        .arg("-c")
        .arg("ps -Ao pid,pcpu,pmem,comm -r 2>/dev/null | head -11 | tail -10")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default();
    parse_ps_output(&ps_raw)
}

#[cfg(target_os = "windows")]
fn local_top_processes() -> Vec<ProcessInfo> {
    windows_support::top_processes(10)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn local_top_processes() -> Vec<ProcessInfo> {
    Vec::new()
}

fn collect_local_monitor_data(
    prev_cpu: &mut Option<[u64; 4]>,
    prev_rx: &mut u64,
    prev_tx: &mut u64,
    prev_time: &mut Instant,
) -> MonitorData {
    let cpu = get_cpu_percent(prev_cpu);
    let (mem_used, mem_total) = local_memory_gb().unwrap_or((0.0, 0.0));

    let (rx, tx) = get_local_network_bytes();
    let now = Instant::now();
    let elapsed = now.duration_since(*prev_time).as_secs_f64();
    let rx_speed = if elapsed > 0.0 {
        rx.saturating_sub(*prev_rx) as f64 / elapsed
    } else {
        0.0
    };
    let tx_speed = if elapsed > 0.0 {
        tx.saturating_sub(*prev_tx) as f64 / elapsed
    } else {
        0.0
    };
    *prev_rx = rx;
    *prev_tx = tx;
    *prev_time = now;

    let procs = local_top_processes();

    MonitorData {
        cpu_percent: (cpu * 10.0).round() / 10.0,
        mem_used_gb: (mem_used * 10.0).round() / 10.0,
        mem_total_gb: (mem_total * 10.0).round() / 10.0,
        net_rx_bytes_per_sec: (rx_speed * 10.0).round() / 10.0,
        net_tx_bytes_per_sec: (tx_speed * 10.0).round() / 10.0,
        top_processes: procs,
    }
}

/// Active local monitor thread flag, if one is running.
static MONITOR_RUNNING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

#[tauri::command]
async fn start_monitor(app: AppHandle) {
    let running_clone = {
        let Ok(mut guard) = MONITOR_RUNNING.lock() else {
            return;
        };
        if guard
            .as_ref()
            .is_some_and(|flag| flag.load(Ordering::SeqCst))
        {
            return;
        }
        let flag = Arc::new(AtomicBool::new(true));
        *guard = Some(Arc::clone(&flag));
        flag
    };

    std::thread::spawn(move || {
        let (mut prev_rx, mut prev_tx) = get_local_network_bytes();
        let mut prev_time = Instant::now();
        let mut prev_cpu = None;
        while running_clone.load(Ordering::SeqCst) {
            std::thread::sleep(std::time::Duration::from_millis(1000));
            if !running_clone.load(Ordering::SeqCst) {
                break;
            }
            let data = collect_local_monitor_data(
                &mut prev_cpu,
                &mut prev_rx,
                &mut prev_tx,
                &mut prev_time,
            );
            let _ = app.emit("monitor-data", data);
        }
    });
}

#[tauri::command]
async fn stop_monitor() {
    if let Ok(mut guard) = MONITOR_RUNNING.lock() {
        if let Some(flag) = guard.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
}

// ── Activity history persistence (per host) ──

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEntryData {
    pub id: String,
    pub r#type: String, // "command" | "download" | "upload"
    pub timestamp: u64,
    pub detail: String,
}

// ── System monitoring data ──

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub name: String,
    pub cpu_percent: f64,
    pub mem_percent: f64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MonitorData {
    pub cpu_percent: f64,
    pub mem_used_gb: f64,
    pub mem_total_gb: f64,
    pub net_rx_bytes_per_sec: f64,
    pub net_tx_bytes_per_sec: f64,
    pub top_processes: Vec<ProcessInfo>,
}

fn activity_path(
    base_path: &str,
    host: &str,
    username: &str,
    port: u16,
) -> Result<std::path::PathBuf, String> {
    file_ops::validate_name(host)?;
    file_ops::validate_name(username)?;
    let dir = storage_folder(base_path, "activity")?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{}@{}:{}.json", username, host, port)))
}

#[tauri::command]
async fn load_activity_history(
    base_path: String,
    host: String,
    username: String,
    port: u16,
) -> Result<Vec<ActivityEntryData>, String> {
    async_runtime::spawn_blocking(move || {
        let p = activity_path(&base_path, &host, &username, port)?;
        if !p.exists() {
            return Ok(Vec::new());
        }
        let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
        serde_json::from_str(&s).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_activity_history(
    base_path: String,
    host: String,
    username: String,
    port: u16,
    entries: Vec<ActivityEntryData>,
) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let p = activity_path(&base_path, &host, &username, port)?;
        let s = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
        file_ops::atomic_write(&p, s.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Remote system info (per-session) ──

const REMOTE_SYSTEM_INFO_CMD: &str = "printf '__WETERM_CPU__\\n'; head -1 /proc/stat 2>/dev/null || echo ''; printf '__WETERM_MEM__\\n'; awk '/MemTotal:/{mt=$2} /MemAvailable:/{ma=$2} END{if(mt>0) printf \"%.1f|%.1f\",(mt-ma)/1048576,mt/1048576; else print \"--|--\"}' /proc/meminfo 2>/dev/null || echo '--|--'";

const REMOTE_MONITOR_CMD: &str = "printf '__WETERM_CPU__\\n'; head -1 /proc/stat 2>/dev/null || echo ''; printf '__WETERM_MEM__\\n'; awk '/MemTotal:/{mt=$2} /MemAvailable:/{ma=$2} END{if(mt>0) printf \"%.1f|%.1f\",(mt-ma)/1048576,mt/1048576; else print \"0|0\"}' /proc/meminfo 2>/dev/null || echo '0|0'; printf '\\n__WETERM_NET__\\n'; cat /proc/net/dev 2>/dev/null | awk 'NR>2 && $1 ~ /^(eth|ens|enp|wlan)/{gsub(/:/,\"\",$1); print $2,$10; exit}' || echo '0 0'; printf '\\n__WETERM_PS__\\n'; ps -eo pid,pcpu,pmem,comm --sort=-pcpu --no-headers 2>/dev/null | head -10 || echo ''";

fn parse_sections<'a>(raw: &'a str, markers: &[&str]) -> Vec<&'a str> {
    let mut sections = Vec::with_capacity(markers.len());
    for (index, marker) in markers.iter().enumerate() {
        let needle = format!("{marker}\n");
        let Some(start) = raw.find(&needle) else {
            sections.push("");
            continue;
        };
        let content_start = start + needle.len();
        let end = markers[index + 1..]
            .iter()
            .filter_map(|next| {
                let next_needle = format!("{next}\n");
                raw[content_start..]
                    .find(&next_needle)
                    .map(|position| content_start + position)
            })
            .min()
            .unwrap_or(raw.len());
        sections.push(raw[content_start..end].trim());
    }
    sections
}

#[tauri::command]
async fn get_remote_system_info(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<String, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
    let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
    let raw = sess.execute(REMOTE_SYSTEM_INFO_CMD)?;
    let sections = parse_sections(&raw, &["__WETERM_CPU__", "__WETERM_MEM__"]);
    let cpu_line = sections[0];
    let ticks: Vec<u64> = cpu_line
        .split_whitespace()
        .skip(1) // skip "cpu"
        .filter_map(|s| s.parse().ok())
        .collect();
    let mem_str = if sections[1].is_empty() {
        "--|--".to_string()
    } else {
        sections[1].to_string()
    };

    // Delta CPU calculation: compare current ticks with previous call's ticks
    let cpu_str = {
        let mut prev_map = state.remote_cpu_ticks.lock().map_err(|e| e.to_string())?;
        let prev = prev_map.get(&id);
        let pct = match prev {
            Some(prev_ticks) if prev_ticks.len() == ticks.len() && ticks.len() >= 4 => {
                let mut total_delta = 0u64;
                let mut idle_delta = 0u64;
                for (i, &v) in ticks.iter().enumerate() {
                    let delta = v.saturating_sub(prev_ticks[i]);
                    total_delta += delta;
                    // CP_IDLE is index 3 in the first 4 values
                    if i == 3 { idle_delta += delta; }
                }
                // Also include iowait (index 4) as idle if present
                if ticks.len() > 4 {
                    idle_delta += ticks[4].saturating_sub(prev_ticks[4]);
                }
                if total_delta > 0 {
                    format!("{:.1}", 100.0 * (1.0 - idle_delta as f64 / total_delta as f64))
                } else {
                    "--".to_string()
                }
            }
            _ => "--".to_string(),
        };
        prev_map.insert(id.clone(), ticks);
        pct
    };

    Ok(format!("{}|{}", cpu_str, mem_str))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_remote_monitor_data(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<MonitorData, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
    let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
    let raw = sess.execute(REMOTE_MONITOR_CMD)?;
    let sections = parse_sections(
        &raw,
        &["__WETERM_CPU__", "__WETERM_MEM__", "__WETERM_NET__", "__WETERM_PS__"],
    );
    let cpu_line = sections[0];
    let ticks: Vec<u64> = cpu_line
        .split_whitespace()
        .skip(1)
        .filter_map(|s| s.parse().ok())
        .collect();
    let cpu_pct = {
        let mut prev_map = state.remote_cpu_ticks.lock().map_err(|e| e.to_string())?;
        let prev = prev_map.get(&id);
        let pct = match prev {
            Some(prev_ticks) if prev_ticks.len() == ticks.len() && ticks.len() >= 4 => {
                let mut total_delta = 0u64;
                let mut idle_delta = 0u64;
                for (i, &v) in ticks.iter().enumerate() {
                    let delta = v.saturating_sub(prev_ticks[i]);
                    total_delta += delta;
                    if i == 3 { idle_delta += delta; }
                }
                if ticks.len() > 4 {
                    idle_delta += ticks[4].saturating_sub(prev_ticks[4]);
                }
                if total_delta > 0 {
                    100.0 * (1.0 - idle_delta as f64 / total_delta as f64)
                } else { 0.0 }
            }
            _ => 0.0,
        };
        prev_map.insert(id.clone(), ticks);
        pct
    };

    let mem_parts: Vec<f64> = sections[1]
        .split('|')
        .filter_map(|s| s.parse().ok()).collect();
    let (mem_used, mem_total) = if mem_parts.len() >= 2 {
        (mem_parts[0], mem_parts[1])
    } else { (0.0, 0.0) };

    let net_parts: Vec<u64> = sections[2]
        .split_whitespace()
        .filter_map(|s| s.parse().ok()).collect();
    let (rx, tx) = if net_parts.len() >= 2 {
        (net_parts[0], net_parts[1])
    } else { (0, 0) };

    let now = Instant::now();
    let (rx_speed, tx_speed) = {
        let mut prev_map = state.remote_network_prev.lock().map_err(|e| e.to_string())?;
        let (rs, ts) = if let Some(&(prx, ptx, ptime)) = prev_map.get(&id) {
            let elapsed = now.duration_since(ptime).as_secs_f64();
            if elapsed > 0.0 {
                let rd = rx.saturating_sub(prx) as f64 / elapsed;
                let td = tx.saturating_sub(ptx) as f64 / elapsed;
                (rd, td)
            } else { (0.0, 0.0) }
        } else { (0.0, 0.0) };
        prev_map.insert(id.clone(), (rx, tx, now));
        (rs, ts)
    };

    let procs = parse_ps_output(sections[3]);

    Ok(MonitorData {
        cpu_percent: (cpu_pct * 10.0).round() / 10.0,
        mem_used_gb: (mem_used * 10.0).round() / 10.0,
        mem_total_gb: (mem_total * 10.0).round() / 10.0,
        net_rx_bytes_per_sec: (rx_speed * 10.0).round() / 10.0,
        net_tx_bytes_per_sec: (tx_speed * 10.0).round() / 10.0,
        top_processes: procs,
    })
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Settings persistence ──

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_true")]
    pub show_commands_tab: bool,
    #[serde(default = "default_true")]
    pub show_tasks_tab: bool,
    #[serde(default = "default_max_saved")]
    pub max_saved_entries: usize,
    #[serde(default = "default_max_display")]
    pub max_display_entries: usize,
    #[serde(default = "default_true")]
    pub show_cpu: bool,
    #[serde(default = "default_true")]
    pub show_mem: bool,
    #[serde(default = "default_true")]
    pub show_login_time: bool,
    #[serde(default = "default_true")]
    pub show_duration: bool,
    // Status bar style: "text" or "circles"
    #[serde(default = "default_status_style")]
    pub status_style: String,
    // Theme & fonts
    #[serde(default = "default_theme")]
    pub theme: String, // "dark" | "light" | "system" | "custom"
    #[serde(default)]
    pub custom_colors: Option<String>, // JSON: {"--bg":"#...", ...}
    #[serde(default = "default_ui_font_family")]
    pub font_family: String,
    #[serde(default = "default_ui_font_family")]
    pub ui_font_family: String,
    #[serde(default = "default_terminal_font_family")]
    pub terminal_font_family: String,
    #[serde(default = "default_notepad_font_family")]
    pub notepad_font_family: String,
    #[serde(default = "default_terminal_font_size")]
    pub terminal_font_size: u32,
    #[serde(default = "default_ui_font_size")]
    pub ui_font_size: u32,
    #[serde(default = "default_notepad_font_size")]
    pub notepad_font_size: u32,
    // File metadata display
    #[serde(default = "default_true")]
    pub show_file_meta: bool,
    #[serde(default = "default_true")]
    pub show_file_permissions: bool,
    #[serde(default = "default_true")]
    pub show_file_owner: bool,
    #[serde(default = "default_true")]
    pub show_file_modified: bool,
    #[serde(default = "default_true")]
    pub show_file_size: bool,
    // File browser column widths (px), persisted from drag-resize handles
    #[serde(default)]
    pub file_column_widths: Option<FileColumnWidths>,
    // Notepad
    #[serde(default = "default_true")]
    pub show_notepad_tab: bool,
    #[serde(default = "default_notepad_save_path")]
    pub notepad_save_path: String,
    // Activity/record save path
    #[serde(default = "default_activity_save_path")]
    pub activity_save_path: String,
    // Monitor panel
    #[serde(default)]
    pub show_monitor_tab: bool,
    // Monitor refresh interval in ms
    #[serde(default = "default_monitor_refresh_ms")]
    pub monitor_refresh_ms: u64,
    // CPU/MEM alert thresholds (percent); 0 disables alerts
    #[serde(default = "default_monitor_cpu_alert")]
    pub monitor_cpu_alert: f64,
    #[serde(default = "default_monitor_mem_alert")]
    pub monitor_mem_alert: f64,
    // Number of consecutive over-threshold samples before alerting
    #[serde(default = "default_monitor_alert_streak")]
    pub monitor_alert_streak: u32,
    // Terminal background color (default: pure black)
    #[serde(default = "default_terminal_bg_color")]
    pub terminal_bg_color: String,
    // Terminal foreground/text color (default: near-white)
    #[serde(default = "default_terminal_fg_color")]
    pub terminal_fg_color: String,
}

/// Fixed file-list column widths in pixels (Name column is flexible).
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileColumnWidths {
    pub perms: u32,
    pub owner: u32,
    pub modified: u32,
    pub size: u32,
}

impl Default for FileColumnWidths {
    fn default() -> Self {
        Self { perms: 68, owner: 48, modified: 60, size: 36 }
    }
}

impl FileColumnWidths {
    fn clamped(self) -> Self {
        Self {
            perms: self.perms.clamp(24, 200),
            owner: self.owner.clamp(24, 200),
            modified: self.modified.clamp(24, 200),
            size: self.size.clamp(24, 200),
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_max_saved() -> usize {
    10000
}
fn default_max_display() -> usize {
    50
}
fn default_theme() -> String {
    "light".into()
}
fn default_terminal_font_size() -> u32 {
    13
}
fn default_ui_font_size() -> u32 {
    13
}
fn default_notepad_font_size() -> u32 {
    11
}
fn default_ui_font_family() -> String {
    "system-ui".into()
}
const LEGACY_UI_FONT_FAMILY: &str =
    "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', sans-serif";
fn default_terminal_font_family() -> String {
    if cfg!(target_os = "macos") {
        "'SF Mono', 'Menlo', 'Monaco', 'Courier New', monospace".into()
    } else {
        "'Cascadia Code', 'Consolas', 'Courier New', monospace".into()
    }
}
fn default_notepad_font_family() -> String {
    default_terminal_font_family()
}
fn default_notepad_save_path() -> String {
    "~/.weterm/notepad".into()
}
fn default_status_style() -> String {
    "text".into()
}
fn default_activity_save_path() -> String {
    data_dir()
        .unwrap_or_else(|_| ".weterm".into())
        .join("activity")
        .to_string_lossy()
        .into_owned()
}
fn default_monitor_refresh_ms() -> u64 {
    5000
}
fn default_monitor_cpu_alert() -> f64 {
    0.0
}
fn default_monitor_mem_alert() -> f64 {
    0.0
}
fn default_monitor_alert_streak() -> u32 {
    3
}
fn default_terminal_bg_color() -> String {
    "#000000".into()
}
fn default_terminal_fg_color() -> String {
    "#f5f5f7".into()
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            show_commands_tab: true,
            show_tasks_tab: true,
            max_saved_entries: 10000,
            max_display_entries: 50,
            show_cpu: true,
            show_mem: true,
            show_login_time: true,
            show_duration: true,
            status_style: default_status_style(),
            theme: default_theme(),
            custom_colors: None,
            font_family: default_ui_font_family(),
            ui_font_family: default_ui_font_family(),
            terminal_font_family: default_terminal_font_family(),
            notepad_font_family: default_notepad_font_family(),
            terminal_font_size: 13,
            ui_font_size: 13,
            notepad_font_size: 11,
            show_file_meta: true,
            show_file_permissions: true,
            show_file_owner: true,
            show_file_modified: true,
            show_file_size: true,
            file_column_widths: None,
            show_notepad_tab: true,
            notepad_save_path: default_notepad_save_path(),
            activity_save_path: default_activity_save_path(),
            show_monitor_tab: false,
            monitor_refresh_ms: default_monitor_refresh_ms(),
            monitor_cpu_alert: default_monitor_cpu_alert(),
            monitor_mem_alert: default_monitor_mem_alert(),
            monitor_alert_streak: default_monitor_alert_streak(),
            terminal_bg_color: "#000000".into(),
            terminal_fg_color: "#f5f5f7".into(),
        }
    }
}

fn settings_path() -> Result<std::path::PathBuf, String> {
    let dir = data_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

fn sanitize_settings(mut settings: AppSettings) -> AppSettings {
    settings.monitor_refresh_ms = settings.monitor_refresh_ms.clamp(1000, 60000);
    settings.terminal_font_size = settings.terminal_font_size.clamp(8, 32);
    settings.ui_font_size = settings.ui_font_size.clamp(10, 24);
    settings.notepad_font_size = settings.notepad_font_size.clamp(8, 24);
    settings.max_saved_entries = settings.max_saved_entries.clamp(100, 100000);
    settings.max_display_entries = settings.max_display_entries.clamp(5, 500);
    // Earlier releases persisted MiSans as the built-in default. Migrate that
    // default to the platform system font; other explicit font choices remain.
    if settings.ui_font_family == LEGACY_UI_FONT_FAMILY
        || settings.ui_font_family == "MiSans"
        || settings.ui_font_family.trim().is_empty()
    {
        settings.ui_font_family = default_ui_font_family();
    }
    if settings.font_family == LEGACY_UI_FONT_FAMILY
        || settings.font_family == "MiSans"
        || settings.font_family.trim().is_empty()
    {
        settings.font_family = default_ui_font_family();
    }
    // Always emit concrete column widths so the UI never depends on fallbacks.
    settings.file_column_widths = Some(settings.file_column_widths.unwrap_or_default().clamped());
    settings
}

#[tauri::command]
async fn load_settings() -> Result<AppSettings, String> {
    let p = settings_path()?;
    if !p.exists() {
        return Ok(AppSettings::default());
    }
    let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
    match serde_json::from_str::<AppSettings>(&s) {
        Ok(settings) => Ok(sanitize_settings(settings)),
        Err(error) => {
            eprintln!("Ignoring corrupt settings file: {error}");
            backup_corrupt_file(&p);
            Ok(AppSettings::default())
        }
    }
}

#[tauri::command]
async fn save_settings(settings: AppSettings) -> Result<(), String> {
    let p = settings_path()?;
    let settings = sanitize_settings(settings);
    let s = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    file_ops::atomic_write(&p, s.as_bytes())
}

// ── Keychain commands ──

#[tauri::command]
async fn keychain_save(
    username: String,
    host: String,
    port: u16,
    password: String,
) -> Result<(), String> {
    async_runtime::spawn_blocking(move || save_to_keychain(&username, &host, port, &password))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn keychain_get(username: String, host: String, port: u16) -> Result<String, String> {
    async_runtime::spawn_blocking(move || get_from_keychain(&username, &host, port))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn keychain_delete(username: String, host: String, port: u16) -> Result<(), String> {
    async_runtime::spawn_blocking(move || delete_from_keychain(&username, &host, port))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clear_known_hosts() -> Result<(), String> {
    async_runtime::spawn_blocking(ssh_manager::clear_known_hosts)
        .await
        .map_err(|e| e.to_string())?
}

// ── SFTP utility commands (also on connections lock) ──

#[tauri::command]
async fn sftp_read_file(
    state: State<'_, Arc<AppState>>,
    id: String,
    path: String,
) -> Result<String, String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        let mut f = sftp
            .open(std::path::Path::new(&path))
            .map_err(|e| e.to_string())?;
        use std::io::Read;
        let mut bytes = Vec::new();
        (&mut f)
            .take(8 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("Cannot read remote file: {e}"))?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err("Text editor limit is 8 MiB; download this file instead".into());
        }
        if bytes.contains(&0) {
            return Err("Binary files cannot be opened in the text editor".into());
        }
        String::from_utf8(bytes)
            .map_err(|_| "Cannot open as UTF-8 text: file is not valid UTF-8".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sftp_write_file(
    state: State<'_, Arc<AppState>>,
    id: String,
    path: String,
    content: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        ssh_manager::upload_one(
            &sftp,
            &mut content.as_bytes(),
            &path,
            &AtomicBool::new(false),
            |_| {},
        )?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sftp_delete(
    state: State<'_, Arc<AppState>>,
    id: String,
    path: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        sftp_manager::do_delete(&sftp, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sftp_create_dir(
    state: State<'_, Arc<AppState>>,
    id: String,
    path: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        sftp_manager::do_create_dir(&sftp, &path)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn sftp_rename(
    state: State<'_, Arc<AppState>>,
    id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    async_runtime::spawn_blocking(move || {
        let sess = state.quick.lock().map_err(|e| e.to_string())?.get(&id)?;
        let sftp = sess.sftp()?;
        sftp_manager::do_rename(&sftp, &old_path, &new_path)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Local file commands ──

#[tauri::command]
async fn local_list_files(path: String) -> Result<Vec<LocalFileEntry>, String> {
    async_runtime::spawn_blocking(move || {
        let expanded = resolve_tilde(&path);
        let dir = std::path::Path::new(&expanded);
        if !dir.is_dir() {
            return Err(format!("Not a dir: {}", expanded));
        }
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let e = entry.map_err(|e| e.to_string())?;
            let m = std::fs::symlink_metadata(e.path()).map_err(|e| e.to_string())?;
            let is_dir = if m.file_type().is_symlink() {
                std::fs::metadata(e.path())
                    .map(|target| target.is_dir())
                    .unwrap_or(false)
            } else {
                m.is_dir()
            };
            let modified = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| sftp_manager::fmt_time(d.as_secs()))
                .unwrap_or_else(|| "--".into());
            #[cfg(unix)]
            let (perm, owner, group) = {
                use std::os::unix::fs::MetadataExt;
                (
                    sftp_manager::fmt_perm(m.mode()),
                    m.uid().to_string(),
                    m.gid().to_string(),
                )
            };
            #[cfg(target_os = "windows")]
            let (perm, owner, group) = {
                let is_link = m.file_type().is_symlink();
                let owner_group = if is_link { ("-".into(), "-".into()) } else { windows_support::owner_and_group(&e.path()) };
                (
                    windows_support::permission_string(&m, is_dir, is_link),
                    owner_group.0,
                    owner_group.1,
                )
            };
            #[cfg(not(any(unix, target_os = "windows")))]
            let (perm, owner, group) = ("----------".to_string(), "-".to_string(), "-".to_string());
            entries.push(LocalFileEntry {
                name: e.file_name().to_string_lossy().into(),
                path: e.path().to_string_lossy().into(),
                is_dir,
                size: m.len(),
                permissions: perm,
                modified,
                owner,
                group,
            });
        }
        entries.sort_by(|a, b| {
            let ah = a.name.starts_with('.');
            let bh = b.name.starts_with('.');
            if a.is_dir != b.is_dir {
                return b.is_dir.cmp(&a.is_dir);
            }
            if ah != bh {
                return ah.cmp(&bh);
            }
            a.name.to_lowercase().cmp(&b.name.to_lowercase())
        });
        Ok(entries)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reveal a path in the OS file manager (Finder on macOS, Explorer on
/// Windows). `path` may be a file or a directory. This lives in Rust because
/// tauri-plugin-shell's JS `open()` requires an extra plugin config gate and
/// is deprecated; a native command works identically on both platforms.
#[tauri::command]
async fn reveal_in_file_manager(path: String) -> Result<(), String> {
    let expanded = resolve_tilde(&path);
    async_runtime::spawn_blocking(move || {
        let p = std::path::Path::new(&expanded);
        if !p.exists() {
            // Fall back to the nearest existing ancestor.
            let mut ancestor = p;
            while !ancestor.exists() {
                match ancestor.parent() {
                    Some(parent) => ancestor = parent,
                    None => return Err(format!("Path does not exist: {expanded}")),
                }
            }
            return reveal(ancestor);
        }
        reveal(p)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn reveal(p: &std::path::Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if !p.is_dir() {
            cmd.arg("-R"); // reveal the file in Finder
        }
        cmd.arg(p.to_string_lossy().as_ref());
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // explorer.exe /select,"path" highlights the item; a plain path opens the folder.
        if p.is_dir() {
            std::process::Command::new("explorer")
                .arg(p.to_string_lossy().as_ref())
                .creation_flags(0x08000000) // CREATE_NO_WINDOW
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new("explorer")
                .raw_arg(format!("/select,\"{}\"", p.to_string_lossy()))
                .creation_flags(0x08000000)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(target_os = "ios")]
    {
        let _ = p;
        Err("Open the Files app to view downloaded files on iPhone".into())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "ios")))]
    {
        std::process::Command::new("xdg-open")
            .arg(p.to_string_lossy().as_ref())
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[tauri::command]
async fn get_home_dir() -> Result<String, String> {
    async_runtime::spawn_blocking(|| home_dir().ok_or_else(|| "No HOME".to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Initial folder for the local file panel (Desktop, or the home directory
/// when the OS has no known Desktop folder).
#[tauri::command]
async fn get_default_local_dir() -> Result<String, String> {
    async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "windows")]
        if let Some(desktop) = windows_support::desktop_dir() {
            if std::path::Path::new(&desktop).is_dir() {
                return Ok(desktop);
            }
        }
        let home = home_dir().ok_or_else(|| "No HOME".to_string())?;
        #[cfg(target_os = "windows")]
        {
            Ok(home)
        }
        #[cfg(target_os = "ios")]
        {
            let documents = std::path::Path::new(&home).join("Documents");
            std::fs::create_dir_all(&documents).map_err(|e| format!("Cannot open Documents: {e}"))?;
            Ok(documents.to_string_lossy().into_owned())
        }
        #[cfg(not(any(target_os = "windows", target_os = "ios")))]
        {
            let desktop = std::path::Path::new(&home).join("Desktop");
            Ok(if desktop.is_dir() { desktop.to_string_lossy().into_owned() } else { home })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn local_delete(path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let expanded = resolve_tilde(&path);
        let p = std::path::Path::new(&expanded);
        let meta = std::fs::symlink_metadata(p).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            std::fs::remove_dir_all(p).map_err(|e| e.to_string())
        } else if meta.is_file() || meta.file_type().is_symlink() {
            std::fs::remove_file(p).map_err(|e| e.to_string())
        } else {
            Err(format!("Not found: {}", expanded))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Import a file picked through the system document picker (iOS Files) into
/// one of Weterm's local folders. The picker copies the selection into a
/// temporary cache location first, so copy it into the destination directory
/// to keep it under the user's control.
#[tauri::command]
async fn local_import_file(source_path: String, dest_path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let src = resolve_tilde(&source_path);
        let dst = resolve_tilde(&dest_path);
        let mut source = std::fs::File::open(&src)
            .map_err(|e| format!("Cannot read selected file: {}", e))?;
        let meta = source
            .metadata()
            .map_err(|e| format!("Cannot read selected file: {}", e))?;
        if !meta.is_file() {
            return Err("Only files can be imported".into());
        }
        if let Some(parent) = std::path::Path::new(&dst).parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
        // create_new makes the no-overwrite guarantee atomic. If copying fails,
        // remove the new partial file and leave everything else untouched.
        let mut destination = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dst)
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err("A file with that name already exists".into());
            }
            Err(e) => return Err(format!("Cannot create destination file: {}", e)),
        };
        if let Err(e) = std::io::copy(&mut source, &mut destination) {
            drop(destination);
            let _ = std::fs::remove_file(&dst);
            return Err(format!("Copy failed: {}", e));
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(target_os = "ios")]
#[tauri::command]
async fn pick_upload_folder() -> Result<Option<String>, String> {
    ios_folder_picker::pick_folder().await
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
async fn pick_upload_folder() -> Result<Option<String>, String> {
    Err("Folder picker is only available on iOS".into())
}

#[cfg(target_os = "ios")]
#[tauri::command]
async fn discard_upload_staging(path: String) {
    let _ = async_runtime::spawn_blocking(move || {
        ios_folder_picker::cleanup_if_staged(&path);
    })
    .await;
}

#[cfg(not(target_os = "ios"))]
#[tauri::command]
async fn discard_upload_staging(_path: String) {}

#[tauri::command]
async fn local_create_dir(path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let expanded = resolve_tilde(&path);
        std::fs::create_dir_all(&expanded).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn local_rename(old_path: String, new_path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let old = resolve_tilde(&old_path);
        let new = resolve_tilde(&new_path);
        if old == new {
            return Ok(());
        }
        if std::fs::symlink_metadata(&new).is_ok() {
            return Err("An item with that name already exists".into());
        }
        file_ops::rename_noreplace(std::path::Path::new(&old), std::path::Path::new(&new))
            .map_err(|e| format!("Failed to rename: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn local_read_file(path: String) -> Result<String, String> {
    async_runtime::spawn_blocking(move || {
        let expanded = resolve_tilde(&path);
        file_ops::read_text(std::path::Path::new(&expanded))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Copy a file chosen through the system picker (for example an SSH private
/// key on iOS, where picker results can live in a purgeable cache directory)
/// into the app's data folder and return the durable path.
#[tauri::command]
async fn import_key_file(source: String, name: String) -> Result<String, String> {
    async_runtime::spawn_blocking(move || {
        use std::io::{Read, Write};
        const MAX_KEY_BYTES: u64 = 8 * 1024 * 1024;
        let input = std::fs::File::open(&source).map_err(|e| format!("Cannot read selected key file: {e}"))?;
        if !input.metadata().map_err(|e| e.to_string())?.is_file() {
            return Err("Choose a regular key file".into());
        }
        let mut data = Vec::new();
        input.take(MAX_KEY_BYTES + 1).read_to_end(&mut data).map_err(|e| format!("Cannot read selected key file: {e}"))?;
        if data.is_empty() || data.len() as u64 > MAX_KEY_BYTES {
            return Err("Selected key file is empty or exceeds 8 MiB".into());
        }
        let dir = data_dir()?.join("keys");
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("Cannot create keys folder: {e}"))?;
        let raw_name = std::path::Path::new(&name)
            .file_name()
            .and_then(|s| s.to_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .unwrap_or("id_key");
        let base = std::path::Path::new(raw_name);
        let stem = base.file_stem().and_then(|s| s.to_str()).unwrap_or("id_key");
        let ext = base.extension().and_then(|s| s.to_str());
        for index in 1..=1000u32 {
            let candidate_name = if index == 1 {
                raw_name.to_string()
            } else if let Some(ext) = ext {
                format!("{stem}-{index}.{ext}")
            } else {
                format!("{stem}-{index}")
            };
            let target = dir.join(&candidate_name);
            let durable_path = || {
                // An iOS update can change the sandbox's absolute container path.
                #[cfg(target_os = "ios")]
                if let Some(home) = home_dir() {
                    if let Ok(path) = target.strip_prefix(home) {
                        return format!("~/{}", path.to_string_lossy());
                    }
                }
                target.to_string_lossy().into_owned()
            };
            if let Ok(meta) = std::fs::symlink_metadata(&target) {
                if meta.is_file() && meta.len() == data.len() as u64
                    && std::fs::read(&target).is_ok_and(|existing| existing == data) {
                    return Ok(durable_path());
                }
                continue;
            }
            let mut replacement = file_ops::LocalReplacement::new(&target)?;
            replacement.file.write_all(&data).map_err(|e| format!("Cannot store key file: {e}"))?;
            if let Err(error) = replacement.commit_new() {
                if std::fs::symlink_metadata(&target).is_ok() { continue; }
                return Err(format!("Cannot store key file: {error}"));
            }
            return Ok(durable_path());
        }
        Err("Too many key files with the same name".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Recording (Recap) commands ──

fn recordings_dir() -> Result<std::path::PathBuf, String> {
    let dir = data_dir()?.join("recordings");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct RecordingEvent {
    t: u64,
    d: String,
    #[serde(rename = "type")]
    ev_type: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct RecordingMeta {
    id: String,
    name: String,
    session: String,
    started_at: u64,
    events: Vec<RecordingEvent>,
}

#[tauri::command]
async fn save_recording(
    id: String,
    name: String,
    session: String,
    started_at: u64,
    events: Vec<RecordingEvent>,
) -> Result<(), String> {
    file_ops::validate_name(&id)?;
    let dir = recordings_dir()?;
    let meta = RecordingMeta {
        id: id.clone(),
        name,
        session,
        started_at,
        events,
    };
    let json = serde_json::to_string(&meta).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{}.json", id));
    file_ops::atomic_write(&path, json.as_bytes())
}

#[derive(serde::Serialize)]
struct RecordingSummary {
    id: String,
    name: String,
    session: String,
    started_at: u64,
    event_count: usize,
    size_bytes: u64,
}

#[tauri::command]
async fn list_recordings() -> Result<Vec<RecordingSummary>, String> {
    let dir = recordings_dir()?;
    let mut list = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|e| e != "json") {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(meta) = serde_json::from_str::<RecordingMeta>(&raw) {
                    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                    list.push(RecordingSummary {
                        id: meta.id,
                        name: meta.name,
                        session: meta.session,
                        started_at: meta.started_at,
                        event_count: meta.events.len(),
                        size_bytes: size,
                    });
                }
            }
        }
    }
    list.sort_by_key(|b| std::cmp::Reverse(b.started_at));
    Ok(list)
}

#[tauri::command]
async fn load_recording(id: String) -> Result<RecordingMeta, String> {
    file_ops::validate_name(&id)?;
    let dir = recordings_dir()?;
    let path = dir.join(format!("{}.json", id));
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| e.to_string())
}

#[tauri::command]
async fn delete_recording(id: String) -> Result<(), String> {
    file_ops::validate_name(&id)?;
    let dir = recordings_dir()?;
    let path = dir.join(format!("{}.json", id));
    std::fs::remove_file(&path).map_err(|e| e.to_string())
}

// ── Custom Commands ──

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomCommand {
    pub id: String,
    pub name: String,
    pub command: String,
}

fn custom_commands_path() -> Result<std::path::PathBuf, String> {
    let dir = data_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("custom_commands.json"))
}

#[tauri::command]
async fn load_custom_commands() -> Result<Vec<CustomCommand>, String> {
    async_runtime::spawn_blocking(move || {
        let p = custom_commands_path()?;
        if !p.exists() {
            return Ok(Vec::new());
        }
        let s = std::fs::read_to_string(&p).map_err(|e| e.to_string())?;
        match serde_json::from_str(&s) {
            Ok(commands) => Ok(commands),
            Err(error) => {
                eprintln!("Ignoring corrupt custom commands file: {error}");
                backup_corrupt_file(&p);
                Ok(Vec::new())
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_custom_commands(commands: Vec<CustomCommand>) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let p = custom_commands_path()?;
        let s = serde_json::to_string_pretty(&commands).map_err(|e| e.to_string())?;
        file_ops::atomic_write(&p, s.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ── Notepad persistence ──

// The UI can request the default path before settings load. Keep default
// folders in the current profile even then, without redirecting user paths.
fn storage_folder(path: &str, folder: &str) -> Result<std::path::PathBuf, String> {
    if path.is_empty() || path == format!("~/.weterm/{folder}") {
        Ok(data_dir()?.join(folder))
    } else {
        Ok(resolve_tilde(path).into())
    }
}

fn resolve_notepad_dir(path: &str) -> Result<std::path::PathBuf, String> {
    let expanded = storage_folder(path, "notepad")?;
    std::fs::create_dir_all(&expanded).map_err(|e| e.to_string())?;
    Ok(expanded)
}

#[derive(serde::Serialize)]
struct NotepadFileInfo {
    name: String,
    size: u64,
    modified: String,
}

#[tauri::command]
async fn list_notepad_files(dir_path: String) -> Result<Vec<NotepadFileInfo>, String> {
    async_runtime::spawn_blocking(move || {
        let dir = resolve_notepad_dir(&dir_path)?;
        let mut files = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().is_none_or(|e| e != "txt") {
                    continue;
                }
                if let Ok(meta) = path.metadata() {
                    let modified = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| sftp_manager::fmt_time(d.as_secs()))
                        .unwrap_or_else(|| "--".into());
                    files.push(NotepadFileInfo {
                        name: path
                            .file_name()
                            .map(|n| n.to_string_lossy().into())
                            .unwrap_or_default(),
                        size: meta.len(),
                        modified,
                    });
                }
            }
        }
        files.sort_by(|a, b| b.modified.cmp(&a.modified));
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn load_notepad(dir_path: String, file_name: String) -> Result<String, String> {
    async_runtime::spawn_blocking(move || {
        let dir = resolve_notepad_dir(&dir_path)?;
        file_ops::validate_name(&file_name)?;
        let p = dir.join(&file_name);
        if !p.exists() {
            return Ok(String::new());
        }
        file_ops::read_text(&p)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_notepad(dir_path: String, file_name: String, content: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let dir = resolve_notepad_dir(&dir_path)?;
        file_ops::validate_name(&file_name)?;
        let p = dir.join(&file_name);
        // Ensure .txt extension
        let final_path = if p.extension().is_none_or(|e| e != "txt") {
            dir.join(format!("{file_name}.txt"))
        } else {
            p
        };
        file_ops::atomic_write(&final_path, content.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn delete_notepad_file(dir_path: String, file_name: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let dir = resolve_notepad_dir(&dir_path)?;
        file_ops::validate_name(&file_name)?;
        let p = dir.join(&file_name);
        std::fs::remove_file(&p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn export_notepad(content: String, path: String) -> Result<(), String> {
    async_runtime::spawn_blocking(move || {
        let expanded = resolve_tilde(&path);
        if let Some(parent) = std::path::Path::new(&expanded).parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir: {}", e))?;
        }
        file_ops::atomic_write(std::path::Path::new(&expanded), content.as_bytes())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(all(test, target_os = "macos"))]
mod native_file_promise_tests {
    use super::*;

    unsafe extern "C" fn write_test_promise(
        _context: *mut c_void,
        destination: *const c_char,
        error: *mut c_char,
        capacity: usize,
    ) -> i32 {
        let result = (|| {
            let path = CStr::from_ptr(destination)
                .to_str()
                .map_err(|e| e.to_string())?;
            std::fs::write(path, b"native file promise payload").map_err(|e| e.to_string())
        })();
        if let Err(message) = result {
            if !error.is_null() && capacity > 0 {
                let bytes = message.as_bytes();
                let count = bytes.len().min(capacity - 1);
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), error as *mut u8, count);
                *error.add(count) = 0;
            }
            -1
        } else {
            0
        }
    }

    unsafe extern "C" fn release_test_context(context: *mut c_void) {
        if !context.is_null() {
            drop(Box::from_raw(context as *mut u8));
        }
    }

    #[test]
    fn native_sf_symbols_render_as_transparent_masks() {
        for name in [
            "arrow.up",
            "magnifyingglass",
            "arrow.clockwise",
            "folder",
            "list.bullet.indent",
            "list.bullet",
            "xmark",
            "plus",
            "star.fill",
            "star",
            "pencil",
            "doc.fill",
            "folder.fill",
        ] {
            let symbol = CString::new(name).unwrap();
            let mut png = vec![0u8; 64 * 1024];
            let mut required_size = 0usize;
            let result = unsafe {
                weterm_render_sf_symbol_png(
                    symbol.as_ptr(),
                    16,
                    png.as_mut_ptr(),
                    png.len(),
                    &mut required_size,
                )
            };
            assert_eq!(result, 0, "SF Symbol {name} did not render");
            png.truncate(required_size);
            assert!(png.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]));
            assert!(required_size > 100, "SF Symbol {name} produced an empty PNG");
        }
    }

    #[test]
    fn base64_encoding_matches_known_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn appkit_file_promise_writes_to_the_supplied_non_desktop_folder() {
        let root = std::env::temp_dir().join(file_ops::unique_suffix());
        let destination = root.join("Chosen Documents");
        std::fs::create_dir_all(&destination).unwrap();
        let filename = CString::new("remote report.txt").unwrap();
        let delivered_url = destination.join("renamed report.txt");
        let destination_c = CString::new(delivered_url.to_str().unwrap()).unwrap();
        let context = Box::into_raw(Box::new(0u8)) as *mut c_void;
        let item = NativePromiseItem {
            name: filename.as_ptr(),
            is_directory: 0,
            context,
            write: Some(write_test_promise),
            release: Some(release_test_context),
        };
        let mut error = vec![0i8; 2048];
        let delivered = unsafe {
            weterm_test_write_file_promise(
                destination_c.as_ptr(),
                &item,
                error.as_mut_ptr(),
                error.len(),
            )
        };
        assert_eq!(delivered, 1, "{}", unsafe {
            CStr::from_ptr(error.as_ptr()).to_string_lossy()
        });
        assert_eq!(
            std::fs::read(&delivered_url).unwrap(),
            b"native file promise payload"
        );
        assert!(!destination.join("remote report.txt").exists());
        assert!(!root.join("Desktop/remote report.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.manage(Arc::new(desktop_link::host::Host::default())).setup(|app| {
        let host = app.state::<Arc<desktop_link::host::Host>>().inner().clone();
        async_runtime::spawn(async move { host.restore().await; });
        Ok(())
    });
    #[cfg(target_os = "ios")]
    let builder = builder.setup(|app| {
        let handle = app.handle().clone();
        let phone = desktop_link::phone::Phone::default().with_close_handler(move |id| {
            let _ = handle.emit("desktop-link-closed", id);
        });
        app.manage(Arc::new(phone));
        Ok(())
    });

    // Menus and the desktop window-close guard only exist on desktop targets.
    #[cfg(desktop)]
    let builder = builder
        .menu(|app| {
            use tauri::menu::Menu;
            #[cfg(target_os = "macos")]
            use tauri::menu::{AboutMetadata, MenuItem, PredefinedMenuItem, Submenu};
            let menu = Menu::default(app)?;
            // AppKit's predefined Quit invokes terminate: directly, bypassing Tauri's
            // cancellable ExitRequested event. Route this accelerator through close().
            #[cfg(target_os = "macos")]
            {
                menu.remove_at(0)?;
                let app_menu = Submenu::with_items(
                    app,
                    "Weterm",
                    true,
                    &[
                        &PredefinedMenuItem::about(
                            app,
                            None,
                            Some(AboutMetadata {
                                name: Some("Weterm".into()),
                                version: Some(app.package_info().version.to_string()),
                                ..Default::default()
                            }),
                        )?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide(app, None)?,
                        &PredefinedMenuItem::hide_others(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &MenuItem::with_id(
                            app,
                            "quit-guarded",
                            "Quit Weterm",
                            true,
                            Some("CmdOrCtrl+Q"),
                        )?,
                    ],
                )?;
                menu.insert(&app_menu, 0)?;
            }
            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id().as_ref() == "quit-guarded" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.close();
                }
            }
        });

    builder
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(AppState {
            connections: Mutex::new(SshManager::new()),
            host_key_trust: HostKeyTrustManager::default(),
            transfers: Arc::new(Mutex::new(TransferManager::new())),
            quick: Arc::new(Mutex::new(TransferManager::new())),
            cancel_tokens: Mutex::new(HashMap::new()),
            transfer_sessions: Arc::new(Mutex::new(HashMap::new())),
            active_transfers: Arc::new(Mutex::new(0)),
            local_cpu_ticks: Mutex::new(None),
            remote_cpu_ticks: Mutex::new(HashMap::new()),
            remote_network_prev: Mutex::new(HashMap::new()),
        }))
        .invoke_handler(tauri::generate_handler![
            #[cfg(target_os = "macos")]
            desktop_link::host::desktop_link_status,
            #[cfg(target_os = "macos")]
            desktop_link::host::desktop_link_invite,
            #[cfg(target_os = "macos")]
            desktop_link::host::desktop_link_control,
            #[cfg(target_os = "ios")]
            ios_folder_picker::scan_desktop_code,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_preview,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_pair,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_restrict,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_path,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_status,
            #[cfg(target_os = "ios")]
            desktop_link::phone::phone_link_forget,
            ssh_probe_host_key,
            ssh_confirm_host_key,
            sf_symbol_png,
            start_native_file_promise_drag,
            #[cfg(target_os = "windows")]
            start_windows_drag_out,
            ssh_connect,
            ssh_disconnect,
            ssh_execute,
            ssh_terminal_write,
            ssh_terminal_read,
            ssh_terminal_resize,
            sftp_list_files,
            sftp_download,
            sftp_upload,
            sftp_download_dir,
            sftp_upload_dir,
            sftp_read_file,
            sftp_write_file,
            sftp_delete,
            sftp_create_dir,
            sftp_rename,
            local_list_files,
            get_home_dir,
            get_default_local_dir,
            local_delete,
            local_import_file,
            pick_upload_folder,
            discard_upload_staging,
            local_create_dir,
            local_rename,
            local_read_file,
            import_key_file,
            save_connections,
            load_connections,
            cancel_transfer,
            get_system_info,
            keychain_save,
            keychain_get,
            keychain_delete,
            clear_known_hosts,
            load_settings,
            save_settings,
            load_activity_history,
            save_activity_history,
            get_remote_system_info,
            start_monitor,
            stop_monitor,
            get_remote_monitor_data,
            save_recording,
            list_recordings,
            load_recording,
            delete_recording,
            load_custom_commands,
            save_custom_commands,
            list_notepad_files,
            load_notepad,
            save_notepad,
            delete_notepad_file,
            reveal_in_file_manager,
            export_notepad,
        ])
        .build(tauri::generate_context!())
        .expect("error building Weterm")
        .run(|app, event| {
            // Only after the quit guard accepted the close. Avoid waiting for
            // a long QUIC drain on an unreachable phone during application exit.
            #[cfg(target_os = "macos")]
            if matches!(&event, tauri::RunEvent::Exit) {
                let host = app.state::<Arc<desktop_link::host::Host>>().inner().clone();
                let (done, closed) = std::sync::mpsc::channel();
                async_runtime::spawn(async move {
                    host.shutdown().await;
                    let _ = done.send(());
                });
                let _ = closed.recv_timeout(Duration::from_millis(600));
            }
            // Route menu Quit / Cmd+Q through the same unsaved-work guard as window close.
            #[cfg(desktop)]
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if let Some(window) = app.get_webview_window("main") {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
            #[cfg(mobile)]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn keychain_helpers_keep_password_whitespace_and_strip_line_ending() {
        assert_eq!(decode_keychain_password(b"secret\n".to_vec()).unwrap(), "secret");
        assert_eq!(decode_keychain_password(b"secret\r\n".to_vec()).unwrap(), "secret");
        assert_eq!(decode_keychain_password(b"  pass phrase  \n".to_vec()).unwrap(), "  pass phrase  ");
        assert_eq!(decode_keychain_password(b"no-newline".to_vec()).unwrap(), "no-newline");
        assert_eq!(keychain_account("root", "example.com", 2222), "root@[example.com]:2222");
        assert_eq!(legacy_keychain_account("root", "example.com"), "root@example.com");
    }

    #[test]
    fn default_and_explicit_profile_folders_are_distinct() {
        for name in ["notepad", "activity"] {
            assert_eq!(
                storage_folder(&format!("~/.weterm/{name}"), name).unwrap(),
                data_dir().unwrap().join(name)
            );
            let custom = std::env::temp_dir().join("custom").join(name);
            assert_eq!(storage_folder(&custom.to_string_lossy(), name).unwrap(), custom);
        }
    }

    #[test]
    fn file_column_widths_default_clamp_and_roundtrip() {
        // Missing widths fall back to defaults; sanitize always emits concrete values.
        let mut settings = AppSettings::default();
        assert!(settings.file_column_widths.is_none());
        settings = sanitize_settings(settings);
        let widths = settings.file_column_widths.expect("sanitized settings carry widths");
        assert_eq!(widths, FileColumnWidths { perms: 68, owner: 48, modified: 60, size: 36 });

        // Out-of-range drag values are clamped instead of corrupting the layout.
        let extreme = FileColumnWidths { perms: 0, owner: 9999, modified: 1, size: 500 };
        let sanitized = sanitize_settings(AppSettings { file_column_widths: Some(extreme), ..AppSettings::default() });
        assert_eq!(
            sanitized.file_column_widths,
            Some(FileColumnWidths { perms: 24, owner: 200, modified: 24, size: 200 })
        );

        // Persisted values survive a JSON round-trip with camelCase keys.
        let json = serde_json::to_string(&AppSettings { file_column_widths: Some(FileColumnWidths { perms: 80, owner: 56, modified: 90, size: 40 }), ..AppSettings::default() }).unwrap();
        assert!(json.contains("\"fileColumnWidths\":{\"perms\":80,\"owner\":56,\"modified\":90,\"size\":40}"));
        let parsed: AppSettings = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.file_column_widths, Some(FileColumnWidths { perms: 80, owner: 56, modified: 90, size: 40 }));
    }

    #[test]
    fn system_font_is_default_and_previous_bundled_default_migrates() {
        let defaults = AppSettings::default();
        assert_eq!(defaults.ui_font_family, "system-ui");
        assert_eq!(defaults.font_family, "system-ui");

        let mut previous_default = defaults.clone();
        previous_default.ui_font_family = "MiSans".into();
        previous_default.font_family = "MiSans".into();
        let migrated = sanitize_settings(previous_default);
        assert_eq!(migrated.ui_font_family, "system-ui");
        assert_eq!(migrated.font_family, "system-ui");

        let mut explicit_choice = defaults;
        explicit_choice.ui_font_family = "Inter".into();
        explicit_choice.font_family = "Inter".into();
        let sanitized = sanitize_settings(explicit_choice);
        assert_eq!(sanitized.ui_font_family, "Inter");
        assert_eq!(sanitized.font_family, "Inter");
    }
}
