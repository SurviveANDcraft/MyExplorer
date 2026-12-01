//! Image editor support. The UI decodes, edits and encodes pictures itself (WebView2's decoders and
//! GPU canvas); this module only writes the encoded bytes to disk and shows the native file picker.
//!
//! - "Save a copy" writes `name (edited).ext` next to the original (never overwrites anything).
//! - "Replace original" writes a temp file, sends the original to the Recycle Bin, then moves the
//!   new file into place. A private backup of the original makes the replace undoable from the app
//!   for a day (`image_undo_replace`, or Ctrl+Z via the app's undo stack); the Recycle Bin copy stays as the long-term safety net.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use serde::Serialize;
use windows::Win32::System::Com::{CoCreateInstance, IBindCtx, CLSCTX_INPROC_SERVER};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM,
    SIGDN_FILESYSPATH,
};
use windows_core::{w, PCWSTR};

use crate::error::{AppError, AppResult};
use crate::util::{data_dir, ext_of, file_name, join, long_path, main_hwnd, norm_path, now_ms, parent_of, take_pwstr, wide};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImageSaved {
    pub path: String,
    /// Replace only: token for `image_undo_replace`.
    pub undo: Option<u64>,
}

struct Replaced {
    original: String,
    edited: String,
    backup: PathBuf,
}

static REPLACED: LazyLock<Mutex<HashMap<u64, Replaced>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const BACKUP_TTL: Duration = Duration::from_secs(24 * 3600);
const FORMATS: [&str; 3] = ["png", "jpg", "webp"];

fn backup_dir() -> PathBuf {
    data_dir().join("edit-undo")
}

/// Drop backups older than a day (they are only for "Undo" right after a replace).
fn prune_backups() {
    let Ok(rd) = std::fs::read_dir(backup_dir()) else { return };
    let now = SystemTime::now();
    for e in rd.flatten() {
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > BACKUP_TTL);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

fn stem_of(name: &str) -> &str {
    match name.rfind('.') {
        Some(i) if i > 0 => &name[..i],
        _ => name,
    }
}

fn exists(p: &str) -> bool {
    crate::fs::attributes(p).is_some()
}

/// Same format: "jpeg" and "jpg" are one.
fn same_format(a: &str, b: &str) -> bool {
    let n = |e: &str| match e {
        "jpeg" | "jfif" | "jpe" => "jpg".to_string(),
        x => x.to_string(),
    };
    n(a) == n(b)
}

/// Write `bytes` to a new file at `path` (fails if it exists).
fn write_new(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(long_path(path))?;
    let r = f.write_all(bytes).and_then(|_| f.sync_all());
    if r.is_err() {
        drop(f);
        let _ = std::fs::remove_file(long_path(path));
    }
    r
}

/// `stem (edited).ext`, `stem (edited 2).ext`, …: written atomically with create_new, so nothing is ever overwritten.
fn save_copy(orig: &str, ext: &str, bytes: &[u8]) -> AppResult<String> {
    let dir = parent_of(orig).ok_or_else(|| AppError::unsupported("No folder to save into"))?;
    let stem = stem_of(file_name(orig));
    for n in 1..10_000 {
        let name = if n == 1 { format!("{stem} (edited).{ext}") } else { format!("{stem} (edited {n}).{ext}") };
        let path = join(dir, &name);
        if exists(&path) {
            continue;
        }
        match write_new(&path, bytes) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::from(e).ctx(&path)),
        }
    }
    Err(AppError::exists("Could not find a free name"))
}

async fn replace(orig: &str, ext: &str, bytes: &[u8]) -> AppResult<ImageSaved> {
    let dir = parent_of(orig).ok_or_else(|| AppError::unsupported("No folder to save into"))?.to_string();
    let name = file_name(orig).to_string();
    if !exists(orig) {
        return Err(AppError::not_found(format!("The original is gone: {orig}")));
    }
    // A new format gets its own extension; the original still goes to the Recycle Bin.
    let target = if same_format(&ext_of(&name), ext) {
        orig.to_string()
    } else {
        crate::shellops::unique_path(&dir, &format!("{}.{ext}", stem_of(&name)), false)
    };
    let token = now_ms() as u64;
    let tmp = join(&dir, &format!(".{name}.{token}.mxedit"));
    write_new(&tmp, bytes).map_err(|e| AppError::from(e).ctx(&dir))?;
    let cleanup_tmp = || {
        let _ = std::fs::remove_file(long_path(&tmp));
    };
    // Private backup for "Undo"; the Recycle Bin keeps the long-term copy.
    prune_backups();
    let _ = std::fs::create_dir_all(backup_dir());
    let backup = backup_dir().join(format!("{token}-{name}"));
    if let Err(e) = std::fs::copy(long_path(orig), &backup) {
        cleanup_tmp();
        return Err(AppError::from(e).ctx(orig));
    }
    if let Err(e) = crate::shellops::delete(vec![orig.to_string()], false).await {
        cleanup_tmp();
        let _ = std::fs::remove_file(&backup);
        return Err(e);
    }
    if exists(orig) {
        // Recycling was declined (e.g. the permanent-delete warning was cancelled).
        cleanup_tmp();
        let _ = std::fs::remove_file(&backup);
        return Err(AppError::cancelled());
    }
    if let Err(e) = std::fs::rename(long_path(&tmp), long_path(&target)) {
        // Put the original back from the backup so nothing is lost.
        let _ = std::fs::copy(&backup, long_path(orig));
        cleanup_tmp();
        return Err(AppError::from(e).ctx(&target));
    }
    REPLACED.lock().insert(token, Replaced { original: orig.to_string(), edited: target.clone(), backup });
    Ok(ImageSaved { path: target, undo: Some(token) })
}

