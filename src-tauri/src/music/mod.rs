//! Music tools for the media preview: key detection (`key`) and key change (`shift`).
//!
//! Key reports are cached in memory and on disk, keyed by path + size + modified time + analysis
//! version; concurrent requests for one file share a single analysis, and an analysis nobody
//! waits for any more (`music_key_cancel`) stops at once.

pub mod key;
pub mod shift;

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::util::*;
use key::KeyReport;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) fn ffmpeg() -> AppResult<Command> {
    let p = crate::waveform::ffmpeg_path().ok_or_else(|| AppError::unsupported("ffmpeg.exe is missing. Reinstall MyExplorer."))?;
    let mut c = Command::new(p);
    c.creation_flags(CREATE_NO_WINDOW);
    Ok(c)
}

/// Decode the first audio stream to mono at the analysis rate, streaming it into the analyser.
/// `progress` gets the seconds decoded so far.
pub(crate) fn decode_frames(path: &str, stop: &AtomicBool, mut progress: impl FnMut(f64)) -> AppResult<Vec<key::Frame>> {
    let rate = key::SR.to_string();
    let mut child = ffmpeg()?
        .args(["-hide_banner", "-nostdin", "-v", "error", "-threads", "0", "-i", path])
        .args(["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", &rate, "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| AppError::io(format!("Couldn't start ffmpeg: {e}")))?;
    if let Some(job) = crate::media::HELPERS.as_ref() {
        job.adopt(&child);
    }
    let mut out = child.stdout.take().ok_or_else(|| AppError::io("no ffmpeg output"))?;
    let mut an = key::Analyzer::new();
    let mut buf = vec![0u8; 1 << 18];
    let mut carry = 0usize;
    let mut samples = 0u64;
    let mut pcm: Vec<f32> = Vec::with_capacity(buf.len() / 4);
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(AppError::cancelled());
        }
        let n = match out.read(&mut buf[carry..]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(AppError::io(e.to_string()));
            }
        };
        let have = carry + n;
        let whole = have - have % 4;
        pcm.clear();
        pcm.extend(buf[..whole].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])));
        an.push(&pcm);
        samples += pcm.len() as u64;
        progress(samples as f64 / key::SR as f64);
        buf.copy_within(whole..have, 0);
        carry = have - whole;
    }
    let _ = child.wait();
    if samples < key::SR as u64 {
        return Err(AppError::unsupported("No audio"));
    }
    Ok(an.finish())
}

// ── Cache ───────────────────────────────────────────────────────────────────

fn cache_dir() -> PathBuf {
    data_dir().join("keys")
}

fn key_of(path: &str) -> Option<u64> {
    let d = crate::fs::attr_data(path)?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    norm_path(path).to_lowercase().hash(&mut h);
    (d.nFileSizeHigh, d.nFileSizeLow, d.ftLastWriteTime.dwHighDateTime, d.ftLastWriteTime.dwLowDateTime).hash(&mut h);
    key::VERSION.hash(&mut h);
    Some(h.finish())
}

fn disk_load(k: u64) -> Option<KeyReport> {
    serde_json::from_slice(&std::fs::read(cache_dir().join(format!("{k:016x}.json"))).ok()?).ok()
}

fn disk_store(k: u64, r: &KeyReport) {
    let dir = cache_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let Ok(b) = serde_json::to_vec(r) else { return };
    let f = dir.join(format!("{k:016x}.json"));
    let tmp = f.with_extension("tmp");
    if std::fs::write(&tmp, &b).is_ok() && std::fs::rename(&tmp, &f).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    trim_disk(&dir);
}

/// Reports are tiny; keep the newest 4 000.
fn trim_disk(dir: &std::path::Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd.flatten().filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path()))).collect();
    if files.len() <= 4000 {
        return;
    }
    files.sort_by_key(|f| std::cmp::Reverse(f.0));
    for (_, p) in files.into_iter().skip(4000) {
        let _ = std::fs::remove_file(p);
    }
}

// ── Shared, cancellable requests ────────────────────────────────────────────

struct Flight {
    result: Mutex<Option<AppResult<Arc<KeyReport>>>>,
    cv: Condvar,
    waiters: AtomicUsize,
    stop: AtomicBool,
}

static MEMORY: LazyLock<Mutex<lru::LruCache<u64, Arc<KeyReport>>>> =
    LazyLock::new(|| Mutex::new(lru::LruCache::new(std::num::NonZeroUsize::new(64).unwrap())));
