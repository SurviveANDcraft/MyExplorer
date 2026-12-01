//! Write operations (IFileOperation), undo/redo, shell verbs, clipboard.

use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, POINT};
use windows::Win32::System::Com::{CoCreateInstance, IBindCtx, IDataObject, CLSCTX_ALL};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::Shell::Common::ITEMIDLIST;
use windows::Win32::UI::Shell::{
    DragQueryFileW, FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl,
    IShellItem, ILFree, SHCreateDataObject, SHCreateItemFromParsingName, SHMultiFileProperties, SHObjectProperties,
    SHOpenWithDialog, SHParseDisplayName, ShellExecuteExW, DROPFILES, FILEOPERATION_FLAGS, FOFX_RECYCLEONDELETE,
    FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOCONFIRMMKDIR, FOF_RENAMEONCOLLISION, FOF_WANTNUKEWARNING, HDROP,
    OAIF_ALLOW_REGISTRATION, OAIF_EXEC, OAIF_REGISTER_EXT, OPENASINFO, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW,
    SHOP_FILEPATH, SIGDN_DESKTOPABSOLUTEPARSING, SIGDN_FILESYSPATH,
};
use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, HWND_MESSAGE, SW_SHOWNORMAL, WINDOW_EX_STYLE, WINDOW_STYLE};
use windows_core::{implement, Ref, HRESULT, PCWSTR};

use crate::error::{win, AppError, AppResult};
use crate::sta;
use crate::types::{ClipboardFiles, TransferResult, UndoResult};
use crate::util::*;

// ── IFileOperation ──────────────────────────────────────────────────────────

#[derive(Default)]
struct SinkOut {
    /// (source, resulting path) for copy/move/rename; (folder, new item) for new.
    pairs: Vec<(String, String)>,
    deleted: usize,
    /// Deletes: (original path, the item's parsing name in the Recycle Bin), for undo.
    recycled: Vec<(String, String)>,
    /// Deletes that failed: (path, HRESULT).
    failed: Vec<(String, i32)>,
    /// When the shell finished preparing and began on the first item.
    first_item: Option<std::time::Instant>,
    /// A delete job: cancel / pause before each item, progress after each.
    job: Option<Arc<crate::transfer::Job>>,
}

#[implement(IFileOperationProgressSink)]
struct Sink {
    out: Arc<Mutex<SinkOut>>,
}

fn item_path(i: Ref<IShellItem>) -> Option<String> {
    let i = i.as_ref()?;
    // SAFETY: valid shell item; returned string freed by take_pwstr.
    unsafe { i.GetDisplayName(SIGDN_FILESYSPATH) }.ok().map(take_pwstr)
}

impl Sink_Impl {
    fn rec(&self, src: Ref<IShellItem>, hr: HRESULT, newly: Ref<IShellItem>) {
        if hr.is_ok() {
            if let (Some(s), Some(d)) = (item_path(src), item_path(newly)) {
                self.out.lock().pairs.push((s, d));
            }
        }
    }
}

#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for Sink_Impl {
    fn StartOperations(&self) -> windows_core::Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, _hr: HRESULT) -> windows_core::Result<()> {
        Ok(())
    }
    fn PreRenameItem(&self, _f: u32, _i: Ref<IShellItem>, _n: &PCWSTR) -> windows_core::Result<()> {
        Ok(())
    }
    fn PostRenameItem(
        &self,
        _f: u32,
        i: Ref<IShellItem>,
        _n: &PCWSTR,
        hr: HRESULT,
        newly: Ref<IShellItem>,
    ) -> windows_core::Result<()> {
        self.rec(i, hr, newly);
        Ok(())
    }
    fn PreMoveItem(&self, _f: u32, _i: Ref<IShellItem>, _d: Ref<IShellItem>, _n: &PCWSTR) -> windows_core::Result<()> {
        Ok(())
    }
    fn PostMoveItem(
        &self,
        _f: u32,
        i: Ref<IShellItem>,
        _d: Ref<IShellItem>,
        _n: &PCWSTR,
        hr: HRESULT,
        newly: Ref<IShellItem>,
    ) -> windows_core::Result<()> {
        self.rec(i, hr, newly);
        Ok(())
    }
    fn PreCopyItem(&self, _f: u32, _i: Ref<IShellItem>, _d: Ref<IShellItem>, _n: &PCWSTR) -> windows_core::Result<()> {
        Ok(())
    }
    fn PostCopyItem(
        &self,
        _f: u32,
        i: Ref<IShellItem>,
        _d: Ref<IShellItem>,
        _n: &PCWSTR,
        hr: HRESULT,
        newly: Ref<IShellItem>,
    ) -> windows_core::Result<()> {
        self.rec(i, hr, newly);
        Ok(())
    }
    fn PreDeleteItem(&self, _f: u32, _i: Ref<IShellItem>) -> windows_core::Result<()> {
        let job = {
            let mut o = self.out.lock();
            o.first_item.get_or_insert_with(std::time::Instant::now);
            o.job.clone()
        };
        if job.is_some_and(|j| !j.wait_if_paused()) {
            // HRESULT_FROM_WIN32(ERROR_CANCELLED): the shell stops before this item.
            return Err(HRESULT(0x8007_04C7u32 as i32).into());
        }
        Ok(())
    }
    fn PostDeleteItem(
        &self,
        _f: u32,
        i: Ref<IShellItem>,
        hr: HRESULT,
        newly: Ref<IShellItem>,
    ) -> windows_core::Result<()> {
        let mut o = self.out.lock();
        if hr.is_ok() {
            o.deleted += 1;
            if let Some(j) = &o.job {
                j.done_files.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                crate::transfer::bump();
            }
            if let (Some(orig), Some(n)) = (item_path(i), newly.as_ref()) {
                // SAFETY: valid shell item; returned string freed by take_pwstr.
                if let Ok(p) = unsafe { n.GetDisplayName(SIGDN_DESKTOPABSOLUTEPARSING) } {
                    o.recycled.push((orig, take_pwstr(p)));
                }
            }
        } else if let Some(p) = item_path(i) {
            o.failed.push((p, hr.0));
        }
        Ok(())
    }
    fn PreNewItem(&self, _f: u32, _d: Ref<IShellItem>, _n: &PCWSTR) -> windows_core::Result<()> {
        Ok(())
    }
    fn PostNewItem(
        &self,
        _f: u32,
        d: Ref<IShellItem>,
        _n: &PCWSTR,
        _t: &PCWSTR,
        _a: u32,
        hr: HRESULT,
        item: Ref<IShellItem>,
    ) -> windows_core::Result<()> {
        self.rec(d, hr, item);
        Ok(())
    }
    fn UpdateProgress(&self, _t: u32, _s: u32) -> windows_core::Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> windows_core::Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> windows_core::Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> windows_core::Result<()> {
        Ok(())
    }
}

