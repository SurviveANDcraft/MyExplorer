//! Executes one job: a walker enumerates sources (creating folders as it goes and counting
//! totals) and feeds files to N copy workers. Moves on one volume are renames.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crossbeam_channel::{bounded, Receiver, Sender};
use parking_lot::Mutex;
use windows::Win32::Storage::FileSystem::{
    CopyFile2, CreateDirectoryExW, CreateDirectoryW, DeleteFileW, MoveFileExW, RemoveDirectoryW,
    SetFileAttributesW, COPYFILE2_CALLBACK_CHUNK_FINISHED, COPYFILE2_EXTENDED_PARAMETERS, COPYFILE2_MESSAGE,
    COPYFILE2_MESSAGE_ACTION, COPYFILE2_PROGRESS_CANCEL, COPYFILE2_PROGRESS_CONTINUE, COPY_FILE_FAIL_IF_EXISTS,
    COPY_FILE_NO_BUFFERING, FILE_FLAGS_AND_ATTRIBUTES, MOVEFILE_REPLACE_EXISTING, MOVE_FILE_FLAGS,
};
use windows_core::PCWSTR;

use super::{bump, drives, FileError, Job, Mode, Res, Resolutions, Top};
use crate::error::AppError;
use crate::fs::for_each_entry;
use crate::util::*;

/// `\\?\` form so any path length works (no MAX_PATH), for the Win32 calls below.
pub fn ext(p: &str) -> Vec<u16> {
    let s = if p.starts_with("\\\\?\\") {
        p.to_string()
    } else if let Some(unc) = p.strip_prefix("\\\\") {
        format!("\\\\?\\UNC\\{unc}")
    } else {
        format!("\\\\?\\{p}")
    };
    wide(&s)
}

fn last_error() -> u32 {
    // SAFETY: trivially safe.
    unsafe { windows::Win32::Foundation::GetLastError().0 }
}

fn code_of(e: &windows_core::Error) -> u32 {
    let c = win32_code(e);
    if c != 0 {
        c
    } else {
        last_error()
    }
}

const ERROR_FILE_EXISTS: u32 = 80;
const ERROR_ALREADY_EXISTS: u32 = 183;
const ERROR_NOT_SAME_DEVICE: u32 = 17;
const ERROR_ACCESS_DENIED: u32 = 5;
const ERROR_REQUEST_ABORTED: u32 = 1235;
const ERROR_CANCELLED: u32 = 1223;
const ERROR_DISK_FULL: u32 = 112;
const ERROR_HANDLE_DISK_FULL: u32 = 39;
const ERROR_PATH_NOT_FOUND: u32 = 3;

struct Item {
    src: String,
    dst: String,
    size: u64,
    /// Overwrite an existing destination (through a temp file, so cancel never loses it).
    replace: bool,
    /// Fresh creation inside a folder that already existed: undo needs it listed.
    record: bool,
    /// Top-level item: an access-denied destination hands the job to the shell (elevation).
    top: bool,
    /// Inside a junction/symlink being moved: copy, but never delete the link target's files.
    keep_source: bool,
}

struct Run<'a> {
    job: &'a Job,
    mode: Mode,
    res: Resolutions,
    skip_identical: bool,
    unbuffered_from: u64,
    dest_volume: String,
    errors: Mutex<Vec<FileError>>,
    retry: Mutex<Vec<(String, String)>>,
    fresh: Mutex<Vec<(String, String)>>,
    /// Source folders to remove after a move, children before parents.
    remove_dirs: Mutex<Vec<String>>,
    /// Top-level sources whose destination needs administrator rights.
    elevate: Mutex<Vec<String>>,
    disk_full: AtomicBool,
}

