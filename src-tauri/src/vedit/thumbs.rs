//! Filmstrip thumbnails for the editor timeline: headless libmpv instances (no window, no
//! audio) seek to keyframes and write small JPEGs into a disk cache. Runs on its own threads,
//! fills the strip coarse-to-fine so it looks complete early, and a newer request (resize,
//! another file) supersedes the old one immediately.

use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use serde::Serialize;

use super::mpvapi::*;
use crate::error::{AppError, AppResult};
use crate::util::*;

static CURRENT: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Thumb {
    req: u64,
    i: usize,
    path: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ThumbsDone {
    req: u64,
    ms: u64,
}

fn cache_dir(path: &str) -> PathBuf {
    let meta = std::fs::metadata(path).ok();
    let mut h = std::collections::hash_map::DefaultHasher::new();
    path.to_lowercase().hash(&mut h);
    meta.as_ref().map(|m| m.len()).hash(&mut h);
    meta.and_then(|m| m.modified().ok()).hash(&mut h);
    data_dir().join("vthumbs").join(format!("{:016x}", h.finish()))
}

/// Visit order that spreads early results evenly: 0, n/2, n/4, 3n/4, …
fn spread_order(n: usize) -> Vec<usize> {
    let mut out = Vec::with_capacity(n);
    let mut seen = vec![false; n];
    let mut step = n.next_power_of_two();
    while step >= 1 {
        let mut i = 0;
        while i < n {
            if !seen[i] {
                seen[i] = true;
                out.push(i);
            }
            i += step;
        }
        if step == 1 {
            break;
        }
        step /= 2;
    }
    out
}

/// Thumbnail `i` of `count` shows the keyframe near the middle of slot i. `only`: just these
/// slots (the timeline's visible clips), instead of first..=last.
#[allow(clippy::too_many_arguments)]
pub fn request(req: u64, path: String, count: usize, height: u32, dur: f64, first: usize, last: usize, only: Option<Vec<usize>>) -> AppResult<()> {
    if crate::fs::attributes(&path).is_some_and(is_cloud_attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    if count == 0 || dur <= 0.0 {
        return Ok(());
    }
    let count = count.min(400);
    let height = height.clamp(32, 360);
    CURRENT.store(req, Ordering::SeqCst);
    let dir = cache_dir(&path);
    std::fs::create_dir_all(&dir)?;
    let mut todo = VecDeque::new();
    let last = last.min(count - 1);
    let span = last.saturating_sub(first) + 1;
    let slots: Vec<usize> = match only {
        Some(list) => {
            let list: Vec<usize> = list.into_iter().filter(|&i| i < count).collect();
            spread_order(list.len()).into_iter().map(|k| list[k]).collect()
        }
        None => spread_order(span).into_iter().map(|i| i + first).collect(),
    };
    for i in slots {
        let f = dir.join(format!("{count}-{height}-{i}.jpg"));
        if f.is_file() {
            emit("vedit:thumb", Thumb { req, i, path: f.to_string_lossy().into_owned() });
        } else {
            todo.push_back((i, f));
        }
    }
    if todo.is_empty() {
        emit("vedit:thumbs-done", ThumbsDone { req, ms: 0 });
        return Ok(());
    }
    let workers = if todo.len() > 6 { 2 } else { 1 };
    let queue = Arc::new(Mutex::new(todo));
    let left = Arc::new(AtomicU64::new(workers as u64));
    let started = Instant::now();
    for w in 0..workers {
        let (queue, left, path) = (queue.clone(), left.clone(), path.clone());
        std::thread::Builder::new()
            .name(format!("vedit-thumbs-{w}"))
            .spawn(move || {
                worker(req, &path, count, height, dur, &queue);
                if left.fetch_sub(1, Ordering::SeqCst) == 1 && CURRENT.load(Ordering::SeqCst) == req {
                    emit("vedit:thumbs-done", ThumbsDone { req, ms: started.elapsed().as_millis() as u64 });
                }
            })
            .map_err(|e| AppError::io(e.to_string()))?;
    }
    Ok(())
}

pub fn cancel(req: u64) {
    let _ = CURRENT.compare_exchange(req, 0, Ordering::SeqCst, Ordering::SeqCst);
}

/// Stop every filmstrip worker (each ends its decoder at its next step).
pub fn cancel_all() {
    CURRENT.store(0, Ordering::SeqCst);
}

fn worker(req: u64, path: &str, count: usize, height: u32, dur: f64, queue: &Mutex<VecDeque<(usize, PathBuf)>>) {
    let live = || CURRENT.load(Ordering::SeqCst) == req;
    let vf = format!("scale=w=-2:h={height}:flags=bilinear");
    let Ok(m) = Mpv::new(&[
        ("config", "no"),
        ("terminal", "no"),
        ("load-scripts", "no"),
        ("ytdl", "no"),
        ("vo", "null"),
        ("ao", "null"),
        ("audio", "no"),
        ("sid", "no"),
        ("sub-auto", "no"),
        ("audio-file-auto", "no"),
        ("pause", "yes"),
        ("idle", "yes"),
        ("keep-open", "always"),
        ("hr-seek", "no"),
        ("hwdec", "no"),
        ("vd-lavc-skiploopfilter", "all"),
        ("vd-lavc-threads", "4"),
        ("vf", &vf),
        ("screenshot-format", "jpg"),
        ("screenshot-jpeg-quality", "84"),
        ("cache", "no"),
    ]) else {
        return;
    };
    let wait_restart = |m: &Mpv| -> bool {
        let t0 = Instant::now();
        while t0.elapsed().as_secs_f64() < 8.0 {
            let Some(ev) = m.wait(0.5) else { return false };
            match ev.event_id {
                EV_PLAYBACK_RESTART => return true,
                EV_END_FILE => {
                    // SAFETY: data points to an mpv_event_end_file for this event type.
                    let end = unsafe { &*(ev.data as *const EventEndFile) };
                    if end.reason == END_ERROR {
                        return false;
                    }
                }
                EV_SHUTDOWN => return false,
                _ => {}
            }
            if !live() {
                return false;
            }
        }
        false
    };
    // Start at the first slot directly: saves decoding frame 0.
    let first = queue.lock().pop_front();
    if let Some((i, f)) = first {
        let t = (i as f64 + 0.5) * dur / count as f64;
        if m.cmd(&["loadfile", path, "replace", "-1", &format!("start={t:.3}")]).is_ok() && wait_restart(&m) && live() {
            shot(&m, req, i, &f);
        }
        loop {
            if !live() {
                break;
            }
            let Some((i, f)) = queue.lock().pop_front() else { break };
            let t = (i as f64 + 0.5) * dur / count as f64;
            m.cmd_async(&["seek", &format!("{t:.3}"), "absolute+keyframes"]);
            if !wait_restart(&m) {
                break;
            }
            if live() {
                shot(&m, req, i, &f);
            }
        }
    }
    m.destroy();
}

fn shot(m: &Mpv, req: u64, i: usize, f: &std::path::Path) {
    let tmp = f.with_extension("tmp.jpg");
    let p = tmp.to_string_lossy().into_owned();
    if m.cmd(&["screenshot-to-file", &p, "video"]).is_ok() && std::fs::rename(&tmp, f).is_ok() {
        emit("vedit:thumb", Thumb { req, i, path: f.to_string_lossy().into_owned() });
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
}

/// Keep the cache bounded: drop the oldest folders past ~150 MB.
pub fn trim_cache() {
    let root = data_dir().join("vthumbs");
    let Ok(rd) = std::fs::read_dir(&root) else { return };
    let mut dirs: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let modified = e.metadata().ok()?.modified().ok()?;
            let size: u64 = std::fs::read_dir(&p).ok()?.flatten().filter_map(|f| f.metadata().ok()).map(|m| m.len()).sum();
            Some((modified, size, p))
        })
        .collect();
    dirs.sort_by_key(|d| std::cmp::Reverse(d.0));
    let mut total = 0u64;
    for (_, size, p) in dirs {
        total += size;
        if total > 150 << 20 {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}