#[derive(Clone, Debug)]
enum OpItem {
    Copy { src: String, dest_dir: String, name: Option<String> },
    Move { src: String, dest_dir: String, name: Option<String> },
    Delete { src: String },
    Rename { src: String, name: String },
    New { dest_dir: String, name: String, dir: bool },
}

struct OpOutcome {
    out: SinkOut,
    aborted: bool,
}

fn shell_item(path: &str) -> AppResult<IShellItem> {
    let w = wide(path);
    // SAFETY: w null-terminated; COM initialized on calling STA thread.
    unsafe { SHCreateItemFromParsingName::<_, _, IShellItem>(PCWSTR(w.as_ptr()), None::<&IBindCtx>) }
        .map_err(|e| win(e, path))
}

/// Must run on an STA thread.
fn perform(items: &[OpItem], flags: FILEOPERATION_FLAGS) -> AppResult<OpOutcome> {
    perform_with(items, flags, None)
}

fn perform_with(items: &[OpItem], flags: FILEOPERATION_FLAGS, job: Option<Arc<crate::transfer::Job>>) -> AppResult<OpOutcome> {
    // SAFETY: COM calls on an initialized STA thread; all strings outlive the calls.
    unsafe {
        let fo: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
        fo.SetOperationFlags(flags)?;
        if let Some(h) = main_hwnd() {
            let _ = fo.SetOwnerWindow(h);
        }
        let out = Arc::new(Mutex::new(SinkOut { job, ..Default::default() }));
        let sink: IFileOperationProgressSink = Sink { out: out.clone() }.into();
        let cookie = fo.Advise(&sink)?;
        let none = None::<&IFileOperationProgressSink>;
        for it in items {
            match it {
                OpItem::Copy { src, dest_dir, name } | OpItem::Move { src, dest_dir, name } => {
                    let s = shell_item(src)?;
                    let d = shell_item(dest_dir)?;
                    let nw = name.as_deref().map(wide);
                    let np = nw.as_ref().map(|w| PCWSTR(w.as_ptr())).unwrap_or(PCWSTR::null());
                    if matches!(it, OpItem::Copy { .. }) {
                        fo.CopyItem(&s, &d, np, none)?;
                    } else {
                        fo.MoveItem(&s, &d, np, none)?;
                    }
                }
                OpItem::Delete { src } => {
                    let s = shell_item(src)?;
                    fo.DeleteItem(&s, none)?;
                }
                OpItem::Rename { src, name } => {
                    let s = shell_item(src)?;
                    let w = wide(name);
                    fo.RenameItem(&s, PCWSTR(w.as_ptr()), none)?;
                }
                OpItem::New { dest_dir, name, dir } => {
                    let d = shell_item(dest_dir)?;
                    let w = wide(name);
                    let attrs = if *dir { FA_DIRECTORY } else { FA_NORMAL };
                    fo.NewItem(&d, attrs, PCWSTR(w.as_ptr()), PCWSTR::null(), none)?;
                }
            }
        }
        let r = fo.PerformOperations();
        let aborted = fo.GetAnyOperationsAborted().map(|b| b.as_bool()).unwrap_or(false);
        let _ = fo.Unadvise(cookie);
        drop(sink);
        let out = std::mem::take(&mut *out.lock());
        if let Err(e) = r {
            let err = AppError::from(e);
            if err.code != "cancelled" && out.pairs.is_empty() && out.deleted == 0 {
                return Err(err);
            }
        }
        Ok(OpOutcome { out, aborted })
    }
}

async fn perform_async(items: Vec<OpItem>, flags: FILEOPERATION_FLAGS) -> AppResult<OpOutcome> {
    sta::run_dedicated(move || perform(&items, flags)).await?
}

const RECYCLE_SILENT: FILEOPERATION_FLAGS =
    FILEOPERATION_FLAGS(FOF_ALLOWUNDO.0 | FOFX_RECYCLEONDELETE.0 | FOF_NOCONFIRMATION.0);
const TRANSFER: FILEOPERATION_FLAGS = FILEOPERATION_FLAGS(FOF_ALLOWUNDO.0 | FOF_NOCONFIRMMKDIR.0);

// ── names ───────────────────────────────────────────────────────────────────

pub fn validate_name(name: &str) -> AppResult<()> {
    let bad = |m: &str| Err(AppError::invalid_name(m.to_string()));
    if name.is_empty() || name.trim().is_empty() {
        return bad("Name cannot be empty");
    }
    if name == "." || name == ".." {
        return bad("Invalid name");
    }
    if name.encode_utf16().count() > 255 {
        return bad("Name is too long");
    }
    if let Some(c) = name.chars().find(|c| matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || (*c as u32) < 32) {
        return Err(AppError::invalid_name(format!("A file name can't contain '{c}'")));
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return bad("A file name can't end with a dot or a space");
    }
    let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
            && stem.as_bytes()[3] != b'0');
    if reserved {
        return bad("This name is reserved by Windows");
    }
    Ok(())
}

fn exists(p: &str) -> bool {
    crate::fs::attributes(p).is_some()
}

pub(crate) fn unique_path(parent: &str, name: &str, dir: bool) -> String {
    let first = join(parent, name);
    if !exists(&first) {
        return first;
    }
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 && !dir => (&name[..i], &name[i..]),
        _ => (name, ""),
    };
    for n in 2..10_000 {
        let p = join(parent, &format!("{stem} ({n}){ext}"));
        if !exists(&p) {
            return p;
        }
    }
    first
}

// ── undo stack ──────────────────────────────────────────────────────────────

#[derive(Clone, Debug)]
enum UndoOp {
    Create { path: String, dir: bool },
    Rename { from: String, to: String },
    Move { pairs: Vec<(String, String)> },
    Copy { srcs: Vec<String>, dest_dir: String, created: Vec<String> },
    /// Image editor save: undo recycles the saved copy, or restores the replaced original.
    ImageEdit { path: String, replace_token: Option<u64> },
    /// Moved to the Recycle Bin: (original path, its identity in the Recycle Bin).
    Recycle { items: Vec<(String, String)> },
}