impl Run<'_> {
    fn fail(&self, src: &str, dst: &str, code: u32, retryable: bool) {
        let e = AppError::from_win32(code, "");
        let message = match code {
            ERROR_DISK_FULL | ERROR_HANDLE_DISK_FULL => "Not enough free space".to_string(),
            206 => "The path is too long".to_string(),
            _ => e.message,
        };
        self.errors.lock().push(FileError { path: src.to_string(), dest: dst.to_string(), code: e.code, message });
        if retryable {
            self.retry.lock().push((src.to_string(), dst.to_string()));
        }
        bump();
    }
    fn processed(&self, files: u64, bytes: u64) {
        self.job.done_files.fetch_add(files, Ordering::Relaxed);
        self.job.done_bytes.fetch_add(bytes, Ordering::Relaxed);
    }
    fn count(&self, files: u64, bytes: u64) {
        self.job.total_files.fetch_add(files, Ordering::Relaxed);
        self.job.total_bytes.fetch_add(bytes, Ordering::Relaxed);
    }
    fn set_current(&self, p: &str) {
        let mut g = self.job.inner.lock();
        g.current.clear();
        g.current.push_str(file_name(p));
    }
}

pub fn execute(job: &Arc<Job>) {
    let (tops, res, skip_identical, strategy) = {
        let mut g = job.inner.lock();
        let res = std::mem::replace(&mut g.res, Resolutions { default: Res::Keep, map: HashMap::new() });
        (g.tops.clone(), res, g.skip_identical, g.strategy.clone())
    };
    let dest_volume = tops.first().map(|t| drives::info(&t.dst).volume).unwrap_or_default();
    let run = Run {
        job,
        mode: job.mode,
        res,
        skip_identical,
        unbuffered_from: strategy.unbuffered_from,
        dest_volume,
        errors: Mutex::new(Vec::new()),
        retry: Mutex::new(Vec::new()),
        fresh: Mutex::new(Vec::new()),
        remove_dirs: Mutex::new(Vec::new()),
        elevate: Mutex::new(Vec::new()),
        disk_full: AtomicBool::new(false),
    };
    // Totals from the index right away (it already knows every folder's contents); the walk
    // below replaces them with exact numbers as it goes.
    let hint_tops: Vec<String> = tops.iter().map(|t| t.src.clone()).collect();
    let hj = job.clone();
    std::thread::spawn(move || index_hint(&hj, &hint_tops));

    let (tx, rx) = bounded::<Item>(16_384);
    std::thread::scope(|s| {
        for _ in 0..strategy.parallel.max(1) {
            let rx = rx.clone();
            let run = &run;
            s.spawn(move || worker(run, rx));
        }
        drop(rx);
        for t in &tops {
            if !job.wait_if_paused() {
                break;
            }
            top(&run, t, &tx);
        }
        drop(tx);
        job.counting.store(false, Ordering::Relaxed);
        bump();
    });

    if run.mode == Mode::Move {
        for d in run.remove_dirs.lock().iter() {
            let w = ext(d);
            // SAFETY: null-terminated path. Fails harmlessly while the folder still has files.
            unsafe {
                if RemoveDirectoryW(PCWSTR(w.as_ptr())).is_err() && last_error() == ERROR_ACCESS_DENIED {
                    let _ = SetFileAttributesW(PCWSTR(w.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(FA_NORMAL));
                    let _ = RemoveDirectoryW(PCWSTR(w.as_ptr()));
                }
            }
        }
    }

    // Destinations that need administrator rights: the shell shows its elevation prompt.
    let elevate = std::mem::take(&mut *run.elevate.lock());
    let mut shell_dests = Vec::new();
    if !elevate.is_empty() && !job.cancelled() {
        let mode = if run.mode == Mode::Move { "move" } else { "copy" };
        {
            job.inner.lock().current = "Waiting for permission…".into();
        }
        bump();
        match tauri::async_runtime::block_on(crate::shellops::transfer(elevate.clone(), &job.dest_dir, mode)) {
            Ok(r) => shell_dests = r.dest_paths,
            Err(e) if e.code == "cancelled" => {
                for s in &elevate {
                    run.errors.lock().push(FileError {
                        path: s.clone(),
                        dest: join(&job.dest_dir, file_name(s)),
                        code: "access_denied",
                        message: "Administrator permission was not given".into(),
                    });
                }
            }
            Err(e) => {
                for s in &elevate {
                    run.errors.lock().push(FileError {
                        path: s.clone(),
                        dest: join(&job.dest_dir, file_name(s)),
                        code: e.code,
                        message: e.message.clone(),
                    });
                }
            }
        }
    }

    let mut g = job.inner.lock();
    g.errors = std::mem::take(&mut *run.errors.lock());
    g.retry = std::mem::take(&mut *run.retry.lock());
    g.fresh = std::mem::take(&mut *run.fresh.lock());
    if job.cancelled() {
        // Folders this job created that stayed empty are clutter: remove them (never non-empty ones).
        for (_, d) in g.fresh.iter() {
            prune_empty(&ext(d), 0);
        }
        g.fresh.retain(|(_, d)| crate::fs::attributes(d).is_some());
    }
    if run.disk_full.load(Ordering::Relaxed) {
        let drive = drives::volume_root(&job.dest_dir);
        g.aborted = Some(format!("{drive} is full"));
    }
    let elevated: Vec<String> = elevate.iter().map(|s| s.to_lowercase()).collect();
    let mut dests: Vec<String> = g
        .tops
        .iter()
        .filter(|t| !elevated.contains(&t.src.to_lowercase()))
        .map(|t| t.dst.clone())
        .filter(|d| crate::fs::attributes(d).is_some())
        .collect();
    // Keep-both renames chosen during the run.
    for (_, d) in g.fresh.iter() {
        if parent_of(d).is_some_and(|p| p.eq_ignore_ascii_case(&job.dest_dir)) && !dests.iter().any(|x| x.eq_ignore_ascii_case(d)) {
            dests.push(d.clone());
        }
    }
    dests.extend(shell_dests);
    g.dest_paths = dests;
}

/// Remove `dir` and its subfolders bottom-up while they are empty. Links are not followed;
/// RemoveDirectoryW refuses non-empty folders, so files are never touched.
fn prune_empty(dir: &[u16], depth: u32) {
    let path = String::from_utf16_lossy(dir.strip_suffix(&[0]).unwrap_or(dir));
    if depth > 128 || !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
        return;
    }
    if let Ok(rd) = std::fs::read_dir(&path) {
        for e in rd.flatten() {
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                prune_empty(&ext(&e.path().to_string_lossy()), depth + 1);
            }
        }
    }
    // SAFETY: null-terminated path.
    unsafe {
        let _ = RemoveDirectoryW(PCWSTR(dir.as_ptr()));
    }
}

