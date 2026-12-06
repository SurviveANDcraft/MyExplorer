//! Key change: a copy of an audio or video file with its sound moved by whole semitones at the
//! same tempo. Signalsmith Stretch (MIT, `native/`) does the pitch shift; FFmpeg decodes the
//! first audio track to float PCM on one pipe and encodes the result on another, copying the
//! picture, cover art, subtitles and tags across untouched. Memory stays flat however long the
//! file; the output keeps the source's format (and bitrate, never below a transparent floor).

use std::collections::HashSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::util::emit;

#[repr(C)]
struct Raw {
    _p: [u8; 0],
}

extern "C" {
    fn mx_stretch_new(channels: i32, rate: f32) -> *mut Raw;
    fn mx_stretch_free(h: *mut Raw);
    fn mx_stretch_semitones(h: *mut Raw, semitones: f32, tonality_limit: f32);
    fn mx_stretch_input_latency(h: *mut Raw) -> i32;
    fn mx_stretch_output_latency(h: *mut Raw) -> i32;
    fn mx_stretch_seek(h: *mut Raw, x: *const f32, n: i32);
    fn mx_stretch_process(h: *mut Raw, x: *const f32, y: *mut f32, n: i32);
    fn mx_stretch_flush(h: *mut Raw, y: *mut f32, n: i32);
}

/// Owned Signalsmith instance (interleaved I/O).
pub struct Stretch {
    h: *mut Raw,
    ch: usize,
}

unsafe impl Send for Stretch {}

impl Stretch {
    pub fn new(channels: usize, rate: u32, semitones: f32) -> Self {
        let h = unsafe { mx_stretch_new(channels as i32, rate as f32) };
        // Above ~8 kHz, treat content as noise rather than tones (Signalsmith's own default).
        unsafe { mx_stretch_semitones(h, semitones, (8000.0 / rate as f32).min(0.5)) };
        Stretch { h, ch: channels }
    }
    fn input_latency(&self) -> usize {
        unsafe { mx_stretch_input_latency(self.h) as usize }
    }
    fn output_latency(&self) -> usize {
        unsafe { mx_stretch_output_latency(self.h) as usize }
    }
    fn seek(&mut self, x: &[f32]) {
        unsafe { mx_stretch_seek(self.h, x.as_ptr(), (x.len() / self.ch) as i32) }
    }
    fn process(&mut self, x: &[f32], y: &mut [f32]) {
        debug_assert_eq!(x.len(), y.len());
        unsafe { mx_stretch_process(self.h, x.as_ptr(), y.as_mut_ptr(), (x.len() / self.ch) as i32) }
    }
    fn flush(&mut self, y: &mut [f32]) {
        unsafe { mx_stretch_flush(self.h, y.as_mut_ptr(), (y.len() / self.ch) as i32) }
    }
}

impl Drop for Stretch {
    fn drop(&mut self) {
        unsafe { mx_stretch_free(self.h) }
    }
}

/// Streaming, latency-compensated pitch shift: output frame i lines up with input frame i and
/// the output is exactly as long as the input (the streaming form of Signalsmith's `exact`).
pub struct Shifter {
    st: Stretch,
    ch: usize,
    il: usize,
    ol: usize,
    /// Input frames held back until the first `il` have arrived (they seed `seek`).
    pre: Vec<f32>,
    seeded: bool,
    /// Output frames still to drop at the start, and the dropped ones (folded back in).
    skip: usize,
    head: Vec<f32>,
    folded: usize,
    tmp: Vec<f32>,
}

impl Shifter {
    pub fn new(channels: usize, rate: u32, semitones: f32) -> Self {
        let st = Stretch::new(channels, rate, semitones);
        let (il, ol) = (st.input_latency(), st.output_latency());
        Shifter { st, ch: channels, il, ol, pre: Vec::new(), seeded: false, skip: ol, head: Vec::new(), folded: 0, tmp: Vec::new() }
    }

    /// Feed interleaved input; appends the output that is ready to `out`.
    pub fn push(&mut self, x: &[f32], out: &mut Vec<f32>) {
        if !self.seeded {
            self.pre.extend_from_slice(x);
            if self.pre.len() < self.il * self.ch {
                return;
            }
            let pre = std::mem::take(&mut self.pre);
            self.st.seek(&pre[..self.il * self.ch]);
            self.seeded = true;
            // The stream proper starts one input latency in (the seek covered the rest).
            self.run(&pre[self.il * self.ch..], out);
            return;
        }
        self.run(x, out);
    }