impl UndoOp {
    fn describe(&self) -> String {
        let many = |n: usize, verb: &str, first: &str| {
            if n == 1 { format!("{verb} '{}'", file_name(first)) } else { format!("{verb} {n} items") }
        };
        match self {
            UndoOp::Create { path, dir } => {
                format!("New {} '{}'", if *dir { "folder" } else { "file" }, file_name(path))
            }
            UndoOp::Rename { from, .. } => format!("Rename '{}'", file_name(from)),
            UndoOp::Move { pairs } => many(pairs.len(), "Move", pairs.first().map(|p| p.0.as_str()).unwrap_or("")),
            UndoOp::Copy { srcs, .. } => many(srcs.len(), "Copy", srcs.first().map(|p| p.as_str()).unwrap_or("")),
            UndoOp::ImageEdit { path, .. } => format!("Edit '{}'", file_name(path)),
            UndoOp::Recycle { items } => many(items.len(), "Delete", items.first().map(|p| p.0.as_str()).unwrap_or("")),
        }
    }
}

#[derive(Default)]
struct History {
    undo: Vec<UndoOp>,
    redo: Vec<UndoOp>,
    /// Identity of each `undo` entry (same order), so a specific change can be undone safely.
    ids: Vec<u64>,
    seq: u64,
}

static HISTORY: LazyLock<Mutex<History>> = LazyLock::new(|| Mutex::new(History::default()));

fn push_undo(op: UndoOp) -> u64 {
    let mut h = HISTORY.lock();
    h.seq += 1;
    let id = h.seq;
    h.undo.push(op);
    h.ids.push(id);
    if h.undo.len() > 100 {
        h.undo.remove(0);
        h.ids.remove(0);
    }
    h.redo.clear();
    id
}

/// A finished transfer job: (src, dst) of everything it created. Returns the undo entry id.
pub(crate) fn push_transfer_undo(is_move: bool, pairs: Vec<(String, String)>, dest_dir: &str) -> u64 {
    if is_move {
        push_undo(UndoOp::Move { pairs })
    } else {
        let (srcs, created) = pairs.into_iter().unzip();
        push_undo(UndoOp::Copy { srcs, dest_dir: dest_dir.to_string(), created })
    }
}

/// Is entry `id` the next thing Ctrl+Z would undo?
pub(crate) fn undo_is_top(id: u64) -> bool {
    HISTORY.lock().ids.last() == Some(&id)
}

fn fs_rename(from: &str, to: &str) -> std::io::Result<()> {
    std::fs::rename(long_path(from), long_path(to))
}

async fn rename_any(from: &str, to: &str) -> AppResult<String> {
    match fs_rename(from, to) {
        Ok(()) => Ok(to.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            let item = OpItem::Rename { src: from.to_string(), name: file_name(to).to_string() };
            let r = perform_async(vec![item], FILEOPERATION_FLAGS(FOF_ALLOWUNDO.0)).await?;
            r.out.pairs.first().map(|p| p.1.clone()).ok_or_else(AppError::cancelled)
        }
        Err(e) => Err(AppError::from(e).ctx(from)),
    }
}

async fn run_inverse(op: &UndoOp) -> AppResult<UndoOp> {
    Ok(match op {
        UndoOp::Create { path, .. } => {
            perform_async(vec![OpItem::Delete { src: path.clone() }], RECYCLE_SILENT).await?;
            op.clone()
        }
        UndoOp::Rename { from, to } => {
            rename_any(to, from).await?;
            op.clone()
        }
        UndoOp::Move { pairs } => {
            // Back through MyExplorer's engine: instant on one drive, queued and visible otherwise.
            let back: Vec<(String, String)> = pairs.iter().map(|(s, d)| (d.clone(), s.clone())).collect();
            let done = crate::transfer::run_pairs(crate::transfer::Mode::Move, crate::transfer::Origin::Undo, back).await?;
            UndoOp::Move { pairs: done.into_iter().map(|(d, s)| (s, d)).collect() }
        }
        UndoOp::Copy { created, .. } => {
            let items = created.iter().map(|p| OpItem::Delete { src: p.clone() }).collect();
            perform_async(items, RECYCLE_SILENT).await?;
            op.clone()
        }
        UndoOp::ImageEdit { path, replace_token } => {
            match replace_token {
                Some(t) => {
                    crate::imgedit::undo_replace(*t).await?;
                }
                None => {
                    perform_async(vec![OpItem::Delete { src: path.clone() }], RECYCLE_SILENT).await?;
                }
            }
            op.clone()
        }
        UndoOp::Recycle { items } => {
            let items = items.clone();
            let n = sta::run_dedicated(move || restore_recycled_blocking(&items)).await??;
            if n == 0 {
                return Err(AppError::not_found("The items are no longer in the Recycle Bin"));
            }
            op.clone()
        }
    })
}

async fn run_forward(op: &UndoOp) -> AppResult<UndoOp> {
    Ok(match op {
        UndoOp::Create { path, dir } => {
            if *dir {
                std::fs::create_dir(long_path(path)).map_err(|e| AppError::from(e).ctx(path))?;
            } else {
                std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(long_path(path))
                    .map_err(|e| AppError::from(e).ctx(path))?;
            }
            op.clone()
        }
        UndoOp::Rename { from, to } => {
            rename_any(from, to).await?;
            op.clone()
        }
        UndoOp::Move { pairs } => {
            let done = crate::transfer::run_pairs(crate::transfer::Mode::Move, crate::transfer::Origin::Redo, pairs.clone()).await?;
            UndoOp::Move { pairs: done }
        }
        UndoOp::Copy { srcs, dest_dir, created } => {
            // Same items to the same places (created[i] is where srcs[i] went).
            let pairs: Vec<(String, String)> = srcs
                .iter()
                .zip(created.iter().map(Some).chain(std::iter::repeat(None)))
                .map(|(s, c)| (s.clone(), c.cloned().unwrap_or_else(|| join(dest_dir, file_name(s)))))
                .collect();
            let done = crate::transfer::run_pairs(crate::transfer::Mode::Copy, crate::transfer::Origin::Redo, pairs).await?;
            let (srcs, created) = done.into_iter().unzip();
            UndoOp::Copy { srcs, dest_dir: dest_dir.clone(), created }
        }
        UndoOp::ImageEdit { .. } => {
            return Err(AppError::unsupported("Picture edits can't be redone. The edited picture is in the Recycle Bin."));
        }
        UndoOp::Recycle { items } => {
            let paths: Vec<String> = items.iter().map(|p| p.0.clone()).filter(|p| exists(p)).collect();
            let r = sta::run_dedicated(move || shell_delete_blocking(&paths, DELETE_RECYCLE, None)).await??;
            UndoOp::Recycle { items: r.recycled }
        }
    })
}

/// A finished Recycle Bin job. Returns the undo entry id.
pub(crate) fn push_recycle_undo(items: Vec<(String, String)>) -> u64 {
    push_undo(UndoOp::Recycle { items })
}

/// Record an image editor save on the app's undo stack.
pub fn push_image_edit(path: &str, replace_token: Option<u64>) {
    push_undo(UndoOp::ImageEdit { path: path.to_string(), replace_token });
}

