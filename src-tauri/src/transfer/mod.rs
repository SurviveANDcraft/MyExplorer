//! MyExplorer's own copy/move engine with one in-app queue.
//!
//! - Files are copied with `CopyFile2` (timestamps, attributes, alternate streams, block
//!   cloning and copy offload all handled by Windows); same-volume moves are renames.
//! - The strategy comes from facts about the drives (`drives`): several files in flight on
//!   SSD / network, one at a time on spinning disks and USB, sequential when unknown.
//! - Jobs touching the same physical disk run one after another; unrelated drives in parallel.
//! - Conflicts are found before a job starts (`plan`) and answered once; nothing stops midway.
//! - Per-file errors are collected and offered for retry at the end. A destination that needs
//!   administrator rights is handed to the shell (`IFileOperation`) so the elevation prompt works.
//! - Progress is pushed to the UI as `transfer:update`, at most ~10 times a second.

pub mod delete;
pub mod drives;
mod plan;
mod run;
#[cfg(test)]
mod bench;
#[cfg(test)]
mod delete_bench;
#[cfg(test)]
mod delete_tests;
#[cfg(test)]
mod tests;

#[cfg(test)]
thread_local! {
    /// Tests: treat same-volume moves like cross-volume ones (copy, then remove sources).
    pub static FORCE_COPY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::util::{file_name, now_ms, parent_of};

pub use plan::Conflict;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Copy,
    Move,
    /// Permanent delete (MyExplorer's engine).
    Delete,
    /// Move to the Recycle Bin (Windows' shell does the work).
    Recycle,
}

/// Answer to a conflict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Res {
    Replace,
    Skip,
    Keep,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    /// Waiting for the user to answer conflicts.
    Conflicts,
    Queued,
    Running,
    Paused,
    Done,
    Cancelled,
}

impl State {
    fn finished(self) -> bool {
        matches!(self, State::Done | State::Cancelled)
    }
}

/// Why the job exists: a user transfer, or the undo stack replaying one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    User,
    Undo,
    Redo,
}

/// One top-level item: `src` goes to exactly `dst` (full path).
#[derive(Clone, Debug)]
pub struct Top {
    pub src: String,
    pub dst: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileError {
    pub path: String,
    pub dest: String,
    pub code: &'static str,
    pub message: String,
}

#[derive(Clone, Debug, Default)]
pub struct Strategy {
    /// Files in flight at once.
    pub parallel: usize,
    /// Physical resources (disks, servers) the job occupies while running.
    pub disks: Vec<String>,
    /// Shown in the panel, e.g. "SSD → USB drive · one at a time".
    pub label: String,
    /// Large files bypass the cache (only where measured faster).
    pub unbuffered_from: u64,
}

pub struct Resolutions {
    pub default: Res,
    /// Lowercase destination path → answer.
    pub map: HashMap<String, Res>,
}

impl Resolutions {
    pub fn get(&self, dst: &str) -> Res {
        self.map.get(&dst.to_lowercase()).copied().unwrap_or(self.default)
    }
}

/// Mutable job data (behind one lock; touched per file, never per byte).
pub struct Inner {
    pub state: State,
    pub tops: Vec<Top>,
    pub res: Resolutions,
    pub conflicts: Vec<Conflict>,
    pub conflict_total: usize,
    /// Rerun copies that already exist with the same size and date (resume after "disk full").
    pub skip_identical: bool,
    pub errors: Vec<FileError>,
    /// Failed (src, dst) file pairs, for Retry.
    pub retry: Vec<(String, String)>,
    /// The job stopped early for this reason (e.g. disk full).
    pub aborted: Option<String>,
    pub current: String,
    pub strategy: Strategy,
    /// Final top-level destinations (for selecting them after a paste).
    pub dest_paths: Vec<String>,
    /// (src, dst) of everything this job created fresh: what undo removes / moves back.
    pub fresh: Vec<(String, String)>,
    pub undo_seq: Option<u64>,
    pub started: Option<Instant>,
    pub ended_ms: i64,
    pub run_ms: u64,
    samples: VecDeque<(Instant, u64, u64)>,
    speed: f64,
    fspeed: f64,
    eta_ms: Option<u64>,
    waiter: Option<tokio::sync::oneshot::Sender<()>>,
}

pub struct Job {
    pub id: u64,
    pub mode: Mode,
    pub origin: Origin,
    pub dest_dir: String,
    /// Read by CopyFile2 directly (pfCancel); 1 = cancel.
    pub cancel: AtomicI32,
    pub paused: AtomicBool,
    pub total_files: AtomicU64,
    pub total_bytes: AtomicU64,
    pub done_files: AtomicU64,
    pub done_bytes: AtomicU64,
    /// Totals from the search index, shown until counting catches up.
    pub hint_files: AtomicU64,
    pub hint_bytes: AtomicU64,
    pub counting: AtomicBool,
    pub inner: Mutex<Inner>,
}

impl Job {
    pub fn cancelled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed) != 0
    }
    /// Blocks while paused. Returns false once cancelled.
    pub fn wait_if_paused(&self) -> bool {
        while self.paused.load(Ordering::Relaxed) && !self.cancelled() {
            std::thread::sleep(Duration::from_millis(40));
        }
        !self.cancelled()
    }
}

