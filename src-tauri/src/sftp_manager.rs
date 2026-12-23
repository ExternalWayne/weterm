use serde::Serialize;
use ssh2::Sftp;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Serialize, Clone)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: i64,
    pub permissions: String,
    pub modified: String,
    pub owner: String,
    pub group: String,
}

pub fn fmt_perm(perm: u32) -> String {
    let perm = perm as i32;
    let mut s = String::with_capacity(10);
    let t = match perm & 0o170000 {
        0o140000 => 's',
        0o060000 => 'b',
        0o020000 => 'c',
        0o010000 => 'p',
        0o100000 => '-',
        0o040000 => 'd',
        0o120000 => 'l',
        _ => '-',
    };
    s.push(t);
    s.push(if perm & 0o400 != 0 { 'r' } else { '-' });
    s.push(if perm & 0o200 != 0 { 'w' } else { '-' });
    let user_exec = perm & 0o100 != 0;
    let setuid = perm & 0o4000 != 0;
    s.push(match (user_exec, setuid) {
        (true, true) => 's',
        (false, true) => 'S',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s.push(if perm & 0o040 != 0 { 'r' } else { '-' });
    s.push(if perm & 0o020 != 0 { 'w' } else { '-' });
    let group_exec = perm & 0o010 != 0;
    let setgid = perm & 0o2000 != 0;
    s.push(match (group_exec, setgid) {
        (true, true) => 's',
        (false, true) => 'S',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s.push(if perm & 0o004 != 0 { 'r' } else { '-' });
    s.push(if perm & 0o002 != 0 { 'w' } else { '-' });
    let other_exec = perm & 0o001 != 0;
    let sticky = perm & 0o1000 != 0;
    s.push(match (other_exec, sticky) {
        (true, true) => 't',
        (false, true) => 'T',
        (true, false) => 'x',
        (false, false) => '-',
    });
    s
}

pub fn fmt_time(secs: u64) -> String {
    let d = UNIX_EPOCH + std::time::Duration::from_secs(secs);
    let since: std::time::Duration = d.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs_total = since.as_secs();
    // Simple YYYY-MM-DD HH:MM format
    let days = secs_total / 86400;
    // Approximate: works for dates after 1970
    let mut y = 1970i64;
    let mut remaining = days as i64;
    loop {
        let year_days = if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
            366
        } else {
            365
        };
        if remaining < year_days {
            break;
        }
        remaining -= year_days;
        y += 1;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let month_days: [i64; 12] = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut m = 0usize;
    for (i, &md) in month_days.iter().enumerate() {
        if remaining < md {
            m = i + 1;
            break;
        }
        remaining -= md;
    }
    let day = remaining + 1;
    let hour = (secs_total / 3600) % 24;
    let min = (secs_total / 60) % 60;
    format!("{:04}-{:02}-{:02} {:02}:{:02} UTC", y, m, day, hour, min)
}

pub fn do_list_files(sftp: &Sftp, path: &str) -> Result<Vec<FileEntry>, String> {
    let entries = sftp
        .readdir(Path::new(path))
        .map_err(|e| format!("Failed to list directory {path}: {}. Check permissions and reconnect if the session has expired.", e))?;

    let mut files: Vec<FileEntry> = entries
        .into_iter()
        .map(|(entry_path, stat)| {
            let name = entry_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("")
                .to_string();
            // Some SFTP servers omit permission bits in directory listings.
            // Fall back to stat() so directory entries are not misclassified
            // as regular files.
            let target_stat = if stat.perm.is_none() {
                sftp.stat(&entry_path).ok()
            } else {
                None
            };
            let effective_stat = target_stat.as_ref().unwrap_or(&stat);
            let perm = effective_stat.perm.unwrap_or(0);
            let modified = stat.mtime.map(fmt_time).unwrap_or_else(|| "--".into());
            let owner = stat
                .uid
                .map(|u| u.to_string())
                .unwrap_or_else(|| "--".into());
            let group = stat
                .gid
                .map(|g| g.to_string())
                .unwrap_or_else(|| "--".into());

            // Linked directories remain navigable; retain lstat permissions so
            // recursive transfers/deletion can distinguish links from real folders.
            let is_dir = if stat.perm.is_none() {
                effective_stat.is_dir()
            } else if perm & 0o170000 == 0o120000 {
                sftp.stat(&entry_path)
                    .map(|target| target.is_dir())
                    .unwrap_or(false)
            } else {
                stat.is_dir()
            };
            FileEntry {
                name,
                path: entry_path.to_string_lossy().to_string(),
                is_dir,
                size: stat.size.unwrap_or(0) as i64,
                permissions: fmt_perm(perm),
                modified,
                owner,
                group,
            }
        })
        .collect();

    // Sort: dirs first, then files; hidden files (starting with .) after normal files; alphabetical within each group
    files.sort_by(|a, b| {
        let a_hidden = a.name.starts_with('.');
        let b_hidden = b.name.starts_with('.');
        if a.is_dir != b.is_dir {
            return b.is_dir.cmp(&a.is_dir);
        }
        if a_hidden != b_hidden {
            return a_hidden.cmp(&b_hidden);
        }
        a.name.to_lowercase().cmp(&b.name.to_lowercase())
    });

    Ok(files)
}

pub fn do_list_files_recursive(
    sftp: &Sftp,
    path: &str,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<Vec<FileEntry>, String> {
    let mut result = Vec::new();
    let entries = sftp
        .readdir(Path::new(path))
        .map_err(|e| format!("Failed to list directory {path}: {}. Check permissions and reconnect if the session has expired.", e))?;
    for (entry_path, stat) in entries {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let is_link = stat.perm.unwrap_or(0) & 0o170000 == 0o120000;
        if !is_link && !stat.is_dir() && !stat.is_file() {
            return Err(format!(
                "Unsupported file type in directory transfer: {}",
                entry_path.display()
            ));
        }
        let name = entry_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_string();
        if name == "." || name == ".." {
            continue;
        }
        let perm = stat.perm.unwrap_or(0);
        let modified = stat.mtime.map(fmt_time).unwrap_or_else(|| "--".into());
        let owner = stat
            .uid
            .map(|u| u.to_string())
            .unwrap_or_else(|| "--".into());
        let group = stat
            .gid
            .map(|g| g.to_string())
            .unwrap_or_else(|| "--".into());
        let fe = FileEntry {
            name,
            path: entry_path.to_string_lossy().to_string(),
            is_dir: stat.is_dir(),
            size: if is_link {
                0
            } else {
                stat.size.unwrap_or(0) as i64
            },
            permissions: fmt_perm(perm),
            modified,
            owner,
            group,
        };
        if fe.is_dir {
            let children = do_list_files_recursive(sftp, &fe.path, cancel)?;
            result.push(fe);
            result.extend(children);
        } else {
            result.push(fe);
        }
    }
    Ok(result)
}

pub fn do_delete(sftp: &Sftp, path: &str) -> Result<(), String> {
    let p = Path::new(path);
    let stat = sftp
        .lstat(p)
        .map_err(|e| format!("Failed to stat for delete: {}", e))?;
    let is_link = stat.perm.unwrap_or(0) & 0o170000 == 0o120000;
    if stat.is_dir() && !is_link {
        let cancel = std::sync::atomic::AtomicBool::new(false);
        do_delete_dir(sftp, path, &cancel, 0)?;
    } else {
        sftp.unlink(p)
            .map_err(|e| format!("Failed to delete file: {}", e))?;
    }
    Ok(())
}

const MAX_DELETE_DEPTH: usize = 64;

/// Recursively delete a directory and all its contents via SFTP.
fn do_delete_dir(
    sftp: &Sftp,
    path: &str,
    cancel: &std::sync::atomic::AtomicBool,
    depth: usize,
) -> Result<(), String> {
    if depth > MAX_DELETE_DEPTH {
        return Err(format!(
            "Directory nesting is too deep to delete safely: {path}"
        ));
    }
    if cancel.load(std::sync::atomic::Ordering::Relaxed) {
        return Err("Cancelled".into());
    }
    let entries = sftp
        .readdir(Path::new(path))
        .map_err(|e| format!("Failed to list dir for deletion: {}", e))?;
    for (entry_path, stat) in entries {
        if cancel.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let name = entry_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("");
        if name == "." || name == ".." {
            continue;
        }
        let full = entry_path.to_string_lossy().to_string();
        let is_link = stat.perm.unwrap_or(0) & 0o170000 == 0o120000;
        if stat.is_dir() && !is_link {
            do_delete_dir(sftp, &full, cancel, depth + 1)?;
        } else {
            sftp.unlink(&entry_path)
                .map_err(|e| format!("Failed to unlink '{}': {}", full, e))?;
        }
    }
    sftp.rmdir(Path::new(path))
        .map_err(|e| format!("Failed to remove directory '{}': {}", path, e))?;
    Ok(())
}

pub fn do_create_dir(sftp: &Sftp, path: &str) -> Result<(), String> {
    let p = Path::new(path);
    // Stat first — if it already exists at any level, skip that level
    if let Ok(stat) = sftp.lstat(p) {
        let is_link = stat.perm.unwrap_or(0) & 0o170000 == 0o120000;
        if stat.is_dir() || (is_link && sftp.stat(p).map(|t| t.is_dir()).unwrap_or(false)) {
            return Ok(());
        }
        return Err(format!("A file already exists: {path}"));
    }
    // Recursively create parent directories
    if let Some(parent) = p.parent() {
        let parent_str = parent.to_string_lossy().to_string();
        if !parent_str.is_empty()
            && parent_str != "/"
            && parent_str != "."
            && sftp.stat(parent).is_err()
        {
            do_create_dir(sftp, &parent_str)?;
        }
    }
    sftp.mkdir(p, 0o755)
        .map_err(|e| format!("Failed to create directory '{}': {}", path, e))
}

pub fn do_rename(sftp: &Sftp, old_path: &str, new_path: &str) -> Result<(), String> {
    if old_path == new_path {
        return Ok(());
    }
    if sftp.lstat(Path::new(new_path)).is_ok() {
        return Err("An item with that name already exists".into());
    }
    sftp.rename(
        Path::new(old_path),
        Path::new(new_path),
        Some(ssh2::RenameFlags::empty()),
    )
    .map_err(|e| format!("Failed to rename: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_permissions() {
        assert_eq!(fmt_perm(0o40755), "drwxr-xr-x");
        assert_eq!(fmt_perm(0o100644), "-rw-r--r--");
        assert_eq!(fmt_perm(0o100755), "-rwxr-xr-x");
        assert_eq!(fmt_perm(0o120777), "lrwxrwxrwx");
        assert_eq!(fmt_perm(0o104755), "-rwsr-xr-x");
        assert_eq!(fmt_perm(0o104655), "-rwSr-xr-x");
        assert_eq!(fmt_perm(0o102755), "-rwxr-sr-x");
        assert_eq!(fmt_perm(0o102645), "-rw-r-Sr-x");
        assert_eq!(fmt_perm(0o41777), "drwxrwxrwt");
        assert_eq!(fmt_perm(0o41644), "drw-r--r-T");
        assert_eq!(fmt_perm(0o060644), "brw-r--r--");
        assert_eq!(fmt_perm(0o020644), "crw-r--r--");
        assert_eq!(fmt_perm(0o010644), "prw-r--r--");
        assert_eq!(fmt_perm(0o140644), "srw-r--r--");
    }

    #[test]
    fn formats_mtime() {
        // 2025-07-30 12:00:00 UTC
        assert_eq!(fmt_time(1_753_876_800), "2025-07-30 12:00 UTC");
    }
}
