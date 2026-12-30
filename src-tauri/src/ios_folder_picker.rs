//! Native iOS folder picker for uploading a directory from the Files app.

use std::ffi::{c_char, c_void, CStr};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};

type PickCallback = unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char);

extern "C" {
    fn weterm_pick_upload_folder(context: *mut c_void, callback: PickCallback);
    fn weterm_scan_desktop_code(context: *mut c_void, callback: PickCallback);
}

struct PickContext {
    sender: mpsc::Sender<Result<Option<String>, String>>,
}

unsafe extern "C" fn pick_finished(
    context: *mut c_void,
    path: *const c_char,
    error: *const c_char,
) {
    if context.is_null() {
        return;
    }
    let context = Box::from_raw(context as *mut PickContext);
    let result = if !error.is_null() {
        Err(CStr::from_ptr(error).to_string_lossy().into_owned())
    } else if path.is_null() {
        Ok(None)
    } else {
        Ok(Some(CStr::from_ptr(path).to_string_lossy().into_owned()))
    };
    let _ = context.sender.send(result);
}

fn staged_uploads() -> &'static Mutex<Vec<PathBuf>> {
    static STAGED_UPLOADS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    STAGED_UPLOADS.get_or_init(|| Mutex::new(Vec::new()))
}

fn remember_staged_upload(path: &str) {
    if let Ok(mut paths) = staged_uploads().lock() {
        paths.push(PathBuf::from(path));
    }
}

async fn present_picker(
    present: unsafe extern "C" fn(*mut c_void, PickCallback),
) -> Result<Option<String>, String> {
    let (sender, receiver) = mpsc::channel();
    let context = Box::into_raw(Box::new(PickContext { sender })) as *mut c_void;
    unsafe {
        present(context, pick_finished);
    }
    tauri::async_runtime::spawn_blocking(move || {
        receiver
            .recv()
            .map_err(|_| "Picker closed unexpectedly".to_string())?
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn scan_desktop_code() -> Result<Option<String>, String> {
    present_picker(weterm_scan_desktop_code).await
}

pub async fn pick_folder() -> Result<Option<String>, String> {
    let result = present_picker(weterm_pick_upload_folder).await;
    if let Ok(Some(path)) = &result {
        remember_staged_upload(path);
    }
    result
}

/// Remove the copied Files-app folder once its background upload is finished.
/// This only touches paths returned by `pick_folder`; all other paths are left
/// untouched.
pub fn cleanup_if_staged(path: &str) {
    let candidate = Path::new(path);
    let tracked = staged_uploads()
        .lock()
        .ok()
        .and_then(|mut paths| paths.iter().position(|p| p == candidate).map(|index| paths.swap_remove(index)));
    if tracked.is_none() {
        return;
    }

    let _ = std::fs::remove_dir_all(candidate);
    if let Some(parent) = candidate.parent() {
        let root = std::env::temp_dir().join("weterm-ios-upload");
        let root = std::fs::canonicalize(&root).unwrap_or(root);
        let parent = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
        if parent != root && parent.starts_with(&root) {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

/// Removes a staged upload if a later step fails before the transfer thread
/// takes ownership of its cleanup.
pub struct StagedUploadGuard {
    path: String,
    armed: bool,
}

impl StagedUploadGuard {
    pub fn new(path: &str) -> Self {
        Self {
            path: path.to_string(),
            armed: true,
        }
    }

    pub fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for StagedUploadGuard {
    fn drop(&mut self) {
        if self.armed {
            cleanup_if_staged(&self.path);
        }
    }
}
