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
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging)
            .map_err(|e| e.to_string())?;
        let replacement = Self {
            file,
            staging,
            destination: destination.into(),
        };
        if let Ok(meta) = std::fs::metadata(destination) {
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
        // Persist the directory entry as well; not every filesystem supports
        // directory fsync, so treat failure as best-effort.
        if let Some(parent) = self.destination.parent() {
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok(())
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