pub(super) fn index_hint(job: &Job, srcs: &[String]) {
    let (mut files, mut bytes) = (0u64, 0u64);
    for s in srcs {
        match crate::fs::attr_data(s) {
            Some(a) if a.dwFileAttributes & FA_DIRECTORY == 0 => {
                files += 1;
                bytes += ((a.nFileSizeHigh as u64) << 32) | a.nFileSizeLow as u64;
            }
            Some(_) => match crate::index::child_sizes(s) {
                Some(kids) => {
                    for (_, _, t) in kids {
                        files += t.files;
                        bytes += t.size;
                    }
                }
                None => return, // not covered by the index: counting while copying is all we have
            },
            None => {}
        }
        if !job.counting.load(Ordering::Relaxed) {
            return;
        }
    }
    job.hint_files.store(files, Ordering::Relaxed);
    job.hint_bytes.store(bytes, Ordering::Relaxed);
    bump();
}

fn is_link(attrs: u32, tag: u32) -> bool {
    attrs & FA_REPARSE != 0 && attrs_to_flags(attrs, Some(tag)) & F_LINK != 0
}

fn ensure_parent(dst: &str) {
    if let Some(p) = parent_of(dst) {
        if crate::fs::attributes(p).is_none() {
            let _ = std::fs::create_dir_all(long_path(p));
        }
    }
}