/// A replace undone from its toast: drop it from the stack so Ctrl+Z doesn't try again.
pub fn forget_image_edit(token: u64) {
    let mut h = HISTORY.lock();
    h.undo.retain(|op| !matches!(op, UndoOp::ImageEdit { replace_token: Some(t), .. } if *t == token));
}

pub async fn undo() -> AppResult<Option<UndoResult>> {
    let op = {
        let mut h = HISTORY.lock();
        h.ids.pop();
        h.undo.pop()
    };
    let Some(op) = op else { return Ok(None) };
    let description = op.describe();
    let done = run_inverse(&op).await?;
    HISTORY.lock().redo.push(done);
    Ok(Some(UndoResult { description }))
}

pub async fn redo() -> AppResult<Option<UndoResult>> {
    let Some(op) = HISTORY.lock().redo.pop() else { return Ok(None) };
    let description = op.describe();
    let done = run_forward(&op).await?;
    let mut h = HISTORY.lock();
    h.seq += 1;
    let id = h.seq;
    h.undo.push(done);
    h.ids.push(id);
    Ok(Some(UndoResult { description }))
}

// ── commands ────────────────────────────────────────────────────────────────

pub async fn create_entry(parent: &str, name: &str, dir: bool) -> AppResult<String> {
    validate_name(name)?;
    let parent = norm_path(parent);
    if crate::fs::attributes(&parent).is_none_or(|a| a & FA_DIRECTORY == 0) {
        return Err(AppError::not_found(format!("Folder not found: {parent}")));
    }
    let mut last_err = None;
    for _ in 0..5 {
        let path = unique_path(&parent, name, dir);
        let r = if dir {
            std::fs::create_dir(long_path(&path))
        } else {
            std::fs::OpenOptions::new().write(true).create_new(true).open(long_path(&path)).map(|_| ())
        };
        match r {
            Ok(()) => {
                push_undo(UndoOp::Create { path: path.clone(), dir });
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
                // Protected location: let the shell handle elevation.
                let item = OpItem::New { dest_dir: parent.clone(), name: file_name(&path).to_string(), dir };
                let r = perform_async(vec![item], FILEOPERATION_FLAGS(FOF_ALLOWUNDO.0 | FOF_RENAMEONCOLLISION.0)).await?;
                let p = r.out.pairs.into_iter().next().map(|p| p.1).ok_or_else(AppError::cancelled)?;
                push_undo(UndoOp::Create { path: p.clone(), dir });
                return Ok(p);
            }
            Err(e) => {
                last_err = Some(AppError::from(e).ctx(&path));
                break;
            }
        }
    }
    Err(last_err.unwrap_or_else(|| AppError::exists("Could not find a free name")))
}

pub async fn rename(path: &str, new_name: &str) -> AppResult<String> {
    validate_name(new_name)?;
    let path = norm_path(path);
    let parent = parent_of(&path).ok_or_else(|| AppError::unsupported("Drives can't be renamed here"))?;
    let dest = join(parent, new_name);
    if dest == path {
        return Ok(dest);
    }
    if dest.to_lowercase() != path.to_lowercase() && exists(&dest) {
        return Err(AppError::exists(format!("'{new_name}' already exists")));
    }
    if !exists(&path) {
        return Err(AppError::not_found(format!("Not found: {path}")));
    }
    let out = rename_any(&path, &dest).await?;
    push_undo(UndoOp::Rename { from: path, to: out.clone() });
    Ok(out)
}

pub async fn delete(paths: Vec<String>, permanent: bool) -> AppResult<()> {
    if paths.is_empty() {
        return Ok(());
    }
    let items: Vec<OpItem> = paths.iter().map(|p| OpItem::Delete { src: norm_path(p) }).collect();
    let flags = if permanent {
        FILEOPERATION_FLAGS(0)
    } else {
        FILEOPERATION_FLAGS(FOF_ALLOWUNDO.0 | FOFX_RECYCLEONDELETE.0 | FOF_NOCONFIRMATION.0 | FOF_WANTNUKEWARNING.0)
    };
    let r = perform_async(items, flags).await?;
    if r.aborted && r.out.deleted == 0 {
        return Err(AppError::cancelled());
    }
    Ok(())
}

/// The same question Windows asks before a permanent delete (modal to the main window).
pub(crate) async fn confirm_permanent_delete(paths: &[String]) -> bool {
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONWARNING, MB_SETFOREGROUND, MB_YESNO};
    let (title, text) = match paths {
        [one] => {
            let dir = crate::fs::attributes(one).is_some_and(|a| a & FA_DIRECTORY != 0);
            let what = if dir { "folder" } else { "file" };
            (
                if dir { "Delete Folder".to_string() } else { "Delete File".to_string() },
                format!("Are you sure you want to permanently delete this {what}?\n\n{}", file_name(one)),
            )
        }
        many => ("Delete Multiple Items".to_string(), format!("Are you sure you want to permanently delete these {} items?", many.len())),
    };
    let r = tauri::async_runtime::spawn_blocking(move || {
        let (t, x) = (wide(&title), wide(&text));
        // SAFETY: null-terminated strings that outlive the modal call.
        unsafe { MessageBoxW(Some(hwnd_or_null()), PCWSTR(x.as_ptr()), PCWSTR(t.as_ptr()), MB_YESNO | MB_ICONWARNING | MB_SETFOREGROUND) }
    })
    .await;
    matches!(r, Ok(v) if v == IDYES)
}

/// Permanent delete the user has already confirmed in the app (protected locations: the shell
/// still asks for administrator permission).
pub(crate) async fn delete_confirmed(paths: Vec<String>) -> AppResult<()> {
    let items: Vec<OpItem> = paths.iter().map(|p| OpItem::Delete { src: norm_path(p) }).collect();
    let r = perform_async(items, FILEOPERATION_FLAGS(FOF_NOCONFIRMATION.0)).await?;
    if r.aborted && r.out.deleted == 0 {
        return Err(AppError::cancelled());
    }
    Ok(())
}

/// What a shell delete did, item by item.
#[cfg_attr(not(test), allow(dead_code))] // counts and timing: benchmarks
pub(crate) struct ShellDeleted {
    pub deleted: usize,
    pub recycled: Vec<(String, String)>,
    pub failed: Vec<(String, AppError)>,
    pub first_item: Option<std::time::Instant>,
}

