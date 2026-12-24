//! Windows OLE drag-out: lets the user drag remote files out of Weterm and
//! drop them into Explorer or any shell drop target.
//!
//! The remote files are downloaded to a temp staging directory first (the
//! caller does this before starting the drag), then exposed to the shell as a
//! real `CF_HDROP` data object via `DoDragDrop`. This mirrors the macOS
//! file-promise flow with a simpler model: the payload exists before the drop,
//! which every Windows drop target understands.

use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use windows::core::{implement, BOOL};
use windows::Win32::Foundation::{
    DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, DV_E_FORMATETC, E_NOTIMPL,
    E_OUTOFMEMORY, GlobalFree, HGLOBAL, HWND, OLE_E_ADVISENOTSUPPORTED, POINT, S_OK,
};
use windows::Win32::System::Com::{
    IDataObject, IDataObject_Impl, IEnumFORMATETC, DATADIR_GET, DVASPECT_CONTENT, FORMATETC,
    STGMEDIUM, TYMED_HGLOBAL,
};
use windows::Win32::System::Com::Urlmon::CreateFormatEnumerator;
use windows::Win32::System::Memory::{
    GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT,
};
use windows::Win32::System::Ole::{
    DoDragDrop, IDropSource, IDropSource_Impl, CF_HDROP, DROPEFFECT, DROPEFFECT_COPY,
    DROPEFFECT_MOVE, DROPEFFECT_NONE, DROPEFFECT_SCROLL,
};
use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
use windows::Win32::UI::Shell::DROPFILES;

/// Rendering feedback is left to the shell defaults.
#[implement(IDropSource)]
struct WetermDropSource;

impl IDropSource_Impl for WetermDropSource_Impl {
    fn QueryContinueDrag(
        &self,
        escape_pressed: BOOL,
        key_state: MODIFIERKEYS_FLAGS,
    ) -> windows::core::HRESULT {
        if escape_pressed.as_bool() {
            return DRAGDROP_S_CANCEL;
        }
        // Left button released finishes the drop; any other state continues.
        if (key_state & MK_LBUTTON).0 == 0 {
            return DRAGDROP_S_DROP;
        }
        S_OK
    }