fn top(run: &Run, t: &Top, tx: &Sender<Item>) {
    let Some(sa) = crate::fs::attr_data(&t.src) else {
        run.fail(&t.src, &t.dst, 2, false);
        return;
    };
    ensure_parent(&t.dst);
    let src_dir = sa.dwFileAttributes & FA_DIRECTORY != 0;
    #[cfg(test)]
    let forced = super::FORCE_COPY.with(|f| f.get());
    #[cfg(not(test))]
    let forced = false;
    if run.mode == Mode::Move && !forced && drives::info(&t.src).volume == run.dest_volume {
        match rename(run, &t.src, &t.dst, src_dir, true) {
            Renamed::Done => return,
            Renamed::NotSameDevice => {} // e.g. a mount point inside the volume: copy instead
        }
    }
    let size = ((sa.nFileSizeHigh as u64) << 32) | sa.nFileSizeLow as u64;
    if !src_dir {
        file(run, &t.src, &t.dst, size, crate::fs::attributes(&t.dst), true, false, false, tx);
        return;
    }
    let link = attrs_to_flags(sa.dwFileAttributes, None) & F_LINK != 0;
    match crate::fs::attributes(&t.dst) {
        Some(a) if a & FA_DIRECTORY != 0 => walk(run, &t.src, &t.dst, true, link, 0, tx),
        existing => {
            let mut dst = t.dst.clone();
            if existing.is_some() {
                // A file where the folder should go: never replaced by a folder.
                if run.res.get(&dst) == Res::Skip {
                    return;
                }
                dst = crate::shellops::unique_path(parent_of(&dst).unwrap_or(""), file_name(&dst), true);
            }
            match mkdir(&t.src, &dst, sa.dwFileAttributes) {
                Ok(_) => {}
                Err(ERROR_ACCESS_DENIED) => {
                    run.elevate.lock().push(t.src.clone());
                    return;
                }
                Err(c) => {
                    run.fail(&t.src, &dst, c, false);
                    return;
                }
            }
            run.fresh.lock().push((t.src.clone(), dst.clone()));
            walk(run, &t.src, &dst, false, link, 0, tx);
        }
    }
}