/// Shell delete with explicit flags, on the calling (STA) thread.
pub(crate) fn shell_delete_blocking(
    paths: &[String],
    flags: u32,
    job: Option<Arc<crate::transfer::Job>>,
) -> AppResult<ShellDeleted> {
    let items: Vec<OpItem> = paths.iter().map(|p| OpItem::Delete { src: p.clone() }).collect();
    let r = perform_with(&items, FILEOPERATION_FLAGS(flags), job)?;
    Ok(ShellDeleted {
        deleted: r.out.deleted,
        recycled: r.out.recycled,
        failed: r.out.failed.into_iter().map(|(p, hr)| (p.clone(), AppError::from_hresult(hr, String::new(), ""))).collect(),
        first_item: r.out.first_item,
    })
}

pub(crate) const DELETE_RECYCLE: u32 = FOF_ALLOWUNDO.0 | FOFX_RECYCLEONDELETE.0 | FOF_NOCONFIRMATION.0 | FOF_WANTNUKEWARNING.0;

/// The Recycle Bin's own items for these recycled entries (matched by their file in the bin),
/// so the bin keeps its bookkeeping when they are restored or removed. Index into `items`.
fn bin_items(items: &[(String, String)]) -> AppResult<Vec<(usize, IShellItem)>> {
    use windows::Win32::UI::Shell::{IEnumShellItems, BHID_EnumItems};
    let want: std::collections::HashMap<String, usize> =
        items.iter().enumerate().map(|(i, (_, bin))| (bin.to_lowercase(), i)).collect();
    let bin = shell_item("::{645FF040-5081-101B-9F08-00AA002F954E}")?;
    let mut out = Vec::new();
    // SAFETY: COM calls on an STA thread; items returned by Next are owned by us.
    unsafe {
        let en: IEnumShellItems = bin.BindToHandler(None::<&IBindCtx>, &BHID_EnumItems)?;
        loop {
            let mut one: [Option<IShellItem>; 1] = [None];
            let mut got = 0u32;
            if en.Next(&mut one, Some(&mut got)).is_err() || got == 0 {
                break;
            }
            let Some(it) = one[0].take() else { break };
            if let Ok(p) = it.GetDisplayName(SIGDN_FILESYSPATH) {
                if let Some(&i) = want.get(&take_pwstr(p).to_lowercase()) {
                    out.push((i, it));
                    if out.len() == want.len() {
                        break;
                    }
                }
            }
        }
    }
    Ok(out)
}

/// Run one of the Recycle Bin's own verbs ("undelete" = its Restore) on these items: exactly what
/// Explorer does, so the bin handles its own bookkeeping.
/// Must run on an STA thread. Returns how many items it was run on.
fn bin_verb(items: &[(String, String)], verb: &'static [u8]) -> AppResult<usize> {
    use windows::Win32::UI::Shell::{IContextMenu, IShellFolder, SHBindToParent, SHGetIDListFromObject, CMF_NORMAL, CMINVOKECOMMANDINFO};
    use windows::Win32::UI::WindowsAndMessaging::{CreatePopupMenu, DestroyMenu};
    let found = bin_items(items)?;
    if found.is_empty() {
        return Ok(0);
    }
    // SAFETY: COM calls on an STA thread; every pidl is freed once below, after its last use.
    unsafe {
        let mut abs: Vec<*mut ITEMIDLIST> = Vec::with_capacity(found.len());
        for (_, it) in &found {
            if let Ok(p) = SHGetIDListFromObject(it) {
                abs.push(p);
            }
        }
        let run = || -> AppResult<()> {
            let first = *abs.first().ok_or_else(|| AppError::not_found("Not in the Recycle Bin"))?;
            let mut child: *mut ITEMIDLIST = std::ptr::null_mut();
            let folder: IShellFolder = SHBindToParent(first, Some(&mut child))?;
            let mut kids: Vec<*const ITEMIDLIST> = Vec::with_capacity(abs.len());
            for &p in &abs {
                let mut c: *mut ITEMIDLIST = std::ptr::null_mut();
                let _: IShellFolder = SHBindToParent(p, Some(&mut c))?;
                kids.push(c as *const _);
            }
            let owner = hwnd_or_null();
            let cm: IContextMenu = folder.GetUIObjectOf(owner, &kids, None)?;
            let menu = CreatePopupMenu()?;
            let _ = cm.QueryContextMenu(menu, 0, 1, 0x7FFF, CMF_NORMAL);
            let info = CMINVOKECOMMANDINFO {
                cbSize: std::mem::size_of::<CMINVOKECOMMANDINFO>() as u32,
                hwnd: owner,
                lpVerb: windows_core::PCSTR(verb.as_ptr()),
                nShow: SW_SHOWNORMAL.0,
                ..Default::default()
            };
            let r = cm.InvokeCommand(&info);
            let _ = DestroyMenu(menu);
            r.map_err(AppError::from)
        };
        let r = run();
        let n = abs.len();
        for p in abs {
            ILFree(Some(p as *const _));
        }
        r.map(|_| n)
    }
}

/// Put recycled items back where they were, through the Recycle Bin's own Restore.
/// Must run on an STA thread. Returns how many came back.
pub(crate) fn restore_recycled_blocking(items: &[(String, String)]) -> AppResult<usize> {
    bin_verb(items, b"undelete\0")?;
    Ok(items.iter().filter(|(orig, _)| !orig.is_empty() && exists(orig)).count())
}

/// Remove specific items from the Recycle Bin for good (benchmarks and tests clean up after themselves).
#[cfg(test)]
pub(crate) fn purge_recycled_blocking(items: &[(String, String)]) -> AppResult<usize> {
    use windows::Win32::UI::Shell::{FOF_NOERRORUI, FOF_SILENT};
    let found = bin_items(items)?;
    // SAFETY: COM calls on an initialized STA thread.
    unsafe {
        let fo: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
        fo.SetOperationFlags(FILEOPERATION_FLAGS(FOF_NOCONFIRMATION.0 | FOF_SILENT.0 | FOF_NOERRORUI.0))?;
        for (_, it) in &found {
            fo.DeleteItem(it, None::<&IFileOperationProgressSink>)?;
        }
        fo.PerformOperations()?;
    }
    Ok(found.len())
}

/// Is this Recycle Bin record ($I file next to the $R item) still there? (Listing works where
/// opening the file does not.)
#[cfg(test)]
pub(crate) fn bin_lists(items: &[(String, String)]) -> usize {
    bin_items(items).map(|v| v.len()).unwrap_or(0)
}

#[cfg(test)]
pub(crate) fn bin_record_exists(bin_path: &str) -> bool {
    let name = file_name(bin_path);
    let Some(rest) = name.strip_prefix("$R") else { return false };
    crate::transfer::delete::entry_info(&join(parent_of(bin_path).unwrap_or(""), &format!("$I{rest}"))).is_some()
}

