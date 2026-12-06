//! Audio waveforms: peak amplitude per time bucket, per channel, for the preview's waveform seek
//! bar and the video editor. The bundled FFmpeg decodes the first audio stream to low-rate
//! stereo PCM on a pipe; Rust reduces it to peaks as it streams (memory stays bounded however
//! long the file is). Results are cached in memory and on disk, keyed by path + size + modified
//! time + buckets per second; concurrent requests for the same key share one decode, and a
//! decode nobody waits for any more (`audio_peaks_cancel`) is stopped at once.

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

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Decode rate: enough to catch transients, low enough that an hour streams through in a blink.
const RATE: u32 = 22_050;
/// Most buckets per channel; longer files get fewer buckets per second.
const MAX_BUCKETS: usize = 200_000;
/// Peaks are kept as 0..=SCALE (4 decimals once sent: compact JSON, plenty for drawing).
const SCALE: f32 = 10_000.0;
const DISK_CAP: u64 = 64 << 20;
const MAGIC: &[u8; 6] = b"MXWF01";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioPeaks {
    pub duration: f64,
    pub channels: u32,
    pub per_second: f64,
    pub peaks: Vec<Vec<f32>>,
}

// ── Peak reduction ──────────────────────────────────────────────────────────

/// Streams interleaved stereo frames into per-bucket peaks. When a channel would exceed
/// `cap` buckets, neighbouring buckets are merged pairwise (max), halving the resolution.
pub struct Reducer {
    rate: f64,
    per_second: f64,
    cap: usize,
    shift: u32,
    frame: u64,
    stereo: bool,
    peaks: [Vec<u16>; 2],
}

impl Reducer {
    pub fn new(rate: u32, per_second: f64, cap: usize) -> Self {
        Reducer { rate: rate as f64, per_second, cap: cap.max(2), shift: 0, frame: 0, stereo: false, peaks: [Vec::new(), Vec::new()] }
    }

    /// Interleaved little-endian s16 stereo samples (whole frames).
    pub fn push(&mut self, pcm: &[u8]) {
        let k = self.per_second / self.rate;
        for f in pcm.chunks_exact(4) {
            let l = i16::from_le_bytes([f[0], f[1]]);
            let r = i16::from_le_bytes([f[2], f[3]]);
            self.stereo |= l != r;
            let raw = (self.frame as f64 * k) as usize;
            self.frame += 1;
            let mut b = raw >> self.shift;
            if b >= self.peaks[0].len() {
                self.peaks[0].resize(b + 1, 0);
                self.peaks[1].resize(b + 1, 0);
                while self.peaks[0].len() > self.cap {
                    self.halve();
                }
                b = raw >> self.shift;
            }
            let (la, ra) = (l.unsigned_abs(), r.unsigned_abs());
            let p0 = &mut self.peaks[0][b];
            *p0 = (*p0).max(la);
            let p1 = &mut self.peaks[1][b];
            *p1 = (*p1).max(ra);
        }
    }

    fn halve(&mut self) {
        for ch in &mut self.peaks {
            let merged: Vec<u16> = ch.chunks(2).map(|c| c.iter().copied().max().unwrap_or(0)).collect();
            *ch = merged;
        }
        self.shift += 1;
    }

    pub fn frames(&self) -> u64 {
        self.frame
    }

    pub fn finish(self) -> AudioPeaks {
        let to = |v: &[u16]| v.iter().map(|&p| ((p as f32 / 32768.0 * SCALE).round().min(SCALE)) / SCALE).collect::<Vec<f32>>();
        let peaks = if self.stereo { vec![to(&self.peaks[0]), to(&self.peaks[1])] } else { vec![to(&self.peaks[0])] };
        AudioPeaks {
            duration: self.frame as f64 / self.rate,
            channels: peaks.len() as u32,
            per_second: self.per_second / (1u64 << self.shift) as f64,
            peaks,
        }
    }
}

// ── Decoding ────────────────────────────────────────────────────────────────

pub(crate) fn ffmpeg_path() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    let mut cands = vec![exe_dir.join("ffmpeg.exe")];
    if cfg!(debug_assertions) || cfg!(test) {
        cands.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bin").join("ffmpeg.exe"));
    }
    cands.into_iter().find(|p| p.is_file())
}