/// Create `dst` like `src` (attributes, streams, compression) unless `src` is a reparse point.
/// Ok(true) = it already existed.
fn mkdir(src: &str, dst: &str, src_attrs: u32) -> Result<bool, u32> {
    let (ws, wd) = (ext(src), ext(dst));
    // SAFETY: null-terminated paths.
    let r = unsafe {
        if src_attrs & FA_REPARSE == 0 {
            CreateDirectoryExW(PCWSTR(ws.as_ptr()), PCWSTR(wd.as_ptr()), None)
        } else {
            CreateDirectoryW(PCWSTR(wd.as_ptr()), None).inspect(|_| {
                let keep = src_attrs & (FA_HIDDEN | FA_SYSTEM | FA_READONLY);
                if keep != 0 {
                    let _ = SetFileAttributesW(PCWSTR(wd.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(keep));
                }
            })
        }
    };
    match r {
        Ok(()) => Ok(false),
        Err(e) => match code_of(&e) {
            ERROR_ALREADY_EXISTS => Ok(true),
            c => Err(c),
        },
    }
}

#[allow(clippy::too_many_arguments)]
fn file(
    run: &Run,
    src: &str,
    dst: &str,
    size: u64,
    dest_attrs: Option<u32>,
    top: bool,
    in_merge: bool,
    keep_source: bool,
    tx: &Sender<Item>,
) {
    run.count(1, size);
    let mut dst = dst.to_string();
    let mut replace = false;
    let mut record = top || in_merge;
    if let Some(da) = dest_attrs {
        match run.res.get(&dst) {
            Res::Skip => {
                run.processed(1, size);
                return;
            }
            Res::Replace if da & FA_DIRECTORY == 0 => {
                replace = true;
                // A replaced file can't be un-replaced, but a moved one can go back where it was.
                record = run.mode == Mode::Move;
            }
            _ => {
                dst = crate::shellops::unique_path(parent_of(&dst).unwrap_or(""), file_name(&dst), false);
                record = true;
            }
        }
    }
    let _ = tx.send(Item { src: src.to_string(), dst, size, replace, record, top, keep_source });
}

/// Enumerate `src` into `dst` (already created). `merged`: `dst` existed before the job.
#[allow(clippy::too_many_arguments)]
fn walk(run: &Run, src: &str, dst: &str, merged: bool, in_link: bool, depth: u32, tx: &Sender<Item>) {
    if depth > 128 || !run.job.wait_if_paused() {
        return;
    }
    let mut files: Vec<(String, u64)> = Vec::new();
    let mut dirs: Vec<(String, u32, u32)> = Vec::new();
    if let Err(e) = for_each_entry(src, |e| {
        let name = String::from_utf16_lossy(e.name);
        if e.attrs & FA_DIRECTORY != 0 {
            dirs.push((name, e.attrs, e.tag));
        } else {
            files.push((name, e.size));
        }
    }) {
        let code = match e.code {
            "access_denied" => ERROR_ACCESS_DENIED,
            "not_found" => ERROR_PATH_NOT_FOUND,
            _ => 1117,
        };
        run.fail(src, dst, code, false);
        return;
    }
    let existing: HashMap<String, u32> = if merged {
        let mut m = HashMap::new();
        let _ = for_each_entry(dst, |e| {
            m.insert(String::from_utf16_lossy(e.name).to_lowercase(), e.attrs);
        });
        m
    } else {
        HashMap::new()
    };
    for (name, size) in files {
        if run.job.cancelled() {
            return;
        }
        let d = join(dst, &name);
        let ex = if merged { existing.get(&name.to_lowercase()).copied() } else { None };
        file(run, &join(src, &name), &d, size, ex, false, merged, in_link, tx);
    }
    for (name, attrs, tag) in dirs {
        if !run.job.wait_if_paused() {
            return;
        }
        let s = join(src, &name);
        let link = is_link(attrs, tag);
        let d = join(dst, &name);
        match existing.get(&name.to_lowercase()).copied() {
            Some(a) if a & FA_DIRECTORY != 0 => walk(run, &s, &d, true, in_link || link, depth + 1, tx),
            other => {
                let mut d = d;
                if other.is_some() {
                    if run.res.get(&d) == Res::Skip {
                        continue;
                    }
                    d = crate::shellops::unique_path(dst, &name, true);
                }
                match mkdir(&s, &d, attrs) {
                    Ok(_) => {
                        if merged {
                            run.fresh.lock().push((s.clone(), d.clone()));
                        }
                        walk(run, &s, &d, false, in_link || link, depth + 1, tx);
                    }
                    Err(c) => run.fail(&s, &d, c, false),
                }
            }
        }
    }
    // Removing a link removes only the link; folders inside a link belong to its target.
    if run.mode == Mode::Move && !in_link {
        run.remove_dirs.lock().push(src.to_string());
    }
}

fn worker(run: &Run, rx: Receiver<Item>) {
    for it in rx {
        if !run.job.wait_if_paused() || run.disk_full.load(Ordering::Relaxed) {
            continue; // drain
        }
        run.set_current(&it.src);
        copy_item(run, it);
        bump();
    }
}

struct Cb<'a> {
    job: &'a Job,
    last: u64,
}

unsafe extern "system" fn progress(msg: *const COPYFILE2_MESSAGE, ctx: *const core::ffi::c_void) -> COPYFILE2_MESSAGE_ACTION {
    // SAFETY: ctx is the &mut Cb passed for this CopyFile2 call, alive until it returns;
    // msg is valid for the duration of the callback.
    let (cb, m) = unsafe { (&mut *(ctx as *mut Cb), &*msg) };
    if m.Type == COPYFILE2_CALLBACK_CHUNK_FINISHED {
        // SAFETY: the ChunkFinished member is the active one for this message type.
        let done = unsafe { m.Info.ChunkFinished.uliTotalBytesTransferred };
        if done > cb.last {
            cb.job.done_bytes.fetch_add(done - cb.last, Ordering::Relaxed);
            cb.last = done;
        }
    }
    if !cb.job.wait_if_paused() {
        return COPYFILE2_PROGRESS_CANCEL;
    }
    COPYFILE2_PROGRESS_CONTINUE
}