    fn run(&mut self, x: &[f32], out: &mut Vec<f32>) {
        if x.is_empty() {
            return;
        }
        self.tmp.resize(x.len(), 0.0);
        let mut y = std::mem::take(&mut self.tmp);
        self.st.process(x, &mut y);
        self.emit(&y, out);
        self.tmp = y;
    }

    fn emit(&mut self, y: &[f32], out: &mut Vec<f32>) {
        let ch = self.ch;
        let mut i = 0;
        // Drop the first `ol` frames, keeping them to fold back (as `exact` does).
        while self.skip > 0 && i < y.len() {
            let n = (self.skip * ch).min(y.len() - i);
            self.head.extend_from_slice(&y[i..i + n]);
            self.skip -= n / ch;
            i += n;
        }
        let start = out.len();
        out.extend_from_slice(&y[i..]);
        // channel[ol + k] -= channel[ol - 1 - k] for the first `ol` kept frames.
        let mut f = 0;
        while self.folded < self.ol && start + f * ch < out.len() {
            let src = (self.ol - 1 - self.folded) * ch;
            for c in 0..ch {
                if let Some(h) = self.head.get(src + c) {
                    out[start + f * ch + c] -= *h;
                }
            }
            self.folded += 1;
            f += 1;
        }
    }

    /// End of input: the tail, so the output is exactly as long as the input.
    pub fn finish(mut self, out: &mut Vec<f32>) {
        let ch = self.ch;
        if !self.seeded {
            // Shorter than the input latency: seed with what there is, padded.
            let mut pre = std::mem::take(&mut self.pre);
            let n = pre.len() / ch;
            pre.resize(self.il * ch, 0.0);
            self.st.seek(&pre);
            self.seeded = true;
            let mut y = vec![0f32; n * ch];
            self.st.process(&vec![0f32; n * ch], &mut y);
            self.emit(&y, out);
        } else {
            // The input's last `il` frames are still inside the stretcher: push zeros through.
            let z = vec![0f32; self.il * ch];
            self.run(&z, out);
        }
        let mut tail = vec![0f32; self.ol * ch];
        self.st.flush(&mut tail);
        self.emit(&tail, out);
    }
}

// ── Probe ───────────────────────────────────────────────────────────────────

#[derive(Debug, Default)]
struct Probe {
    codec: String,
    rate: u32,
    channels: usize,
    sample_fmt: String,
    kbps: u32,
    video: bool,
    cover: bool,
    duration: f64,
}

fn probe(path: &str) -> AppResult<Probe> {
    let out = super::ffmpeg()?.args(["-hide_banner", "-nostdin", "-i", path]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).output().map_err(|e| AppError::io(e.to_string()))?;
    let text = String::from_utf8_lossy(&out.stderr);
    let mut p = Probe::default();
    for line in text.lines() {
        let l = line.trim();
        if let Some(d) = l.strip_prefix("Duration: ") {
            let t = d.split(',').next().unwrap_or("");
            let parts: Vec<f64> = t.split(':').filter_map(|x| x.trim().parse().ok()).collect();
            if parts.len() == 3 {
                p.duration = parts[0] * 3600.0 + parts[1] * 60.0 + parts[2];
            }
        }
        if !l.starts_with("Stream #") {
            continue;
        }
        if let Some(i) = l.find("Video: ") {
            if l.contains("(attached pic)") {
                p.cover = true;
            } else {
                p.video = true;
            }
            let _ = i;
        } else if let Some(i) = l.find("Audio: ") {
            if p.rate != 0 {
                continue; // first audio stream only
            }
            let rest = &l[i + 7..];
            let fields: Vec<&str> = rest.split(", ").collect();
            p.codec = fields.first().map(|c| c.split(' ').next().unwrap_or("").to_string()).unwrap_or_default();
            for f in &fields {
                let f = f.trim();
                if let Some(hz) = f.strip_suffix(" Hz") {
                    p.rate = hz.trim().parse().unwrap_or(0);
                } else if let Some(k) = f.strip_suffix(" kb/s") {
                    p.kbps = k.split_whitespace().last().and_then(|x| x.parse().ok()).unwrap_or(0);
                } else if f == "mono" {
                    p.channels = 1;
                } else if f.starts_with("stereo") {
                    p.channels = 2;
                } else if let Some(n) = f.strip_suffix(" channels") {
                    p.channels = n.trim().parse().unwrap_or(2);
                } else if ["5.1", "7.1", "quad", "4.0", "5.0", "6.1", "2.1", "3.0"].iter().any(|x| f.starts_with(x)) {
                    p.channels = 6;
                } else if ["s16", "s16p", "s32", "s32p", "flt", "fltp", "dbl", "dblp", "u8", "s64"].iter().any(|x| f.starts_with(x)) {
                    p.sample_fmt = f.to_string();
                }
            }
        }
    }
    if p.rate == 0 {
        return Err(AppError::unsupported("This file has no sound to change"));
    }
    if p.channels == 0 {
        p.channels = 2;
    }
    Ok(p)
}