pub async fn transfer(paths: Vec<String>, dest_dir: &str, mode: &str) -> AppResult<TransferResult> {
    let dest = norm_path(dest_dir);
    if crate::fs::attributes(&dest).is_none_or(|a| a & FA_DIRECTORY == 0) {
        return Err(AppError::not_found(format!("Folder not found: {dest}")));
    }
    let is_move = match mode {
        "move" => true,
        "copy" => false,
        m => return Err(AppError::unsupported(format!("Unknown transfer mode '{m}'"))),
    };
    let dl = dest.to_lowercase();
    let srcs: Vec<(String, bool)> = paths
        .iter()
        .map(|p| norm_path(p))
        .filter(|p| !is_move || parent_of(p).map(|x| x.to_lowercase()) != Some(dl.clone()))
        .map(|p| {
            let d = crate::fs::attributes(&p).is_some_and(|a| a & FA_DIRECTORY != 0);
            (p, d)
        })
        .collect();
    if srcs.is_empty() {
        return Ok(TransferResult { dest_paths: Vec::new() });
    }
    for (s, _) in &srcs {
        let sl = s.to_lowercase();
        if dl == sl || dl.starts_with(&format!("{}\\", sl.trim_end_matches('\\'))) {
            return Err(AppError::unsupported("A folder can't be copied or moved into itself"));
        }
    }
    let same_parent = srcs.iter().all(|(p, _)| parent_of(p).map(|x| x.to_lowercase()) == Some(dl.clone()));
    let mut flags = TRANSFER.0;
    if !is_move && same_parent {
        flags |= FOF_RENAMEONCOLLISION.0;
    }
    let items: Vec<OpItem> = srcs
        .iter()
        .map(|(s, _)| {
            if is_move {
                OpItem::Move { src: s.clone(), dest_dir: dest.clone(), name: None }
            } else {
                OpItem::Copy { src: s.clone(), dest_dir: dest.clone(), name: None }
            }
        })
        .collect();
    let r = perform_async(items, FILEOPERATION_FLAGS(flags)).await?;
    if r.out.pairs.is_empty() && r.aborted {
        return Err(AppError::cancelled());
    }
    let pairs = r.out.pairs;
    let dest_paths: Vec<String> = pairs.iter().map(|p| p.1.clone()).collect();
    if !pairs.is_empty() {
        if is_move {
            push_undo(UndoOp::Move { pairs });
        } else {
            push_undo(UndoOp::Copy {
                srcs: pairs.iter().map(|p| p.0.clone()).collect(),
                dest_dir: dest.clone(),
                created: dest_paths.clone(),
            });
        }
    }
    crate::predict::record_transfer(&srcs, &dest);
    Ok(TransferResult { dest_paths })
}

// ── shell verbs ─────────────────────────────────────────────────────────────

fn hwnd_or_null() -> HWND {
    main_hwnd().unwrap_or_default()
}