/// CopyFile2 with progress, pause and cancel. Err(win32 code).
fn copy_file(job: &Job, src: &str, dst: &str, unbuffered: bool, cb: &mut Cb) -> Result<(), u32> {
    let (ws, wd) = (ext(src), ext(dst));
    let mut flags = COPY_FILE_FAIL_IF_EXISTS.0;
    if unbuffered {
        flags |= COPY_FILE_NO_BUFFERING.0;
    }
    let params = COPYFILE2_EXTENDED_PARAMETERS {
        dwSize: std::mem::size_of::<COPYFILE2_EXTENDED_PARAMETERS>() as u32,
        dwCopyFlags: windows::Win32::Storage::FileSystem::COPYFILE_FLAGS(flags),
        pfCancel: job.cancel.as_ptr() as *mut windows_core::BOOL,
        pProgressRoutine: Some(progress),
        pvCallbackContext: cb as *mut Cb as *mut core::ffi::c_void,
    };
    // SAFETY: paths are null-terminated; params, the cancel flag and cb outlive the call.
    let r = unsafe { CopyFile2(PCWSTR(ws.as_ptr()), PCWSTR(wd.as_ptr()), Some(&params)) };
    r.map_err(|e| {
        let c = win32_code(&e);
        if c == 0 {
            // Non-Win32 HRESULT (e.g. a cancelled cloud download): report as a generic failure.
            if e.code().0 as u32 == 0x8007_04D3 { ERROR_REQUEST_ABORTED } else { 1117 }
        } else {
            c
        }
    })
}

fn same_file(src: &str, dst: &str) -> bool {
    match (crate::fs::attr_data(src), crate::fs::attr_data(dst)) {
        (Some(a), Some(b)) => {
            let size = |d: &windows::Win32::Storage::FileSystem::WIN32_FILE_ATTRIBUTE_DATA| ((d.nFileSizeHigh as u64) << 32) | d.nFileSizeLow as u64;
            let mt = |d: &windows::Win32::Storage::FileSystem::WIN32_FILE_ATTRIBUTE_DATA| ft_to_ms(d.ftLastWriteTime.dwLowDateTime, d.ftLastWriteTime.dwHighDateTime);
            size(&a) == size(&b) && (mt(&a) - mt(&b)).abs() < 2_000
        }
        _ => false,
    }
}