/// Raw body: the encoded image. Headers: x-path (percent-encoded original), x-ext (png | jpg | webp), x-mode (copy | replace).
pub async fn save(orig: String, ext: String, mode: String, bytes: Vec<u8>) -> AppResult<ImageSaved> {
    let orig = norm_path(&orig);
    let ext = ext.to_ascii_lowercase();
    if !FORMATS.contains(&ext.as_str()) && ext != "jpeg" {
        return Err(AppError::unsupported(format!("Can't save as .{ext}")));
    }
    if bytes.is_empty() {
        return Err(AppError::io("Nothing to save"));
    }
    match mode.as_str() {
        "copy" => {
            let path = tauri::async_runtime::spawn_blocking(move || save_copy(&orig, &ext, &bytes))
                .await
                .map_err(|e| AppError::io(format!("Worker failed: {e}")))??;
            crate::shellops::push_image_edit(&path, None);
            Ok(ImageSaved { path, undo: None })
        }
        "replace" => {
            let r = replace(&orig, &ext, &bytes).await?;
            crate::shellops::push_image_edit(&r.path, r.undo);
            Ok(r)
        }
        _ => Err(AppError::unsupported("Unknown save mode")),
    }
}

/// Undo a replace: the edited file goes to the Recycle Bin and the original comes back where it was.
pub async fn undo_replace(token: u64) -> AppResult<String> {
    crate::shellops::forget_image_edit(token);
    let Some(r) = REPLACED.lock().remove(&token) else {
        return Err(AppError::not_found("This change can no longer be undone here. The original is in the Recycle Bin."));
    };
    if !r.backup.is_file() {
        return Err(AppError::not_found("The backup is gone. The original is in the Recycle Bin."));
    }
    if exists(&r.edited) {
        crate::shellops::delete(vec![r.edited.clone()], false).await?;
    }
    let dest = if exists(&r.original) {
        let dir = parent_of(&r.original).unwrap_or("").to_string();
        crate::shellops::unique_path(&dir, file_name(&r.original), false)
    } else {
        r.original.clone()
    };
    std::fs::copy(&r.backup, long_path(&dest)).map_err(|e| AppError::from(e).ctx(&dest))?;
    let _ = std::fs::remove_file(&r.backup);
    Ok(dest)
}

const PICK_SPEC: PCWSTR = w!("*.png;*.jpg;*.jpeg;*.jfif;*.webp;*.gif;*.bmp;*.avif");

/// Native "Open" dialog for one image. None = cancelled. Must run on an STA thread.
pub fn pick(start: Option<String>) -> AppResult<Option<String>> {
    // SAFETY: COM on the calling STA thread; every string outlives the call that uses it.
    unsafe {
        let d: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        let types = [
            COMDLG_FILTERSPEC { pszName: w!("Images"), pszSpec: PICK_SPEC },
            COMDLG_FILTERSPEC { pszName: w!("All files"), pszSpec: w!("*.*") },
        ];
        d.SetFileTypes(&types)?;
        d.SetOptions(d.GetOptions()? | FOS_FILEMUSTEXIST | FOS_FORCEFILESYSTEM)?;
        d.SetTitle(w!("Choose a picture to edit"))?;
        d.SetOkButtonLabel(w!("Edit"))?;
        if let Some(dir) = start {
            let wd = wide(&dir);
            if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(wd.as_ptr()), None::<&IBindCtx>) {
                let _ = d.SetDefaultFolder(&item);
            }
        }
        if let Err(e) = d.Show(main_hwnd()) {
            // HRESULT_FROM_WIN32(ERROR_CANCELLED)
            if e.code().0 as u32 == 0x8007_04C7 {
                return Ok(None);
            }
            return Err(e.into());
        }
        let item = d.GetResult()?;
        Ok(Some(take_pwstr(item.GetDisplayName(SIGDN_FILESYSPATH)?)))
    }
}