static JOBS: LazyLock<Mutex<Vec<Arc<Job>>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static SEQ: AtomicU64 = AtomicU64::new(0);
static CHANGED: AtomicU64 = AtomicU64::new(0);
static EMITTER: AtomicBool = AtomicBool::new(false);

/// Something visible changed: the emitter sends an update on its next tick.
pub fn bump() {
    CHANGED.fetch_add(1, Ordering::Relaxed);
    if !EMITTER.load(Ordering::Acquire) && !EMITTER.swap(true, Ordering::AcqRel) {
        let _ = std::thread::Builder::new().name("transfer-events".into()).spawn(emitter);
    }
}

fn emitter() {
    let mut last = u64::MAX;
    let mut idle = 0u32;
    loop {
        std::thread::sleep(Duration::from_millis(100));
        let v = CHANGED.load(Ordering::Relaxed);
        let active = {
            let jobs = JOBS.lock();
            jobs.iter().any(|j| j.inner.lock().state == State::Running)
        };
        if v != last || active {
            last = v;
            idle = 0;
            crate::util::emit("transfer:update", views());
        } else {
            idle += 1;
            if idle > 50 {
                EMITTER.store(false, Ordering::Release);
                // A bump that raced with shutting down restarts us.
                if CHANGED.load(Ordering::Relaxed) != last && !EMITTER.swap(true, Ordering::AcqRel) {
                    continue;
                }
                return;
            }
        }
    }
}

// ── views (what the UI sees) ────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: u64,
    pub mode: Mode,
    pub origin: Origin,
    pub state: State,
    /// First top-level item's name.
    pub name: String,
    pub count: usize,
    pub src_dir: String,
    pub dest_dir: String,
    /// Folders whose listings change (sources' parents and destinations' parents).
    pub dirs: Vec<String>,
    pub total_files: u64,
    pub total_bytes: u64,
    pub done_files: u64,
    pub done_bytes: u64,
    /// Totals are still growing (the walk hasn't finished).
    pub counting: bool,
    pub bytes_per_sec: f64,
    /// Items per second (what matters for deletes).
    pub files_per_sec: f64,
    pub eta_ms: Option<u64>,
    pub current: String,
    pub errors: Vec<FileError>,
    pub error_count: usize,
    pub conflict_count: usize,
    pub aborted: Option<String>,
    pub strategy: String,
    pub dest_paths: Vec<String>,
    pub can_undo: bool,
    pub can_retry: bool,
    pub run_ms: u64,
    pub ended_at: i64,
}