// ── Output plan ─────────────────────────────────────────────────────────────

struct Plan {
    ext: String,
    args: Vec<String>,
}

fn plan(src_ext: &str, p: &Probe, tkey: Option<&str>) -> Plan {
    let br = |floor: u32, cap: u32| format!("{}k", p.kbps.clamp(floor, cap));
    let hi_res = p.sample_fmt.starts_with("s32") || p.sample_fmt.contains("24 bit");
    let float = p.sample_fmt.starts_with("flt") || p.sample_fmt.starts_with("dbl");
    let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let (ext, mut args): (&str, Vec<String>) = if p.video {
        match src_ext {
            "mp4" | "m4v" | "mov" => (src_ext, a(&["-c:a", "aac", "-b:a", &br(256, 320), "-movflags", "+faststart"])),
            "webm" => ("webm", a(&["-c:a", "libopus", "-b:a", &br(160, 256)])),
            "avi" => ("avi", a(&["-c:a", "libmp3lame", "-b:a", &br(256, 320)])),
            _ => ("mkv", a(&["-map", "1:s?", "-c:s", "copy", "-c:a", "aac", "-b:a", &br(256, 320)])),
        }
    } else {
        match src_ext {
            "mp3" => ("mp3", a(&["-c:a", "libmp3lame", "-b:a", &br(192, 320), "-id3v2_version", "3"])),
            "flac" => ("flac", a(&["-c:a", "flac", "-sample_fmt", if hi_res { "s32" } else { "s16" }])),
            "wav" => ("wav", a(&["-c:a", if float { "pcm_f32le" } else if hi_res { "pcm_s24le" } else { "pcm_s16le" }])),
            "aif" | "aiff" => (src_ext, a(&["-c:a", if hi_res { "pcm_s24be" } else { "pcm_s16be" }])),
            "m4a" | "mp4" | "m4b" if p.codec == "alac" => (src_ext, a(&["-c:a", "alac"])),
            "m4a" | "mp4" | "m4b" | "aac" => (if src_ext == "aac" { "m4a" } else { src_ext }, a(&["-c:a", "aac", "-b:a", &br(256, 320)])),
            "ogg" | "oga" | "opus" => (src_ext, a(&["-c:a", "libopus", "-b:a", &br(160, 256)])),
            "wma" => ("wma", a(&["-c:a", "wmav2", "-b:a", &br(192, 320)])),
            _ => ("flac", a(&["-c:a", "flac"])),
        }
    };
    // Cover art rides along (copied) where the container can hold it.
    if !p.video && p.cover && matches!(ext, "mp3" | "flac" | "m4a" | "mp4" | "m4b") {
        args.extend(a(&["-c:v", "copy", "-disposition:v:0", "attached_pic"]));
    }
    // The new key in the tags, replacing a now-wrong one copied from the source.
    if let Some(k) = tkey {
        match ext {
            "mp3" => args.extend(a(&["-metadata", &format!("TKEY={k}")])),
            "flac" | "ogg" | "oga" | "opus" => args.extend(a(&["-metadata", &format!("INITIALKEY={k}")])),
            _ => {}
        }
    }
    Plan { ext: ext.to_string(), args }
}

/// "B minor" → "Bm", "F# major" → "F#" (the usual tag form); None for "+2 semitones".
fn tag_key(label: &str) -> Option<String> {
    let (t, m) = label.split_once(' ')?;
    if !t.chars().next()?.is_ascii_uppercase() || t.len() > 2 {
        return None;
    }
    match m {
        "minor" => Some(format!("{t}m")),
        "major" => Some(t.to_string()),
        _ => None,
    }
}

fn clean(label: &str) -> String {
    label.chars().filter(|c| !"<>:\"/\\|?*".contains(*c) && !c.is_control()).collect::<String>().trim().to_string()
}

pub fn output_name(src: &str, label: &str, ext: &str) -> PathBuf {
    let p = Path::new(src);
    let dir = p.parent().map(Path::to_path_buf).unwrap_or_default();
    let stem = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "audio".into());
    let label = clean(label);
    let mut n = 1;
    loop {
        let name = if n == 1 { format!("{stem} ({label}).{ext}") } else { format!("{stem} ({label}) {n}.{ext}") };
        let cand = dir.join(name);
        if !cand.exists() {
            return cand;
        }
        n += 1;
    }
}