fn decode(path: &str, per_second: f64, stop: &AtomicBool) -> AppResult<AudioPeaks> {
    let ff = ffmpeg_path().ok_or_else(|| AppError::unsupported("ffmpeg.exe is missing"))?;
    let rate = RATE.to_string();
    let mut child = Command::new(ff)
        .creation_flags(CREATE_NO_WINDOW)
        .args(["-hide_banner", "-nostdin", "-v", "error", "-threads", "0", "-i", path])
        .args(["-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "2", "-ar", &rate, "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| AppError::io(format!("Couldn't start ffmpeg: {e}")))?;
    // Ends with the app, however the app ends.
    if let Some(job) = crate::media::HELPERS.as_ref() {
        job.adopt(&child);
    }
    let mut out = child.stdout.take().ok_or_else(|| AppError::io("no ffmpeg output"))?;
    let mut red = Reducer::new(RATE, per_second, MAX_BUCKETS);
    let mut buf = vec![0u8; 1 << 18];
    let mut carry = 0usize; // bytes of an incomplete frame kept at the start of buf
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
        red.push(&buf[..whole]);
        buf.copy_within(whole..have, 0);
        carry = have - whole;
    }
    let ok = child.wait().map(|s| s.success()).unwrap_or(false);
    if red.frames() == 0 {
        return Err(AppError::unsupported("No audio"));
    }
    // A damaged tail still gives a usable waveform for what decoded; a failed start does not.
    if !ok && red.frames() < RATE as u64 / 10 {
        return Err(AppError::unsupported("No audio"));
    }
    Ok(red.finish())
}

// ── Cache ───────────────────────────────────────────────────────────────────

fn cache_dir() -> PathBuf {
    data_dir().join("waveforms")
}

fn key_of(path: &str, per_second: f64) -> Option<u64> {
    let d = crate::fs::attr_data(path)?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    norm_path(path).to_lowercase().hash(&mut h);
    (d.nFileSizeHigh, d.nFileSizeLow, d.ftLastWriteTime.dwHighDateTime, d.ftLastWriteTime.dwLowDateTime).hash(&mut h);
    per_second.to_bits().hash(&mut h);
    Some(h.finish())
}

fn disk_load(key: u64) -> Option<AudioPeaks> {
    let b = std::fs::read(cache_dir().join(format!("{key:016x}.wf"))).ok()?;
    let rest = b.strip_prefix(MAGIC.as_slice())?;
    let f64_at = |i: usize| rest.get(i..i + 8).and_then(|s| s.try_into().ok()).map(f64::from_le_bytes);
    let duration = f64_at(0)?;
    let per_second = f64_at(8)?;
    let channels = *rest.get(16)? as usize;
    let n = u32::from_le_bytes(rest.get(17..21)?.try_into().ok()?) as usize;
    let data = rest.get(21..)?;
    if !(1..=2).contains(&channels) || data.len() != channels * n * 2 {
        return None;
    }
    let peaks = (0..channels)
        .map(|c| data[c * n * 2..(c + 1) * n * 2].chunks_exact(2).map(|q| u16::from_le_bytes([q[0], q[1]]) as f32 / SCALE).collect())
        .collect();
    Some(AudioPeaks { duration, channels: channels as u32, per_second, peaks })
}

fn disk_store(key: u64, p: &AudioPeaks) {
    let dir = cache_dir();
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let n = p.peaks.first().map_or(0, |c| c.len());
    let mut b = Vec::with_capacity(32 + p.peaks.len() * n * 2);
    b.extend_from_slice(MAGIC);
    b.extend_from_slice(&p.duration.to_le_bytes());
    b.extend_from_slice(&p.per_second.to_le_bytes());
    b.push(p.peaks.len() as u8);
    b.extend_from_slice(&(n as u32).to_le_bytes());
    for ch in &p.peaks {
        for &v in ch {
            b.extend_from_slice(&((v * SCALE).round() as u16).to_le_bytes());
        }
    }
    let f = dir.join(format!("{key:016x}.wf"));
    let tmp = f.with_extension("tmp");
    if std::fs::write(&tmp, &b).is_ok() && std::fs::rename(&tmp, &f).is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    trim_disk();
}