fn view(j: &Job) -> JobView {
    let mut g = j.inner.lock();
    let counting = j.counting.load(Ordering::Relaxed);
    let (mut tf, mut tb) = (j.total_files.load(Ordering::Relaxed), j.total_bytes.load(Ordering::Relaxed));
    if counting {
        tf = tf.max(j.hint_files.load(Ordering::Relaxed));
        tb = tb.max(j.hint_bytes.load(Ordering::Relaxed));
    }
    let (df, db) = (j.done_files.load(Ordering::Relaxed), j.done_bytes.load(Ordering::Relaxed));
    // Speed over the last ~3 s; time left from whichever of bytes / files is slower to finish.
    if g.state == State::Running {
        let now = Instant::now();
        g.samples.push_back((now, db, df));
        while g.samples.len() > 2 && now.duration_since(g.samples[0].0) > Duration::from_secs(3) {
            g.samples.pop_front();
        }
        let (t0, b0, f0) = g.samples[0];
        let dt = now.duration_since(t0).as_secs_f64();
        if dt >= 0.5 {
            let rb = (db - b0) as f64 / dt;
            let rf = (df - f0) as f64 / dt;
            g.speed = if g.speed == 0.0 { rb } else { g.speed * 0.6 + rb * 0.4 };
            g.fspeed = if g.fspeed == 0.0 { rf } else { g.fspeed * 0.6 + rf * 0.4 };
            let have_totals = !counting || j.hint_files.load(Ordering::Relaxed) > 0;
            let by_bytes = (rb > 0.0).then(|| tb.saturating_sub(db) as f64 / rb);
            let by_files = (rf > 0.0).then(|| tf.saturating_sub(df) as f64 / rf);
            g.eta_ms = match (have_totals, by_bytes, by_files) {
                (true, Some(a), Some(b)) => Some((a.max(b) * 1000.0) as u64),
                (true, Some(a), None) => Some((a * 1000.0) as u64),
                (true, None, Some(b)) => Some((b * 1000.0) as u64),
                _ => None,
            };
        }
    } else if g.state != State::Paused {
        g.samples.clear();
        g.eta_ms = None;
    }
    let first = g.tops.first();
    let mut dirs: Vec<String> = Vec::new();
    let mut add = |p: Option<&str>| {
        if let Some(p) = p {
            if !dirs.iter().any(|d| d.eq_ignore_ascii_case(p)) && dirs.len() < 64 {
                dirs.push(p.to_string());
            }
        }
    };
    for t in g.tops.iter().take(64) {
        add(parent_of(&t.src));
        add(parent_of(&t.dst));
    }
    let run_ms = match (g.started, g.state.finished()) {
        (Some(s), false) => s.elapsed().as_millis() as u64,
        _ => g.run_ms,
    };
    let ok_undo = g.undo_seq.is_some_and(crate::shellops::undo_is_top);
    JobView {
        id: j.id,
        mode: j.mode,
        origin: j.origin,
        state: g.state,
        name: first.map(|t| file_name(&t.src).to_string()).unwrap_or_default(),
        count: g.tops.len(),
        src_dir: first.and_then(|t| parent_of(&t.src)).unwrap_or("").to_string(),
        dest_dir: j.dest_dir.clone(),
        dirs,
        total_files: tf,
        total_bytes: tb,
        done_files: df,
        done_bytes: db,
        counting,
        bytes_per_sec: if g.state == State::Running { g.speed } else { 0.0 },
        files_per_sec: if g.state == State::Running { g.fspeed } else { 0.0 },
        eta_ms: if g.state == State::Running { g.eta_ms } else { None },
        current: g.current.clone(),
        errors: g.errors.iter().take(200).cloned().collect(),
        error_count: g.errors.len(),
        conflict_count: g.conflict_total,
        aborted: g.aborted.clone(),
        strategy: g.strategy.label.clone(),
        dest_paths: g.dest_paths.iter().take(2_000).cloned().collect(),
        can_undo: ok_undo,
        can_retry: g.state.finished() && (!g.retry.is_empty() || g.aborted.is_some()),
        run_ms,
        ended_at: g.ended_ms,
    }
}

fn views() -> Vec<JobView> {
    let jobs: Vec<Arc<Job>> = JOBS.lock().clone();
    jobs.iter().map(|j| view(j)).collect()
}

fn find(id: u64) -> AppResult<Arc<Job>> {
    JOBS.lock()
        .iter()
        .find(|j| j.id == id)
        .cloned()
        .ok_or_else(|| AppError::not_found("This transfer is no longer listed"))
}

// ── scheduling ──────────────────────────────────────────────────────────────

