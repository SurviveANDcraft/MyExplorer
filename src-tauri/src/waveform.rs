//! Stand-in for the shared `audio_peaks` command (the real one replaces this file at merge):
//! FFmpeg decodes the first audio stream to low-rate PCM (mono or stereo), reduced to per-bucket
//! peaks (0..1, source time).

use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};

use serde::Serialize;

use crate::error::{AppError, AppResult};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioPeaks {
    pub duration: f64,
    pub channels: u32,
    pub per_second: f64,
    /// peaks[channel][bucket], 0..1.
    pub peaks: Vec<Vec<f32>>,
}

fn ffmpeg() -> AppResult<Command> {
    let exe = std::env::current_exe().map_err(|e| AppError::io(e.to_string()))?;
    let mut cands = vec![exe.parent().map(|d| d.join("ffmpeg.exe")).unwrap_or_default()];
    if cfg!(debug_assertions) {
        cands.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("bin").join("ffmpeg.exe"));
    }
    let p = cands.into_iter().find(|p| p.is_file()).ok_or_else(|| AppError::unsupported("ffmpeg.exe is missing"))?;
    let mut c = Command::new(p);
    c.creation_flags(0x0800_0000).stdin(Stdio::null()).args(["-hide_banner", "-nostdin"]);
    Ok(c)
}

#[tauri::command]
pub async fn audio_peaks(path: String, per_second: f64) -> AppResult<AudioPeaks> {
    tauri::async_runtime::spawn_blocking(move || peaks(&path, per_second)).await.map_err(|e| AppError::io(e.to_string()))?
}

fn peaks(path: &str, per_second: f64) -> AppResult<AudioPeaks> {
    let per_second = per_second.clamp(1.0, 2000.0);
    // Channel count from the stream line ("…, 48000 Hz, mono, fltp").
    let probe = ffmpeg()?.args(["-i", path]).stdout(Stdio::null()).stderr(Stdio::piped()).output()?;
    let info = String::from_utf8_lossy(&probe.stderr);
    let line = info.lines().find(|l| l.contains("Audio:")).ok_or_else(|| AppError::unsupported("No audio"))?;
    let channels: u32 = if line.contains(" mono") { 1 } else { 2 };
    let rate = ((per_second * 8.0).ceil() as u32).clamp(2000, 16000);
    let mut ch = ffmpeg()?
        .args(["-loglevel", "error", "-i", path, "-map", "0:a:0", "-vn", "-ac", &channels.to_string(), "-ar", &rate.to_string(), "-f", "s16le", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut raw = Vec::new();
    if let Some(mut o) = ch.stdout.take() {
        o.read_to_end(&mut raw)?;
    }
    let _ = ch.wait();
    let n = channels as usize;
    let frames = raw.len() / 2 / n;
    let duration = frames as f64 / rate as f64;
    let buckets = (duration * per_second).ceil() as usize;
    let mut out = vec![vec![0f32; buckets]; n];
    for f in 0..frames {
        let b = ((f as f64 / rate as f64) * per_second) as usize;
        if b >= buckets {
            break;
        }
        for (c, lane) in out.iter_mut().enumerate() {
            let i = (f * n + c) * 2;
            let v = (i16::from_le_bytes([raw[i], raw[i + 1]]) as f32 / 32768.0).abs();
            if v > lane[b] {
                lane[b] = v;
            }
        }
    }
    Ok(AudioPeaks { duration, channels, per_second, peaks: out })
}