/// Keep the folder under DISK_CAP: drop the least recently written files.
fn trim_disk() {
    let Ok(rd) = std::fs::read_dir(cache_dir()) else { return };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            Some((m.modified().ok()?, m.len(), e.path()))
        })
        .collect();
    if files.iter().map(|f| f.1).sum::<u64>() <= DISK_CAP {
        return;
    }
    files.sort_by_key(|f| std::cmp::Reverse(f.0));
    let mut total = 0u64;
    for (_, size, p) in files {
        total += size;
        if total > DISK_CAP {
            let _ = std::fs::remove_file(p);
        }
    }
}

// ── Shared, cancellable requests ────────────────────────────────────────────

struct Flight {
    result: Mutex<Option<AppResult<Arc<AudioPeaks>>>>,
    cv: Condvar,
    waiters: AtomicUsize,
    stop: AtomicBool,
}

static MEMORY: LazyLock<Mutex<lru::LruCache<u64, Arc<AudioPeaks>>>> =
    LazyLock::new(|| Mutex::new(lru::LruCache::new(std::num::NonZeroUsize::new(24).unwrap())));
static FLIGHTS: LazyLock<Mutex<HashMap<u64, Arc<Flight>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
/// Cancels that arrived before their request started (both are async); short-lived.
static EARLY_CANCELS: LazyLock<Mutex<Vec<(u64, Instant)>>> = LazyLock::new(|| Mutex::new(Vec::new()));

fn check_per_second(per_second: f64) -> AppResult<f64> {
    if !per_second.is_finite() || per_second <= 0.0 {
        return Err(AppError::new("invalid", "perSecond must be a positive number"));
    }
    Ok(per_second.clamp(0.01, 2000.0))
}