/// Start every queued job whose disks are free. Order is respected per disk: a queued job
/// never overtakes an earlier one that shares a disk with it.
fn schedule() {
    let jobs = JOBS.lock().clone();
    let mut busy: HashSet<String> = HashSet::new();
    for j in &jobs {
        let g = j.inner.lock();
        if matches!(g.state, State::Running | State::Paused) {
            busy.extend(g.strategy.disks.iter().cloned());
        }
    }
    let mut blocked: HashSet<String> = HashSet::new();
    for j in &jobs {
        let mut g = j.inner.lock();
        if g.state != State::Queued {
            continue;
        }
        let disks = g.strategy.disks.clone();
        if disks.iter().any(|d| busy.contains(d) || blocked.contains(d)) {
            blocked.extend(disks);
            continue;
        }
        busy.extend(disks);
        g.state = if j.paused.load(Ordering::Relaxed) { State::Paused } else { State::Running };
        g.started = Some(Instant::now());
        drop(g);
        let j = j.clone();
        let _ = std::thread::Builder::new().name(format!("transfer-{}", j.id)).spawn(move || {
            match j.mode {
                Mode::Delete => delete::execute(&j),
                Mode::Recycle => delete::execute_recycle(&j),
                _ => run::execute(&j),
            }
            finish(&j);
            schedule();
        });
    }
    bump();
}

fn finish(j: &Arc<Job>) {
    let mut g = j.inner.lock();
    g.state = if j.cancelled() { State::Cancelled } else { State::Done };
    g.ended_ms = now_ms();
    g.run_ms = g.started.map(|s| s.elapsed().as_millis() as u64).unwrap_or(0);
    g.current.clear();
    j.counting.store(false, Ordering::Relaxed);
    let deleting = matches!(j.mode, Mode::Delete | Mode::Recycle);
    if j.origin == Origin::User && !g.fresh.is_empty() {
        let fresh = g.fresh.clone();
        g.undo_seq = Some(match j.mode {
            // (original path, its identity in the Recycle Bin)
            Mode::Recycle => crate::shellops::push_recycle_undo(fresh),
            _ => crate::shellops::push_transfer_undo(j.mode == Mode::Move, fresh, &j.dest_dir),
        });
    }
    if j.origin == Origin::User && !deleting {
        let srcs: Vec<(String, bool)> = g
            .tops
            .iter()
            .map(|t| (t.src.clone(), crate::fs::attributes(&t.dst).is_some_and(|a| a & crate::util::FA_DIRECTORY != 0)))
            .collect();
        crate::predict::record_transfer(&srcs, &j.dest_dir);
    }
    if let Some(w) = g.waiter.take() {
        let _ = w.send(());
    }
    let gone: Vec<String> = if deleting { g.tops.iter().map(|t| t.src.clone()).collect() } else { Vec::new() };
    drop(g);
    if !gone.is_empty() {
        // Search and folder sizes drop deleted items now, not when the watcher catches up.
        crate::index::forget(&gone);
        // (Many tops: their parents, below, cover the sizes that are still shown.)
        crate::dirsize::invalidate_many(&gone[..gone.len().min(64)]);
    }
    // Changes made outside a watched folder still need fresh sizes.
    let dirs: Vec<String> = view(j).dirs;
    crate::dirsize::invalidate_many(&dirs);
    bump();
}

fn new_job(mode: Mode, origin: Origin, dest_dir: String, tops: Vec<Top>, strategy: Strategy, state: State) -> Arc<Job> {
    let id = SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    Arc::new(Job {
        id,
        mode,
        origin,
        dest_dir,
        cancel: AtomicI32::new(0),
        paused: AtomicBool::new(false),
        total_files: AtomicU64::new(0),
        total_bytes: AtomicU64::new(0),
        done_files: AtomicU64::new(0),
        done_bytes: AtomicU64::new(0),
        hint_files: AtomicU64::new(0),
        hint_bytes: AtomicU64::new(0),
        counting: AtomicBool::new(true),
        inner: Mutex::new(Inner {
            state,
            tops,
            res: Resolutions { default: Res::Keep, map: HashMap::new() },
            conflicts: Vec::new(),
            conflict_total: 0,
            skip_identical: false,
            errors: Vec::new(),
            retry: Vec::new(),
            aborted: None,
            current: String::new(),
            strategy,
            dest_paths: Vec::new(),
            fresh: Vec::new(),
            undo_seq: None,
            started: None,
            ended_ms: 0,
            run_ms: 0,
            samples: VecDeque::new(),
            speed: 0.0,
            fspeed: 0.0,
            eta_ms: None,
            waiter: None,
        }),
    })
}

