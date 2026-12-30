use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

pub fn unique_suffix() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!(
        "{}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )
}

pub fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.chars().any(char::is_control)
    {
        return Err("Invalid file name".into());
    }
    Ok(())
}

pub fn relative_path<'a>(root: &Path, path: &'a Path) -> Result<&'a Path, String> {
    let rel = path
        .strip_prefix(root)
        .map_err(|_| "File is outside the transfer directory")?;
    if rel
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err("Invalid relative transfer path".into());
    }
    Ok(rel)
}

/// Copy in bounded chunks, checking cancellation even for a single large file.
pub fn copy_cancelled<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64),
) -> Result<u64, String> {
    let mut buf = [0u8; 262144];
    let mut written = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Cancelled".into());
        }
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        writer.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        written += n as u64;
        progress(written);
    }
    writer.flush().map_err(|e| e.to_string())?;
    Ok(written)
}

/// A failed or cancelled replacement must leave the destination untouched.
pub struct LocalReplacement {
    pub file: std::fs::File,
    staging: PathBuf,
    destination: PathBuf,
}
impl LocalReplacement {
    pub fn new(destination: &Path) -> Result<Self, String> {
        let parent = destination.parent().ok_or("No parent directory")?;
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let staging = parent.join(format!(".weterm-{}.part", unique_suffix()));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&staging)
            .map_err(|e| e.to_string())?;
        let replacement = Self {
            file,
            staging,
            destination: destination.into(),
        };
        if let Ok(meta) = std::fs::symlink_metadata(destination) {
            if !meta.is_file() { return Err("Only regular files can be replaced".into()); }
            replacement
                .file
                .set_permissions(meta.permissions())
                .map_err(|e| e.to_string())?;
        }
        Ok(replacement)
    }
    pub fn commit(self) -> Result<(), String> {
        self.file.sync_all().map_err(|e| e.to_string())?;
        std::fs::rename(&self.staging, &self.destination).map_err(|e| e.to_string())?;
        self.sync_parent();
        Ok(())
    }

    /// Commit only when the destination does not exist. This is used for
    /// downloads so a late collision cannot silently replace a user's file.
    pub fn commit_new(self) -> Result<(), String> {
        self.file.sync_all().map_err(|e| e.to_string())?;
        rename_noreplace(&self.staging, &self.destination)?;
        self.sync_parent();
        Ok(())
    }

    fn sync_parent(&self) {
        // Persist the directory entry as well; not every filesystem supports
        // directory fsync, so treat failure as best-effort.
        if let Some(parent) = self.destination.parent() {
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
    }
}

pub fn ensure_destination_absent(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Err(format!("Destination already exists: {}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Inspect destination {}: {error}", path.display())),
    }
}

/// Atomically rename without replacing a pre-existing path.
#[cfg(any(target_os = "macos", target_os = "ios"))]
pub fn rename_noreplace(source: &Path, destination: &Path) -> Result<(), String> {
    use std::os::unix::ffi::OsStrExt;
    use std::ffi::CString;
    let source = CString::new(source.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let destination = CString::new(destination.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let result = unsafe {
        libc::renameatx_np(
            libc::AT_FDCWD,
            source.as_ptr(),
            libc::AT_FDCWD,
            destination.as_ptr(),
            libc::RENAME_EXCL,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().to_string())
    }
}

#[cfg(target_os = "windows")]
pub fn rename_noreplace(source: &Path, destination: &Path) -> Result<(), String> {
    super::windows_support::rename_noreplace(source, destination)
}

#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "windows")))]
pub fn rename_noreplace(source: &Path, destination: &Path) -> Result<(), String> {
    ensure_destination_absent(destination)?;
    std::fs::rename(source, destination).map_err(|e| e.to_string())
}

pub fn remove_local_item(path: &Path) {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            let _ = std::fs::remove_dir_all(path);
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}
impl Drop for LocalReplacement {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.staging);
    }
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut replacement = LocalReplacement::new(path)?;
    replacement
        .file
        .write_all(bytes)
        .map_err(|e| e.to_string())?;
    replacement.commit()
}

/// Bound editor/import reads so an accidental large file cannot exhaust application memory.
pub fn read_text(path: &Path) -> Result<String, String> {
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(8 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > 8 * 1024 * 1024 {
        return Err("File exceeds the 8 MiB text editor limit".into());
    }
    if bytes.contains(&0) {
        return Err("Binary files cannot be opened in the text editor".into());
    }
    String::from_utf8(bytes).map_err(|_| "File is not valid UTF-8 text".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_path_traversal() {
        for name in ["..", ".", "../notes", "/etc/passwd", "a\nfile", ""] {
            assert!(validate_name(name).is_err());
        }
        assert!(validate_name("中文 notes.txt").is_ok());
        assert!(relative_path(Path::new("/tmp/src"), Path::new("/tmp/src2/file")).is_err());
        assert!(relative_path(Path::new("/tmp/src"), Path::new("/tmp/src/../file")).is_err());
    }
    #[test]
    fn failed_replacement_keeps_original() {
        let dir = std::env::temp_dir().join(unique_suffix());
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("note");
        std::fs::write(&path, "original").unwrap();
        {
            let mut temp = LocalReplacement::new(&path).unwrap();
            temp.file.write_all(b"partial").unwrap();
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "original");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        atomic_write(&path, b"complete").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "complete");
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn no_replace_commit_preserves_a_late_destination_collision() {
        let dir = std::env::temp_dir().join(unique_suffix());
        std::fs::create_dir_all(&dir).unwrap();
        let destination = dir.join("drop.txt");
        std::fs::write(&destination, b"existing").unwrap();
        let mut replacement = LocalReplacement::new(&destination).unwrap();
        replacement.file.write_all(b"incoming").unwrap();
        assert!(replacement.commit_new().is_err());
        assert_eq!(std::fs::read(&destination).unwrap(), b"existing");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        let fresh = dir.join("new.txt");
        let mut replacement = LocalReplacement::new(&fresh).unwrap();
        replacement.file.write_all(b"new").unwrap();
        replacement.commit_new().unwrap();
        assert_eq!(std::fs::read(&fresh).unwrap(), b"new");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn cancels_within_large_file() {
        let token = AtomicBool::new(false);
        let bytes = vec![42u8; 1024 * 1024];
        let mut output = Vec::new();
        let result = copy_cancelled(&mut &bytes[..], &mut output, &token, |_| {
            token.store(true, Ordering::Relaxed)
        });
        assert_eq!(result.unwrap_err(), "Cancelled");
        assert_eq!(output.len(), 262144);
    }
    #[test]
    fn text_import_is_bounded_and_rejects_binary() {
        let path = std::env::temp_dir().join(unique_suffix());
        std::fs::write(&path, b"a\0b").unwrap();
        assert!(read_text(&path).unwrap_err().contains("Binary"));
        std::fs::write(&path, vec![b'a'; 8 * 1024 * 1024 + 1]).unwrap();
        assert!(read_text(&path).unwrap_err().contains("8 MiB"));
        std::fs::write(&path, "中文🚀").unwrap();
        assert_eq!(read_text(&path).unwrap(), "中文🚀");
        std::fs::remove_file(path).unwrap();
    }
}