// ── Export ──────────────────────────────────────────────────────────────────

static CANCELLED: LazyLock<Mutex<HashSet<u64>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

pub fn cancel(job: u64) {
    CANCELLED.lock().insert(job);
}

#[derive(Serialize, Clone)]
struct ShiftProgress {
    job: u64,
    frac: f64,
}

struct Cleanup<'a> {
    tmp: &'a Path,
    done: bool,
}
impl Drop for Cleanup<'_> {
    fn drop(&mut self) {
        if !self.done {
            let _ = std::fs::remove_file(self.tmp);
        }
    }
}

pub fn export(job: u64, path: &str, semitones: i32, label: &str) -> AppResult<String> {
    if semitones == 0 || semitones.abs() > 12 {
        return Err(AppError::new("invalid", "Choose a key change between -12 and +12 semitones"));
    }
    let res = run(job, path, semitones, label);
    CANCELLED.lock().remove(&job);
    res
}

fn run(job: u64, path: &str, semitones: i32, label: &str) -> AppResult<String> {
    let cancelled = || CANCELLED.lock().contains(&job);
    let p = probe(path)?;
    let src_ext = Path::new(path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let tkey = tag_key(label);
    let plan = plan(&src_ext, &p, tkey.as_deref());
    let out = output_name(path, label, &plan.ext);
    let tmp = out.with_file_name(format!("~{}", out.file_name().unwrap_or_default().to_string_lossy()));
    let mut guard = Cleanup { tmp: &tmp, done: false };
    let ch = p.channels.clamp(1, 2);
    let rate = p.rate.to_string();
    let chs = ch.to_string();

    let mut dec = super::ffmpeg()?
        .args(["-hide_banner", "-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-vn", "-sn", "-dn"])
        .args(["-ac", &chs, "-ar", &rate, "-f", "f32le", "-acodec", "pcm_f32le", "pipe:1"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| AppError::io(format!("Couldn't start ffmpeg: {e}")))?;
    let mut enc_cmd = super::ffmpeg()?;
    enc_cmd
        .args(["-hide_banner", "-y", "-v", "error", "-f", "f32le", "-ar", &rate, "-ac", &chs, "-i", "pipe:0", "-i", path])
        // Picture first for videos (players expect it); for audio files the sound leads, cover art after.
        .args(if p.video { ["-map", "1:v?", "-map", "0:a"] } else { ["-map", "0:a", "-map", "1:v?"] })
        .args(["-map_metadata", "1", "-c:v", "copy"])
        .args(&plan.args)
        .arg(&tmp)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut enc = enc_cmd.spawn().map_err(|e| AppError::io(format!("Couldn't start ffmpeg: {e}")))?;
    if let Some(j) = crate::media::HELPERS.as_ref() {
        j.adopt(&dec);
        j.adopt(&enc);
    }
    let mut err_pipe = enc.stderr.take();
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = err_pipe.as_mut() {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    let kill = |dec: &mut std::process::Child, enc: &mut std::process::Child| {
        let _ = dec.kill();
        let _ = enc.kill();
        let _ = dec.wait();
        let _ = enc.wait();
    };

    let mut src = dec.stdout.take().ok_or_else(|| AppError::io("no ffmpeg output"))?;
    let mut sink = enc.stdin.take().ok_or_else(|| AppError::io("no ffmpeg input"))?;
    let mut sh = Shifter::new(ch, p.rate, semitones as f32);
    let total = (p.duration * p.rate as f64).max(1.0);
    let mut buf = vec![0u8; 1 << 16];
    let mut carry = 0usize;
    let mut x: Vec<f32> = Vec::new();
    let mut y: Vec<f32> = Vec::new();
    let mut bytes: Vec<u8> = Vec::new();
    let mut frames = 0u64;
    let mut last = Instant::now();
    let failed = AtomicBool::new(false);
    emit("music-shift:progress", ShiftProgress { job, frac: 0.0 });
    let mut write = |y: &mut Vec<f32>, sink: &mut std::process::ChildStdin| -> bool {
        bytes.clear();
        bytes.extend(y.iter().flat_map(|v| v.clamp(-1.0, 1.0).to_le_bytes()));
        y.clear();
        sink.write_all(&bytes).is_ok()
    };
    loop {
        if cancelled() {
            drop(sink);
            kill(&mut dec, &mut enc);
            return Err(AppError::cancelled());
        }
        let n = match src.read(&mut buf[carry..]) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => {
                drop(sink);
                kill(&mut dec, &mut enc);
                return Err(AppError::io(e.to_string()));
            }
        };
        let have = carry + n;
        let frame_bytes = 4 * ch;
        let whole = have - have % frame_bytes;
        x.clear();
        x.extend(buf[..whole].chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])));
        buf.copy_within(whole..have, 0);
        carry = have - whole;
        frames += (x.len() / ch) as u64;
        sh.push(&x, &mut y);
        if !write(&mut y, &mut sink) {
            failed.store(true, Ordering::Relaxed);
            break;
        }
        if last.elapsed() >= Duration::from_millis(150) {
            last = Instant::now();
            emit("music-shift:progress", ShiftProgress { job, frac: (frames as f64 / total).min(0.98) });
        }
    }
    if !failed.load(Ordering::Relaxed) {
        sh.finish(&mut y);
        let _ = write(&mut y, &mut sink);
    }
    drop(sink);
    let _ = dec.wait();
    let ok = enc.wait().map(|s| s.success()).unwrap_or(false);
    let err = err_thread.join().unwrap_or_default();
    if cancelled() {
        return Err(AppError::cancelled());
    }
    if !ok || frames == 0 {
        let msg = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("The encoder stopped").trim().to_string();
        return Err(AppError::io(msg));
    }
    std::fs::rename(&tmp, &out).map_err(|e| AppError::io(e.to_string()))?;
    guard.done = true;
    emit("music-shift:progress", ShiftProgress { job, frac: 1.0 });
    Ok(out.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(f: f32, rate: u32, secs: f32) -> Vec<f32> {
        (0..(rate as f32 * secs) as usize).map(|i| (std::f32::consts::TAU * f * i as f32 / rate as f32).sin() * 0.5).collect()
    }

    /// Dominant frequency by a brute-force DFT scan around `guess`.
    fn freq(x: &[f32], rate: u32, lo: f32, hi: f32) -> f32 {
        let mut best = (0f32, 0f32);
        let mut f = lo;
        while f < hi {
            let (mut re, mut im) = (0f32, 0f32);
            for (i, v) in x.iter().enumerate() {
                let ph = std::f32::consts::TAU * f * i as f32 / rate as f32;
                re += v * ph.cos();
                im += v * ph.sin();
            }
            let m = re * re + im * im;
            if m > best.1 {
                best = (f, m);
            }
            f += 0.5;
        }
        best.0
    }

    #[test]
    fn shifts_pitch_keeps_length_and_timing() {
        let rate = 44_100;
        let x = sine(440.0, rate, 3.0);
        let mut sh = Shifter::new(1, rate, 3.0);
        let mut y = Vec::new();
        for c in x.chunks(4096) {
            sh.push(c, &mut y);
        }
        sh.finish(&mut y);
        assert_eq!(y.len(), x.len());
        let mid = &y[rate as usize..rate as usize + 8192];
        let f = freq(mid, rate, 480.0, 560.0);
        let want = 440.0 * 2f32.powf(3.0 / 12.0); // 523.25
        assert!((f - want).abs() < 2.0, "got {f}, want {want}");
        // Timing: a click at 1.5 s comes out at 1.5 s.
        let mut x2 = vec![0f32; rate as usize * 3];
        for v in &mut x2[rate as usize * 3 / 2..rate as usize * 3 / 2 + 200] {
            *v = 0.8;
        }
        let mut sh = Shifter::new(1, rate, 2.0);
        let mut y2 = Vec::new();
        for c in x2.chunks(3000) {
            sh.push(c, &mut y2);
        }
        sh.finish(&mut y2);
        let peak = y2.iter().enumerate().max_by(|a, b| a.1.abs().total_cmp(&b.1.abs())).unwrap().0 as f32 / rate as f32;
        assert!((peak - 1.5).abs() < 0.03, "click at {peak}");
    }

    #[test]
    fn tag_keys() {
        assert_eq!(tag_key("B minor").as_deref(), Some("Bm"));
        assert_eq!(tag_key("F# major").as_deref(), Some("F#"));
        assert_eq!(tag_key("+2 semitones"), None);
    }

    /// Manual: `MX_SHIFT_FILE=<audio> cargo test music::shift::tests::timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn timing() {
        let path = std::env::var("MX_SHIFT_FILE").expect("MX_SHIFT_FILE");
        let t = Instant::now();
        let out = export(1, &path, 2, "test +2").unwrap();
        println!("exported {out} in {:.2}s", t.elapsed().as_secs_f32());
    }
}