    fn GiveFeedback(&self, _effect: DROPEFFECT) -> windows::core::HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

/// Minimal read-only `IDataObject` exposing exactly one `CF_HDROP` handle.
#[implement(IDataObject)]
struct HdropDataObject {
    hdrop: HGLOBAL,
    formatetc: FORMATETC,
}

impl HdropDataObject {
    fn matches(&self, format: *const FORMATETC) -> bool {
        let Some(format) = (unsafe { format.as_ref() }) else {
            return false;
        };
        format.cfFormat == CF_HDROP.0
            && (format.dwAspect & DVASPECT_CONTENT.0 as u32) != 0
            && (format.tymed & TYMED_HGLOBAL.0 as u32) != 0
    }
}

impl IDataObject_Impl for HdropDataObject_Impl {
    fn GetData(&self, format: *const FORMATETC) -> windows::core::Result<STGMEDIUM> {
        if !self.matches(format) {
            return Err(windows::core::Error::from(DV_E_FORMATETC));
        }
        // Transfer ownership of a *copy* of the handle to the caller: the
        // shell frees its medium, we keep ours until the drag loop ends.
        let size = unsafe { GlobalSize(self.hdrop) };
        let copy = unsafe { GlobalAlloc(GMEM_MOVEABLE, size) }.map_err(|_| {
            windows::core::Error::from(E_OUTOFMEMORY)
        })?;
        let src = unsafe { GlobalLock(self.hdrop) } as *const u8;
        let dst = unsafe { GlobalLock(copy) } as *mut u8;
        if src.is_null() || dst.is_null() {
            unsafe {
                let _ = GlobalUnlock(self.hdrop);
                let _ = GlobalUnlock(copy);
                let _ = GlobalFree(Some(copy));
            }
            return Err(windows::core::Error::from(E_OUTOFMEMORY));
        }
        unsafe {
            std::ptr::copy_nonoverlapping(src, dst, size);
            let _ = GlobalUnlock(self.hdrop);
            let _ = GlobalUnlock(copy);
        }
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: windows::Win32::System::Com::STGMEDIUM_0 { hGlobal: copy },
            pUnkForRelease: std::mem::ManuallyDrop::new(None),
        })
    }

    fn GetDataHere(
        &self,
        _format: *const FORMATETC,
        _medium: *mut STGMEDIUM,
    ) -> windows::core::Result<()> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn QueryGetData(&self, format: *const FORMATETC) -> windows::core::HRESULT {
        if self.matches(format) {
            S_OK
        } else {
            DV_E_FORMATETC
        }
    }

    fn GetCanonicalFormatEtc(
        &self,
        format_in: *const FORMATETC,
        format_out: *mut FORMATETC,
    ) -> windows::core::HRESULT {
        unsafe {
            if let Some(out) = format_out.as_mut() {
                if let Some(input) = format_in.as_ref() {
                    *out = *input;
                    out.ptd = std::ptr::null_mut();
                }
            }
        }
        // E_NOTIMPL tells the caller format_out was not simplified; the
        // shell treats that as "same format".
        E_NOTIMPL
    }

    fn SetData(
        &self,
        _format: *const FORMATETC,
        _medium: *const STGMEDIUM,
        _release: BOOL,
    ) -> windows::core::Result<()> {
        Err(windows::core::Error::from(E_NOTIMPL))
    }

    fn EnumFormatEtc(&self, direction: u32) -> windows::core::Result<IEnumFORMATETC> {
        if direction != DATADIR_GET.0 as u32 {
            return Err(windows::core::Error::from(E_NOTIMPL));
        }
        // Single-entry enumerator backed by urlmon's stock implementation.
        unsafe { CreateFormatEnumerator(&[self.formatetc]) }
    }

    fn DAdvise(
        &self,
        _format: *const FORMATETC,
        _advf: u32,
        _advise: windows::core::Ref<'_, windows::Win32::System::Com::IAdviseSink>,
    ) -> windows::core::Result<u32> {
        Err(windows::core::Error::from(OLE_E_ADVISENOTSUPPORTED))
    }

    fn DUnadvise(&self, _connection: u32) -> windows::core::Result<()> {
        Err(windows::core::Error::from(OLE_E_ADVISENOTSUPPORTED))
    }

    fn EnumDAdvise(&self) -> windows::core::Result<windows::Win32::System::Com::IEnumSTATDATA> {
        Err(windows::core::Error::from(OLE_E_ADVISENOTSUPPORTED))
    }
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// Build a `CF_HDROP` HGLOBAL listing `paths` (double-NUL terminated UTF-16).
unsafe fn build_hdrop(paths: &[PathBuf]) -> Result<HGLOBAL, String> {
    if paths.is_empty() {
        return Err("No files were provided for the drag".into());
    }
    // DROPFILES header followed by a wide-string file list.
    let mut files: Vec<u16> = Vec::new();
    for path in paths {
        files.extend(wide_path(path));
    }
    let bytes_needed = std::mem::size_of::<DROPFILES>()
        + files.len() * std::mem::size_of::<u16>()
        + std::mem::size_of::<u16>(); // extra terminator
    let handle = unsafe { GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes_needed) }
        .map_err(|e| format!("Out of memory preparing the drag payload: {e}"))?;
    let locked = unsafe { GlobalLock(handle) } as *mut DROPFILES;
    if locked.is_null() {
        unsafe {
            let _ = GlobalUnlock(handle);
            let _ = GlobalFree(Some(handle));
        }
        return Err("Could not prepare the drag payload".into());
    }
    unsafe {
        std::ptr::write(
            locked,
            DROPFILES {
                pFiles: std::mem::size_of::<DROPFILES>() as u32,
                pt: POINT::default(),
                fNC: BOOL(0),
                fWide: BOOL(1),
            },
        );
        let list = (locked as *mut u8).add(std::mem::size_of::<DROPFILES>()) as *mut u16;
        std::ptr::copy_nonoverlapping(files.as_ptr(), list, files.len());
        *list.add(files.len()) = 0; // double terminator
        let _ = GlobalUnlock(handle);
    }
    Ok(handle)
}

/// Run a blocking modal drag loop exposing `paths` as a shell file drop.
/// Must be called on the main/UI thread. Returns when the user releases,
/// cancels, or the drop target rejects the payload.
pub fn run_file_drag(paths: &[PathBuf]) -> Result<(), String> {    let validated: Vec<PathBuf> = paths
        .iter()
        .filter(|p| {
            Path::new(p)
                .try_exists()
                .map_err(|e| format!("Cannot access staged file {}: {e}", p.display()))
                .unwrap_or(false)
        })
        .cloned()
        .collect();
    if validated.is_empty() {
        return Err("No staged files exist for the drag".into());
    }

    let handle = unsafe { build_hdrop(&validated) }?;
    let formatetc = FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: std::ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0 as u32,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    };
    let data_object: IDataObject = HdropDataObject {
        hdrop: handle,
        formatetc,
    }
    .into();
    let drop_source: IDropSource = WetermDropSource.into();

    let mut effect = DROPEFFECT_NONE;
    let result = unsafe {
        DoDragDrop(
            &data_object,
            &drop_source,
            DROPEFFECT_COPY | DROPEFFECT_MOVE | DROPEFFECT_SCROLL,
            &mut effect,
        )
    };
    // Keep the handle alive until the drag loop has finished; the shell
    // copies the handle out of our medium, so we own this allocation.
    unsafe {
        let _ = GlobalFree(Some(handle));
    }

    if result.is_err() {
        let code = result;
        if code == DRAGDROP_S_CANCEL || code == DRAGDROP_S_DROP {
            return Ok(()); // user-driven outcomes, not errors
        }
        return Err(format!("Drag operation failed (HRESULT {code:?})"));
    }
    let _ = HWND::default; // silence unused-import churn if cfgs shift
    Ok(())
}