pub async fn open(path: &str) -> AppResult<()> {
    let path = norm_path(path);
    sta::run_dedicated(move || {
        let file = wide(&path);
        let dir = parent_of(&path).map(wide);
        let mut sei = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC,
            hwnd: hwnd_or_null(),
            lpFile: PCWSTR(file.as_ptr()),
            lpDirectory: dir.as_ref().map(|d| PCWSTR(d.as_ptr())).unwrap_or(PCWSTR::null()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        // SAFETY: sei and its strings are valid for the call.
        unsafe { ShellExecuteExW(&mut sei) }.map_err(|e| win(e, &path))
    })
    .await?
    .or_else(|e| if e.code == "cancelled" { Ok(()) } else { Err(e) })
}

pub async fn open_with(path: &str) -> AppResult<()> {
    let path = norm_path(path);
    sta::run_dedicated(move || {
        let file = wide(&path);
        let info = OPENASINFO {
            pcszFile: PCWSTR(file.as_ptr()),
            pcszClass: PCWSTR::null(),
            oaifInFlags: OAIF_ALLOW_REGISTRATION | OAIF_REGISTER_EXT | OAIF_EXEC,
        };
        // SAFETY: info valid for the (modal) call.
        unsafe { SHOpenWithDialog(main_hwnd(), &info) }.map_err(|e| win(e, &path))
    })
    .await?
    .or_else(|e| if e.code == "cancelled" { Ok(()) } else { Err(e) })
}

pub async fn show_properties(paths: Vec<String>) -> AppResult<()> {
    let paths: Vec<String> = paths.iter().map(|p| norm_path(p)).collect();
    if paths.is_empty() {
        return Ok(());
    }
    sta::run_dedicated_pumped(move || -> AppResult<()> {
        // SAFETY: shell calls on an OLE-initialized STA thread; pidls freed after use.
        unsafe {
            if paths.len() == 1 {
                let w = wide(&paths[0]);
                if !SHObjectProperties(main_hwnd(), SHOP_FILEPATH, PCWSTR(w.as_ptr()), PCWSTR::null()).as_bool() {
                    return Err(AppError::io(format!("Could not open properties for {}", paths[0])));
                }
                return Ok(());
            }
            let mut pidls: Vec<*mut ITEMIDLIST> = Vec::new();
            for p in &paths {
                let w = wide(p);
                let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
                if SHParseDisplayName(PCWSTR(w.as_ptr()), None::<&IBindCtx>, &mut pidl, 0, None).is_ok() && !pidl.is_null() {
                    pidls.push(pidl);
                }
            }
            let consts: Vec<*const ITEMIDLIST> = pidls.iter().map(|p| *p as *const _).collect();
            let r = SHCreateDataObject::<_, IDataObject>(None, Some(&consts), None::<&IDataObject>)
                .and_then(|d| SHMultiFileProperties(&d, 0));
            for p in pidls {
                ILFree(Some(p as *const _));
            }
            r.map_err(AppError::from)
        }
    })
    .await?
}

pub fn open_terminal(dir: &str) -> AppResult<()> {
    use std::os::windows::process::CommandExt;
    let dir = norm_path(dir);
    if crate::fs::attributes(&dir).is_none_or(|a| a & FA_DIRECTORY == 0) {
        return Err(AppError::not_found(format!("Folder not found: {dir}")));
    }
    const CREATE_NEW_CONSOLE: u32 = 0x10;
    let wt = std::process::Command::new("wt.exe")
        .arg("-d")
        .arg(&dir)
        .current_dir(&dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn();
    if wt.is_ok() {
        return Ok(());
    }
    std::process::Command::new("powershell.exe")
        .arg("-NoExit")
        .current_dir(&dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .map(|_| ())
        .map_err(|e| AppError::io(format!("Could not start a terminal: {e}")))
}

// ── clipboard ───────────────────────────────────────────────────────────────

const CF_HDROP: u32 = 15;

fn drop_effect_format() -> u32 {
    let w = wide("Preferred DropEffect");
    // SAFETY: null-terminated string.
    unsafe { RegisterClipboardFormatW(PCWSTR(w.as_ptr())) }
}

fn open_clipboard(owner: Option<HWND>) -> AppResult<()> {
    for _ in 0..20 {
        // SAFETY: plain Win32 call.
        if unsafe { OpenClipboard(owner) }.is_ok() {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(15));
    }
    Err(AppError::io("The clipboard is busy"))
}

fn global_from(bytes: &[u8]) -> AppResult<HGLOBAL> {
    // SAFETY: allocate, copy, unlock; caller owns the handle until handed to the clipboard.
    unsafe {
        let h = GlobalAlloc(GMEM_MOVEABLE, bytes.len())?;
        let p = GlobalLock(h) as *mut u8;
        if p.is_null() {
            let _ = GlobalFree(Some(h));
            return Err(AppError::io("GlobalLock failed"));
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
        let _ = GlobalUnlock(h);
        Ok(h)
    }
}

/// Must run on an STA thread.
pub fn clipboard_write_files(paths: &[String], cut: bool) -> AppResult<()> {
    let mut data: Vec<u8> = Vec::new();
    let hdr = DROPFILES {
        pFiles: std::mem::size_of::<DROPFILES>() as u32,
        pt: POINT::default(),
        fNC: false.into(),
        fWide: true.into(),
    };
    // SAFETY: DROPFILES is POD.
    data.extend_from_slice(unsafe {
        std::slice::from_raw_parts(&hdr as *const _ as *const u8, std::mem::size_of::<DROPFILES>())
    });
    for p in paths {
        for u in norm_path(p).encode_utf16().chain(std::iter::once(0)) {
            data.extend_from_slice(&u.to_le_bytes());
        }
    }
    data.extend_from_slice(&[0, 0]);
    let effect: u32 = if cut { 2 } else { 5 };

    // SAFETY: message-only window as clipboard owner, destroyed at the end.
    unsafe {
        let cls = wide("STATIC");
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(cls.as_ptr()),
            PCWSTR::null(),
            WINDOW_STYLE(0),
            0,
            0,
            0,
            0,
            Some(HWND_MESSAGE),
            None,
            None,
            None,
        )
        .ok();
        let r = (|| -> AppResult<()> {
            open_clipboard(hwnd)?;
            let res = (|| -> AppResult<()> {
                EmptyClipboard()?;
                let h = global_from(&data)?;
                if SetClipboardData(CF_HDROP, Some(HANDLE(h.0))).is_err() {
                    let _ = GlobalFree(Some(h));
                    return Err(AppError::io("Could not write to the clipboard"));
                }
                let h2 = global_from(&effect.to_le_bytes())?;
                if SetClipboardData(drop_effect_format(), Some(HANDLE(h2.0))).is_err() {
                    let _ = GlobalFree(Some(h2));
                }
                Ok(())
            })();
            let _ = CloseClipboard();
            res
        })();
        if let Some(h) = hwnd {
            let _ = DestroyWindow(h);
        }
        r
    }
}

/// Must run on an STA thread.
pub fn clipboard_read_files() -> AppResult<Option<ClipboardFiles>> {
    // SAFETY: clipboard access bracketed by Open/CloseClipboard; handles not freed (owned by clipboard).
    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP).is_err() {
            return Ok(None);
        }
        open_clipboard(None)?;
        let r = (|| -> Option<ClipboardFiles> {
            let h = GetClipboardData(CF_HDROP).ok()?;
            let hdrop = HDROP(h.0);
            let n = DragQueryFileW(hdrop, u32::MAX, None);
            let mut paths = Vec::with_capacity(n as usize);
            for i in 0..n {
                let len = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                paths.push(from_wide(&buf));
            }
            let mut cut = false;
            if let Ok(he) = GetClipboardData(drop_effect_format()) {
                let g = HGLOBAL(he.0);
                let p = GlobalLock(g) as *const u8;
                if !p.is_null() {
                    let mut b = [0u8; 4];
                    std::ptr::copy_nonoverlapping(p, b.as_mut_ptr(), 4);
                    let _ = GlobalUnlock(g);
                    let eff = u32::from_le_bytes(b);
                    cut = eff & 2 != 0 && eff & 1 == 0;
                }
            }
            Some(ClipboardFiles { paths, cut })
        })();
        let _ = CloseClipboard();
        Ok(r)
    }
}

// ── paste clipboard contents as a new file ──────────────────────────────────

const CF_DIB: u32 = 8;
const CF_UNICODETEXT: u32 = 13;
const CF_DIBV5: u32 = 17;

/// Non-file clipboard contents that can become a file.
pub enum Pasted {
    /// Encoded PNG bytes.
    Png(Vec<u8>),
    Text(String),
}

/// Copies a clipboard global's bytes out (the clipboard keeps ownership).
///
/// # Safety
/// Clipboard must be open.
unsafe fn clip_bytes(fmt: u32) -> Option<Vec<u8>> {
    let h = GetClipboardData(fmt).ok()?;
    let g = HGLOBAL(h.0);
    let n = windows::Win32::System::Memory::GlobalSize(g);
    let p = GlobalLock(g) as *const u8;
    if p.is_null() || n == 0 {
        return None;
    }
    let v = std::slice::from_raw_parts(p, n).to_vec();
    let _ = GlobalUnlock(g);
    Some(v)
}

/// Must run on an STA thread. Image (PNG preferred, else DIB) wins over text. None = nothing usable.
pub fn clipboard_read_data() -> AppResult<Option<Pasted>> {
    let png_fmt = {
        let w = wide("PNG");
        // SAFETY: null-terminated string.
        unsafe { RegisterClipboardFormatW(PCWSTR(w.as_ptr())) }
    };
    // SAFETY: clipboard access bracketed by Open/CloseClipboard; data copied out before closing.
    unsafe {
        let has = |f: u32| IsClipboardFormatAvailable(f).is_ok();
        if !(has(png_fmt) || has(CF_DIBV5) || has(CF_DIB) || has(CF_UNICODETEXT)) {
            return Ok(None);
        }
        open_clipboard(None)?;
        let r = (|| -> AppResult<Option<Pasted>> {
            if has(png_fmt) {
                if let Some(b) = clip_bytes(png_fmt).filter(|b| b.starts_with(b"\x89PNG")) {
                    return Ok(Some(Pasted::Png(b)));
                }
            }
            for f in [CF_DIBV5, CF_DIB] {
                if has(f) {
                    if let Some(b) = clip_bytes(f) {
                        return dib_to_png(&b).map(|p| Some(Pasted::Png(p)));
                    }
                }
            }
            if has(CF_UNICODETEXT) {
                if let Some(b) = clip_bytes(CF_UNICODETEXT) {
                    let u: Vec<u16> =
                        b.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&c| c != 0).collect();
                    let s = String::from_utf16_lossy(&u);
                    if !s.trim().is_empty() {
                        return Ok(Some(Pasted::Text(s)));
                    }
                }
            }
            Ok(None)
        })();
        let _ = CloseClipboard();
        r
    }
}