static FLIGHTS: LazyLock<Mutex<HashMap<u64, Arc<Flight>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static EARLY_CANCELS: LazyLock<Mutex<Vec<(u64, Instant)>>> = LazyLock::new(|| Mutex::new(Vec::new()));

#[derive(Serialize, Clone)]
struct KeyProgress<'a> {
    path: &'a str,
    frac: f64,
}

pub fn detect(path: &str, duration: Option<f64>) -> AppResult<Arc<KeyReport>> {
    let attrs = crate::fs::attributes(path).ok_or_else(|| AppError::not_found("File not found"))?;
    if is_cloud_attrs(attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let k = key_of(path).ok_or_else(|| AppError::not_found("File not found"))?;
    if let Some(r) = MEMORY.lock().get(&k) {
        return Ok(r.clone());
    }
    {
        let mut early = EARLY_CANCELS.lock();
        early.retain(|e| e.1.elapsed() < Duration::from_secs(3));
        if let Some(i) = early.iter().position(|e| e.0 == k) {
            early.swap_remove(i);
            return Err(AppError::cancelled());
        }
    }
    let (flight, leader) = {
        let mut fl = FLIGHTS.lock();
        match fl.get(&k) {
            Some(f) => {
                f.waiters.fetch_add(1, Ordering::SeqCst);
                (f.clone(), false)
            }
            None => {
                let f = Arc::new(Flight { result: Mutex::new(None), cv: Condvar::new(), waiters: AtomicUsize::new(1), stop: AtomicBool::new(false) });
                fl.insert(k, f.clone());
                (f, true)
            }
        }
    };
    if !leader {
        let mut r = flight.result.lock();
        while r.is_none() {
            flight.cv.wait(&mut r);
        }
        return r.clone().unwrap();
    }
    let res = match disk_load(k) {
        Some(r) => Ok(Arc::new(r)),
        None => {
            // Progress only matters for long files (a 4-minute song takes a fraction of a second).
            let total = duration.filter(|d| *d > 90.0);
            let mut last = Instant::now();
            decode_frames(path, &flight.stop, |secs| {
                if let Some(t) = total {
                    if last.elapsed() >= Duration::from_millis(120) {
                        last = Instant::now();
                        emit("music-key:progress", KeyProgress { path, frac: (secs / t).min(0.99) });
                    }
                }
            })
            .map(|frames| {
                let r = key::report(&frames);
                disk_store(k, &r);
                Arc::new(r)
            })
        }
    };
    if let Ok(r) = &res {
        MEMORY.lock().put(k, r.clone());
    }
    FLIGHTS.lock().remove(&k);
    *flight.result.lock() = Some(res.clone());
    flight.cv.notify_all();
    res
}

/// Already analysed (memory or disk)? Instant, never decodes: lets the preview show a known key
/// without the user asking again.
pub fn cached(path: &str) -> Option<Arc<KeyReport>> {
    let k = key_of(path)?;
    if let Some(r) = MEMORY.lock().get(&k) {
        return Some(r.clone());
    }
    let r = Arc::new(disk_load(k)?);
    MEMORY.lock().put(k, r.clone());
    Some(r)
}

pub fn cancel(path: &str) {
    let Some(k) = key_of(path) else { return };
    if MEMORY.lock().contains(&k) {
        return;
    }
    if let Some(f) = FLIGHTS.lock().get(&k) {
        if f.waiters.fetch_sub(1, Ordering::SeqCst) <= 1 {
            f.stop.store(true, Ordering::SeqCst);
        }
        return;
    }
    EARLY_CANCELS.lock().push((k, Instant::now()));
}

#[tauri::command]
pub async fn music_key(path: String, duration: Option<f64>) -> AppResult<Arc<KeyReport>> {
    tauri::async_runtime::spawn_blocking(move || detect(&path, duration)).await.map_err(|e| AppError::io(e.to_string()))?
}

#[tauri::command]
pub async fn music_key_cached(path: String) -> Option<Arc<KeyReport>> {
    tauri::async_runtime::spawn_blocking(move || cached(&path)).await.ok().flatten()
}

#[tauri::command]
pub fn music_key_cancel(path: String) {
    cancel(&path)
}

#[tauri::command]
pub async fn music_shift(job: u64, path: String, semitones: i32, label: String) -> AppResult<String> {
    tauri::async_runtime::spawn_blocking(move || shift::export(job, &path, semitones, &label)).await.map_err(|e| AppError::io(e.to_string()))?
}

#[tauri::command]
pub fn music_shift_cancel(job: u64) {
    shift::cancel(job)
}