fn delete_file(p: &str) -> Result<(), u32> {
    let w = ext(p);
    // SAFETY: null-terminated path.
    unsafe {
        if DeleteFileW(PCWSTR(w.as_ptr())).is_ok() {
            return Ok(());
        }
        let c = last_error();
        if c == ERROR_ACCESS_DENIED {
            // Read-only files: clear the flag and try again (what Explorer does).
            if crate::fs::attributes(p).is_some_and(|a| a & FA_READONLY != 0) {
                let _ = SetFileAttributesW(PCWSTR(w.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(FA_NORMAL));
                if DeleteFileW(PCWSTR(w.as_ptr())).is_ok() {
                    return Ok(());
                }
            }
        }
        Err(last_error().max(c))
    }
}

/// Can we create entries in `dir`? Asked only after an access-denied error, to tell a
/// protected location (needs elevation) from a locked or protected item.
fn writable(dir: &str) -> bool {
    let probe = join(dir, &format!(".mx-probe-{}", std::process::id()));
    let w = ext(&probe);
    // SAFETY: null-terminated path; the probe folder is removed right away.
    unsafe {
        if CreateDirectoryW(PCWSTR(w.as_ptr()), None).is_ok() {
            let _ = RemoveDirectoryW(PCWSTR(w.as_ptr()));
            true
        } else {
            last_error() == ERROR_ALREADY_EXISTS
        }
    }
}

fn copy_item(run: &Run, it: Item) {
    let job = run.job;
    if run.skip_identical && same_file(&it.src, &it.dst) {
        finish_moved(run, &it, &it.dst);
        run.processed(1, it.size);
        return;
    }
    let mut dst = it.dst.clone();
    let mut record = it.record;
    let target = if it.replace { format!("{}.mxpart", it.dst) } else { dst.clone() };
    let unbuffered = it.size >= run.unbuffered_from;
    let mut cb = Cb { job, last: 0 };
    let mut r = copy_file(job, &it.src, &target, unbuffered, &mut cb);
    if r == Err(ERROR_FILE_EXISTS) || r == Err(ERROR_ALREADY_EXISTS) {
        if it.replace {
            // A stale temp file from an interrupted run.
            let _ = delete_file(&target);
        } else {
            // Appeared after the plan was made: keep both, never overwrite unasked.
            dst = crate::shellops::unique_path(parent_of(&dst).unwrap_or(""), file_name(&dst), false);
            record = true;
        }
        cb.last = 0;
        r = copy_file(job, &it.src, if it.replace { &target } else { &dst }, unbuffered, &mut cb);
    }
    match r {
        Ok(()) => {
            if it.replace {
                let (wt, wd) = (ext(&target), ext(&dst));
                // SAFETY: null-terminated paths.
                let ok = unsafe {
                    let _ = SetFileAttributesW(PCWSTR(wd.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(FA_NORMAL));
                    MoveFileExW(PCWSTR(wt.as_ptr()), PCWSTR(wd.as_ptr()), MOVE_FILE_FLAGS(MOVEFILE_REPLACE_EXISTING.0))
                };
                if let Err(e) = ok {
                    let c = code_of(&e);
                    let _ = delete_file(&target);
                    run.fail(&it.src, &dst, c, true);
                    run.processed(1, it.size.saturating_sub(cb.last));
                    return;
                }
            }
            if record {
                run.fresh.lock().push((it.src.clone(), dst.clone()));
            }
            finish_moved(run, &it, &dst);
            run.processed(1, it.size.saturating_sub(cb.last));
        }
        Err(code) => {
            // Never leave a partial file: CopyFile2 removes it, but make sure.
            if crate::fs::attributes(&target).is_some() && (it.replace || code != ERROR_FILE_EXISTS) && code != ERROR_ACCESS_DENIED {
                let _ = delete_file(&target);
            }
            // Undo the bytes counted for this file; count it as processed below.
            job.done_bytes.fetch_sub(cb.last.min(job.done_bytes.load(Ordering::Relaxed)), Ordering::Relaxed);
            run.processed(1, it.size);
            if job.cancelled() || code == ERROR_REQUEST_ABORTED || code == ERROR_CANCELLED {
                return;
            }
            if it.top && code == ERROR_ACCESS_DENIED && !writable(parent_of(&dst).unwrap_or("")) {
                run.elevate.lock().push(it.src.clone());
                return;
            }
            if code == ERROR_DISK_FULL || code == ERROR_HANDLE_DISK_FULL {
                // Nothing else will fit: stop here; Retry resumes once there's space.
                run.disk_full.store(true, Ordering::Relaxed);
                if run.errors.lock().iter().any(|e| e.message == "Not enough free space") {
                    return;
                }
            }
            run.fail(&it.src, &dst, code, true);
        }
    }
}

/// After a successful copy in a move: remove the original.
fn finish_moved(run: &Run, it: &Item, dst: &str) {
    if run.mode != Mode::Move || it.keep_source {
        return;
    }
    if let Err(c) = delete_file(&it.src) {
        let e = AppError::from_win32(c, "");
        run.errors.lock().push(FileError {
            path: it.src.clone(),
            dest: dst.to_string(),
            code: e.code,
            message: format!("Copied, but the original couldn't be removed: {}", e.message),
        });
        bump();
    }
}

enum Renamed {
    Done,
    NotSameDevice,
}

/// Same-volume move: a rename; folders that already exist at the destination merge.
fn rename(run: &Run, src: &str, dst: &str, src_dir: bool, top: bool) -> Renamed {
    if !run.job.wait_if_paused() {
        return Renamed::Done;
    }
    let existing = crate::fs::attributes(dst);
    let (ws, wd) = (ext(src), ext(dst));
    match existing {
        None => {
            run.count(1, 0);
            run.set_current(src);
            // SAFETY: null-terminated paths.
            match unsafe { MoveFileExW(PCWSTR(ws.as_ptr()), PCWSTR(wd.as_ptr()), MOVE_FILE_FLAGS(0)) } {
                Ok(()) => {
                    run.fresh.lock().push((src.to_string(), dst.to_string()));
                }
                Err(e) => {
                    let c = code_of(&e);
                    if c == ERROR_NOT_SAME_DEVICE {
                        run.job.total_files.fetch_sub(1, Ordering::Relaxed);
                        return Renamed::NotSameDevice;
                    }
                    if top && c == ERROR_ACCESS_DENIED && (!writable(parent_of(dst).unwrap_or("")) || !writable(parent_of(src).unwrap_or(""))) {
                        run.elevate.lock().push(src.to_string());
                    } else {
                        run.fail(src, dst, c, true);
                    }
                }
            }
            run.processed(1, 0);
            bump();
            Renamed::Done
        }
        Some(da) if src_dir && da & FA_DIRECTORY != 0 => {
            // Merge: move the children, then drop the emptied source folder.
            let mut kids: Vec<(String, bool)> = Vec::new();
            let _ = for_each_entry(src, |e| kids.push((String::from_utf16_lossy(e.name), e.attrs & FA_DIRECTORY != 0)));
            for (name, d) in kids {
                if run.job.cancelled() {
                    return Renamed::Done;
                }
                if let Renamed::NotSameDevice = rename(run, &join(src, &name), &join(dst, &name), d, false) {
                    run.fail(&join(src, &name), &join(dst, &name), ERROR_NOT_SAME_DEVICE, false);
                }
            }
            // SAFETY: null-terminated path; fails harmlessly if something stayed behind.
            unsafe {
                let _ = RemoveDirectoryW(PCWSTR(ws.as_ptr()));
            }
            Renamed::Done
        }
        Some(da) => {
            run.count(1, 0);
            let same_kind = src_dir == (da & FA_DIRECTORY != 0);
            let r = run.res.get(dst);
            let result = match r {
                Res::Skip => Ok(None),
                Res::Replace if same_kind && !src_dir => {
                    // SAFETY: null-terminated paths.
                    unsafe {
                        let _ = SetFileAttributesW(PCWSTR(wd.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(FA_NORMAL));
                        MoveFileExW(PCWSTR(ws.as_ptr()), PCWSTR(wd.as_ptr()), MOVE_FILE_FLAGS(MOVEFILE_REPLACE_EXISTING.0))
                    }
                    .map(|_| Some(dst.to_string()))
                }
                _ => {
                    let alt = crate::shellops::unique_path(parent_of(dst).unwrap_or(""), file_name(dst), src_dir);
                    let wa = ext(&alt);
                    // SAFETY: null-terminated paths.
                    unsafe { MoveFileExW(PCWSTR(ws.as_ptr()), PCWSTR(wa.as_ptr()), MOVE_FILE_FLAGS(0)) }.map(|_| Some(alt))
                }
            };
            match result {
                Ok(Some(alt)) => run.fresh.lock().push((src.to_string(), alt)),
                Ok(None) => {}
                Err(e) => {
                    let c = code_of(&e);
                    if c == ERROR_NOT_SAME_DEVICE {
                        run.job.total_files.fetch_sub(1, Ordering::Relaxed);
                        return Renamed::NotSameDevice;
                    }
                    run.fail(src, dst, c, true);
                }
            }
            run.processed(1, 0);
            bump();
            Renamed::Done
        }
    }
}