fn rd_u32(b: &[u8], o: usize) -> Option<u32> {
    b.get(o..o + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

/// Packed DIB (BITMAPINFOHEADER/V4/V5 + pixels), 24 or 32 bpp, to PNG.
pub(crate) fn dib_to_png(b: &[u8]) -> AppResult<Vec<u8>> {
    let bad = || AppError::unsupported("This image format can't be pasted");
    let hsize = rd_u32(b, 0).ok_or_else(bad)? as usize;
    let w = rd_u32(b, 4).ok_or_else(bad)? as i32;
    let h = rd_u32(b, 8).ok_or_else(bad)? as i32;
    let bpp = b.get(14..16).map(|s| u16::from_le_bytes([s[0], s[1]])).ok_or_else(bad)?;
    let comp = rd_u32(b, 16).ok_or_else(bad)?;
    let clr_used = rd_u32(b, 32).unwrap_or(0) as usize;
    if hsize < 40 || w <= 0 || h == 0 || w > 30_000 || h.unsigned_abs() > 30_000 || !(bpp == 24 || bpp == 32) {
        return Err(bad());
    }
    // BI_RGB = 0, BI_BITFIELDS = 3 (32 bpp; masks follow a 40-byte header, or sit inside V4/V5).
    if comp != 0 && comp != 3 {
        return Err(bad());
    }
    let masks = if comp == 3 && hsize == 40 { 12 } else { 0 };
    let off = hsize + masks + clr_used * 4;
    let (w, top_down, hh) = (w as usize, h < 0, h.unsigned_abs() as usize);
    let stride = (w * bpp as usize).div_ceil(32) * 4;
    let px = b.get(off..off + stride * hh).ok_or_else(bad)?;
    let step = bpp as usize / 8;
    let mut rgba = vec![0u8; w * hh * 4];
    let mut any_alpha = false;
    for y in 0..hh {
        let src = &px[(if top_down { y } else { hh - 1 - y }) * stride..];
        let dst = &mut rgba[y * w * 4..(y + 1) * w * 4];
        for x in 0..w {
            let s = &src[x * step..x * step + step];
            dst[x * 4] = s[2];
            dst[x * 4 + 1] = s[1];
            dst[x * 4 + 2] = s[0];
            let a = if step == 4 { s[3] } else { 255 };
            any_alpha |= a != 0;
            dst[x * 4 + 3] = a;
        }
    }
    // Most apps leave the alpha byte at 0 in 32 bpp DIBs: that means opaque, not invisible.
    if !any_alpha {
        rgba.iter_mut().skip(3).step_by(4).for_each(|a| *a = 255);
    }
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w as u32, hh as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|e| AppError::io(format!("PNG encode failed: {e}")))?;
        wr.write_image_data(&rgba).map_err(|e| AppError::io(format!("PNG encode failed: {e}")))?;
    }
    Ok(out)
}

fn stamp() -> String {
    // SAFETY: GetLocalTime has no preconditions.
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    format!("{:04}-{:02}-{:02} {:02}{:02}{:02}", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute, t.wSecond)
}

/// Text that parses as a JSON object/array is saved as .json; everything else as .txt.
fn text_ext(s: &str) -> &'static str {
    let t = s.trim();
    let looks = (t.starts_with('{') && t.ends_with('}')) || (t.starts_with('[') && t.ends_with(']'));
    if looks && serde_json::from_str::<serde_json::Value>(t).is_ok() {
        "json"
    } else {
        "txt"
    }
}

/// Writes pasted data into `dir` under a fresh name; undoable like "New file". Returns the path.
pub async fn save_pasted(dir: &str, data: Pasted) -> AppResult<String> {
    use std::io::Write;
    let dir = norm_path(dir);
    if crate::fs::attributes(&dir).is_none_or(|a| a & FA_DIRECTORY == 0) {
        return Err(AppError::not_found(format!("Folder not found: {dir}")));
    }
    let (name, bytes) = match data {
        Pasted::Png(b) => (format!("Pasted image {}.png", stamp()), b),
        Pasted::Text(s) => {
            // Windows line endings, like Notepad saves.
            let body = s.replace("\r\n", "\n").replace('\n', "\r\n");
            (format!("Pasted text {}.{}", stamp(), text_ext(&s)), body.into_bytes())
        }
    };
    for _ in 0..5 {
        let path = unique_path(&dir, &name, false);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(long_path(&path)) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(&bytes) {
                    drop(f);
                    let _ = std::fs::remove_file(long_path(&path));
                    return Err(AppError::from(e).ctx(&path));
                }
                push_undo(UndoOp::Create { path: path.clone(), dir: false });
                return Ok(path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::from(e).ctx(&path)),
        }
    }
    Err(AppError::exists("Could not find a free name"))
}

#[cfg(test)]
mod paste_tests {
    use super::*;

    #[test]
    fn dib_bottom_up_24bpp() {
        // 2x2, bottom-up: bottom row red, blue; top row green, white.
        let mut b = vec![0u8; 40];
        b[0..4].copy_from_slice(&40u32.to_le_bytes());
        b[4..8].copy_from_slice(&2i32.to_le_bytes());
        b[8..12].copy_from_slice(&2i32.to_le_bytes());
        b[12..14].copy_from_slice(&1u16.to_le_bytes());
        b[14..16].copy_from_slice(&24u16.to_le_bytes());
        b.extend_from_slice(&[0, 0, 255, 255, 0, 0, 0, 0]); // red, blue + pad
        b.extend_from_slice(&[0, 255, 0, 255, 255, 255, 0, 0]); // green, white + pad
        let png = dib_to_png(&b).unwrap();
        let dec = png::Decoder::new(std::io::Cursor::new(png));
        let mut r = dec.read_info().unwrap();
        let mut buf = vec![0; r.output_buffer_size()];
        r.next_frame(&mut buf).unwrap();
        assert_eq!(&buf[0..4], &[0, 255, 0, 255]); // top-left green
        assert_eq!(&buf[8..12], &[255, 0, 0, 255]); // bottom-left red
    }

    #[test]
    fn json_detection() {
        assert_eq!(text_ext("{\"a\": 1}"), "json");
        assert_eq!(text_ext("[1, 2]"), "json");
        assert_eq!(text_ext("{not json}"), "txt");
        assert_eq!(text_ext("hello"), "txt");
    }
}