fn add_job(j: Arc<Job>) {
    let mut jobs = JOBS.lock();
    // Keep the list short: drop the oldest finished jobs.
    while jobs.len() >= 32 {
        match jobs.iter().position(|x| x.inner.lock().state.finished()) {
            Some(i) => {
                jobs.remove(i);
            }
            None => break,
        }
    }
    jobs.push(j);
}

// ── API used by the undo stack ──────────────────────────────────────────────

/// Run explicit (src → dst) pairs through the engine and wait (undo / redo of a transfer).
/// Existing destinations merge; clashing files keep both. Returns what was created.
pub async fn run_pairs(mode: Mode, origin: Origin, pairs: Vec<(String, String)>) -> AppResult<Vec<(String, String)>> {
    let pairs: Vec<(String, String)> = pairs.into_iter().filter(|(s, _)| crate::fs::attributes(s).is_some()).collect();
    if pairs.is_empty() {
        return Err(AppError::not_found("The items are no longer there"));
    }
    let dest_dir = parent_of(&pairs[0].1).unwrap_or("").to_string();
    let tops: Vec<Top> = pairs.into_iter().map(|(src, dst)| Top { src, dst }).collect();
    let strategy = tauri::async_runtime::spawn_blocking({
        let tops = tops.clone();
        move || plan::strategy(&tops, mode)
    })
    .await
    .map_err(|e| AppError::io(e.to_string()))?;
    let j = new_job(mode, origin, dest_dir, tops, strategy, State::Queued);
    let (tx, rx) = tokio::sync::oneshot::channel();
    j.inner.lock().waiter = Some(tx);
    add_job(j.clone());
    schedule();
    let _ = rx.await;
    let g = j.inner.lock();
    if j.cancelled() && g.fresh.is_empty() {
        return Err(AppError::cancelled());
    }
    if g.fresh.is_empty() {
        if let Some(e) = g.errors.first() {
            return Err(AppError::new(e.code, e.message.clone()));
        }
    }
    Ok(g.fresh.clone())
}

// ── commands ────────────────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartResult {
    /// None: nothing to do (e.g. moving items into the folder they're already in).
    pub job: Option<JobView>,
    pub conflicts: Vec<Conflict>,
}