pub fn peaks(path: &str, per_second: f64) -> AppResult<Arc<AudioPeaks>> {
    let per_second = check_per_second(per_second)?;
    let attrs = crate::fs::attributes(path).ok_or_else(|| AppError::not_found("File not found"))?;
    if is_cloud_attrs(attrs) {
        return Err(AppError::unsupported("Online-only file"));
    }
    let key = key_of(path, per_second).ok_or_else(|| AppError::not_found("File not found"))?;
    if let Some(p) = MEMORY.lock().get(&key) {
        return Ok(p.clone());
    }
    {
        let mut early = EARLY_CANCELS.lock();
        early.retain(|e| e.1.elapsed() < Duration::from_secs(3));
        if let Some(i) = early.iter().position(|e| e.0 == key) {
            early.swap_remove(i);
            return Err(AppError::cancelled());
        }
    }
    let (flight, leader) = {
        let mut fl = FLIGHTS.lock();
        match fl.get(&key) {
            Some(f) => {
                f.waiters.fetch_add(1, Ordering::SeqCst);
                (f.clone(), false)
            }
            None => {
                let f = Arc::new(Flight { result: Mutex::new(None), cv: Condvar::new(), waiters: AtomicUsize::new(1), stop: AtomicBool::new(false) });
                fl.insert(key, f.clone());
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
    let res = match disk_load(key) {
        Some(p) => Ok(Arc::new(p)),
        None => decode(path, per_second, &flight.stop).map(|p| {
            disk_store(key, &p);
            Arc::new(p)
        }),
    };
    if let Ok(p) = &res {
        MEMORY.lock().put(key, p.clone());
    }
    FLIGHTS.lock().remove(&key);
    *flight.result.lock() = Some(res.clone());
    flight.cv.notify_all();
    res
}

/// The caller no longer needs this waveform: when nobody else waits for it, its decode stops.
pub fn cancel(path: &str, per_second: f64) {
    let Ok(per_second) = check_per_second(per_second) else { return };
    let Some(key) = key_of(path, per_second) else { return };
    if MEMORY.lock().contains(&key) {
        return;
    }
    if let Some(f) = FLIGHTS.lock().get(&key) {
        if f.waiters.fetch_sub(1, Ordering::SeqCst) <= 1 {
            f.stop.store(true, Ordering::SeqCst);
        }
        return;
    }
    EARLY_CANCELS.lock().push((key, Instant::now()));
}

#[tauri::command]
pub async fn audio_peaks(path: String, per_second: f64) -> AppResult<Arc<AudioPeaks>> {
    tauri::async_runtime::spawn_blocking(move || peaks(&path, per_second)).await.map_err(|e| AppError::io(e.to_string()))?
}

#[tauri::command]
pub fn audio_peaks_cancel(path: String, per_second: f64) {
    cancel(&path, per_second)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(frames: &[(i16, i16)]) -> Vec<u8> {
        frames.iter().flat_map(|&(l, r)| [l.to_le_bytes(), r.to_le_bytes()].concat()).collect()
    }

    #[test]
    fn buckets_take_the_peak_of_their_frames() {
        // 4 frames per bucket.
        let mut r = Reducer::new(8, 2.0, 1000);
        r.push(&pcm(&[(100, -200), (-16384, 5), (0, 0), (3, 3), (32767, 0), (0, -32768), (1, 1), (2, 2)]));
        let p = r.finish();
        assert_eq!(p.channels, 2);
        assert_eq!(p.per_second, 2.0);
        assert!((p.duration - 1.0).abs() < 1e-9);
        assert_eq!(p.peaks[0], vec![0.5, 1.0]);
        assert_eq!(p.peaks[1], vec![0.0061, 1.0]);
    }

    #[test]
    fn identical_channels_are_mono() {
        let mut r = Reducer::new(4, 4.0, 1000);
        r.push(&pcm(&[(8192, 8192), (-8192, -8192)]));
        let p = r.finish();
        assert_eq!(p.channels, 1);
        assert_eq!(p.peaks, vec![vec![0.25, 0.25]]);
    }

    #[test]
    fn long_input_halves_resolution_under_the_cap() {
        // 1 frame per bucket, 10 buckets allowed, 100 frames: 16 frames per bucket in the end.
        let mut r = Reducer::new(10, 10.0, 10);
        let frames: Vec<(i16, i16)> = (0..100).map(|i| if i == 37 { (16384, 0) } else { (0, 0) }).collect();
        r.push(&pcm(&frames));
        let p = r.finish();
        assert!(p.peaks[0].len() <= 10);
        assert_eq!(p.per_second, 10.0 / 16.0);
        // Frame 37 lands in bucket 37 / 16 = 2.
        assert_eq!(p.peaks[0][2], 0.5);
        assert_eq!(p.peaks[0].iter().filter(|&&v| v > 0.0).count(), 1);
    }

    /// Manual timing: `MX_WF_FILE=<audio> LOCALAPPDATA=<scratch> cargo test waveform::tests::timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn timing() {
        let path = std::env::var("MX_WF_FILE").expect("MX_WF_FILE");
        let ms = |t: Instant| t.elapsed().as_secs_f64() * 1000.0;
        let t = Instant::now();
        let p = decode(&path, 100.0, &AtomicBool::new(false)).unwrap();
        println!("decode: {:.0} ms, {:.1} s, {} ch, {} /s, {} buckets", ms(t), p.duration, p.channels, p.per_second, p.peaks[0].len());
        // Two concurrent requests share one decode; then memory and disk hits.
        let t = Instant::now();
        let a = std::thread::spawn({
            let path = path.clone();
            move || peaks(&path, 50.0).map(|p| Arc::as_ptr(&p) as usize)
        });
        let b = peaks(&path, 50.0).map(|p| Arc::as_ptr(&p) as usize);
        let a = a.join().unwrap();
        println!("2 concurrent: {:.0} ms, shared result: {}", ms(t), a.is_ok() && a.as_ref().ok() == b.as_ref().ok());
        let t = Instant::now();
        peaks(&path, 50.0).unwrap();
        println!("memory hit: {:.2} ms", ms(t));
        MEMORY.lock().clear();
        let t = Instant::now();
        peaks(&path, 50.0).unwrap();
        println!("disk hit: {:.1} ms", ms(t));
        // A cancelled decode stops right away.
        let t = Instant::now();
        let c = std::thread::spawn({
            let path = path.clone();
            move || peaks(&path, 20.0).err().map(|e| e.code)
        });
        std::thread::sleep(Duration::from_millis(60));
        cancel(&path, 20.0);
        println!("cancelled: {:?} after {:.0} ms", c.join().unwrap(), ms(t));
    }
}
