//! Sound as its own track. Linked (the default), the player plays the file's own audio along
//! with the picture. Detached, the sound is a list of audio clips (source range, timeline place,
//! gain) mixed here, sample-exact, from a PCM copy of the source's audio:
//! - the preview plays that mix through a second, audio-only mpv as a generated WAV (a custom
//!   mpv protocol reads it straight from the mixer, so an edit costs a reload, not a render),
//!   kept in step with the picture's timeline clock (see `player::sync_voice`);
//! - the export encodes the very same mix (`Mix::write_wav`), so both sound alike.
//!
//! Channels (mono, left/right only, swap, balance) are one FFmpeg `pan` definition (`pan`) used
//! by the preview (mpv's af) and the export alike.

use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr};
use std::fs::File;
use std::io::Write;
use std::os::windows::fs::{FileExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::Instant;

use parking_lot::Mutex;
use serde::Deserialize;

use super::mpvapi::*;
use crate::error::{AppError, AppResult};

/// Sample rate of the mix (and of the PCM copy it is made from).
pub const RATE: u32 = 48_000;

/// One audio clip: source seconds [a, b) placed at timeline second `o` (before speed), at `vol`
/// (0 = muted).
#[derive(Deserialize, Clone, Copy, Debug)]
pub struct MixClip {
    pub a: f64,
    pub b: f64,
    pub o: f64,
    #[serde(default = "one")]
    pub vol: f64,
}
fn one() -> f64 {
    1.0
}

// ── Channels ─────────────────────────────────────────────────────────────────

/// The channel mapping as an FFmpeg filter chain (stereo out), or None when it changes nothing.
/// `channels`: stereo | mono | left | right | swap; `balance` -1 (left) .. 1 (right).
pub fn pan(channels: &str, balance: f64) -> Option<String> {
    let b = balance.clamp(-1.0, 1.0);
    // out[k] = m[k][0]·L + m[k][1]·R
    let m: [[f64; 2]; 2] = match channels {
        "mono" => [[0.5, 0.5], [0.5, 0.5]],
        "left" => [[1.0, 0.0], [1.0, 0.0]],
        "right" => [[0.0, 1.0], [0.0, 1.0]],
        "swap" => [[0.0, 1.0], [1.0, 0.0]],
        _ => [[1.0, 0.0], [0.0, 1.0]],
    };
    if m == [[1.0, 0.0], [0.0, 1.0]] && b.abs() < 1e-3 {
        return None;
    }
    let gain = [(1.0 - b).min(1.0), (1.0 + b).min(1.0)];
    let side = |k: usize| {
        let terms: Vec<String> = (0..2).filter(|&i| m[k][i] * gain[k] > 1e-6).map(|i| format!("{:.4}*c{i}", m[k][i] * gain[k])).collect();
        if terms.is_empty() { "0*c0".to_string() } else { terms.join("+") }
    };
    // Any source (mono, stereo, 5.1) becomes plain stereo first, the same way in both places.
    Some(format!("aformat=channel_layouts=stereo,pan=stereo|c0={}|c1={}", side(0), side(1)))
}

// ── PCM copy of the source's audio ───────────────────────────────────────────

/// The source's first audio stream as 48 kHz 16-bit PCM (mono or stereo), in a temp file.
pub struct Pcm {
    file: File,
    path: PathBuf,
    pub ch: usize,
    pub frames: u64,
}

impl Pcm {
    fn read_at(&self, mut off: u64, mut buf: &mut [u8]) {
        while !buf.is_empty() {
            match self.file.seek_read(buf, off) {
                Ok(0) | Err(_) => {
                    buf.fill(0);
                    return;
                }
                Ok(n) => {
                    off += n as u64;
                    buf = &mut buf[n..];
                }
            }
        }
    }
}

impl Drop for Pcm {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

type Slot = Arc<Mutex<Option<Arc<Pcm>>>>;
static PCMS: LazyLock<Mutex<HashMap<String, Slot>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// The PCM copy of `src`'s audio, made on first use (blocking; one FFmpeg run per file).
pub fn pcm(src: &str) -> AppResult<Arc<Pcm>> {
    let slot = PCMS.lock().entry(src.to_string()).or_default().clone();
    let mut g = slot.lock();
    if let Some(p) = g.as_ref() {
        return Ok(p.clone());
    }
    let p = Arc::new(decode(src)?);
    *g = Some(p.clone());
    Ok(p)
}

/// The copy if it's ready (never waits).
pub fn pcm_ready(src: &str) -> Option<Arc<Pcm>> {
    let slot = PCMS.lock().get(src).cloned()?;
    let g = slot.try_lock()?;
    g.clone()
}

fn decode(src: &str) -> AppResult<Pcm> {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let probe = super::export::output(super::export::ffmpeg()?.args(["-i", src]).stdout(Stdio::null()).stderr(Stdio::piped()))?;
    let info = String::from_utf8_lossy(&probe.stderr);
    let line = info.lines().find(|l| l.contains("Audio:")).ok_or_else(|| AppError::unsupported("This video has no sound"))?;
    let ch = if line.contains(" mono") { 1 } else { 2 };
    let dir = std::env::temp_dir().join("mx-vaudio");
    std::fs::create_dir_all(&dir)?;
    // Copies left by a process that was killed (a running one's are under a day old).
    if SEQ.load(Ordering::Relaxed) == 0 {
        let day = std::time::Duration::from_secs(86_400);
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            if e.metadata().and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|a| a > day)) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    let path = dir.join(format!("{}-{}.pcm", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
    let o = super::export::output(
        super::export::ffmpeg()?
            .args(["-y", "-loglevel", "error", "-i", src, "-map", "0:a:0", "-vn", "-ac", &ch.to_string(), "-ar", &RATE.to_string(), "-f", "s16le"])
            .arg(&path)
            .stdout(Stdio::null())
            .stderr(Stdio::piped()),
    )?;
    if !o.status.success() {
        let _ = std::fs::remove_file(&path);
        let e = String::from_utf8_lossy(&o.stderr);
        return Err(AppError::io(format!("Couldn't read the sound: {}", e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("stopped").trim())));
    }
    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_DELETE: u32 = 4;
    let file = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE).open(&path)?;
    let frames = file.metadata()?.len() / (ch as u64 * 2);
    Ok(Pcm { file, path, ch, frames })
}

/// Forget every PCM copy (their files go when the last mix using them does).
pub fn release_all() {
    PCMS.lock().clear();
    STREAMS.lock().clear();
}

// ── The mix ──────────────────────────────────────────────────────────────────

struct Placed {
    o: i64,
    a: i64,
    len: i64,
    vol: f32,
}

/// Audio clips over the PCM copy, `frames` long (the timeline's length).
pub struct Mix {
    pcm: Arc<Pcm>,
    clips: Vec<Placed>,
    pub frames: u64,
}

const HEADER: u64 = 44;

impl Mix {
    pub fn new(pcm: Arc<Pcm>, clips: &[MixClip], total: f64) -> Mix {
        let f = |t: f64| (t * RATE as f64).round() as i64;
        let clips = clips
            .iter()
            .filter(|c| c.vol > 1e-4 && c.b > c.a)
            .map(|c| Placed { o: f(c.o), a: f(c.a), len: f(c.b) - f(c.a), vol: c.vol.clamp(0.0, 4.0) as f32 })
            .collect();
        Mix { pcm, clips, frames: f(total).max(0) as u64 }
    }

    pub fn ch(&self) -> usize {
        self.pcm.ch
    }

    /// Mix frames [start, start + out.len() / ch) into `out` (interleaved f32).
    pub fn render(&self, start: u64, out: &mut [f32]) {
        out.fill(0.0);
        let ch = self.ch();
        let n = (out.len() / ch) as i64;
        let (s0, s1) = (start as i64, start as i64 + n);
        let mut buf = Vec::new();
        for c in &self.clips {
            let (x0, x1) = (s0.max(c.o), s1.min(c.o + c.len));
            if x1 <= x0 {
                continue;
            }
            let src = c.a + (x0 - c.o);
            let (lo, hi) = (src.max(0), (src + (x1 - x0)).min(self.pcm.frames as i64));
            if hi <= lo {
                continue;
            }
            buf.resize(((hi - lo) as usize) * ch * 2, 0u8);
            self.pcm.read_at(lo as u64 * ch as u64 * 2, &mut buf);
            let at = ((x0 + (lo - src)) - s0) as usize * ch;
            for (i, s) in buf.chunks_exact(2).enumerate() {
                out[at + i] += i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0 * c.vol;
            }
        }
    }

    fn data_len(&self) -> u64 {
        self.frames * self.ch() as u64 * 4
    }

    /// WAV header: 32-bit float PCM.
    fn header(&self) -> [u8; HEADER as usize] {
        let ch = self.ch() as u16;
        let data = self.data_len().min(u32::MAX as u64 - 64) as u32;
        let mut h = [0u8; HEADER as usize];
        let mut w = &mut h[..];
        let _ = w.write_all(b"RIFF");
        let _ = w.write_all(&(36 + data).to_le_bytes());
        let _ = w.write_all(b"WAVEfmt ");
        let _ = w.write_all(&16u32.to_le_bytes());
        let _ = w.write_all(&3u16.to_le_bytes());
        let _ = w.write_all(&ch.to_le_bytes());
        let _ = w.write_all(&RATE.to_le_bytes());
        let _ = w.write_all(&(RATE * ch as u32 * 4).to_le_bytes());
        let _ = w.write_all(&(ch * 4).to_le_bytes());
        let _ = w.write_all(&32u16.to_le_bytes());
        let _ = w.write_all(b"data");
        let _ = w.write_all(&data.to_le_bytes());
        h
    }

    fn size(&self) -> u64 {
        HEADER + self.data_len().min(u32::MAX as u64 - 64)
    }

    /// Bytes [off, off + buf.len()) of the WAV file.
    fn read(&self, off: u64, buf: &mut [u8]) -> usize {
        let size = self.size();
        if off >= size {
            return 0;
        }
        let n = (buf.len() as u64).min(size - off) as usize;
        let mut done = 0;
        if off < HEADER {
            let h = self.header();
            let k = ((HEADER - off) as usize).min(n);
            buf[..k].copy_from_slice(&h[off as usize..off as usize + k]);
            done = k;
        }
        if done < n {
            let bpf = self.ch() as u64 * 4;
            let p = off + done as u64 - HEADER;
            let (f0, f1) = (p / bpf, (p + (n - done) as u64).div_ceil(bpf));
            let mut v = vec![0f32; ((f1 - f0) as usize) * self.ch()];
            self.render(f0, &mut v);
            let skip = (p - f0 * bpf) as usize;
            for (i, b) in buf[done..n].iter_mut().enumerate() {
                let j = skip + i;
                *b = v[j / 4].to_le_bytes()[j % 4];
            }
        }
        n
    }

    /// The whole mix as a WAV file (what the export encodes).
    pub fn write_wav(&self, path: &Path, dead: &dyn Fn() -> bool) -> AppResult<()> {
        let mut f = std::io::BufWriter::with_capacity(1 << 20, File::create(path)?);
        f.write_all(&self.header())?;
        let ch = self.ch();
        let step = RATE as u64;
        let mut v = vec![0f32; step as usize * ch];
        let mut bytes = Vec::with_capacity(v.len() * 4);
        let mut at = 0;
        while at < self.frames {
            if dead() {
                return Err(AppError::cancelled());
            }
            let n = step.min(self.frames - at) as usize;
            self.render(at, &mut v[..n * ch]);
            bytes.clear();
            for s in &v[..n * ch] {
                bytes.extend_from_slice(&s.to_le_bytes());
            }
            f.write_all(&bytes)?;
            at += n as u64;
        }
        f.flush()?;
        Ok(())
    }
}

// ── The mix as an mpv protocol ───────────────────────────────────────────────

const PROTO: &str = "mxmix";
static STREAMS: LazyLock<Mutex<HashMap<String, Arc<Mix>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

struct Reader {
    mix: Arc<Mix>,
    pos: u64,
}

unsafe extern "C" fn s_open(_ud: *mut c_void, uri: *mut c_char, info: *mut StreamCbInfo) -> i32 {
    // SAFETY: mpv passes a valid C string and info struct.
    let uri = unsafe { CStr::from_ptr(uri) }.to_string_lossy().into_owned();
    let Some(mix) = STREAMS.lock().get(&uri).cloned() else { return ERR_LOADING_FAILED };
    let r = Box::into_raw(Box::new(Reader { mix, pos: 0 }));
    // SAFETY: as above; the cookie is freed in s_close.
    unsafe {
        (*info).cookie = r as *mut c_void;
        (*info).read_fn = Some(s_read);
        (*info).seek_fn = Some(s_seek);
        (*info).size_fn = Some(s_size);
        (*info).close_fn = Some(s_close);
    }
    0
}
unsafe extern "C" fn s_read(cookie: *mut c_void, buf: *mut c_char, n: u64) -> i64 {
    // SAFETY: cookie is our Reader; buf holds n bytes.
    let r = unsafe { &mut *(cookie as *mut Reader) };
    let n = n.min(1 << 18) as usize;
    let out = unsafe { std::slice::from_raw_parts_mut(buf as *mut u8, n) };
    let k = r.mix.read(r.pos, out);
    r.pos += k as u64;
    k as i64
}
unsafe extern "C" fn s_seek(cookie: *mut c_void, off: i64) -> i64 {
    // SAFETY: cookie is our Reader.
    let r = unsafe { &mut *(cookie as *mut Reader) };
    if off < 0 || off as u64 > r.mix.size() {
        return -20; // MPV_ERROR_GENERIC
    }
    r.pos = off as u64;
    off
}
unsafe extern "C" fn s_size(cookie: *mut c_void) -> i64 {
    // SAFETY: cookie is our Reader.
    unsafe { &*(cookie as *mut Reader) }.mix.size() as i64
}
unsafe extern "C" fn s_close(cookie: *mut c_void) {
    // SAFETY: allocated in s_open, closed once by mpv.
    drop(unsafe { Box::from_raw(cookie as *mut Reader) });
}

// ── The audio-only player ────────────────────────────────────────────────────

/// A second, audio-only mpv that plays the mix. The editor's player drives it (play, pause,
/// seek, small speed corrections) from its own timeline clock.
pub struct Voice {
    mpv: Mpv,
    id: u32,
    gen: AtomicU64,
    /// Last reported time-pos, when, and whether it was playing.
    pos: Mutex<(f64, Instant, bool)>,
    /// A seek is under way (positions are stale until playback restarts).
    pub seeking: AtomicBool,
    pub loaded: AtomicBool,
    paused: AtomicBool,
    closed: AtomicBool,
    speed: Mutex<f64>,
}

impl Voice {
    pub fn new(id: u32) -> AppResult<Arc<Voice>> {
        let ao = std::env::var("MX_VEDIT_AO").unwrap_or_default();
        let mut opts: Vec<(&str, &str)> = vec![
            ("config", "no"),
            ("terminal", "no"),
            ("load-scripts", "no"),
            ("ytdl", "no"),
            ("vid", "no"),
            ("video", "no"),
            ("force-window", "no"),
            ("idle", "yes"),
            ("keep-open", "always"),
            ("pause", "yes"),
            ("hr-seek", "yes"),
            ("volume-max", "100"),
            ("audio-file-auto", "no"),
            ("input-default-bindings", "no"),
            // Short buffers: corrections and seeks take effect quickly.
            ("audio-buffer", "0.1"),
        ];
        if !ao.is_empty() {
            opts.push(("ao", &ao));
        }
        let mpv = Mpv::new(&opts)?;
        mpv.add_protocol(PROTO, s_open)?;
        let v = Arc::new(Voice {
            mpv,
            id,
            gen: AtomicU64::new(0),
            pos: Mutex::new((0.0, Instant::now(), false)),
            seeking: AtomicBool::new(false),
            loaded: AtomicBool::new(false),
            paused: AtomicBool::new(true),
            closed: AtomicBool::new(false),
            speed: Mutex::new(1.0),
        });
        v.mpv.observe(1, "time-pos", FMT_DOUBLE);
        v.mpv.observe(2, "pause", FMT_FLAG);
        let ev = v.clone();
        std::thread::Builder::new().name(format!("vedit-voice-{id}")).spawn(move || ev.events()).map_err(|e| AppError::io(e.to_string()))?;
        Ok(v)
    }

    fn events(self: Arc<Self>) {
        while let Some(ev) = self.mpv.wait(-1.0) {
            match ev.event_id {
                EV_SHUTDOWN => break,
                EV_PROPERTY_CHANGE => {
                    // SAFETY: data points to an mpv_event_property for this event type.
                    let prop = unsafe { &*(ev.data as *const EventProperty) };
                    match prop_name(prop).as_str() {
                        "time-pos" => {
                            if let Some(t) = prop_f64(prop) {
                                *self.pos.lock() = (t, Instant::now(), !self.paused.load(Ordering::Relaxed));
                            }
                        }
                        "pause" => {
                            let p = prop_flag(prop);
                            let mut g = self.pos.lock();
                            *g = (self.now_locked(&g), Instant::now(), !p);
                        }
                        _ => {}
                    }
                }
                EV_FILE_LOADED => {
                    self.loaded.store(true, Ordering::SeqCst);
                    self.seeking.store(false, Ordering::SeqCst);
                }
                EV_PLAYBACK_RESTART => self.seeking.store(false, Ordering::SeqCst),
                _ => {}
            }
            if self.closed.load(Ordering::Relaxed) {
                break;
            }
        }
        self.mpv.destroy();
    }

    fn now_locked(&self, g: &(f64, Instant, bool)) -> f64 {
        if !g.2 {
            return g.0;
        }
        g.0 + g.1.elapsed().as_secs_f64().min(0.25) * *self.speed.lock()
    }

    /// Where it is playing now (extrapolated between reports).
    pub fn now(&self) -> f64 {
        let g = self.pos.lock();
        self.now_locked(&g)
    }

    /// Play `mix` from timeline second `at`.
    pub fn load(&self, mix: Arc<Mix>, at: f64, paused: bool) {
        let gen = self.gen.fetch_add(1, Ordering::SeqCst) + 1;
        let uri = format!("{PROTO}://{}/{gen}", self.id);
        {
            let mut s = STREAMS.lock();
            let mine = format!("{PROTO}://{}/", self.id);
            s.retain(|k, _| !k.starts_with(&mine));
            s.insert(uri.clone(), mix);
        }
        self.seeking.store(true, Ordering::SeqCst);
        self.set_paused(paused);
        self.mpv.set("start", &format!("{:.6}", at.max(0.0)));
        self.mpv.cmd_async(&["loadfile", &uri, "replace"]);
        *self.pos.lock() = (at, Instant::now(), false);
    }

    pub fn seek(&self, t: f64) {
        self.seeking.store(true, Ordering::SeqCst);
        self.mpv.cmd_async(&["seek", &format!("{:.6}", t.max(0.0)), "absolute+exact"]);
        let p = !self.paused.load(Ordering::Relaxed);
        *self.pos.lock() = (t, Instant::now(), p);
    }

    pub fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    pub fn set_paused(&self, p: bool) {
        if self.paused.swap(p, Ordering::SeqCst) != p {
            self.mpv.set("pause", if p { "yes" } else { "no" });
        }
    }

    pub fn set_speed(&self, s: f64) {
        let mut g = self.speed.lock();
        if (*g - s).abs() > 1e-4 {
            *g = s;
            self.mpv.set("speed", &format!("{s:.5}"));
        }
    }

    pub fn set(&self, name: &str, value: &str) {
        self.mpv.set(name, value);
    }

    pub fn shut(&self) {
        STREAMS.lock().retain(|k, _| !k.starts_with(&format!("{PROTO}://{}/", self.id)));
        self.closed.store(true, Ordering::Relaxed);
        self.mpv.cmd_async(&["stop"]);
        self.mpv.wakeup();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pan_definitions() {
        assert_eq!(pan("stereo", 0.0), None);
        assert_eq!(pan("swap", 0.0).unwrap(), "aformat=channel_layouts=stereo,pan=stereo|c0=1.0000*c1|c1=1.0000*c0");
        assert_eq!(pan("mono", 0.0).unwrap(), "aformat=channel_layouts=stereo,pan=stereo|c0=0.5000*c0+0.5000*c1|c1=0.5000*c0+0.5000*c1");
        // Full right: the left side is silent.
        assert_eq!(pan("stereo", 1.0).unwrap(), "aformat=channel_layouts=stereo,pan=stereo|c0=0*c0|c1=1.0000*c1");
    }
}