#[tauri::command]
pub async fn transfer_start(paths: Vec<String>, dest_dir: String, mode: Mode) -> AppResult<StartResult> {
    let planned = tauri::async_runtime::spawn_blocking(move || plan::plan(&paths, &dest_dir, mode).map(|p| (p, dest_dir)))
        .await
        .map_err(|e| AppError::io(e.to_string()))??;
    let (p, dest_dir) = planned;
    if p.tops.is_empty() {
        return Ok(StartResult { job: None, conflicts: Vec::new() });
    }
    let state = if p.conflicts.is_empty() { State::Queued } else { State::Conflicts };
    let dest = crate::util::norm_path(&dest_dir);
    let j = new_job(mode, Origin::User, dest, p.tops, p.strategy, state);
    {
        let mut g = j.inner.lock();
        g.conflicts = p.conflicts.clone();
        g.conflict_total = p.conflict_total;
    }
    add_job(j.clone());
    if state == State::Queued {
        schedule();
    } else {
        bump();
    }
    Ok(StartResult { job: Some(view(&j)), conflicts: p.conflicts })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteStart {
    /// None: Windows' own delete did it (drive roots, system, cloud and network locations,
    /// exactly as before) and it has finished.
    pub job: Option<JobView>,
}

/// Delete: to the Recycle Bin (Windows does it, as a job in the panel), or permanently
/// (after the usual confirmation) with MyExplorer's engine where that is safe.
#[tauri::command]
pub async fn delete_start(paths: Vec<String>, permanent: bool) -> AppResult<DeleteStart> {
    let mut seen = HashSet::new();
    let paths: Vec<String> = paths.iter().map(|p| crate::util::norm_path(p)).filter(|p| seen.insert(p.to_lowercase())).collect();
    // Items inside another selected item go with it.
    let paths: Vec<String> = paths
        .iter()
        .filter(|p| {
            let l = p.to_lowercase();
            !paths.iter().any(|q| {
                let ql = q.to_lowercase();
                ql != l && l.starts_with(&format!("{}\\", ql.trim_end_matches('\\')))
            })
        })
        .cloned()
        .collect();
    if paths.is_empty() {
        return Ok(DeleteStart { job: None });
    }
    let mode = if permanent { Mode::Delete } else { Mode::Recycle };
    let ps = paths.clone();
    let (shell, strategy) = tauri::async_runtime::spawn_blocking(move || {
        let tops: Vec<Top> = ps.iter().map(|p| Top { src: p.clone(), dst: String::new() }).collect();
        if !permanent {
            // Deletes never wait behind a copy (no disks claimed).
            return (false, Strategy { parallel: 1, disks: Vec::new(), label: "Recycle Bin".into(), unbuffered_from: u64::MAX });
        }
        let shell = ps.iter().any(|p| delete::shell_only(p));
        let mut s = delete::strategy(&tops);
        s.disks.clear();
        (shell, s)
    })
    .await
    .map_err(|e| AppError::io(e.to_string()))?;
    if shell {
        // Exactly the old path: the shell's confirmation, progress, permission prompts.
        crate::shellops::delete(paths, true).await?;
        return Ok(DeleteStart { job: None });
    }
    if permanent && !crate::shellops::confirm_permanent_delete(&paths).await {
        return Err(AppError::cancelled());
    }
    let dest = parent_of(&paths[0]).unwrap_or("").to_string();
    let tops: Vec<Top> = paths.into_iter().map(|src| Top { src, dst: String::new() }).collect();
    let j = new_job(mode, Origin::User, dest, tops, strategy, State::Queued);
    add_job(j.clone());
    schedule();
    Ok(DeleteStart { job: Some(view(&j)) })
}

/// Answer a job's conflicts and queue it. `answers`: index into the job's conflict list → answer.
#[tauri::command]
pub async fn transfer_resolve(id: u64, default: Res, answers: Vec<(usize, Res)>) -> AppResult<()> {
    let j = find(id)?;
    {
        let mut g = j.inner.lock();
        if g.state != State::Conflicts {
            return Ok(());
        }
        let mut map = HashMap::new();
        for c in &g.conflicts {
            map.insert(c.dest.to_lowercase(), default);
        }
        for (i, r) in answers {
            if let Some(c) = g.conflicts.get(i) {
                map.insert(c.dest.to_lowercase(), r);
            }
        }
        // Top-level clashes answered "keep both" get their new name now, so the panel and
        // selection show the real result.
        let mut tops = std::mem::take(&mut g.tops);
        let res = Resolutions { default, map };
        tops.retain_mut(|t| {
            if crate::fs::attributes(&t.dst).is_none() {
                return true;
            }
            let src_dir = crate::fs::attributes(&t.src).is_some_and(|a| a & crate::util::FA_DIRECTORY != 0);
            let dst_dir = crate::fs::attributes(&t.dst).is_some_and(|a| a & crate::util::FA_DIRECTORY != 0);
            if src_dir && dst_dir {
                return true; // merge; nested answers apply inside
            }
            match res.get(&t.dst) {
                Res::Skip => false,
                Res::Keep => {
                    let parent = parent_of(&t.dst).unwrap_or("").to_string();
                    t.dst = crate::shellops::unique_path(&parent, file_name(&t.dst), src_dir);
                    true
                }
                Res::Replace => true,
            }
        });
        g.tops = tops;
        g.res = res;
        g.conflicts.clear();
        g.state = if g.tops.is_empty() { State::Done } else { State::Queued };
        if g.state == State::Done {
            g.ended_ms = now_ms();
            j.counting.store(false, Ordering::Relaxed);
        }
    }
    schedule();
    Ok(())
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Control {
    Pause,
    Resume,
    Cancel,
}

#[tauri::command]
pub async fn transfer_control(id: u64, action: Control) -> AppResult<()> {
    let j = find(id)?;
    let mut g = j.inner.lock();
    match action {
        Control::Pause => {
            j.paused.store(true, Ordering::Relaxed);
            if g.state == State::Running {
                g.state = State::Paused;
            }
        }
        Control::Resume => {
            j.paused.store(false, Ordering::Relaxed);
            if g.state == State::Paused {
                g.state = State::Running;
                g.samples.clear();
            }
        }
        Control::Cancel => {
            j.paused.store(false, Ordering::Relaxed);
            j.cancel.store(1, Ordering::Relaxed);
            if matches!(g.state, State::Conflicts | State::Queued) {
                g.state = State::Cancelled;
                g.ended_ms = now_ms();
                j.counting.store(false, Ordering::Relaxed);
                if let Some(w) = g.waiter.take() {
                    let _ = w.send(());
                }
                drop(g);
                schedule();
                return Ok(());
            }
        }
    }
    drop(g);
    bump();
    Ok(())
}

/// New order of the queued jobs (ids); others keep their places.
#[tauri::command]
pub async fn transfer_reorder(order: Vec<u64>) -> AppResult<()> {
    {
        let mut jobs = JOBS.lock();
        let queued_slots: Vec<usize> =
            (0..jobs.len()).filter(|&i| jobs[i].inner.lock().state == State::Queued).collect();
        let mut queued: Vec<Arc<Job>> = queued_slots.iter().map(|&i| jobs[i].clone()).collect();
        queued.sort_by_key(|j| order.iter().position(|&id| id == j.id).unwrap_or(usize::MAX));
        for (slot, j) in queued_slots.into_iter().zip(queued) {
            jobs[slot] = j;
        }
    }
    schedule();
    Ok(())
}

/// Run a finished job's failed files again (or the whole job, skipping what already arrived,
/// after it stopped early).
#[tauri::command]
pub async fn transfer_retry(id: u64) -> AppResult<()> {
    let j = find(id)?;
    let (mode, dest_dir, tops, skip_identical, strategy) = {
        let g = j.inner.lock();
        if !g.state.finished() {
            return Ok(());
        }
        if g.aborted.is_some() {
            (j.mode, j.dest_dir.clone(), g.tops.clone(), true, g.strategy.clone())
        } else {
            let tops: Vec<Top> = g.retry.iter().map(|(s, d)| Top { src: s.clone(), dst: d.clone() }).collect();
            (j.mode, j.dest_dir.clone(), tops, false, g.strategy.clone())
        }
    };
    if tops.is_empty() {
        return Ok(());
    }
    let n = new_job(mode, Origin::User, dest_dir, tops, strategy, State::Queued);
    n.inner.lock().skip_identical = skip_identical;
    {
        let mut jobs = JOBS.lock();
        if let Some(i) = jobs.iter().position(|x| x.id == id) {
            jobs[i] = n;
        } else {
            jobs.push(n);
        }
    }
    schedule();
    Ok(())
}

/// Forget a finished job (or reject the conflicts of one waiting for answers).
#[tauri::command]
pub async fn transfer_dismiss(id: u64) -> AppResult<()> {
    let mut jobs = JOBS.lock();
    if let Some(i) = jobs.iter().position(|j| j.id == id) {
        let j = jobs[i].clone();
        let mut g = j.inner.lock();
        if g.state == State::Conflicts {
            g.state = State::Cancelled;
        }
        if g.state.finished() {
            drop(g);
            jobs.remove(i);
        }
    }
    drop(jobs);
    bump();
    Ok(())
}

#[tauri::command]
pub async fn transfer_list() -> AppResult<Vec<JobView>> {
    Ok(views())
}

#[tauri::command]
pub async fn transfer_conflicts(id: u64) -> AppResult<Vec<Conflict>> {
    Ok(find(id)?.inner.lock().conflicts.clone())
}

/// Undo exactly this job, if it is still the most recent change.
#[tauri::command]
pub async fn transfer_undo(id: u64) -> AppResult<Option<crate::types::UndoResult>> {
    let j = find(id)?;
    let seq = j.inner.lock().undo_seq;
    match seq {
        Some(s) if crate::shellops::undo_is_top(s) => {
            let r = crate::shellops::undo().await;
            bump();
            r
        }
        Some(_) => Err(AppError::unsupported("Newer changes were made since. Undo those first (Ctrl+Z).")),
        None => Ok(None),
    }
}
