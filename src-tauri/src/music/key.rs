//! Musical key detection: which of the 24 major/minor keys a recording is in, how sure that is,
//! and — for long files holding several songs or a key change — where each key starts and ends.
//!
//! Pipeline (all local, ~0.3 s for a 4-minute song):
//! 1. Mono PCM at 11 025 Hz → 8192-point spectra every 2048 samples (0.19 s) → the 60 strongest
//!    spectral peaks per frame (parabolic interpolation).
//! 2. Tuning: the recording's offset from A = 440 Hz (circular mean of the peaks' cents).
//! 3. Per frame: a harmonic pitch-class profile (8 harmonics, cos² spreading, 1/3-semitone bins)
//!    for the treble, a plain one for the bass (< 220 Hz), and "strong pitch class" votes.
//! 4. A transposition-tied linear model over those 36 features scores the 24 keys; a softmax at
//!    a calibrated temperature turns the scores into probabilities.
//!
//! The model was trained on the GiantSteps MTG key set (1 000 tracks) and checked on the separate
//! GiantSteps key set (604 tracks): 62 % exactly right, 70 % MIREX-weighted (fifths/relatives
//! count partly) — on par with published template methods on that (hard, electronic) data.
//! Calibration on the held-out set: a stated 50 %+ is right ~75–88 % of the time; below 30 % we
//! say "no clear key" rather than guess. Speech, effects and noise land under 30 %.

use realfft::RealFftPlanner;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

pub const SR: u32 = 11_025;
const N: usize = 8192;
pub const HOP: usize = 2048;
const FMIN: f32 = 50.0;
const FMAX: f32 = 5000.0;
const MAX_PEAKS: usize = 60;
/// Softmax temperature fitted on held-out data (negative log-likelihood).
const TEMPERATURE: f32 = 14.1;
/// Below this probability we don't name a key.
const MIN_CONFIDENCE: f32 = 0.30;
/// Bumped whenever the analysis changes, so cached results are recomputed.
pub const VERSION: u32 = 1;

pub fn frame_secs() -> f64 {
    HOP as f64 / SR as f64
}

#[derive(Clone, Copy)]
pub struct Peak {
    pub f: f32,
    pub m: f32,
}

/// Spectral peaks of one frame plus its loudness.
pub struct Frame {
    pub peaks: Vec<Peak>,
    pub rms: f32,
}

/// Streams PCM into frames, in parallel batches, keeping only what the key model needs.
pub struct Analyzer {
    win: Vec<f32>,
    fft: std::sync::Arc<dyn realfft::RealToComplex<f32>>,
    buf: Vec<f32>,
    pub frames: Vec<Frame>,
}

impl Default for Analyzer {
    fn default() -> Self {
        Self::new()
    }
}

impl Analyzer {
    pub fn new() -> Self {
        let win = (0..N).map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / N as f32).cos()).collect();
        Analyzer { win, fft: RealFftPlanner::<f32>::new().plan_fft_forward(N), buf: Vec::new(), frames: Vec::new() }
    }

    /// Add mono samples; full frames are analysed once enough have arrived.
    pub fn push(&mut self, pcm: &[f32]) {
        self.buf.extend_from_slice(pcm);
        // Batches of 64 frames keep every core busy without holding much audio.
        let batch = 64;
        if self.buf.len() >= N + HOP * batch {
            let n = (self.buf.len() - N) / HOP + 1;
            self.run(n);
        }
    }

    pub fn finish(mut self) -> Vec<Frame> {
        if !self.buf.is_empty() {
            // The tail: whatever is left, zero-padded to one last frame.
            let n = if self.buf.len() <= N { 1 } else { (self.buf.len() - N).div_ceil(HOP) + 1 };
            self.buf.resize((n - 1) * HOP + N, 0.0);
            self.run(n);
        }
        self.frames
    }

    fn run(&mut self, n: usize) {
        let (buf, win, fft) = (&self.buf, &self.win, &self.fft);
        let out: Vec<Frame> = (0..n)
            .into_par_iter()
            .map_init(
                || (fft.make_input_vec(), fft.make_output_vec(), fft.make_scratch_vec(), vec![0f32; N / 2 + 1]),
                |(inp, spec, scr, mag), fi| {
                    let s = fi * HOP;
                    let mut e = 0f32;
                    for i in 0..N {
                        let x = buf[s + i];
                        e += x * x;
                        inp[i] = x * win[i];
                    }
                    let _ = fft.process_with_scratch(inp, spec, scr);
                    for (k, c) in spec.iter().enumerate() {
                        mag[k] = c.norm();
                    }
                    Frame { peaks: peaks(mag), rms: (e / N as f32).sqrt() }
                },
            )
            .collect();
        self.frames.extend(out);
        self.buf.drain(..n * HOP);
    }
}

fn peaks(mag: &[f32]) -> Vec<Peak> {
    let bin_hz = SR as f32 / N as f32;
    let k0 = (FMIN / bin_hz) as usize;
    let k1 = ((FMAX / bin_hz) as usize).min(mag.len() - 2);
    let mx = mag[k0..k1].iter().cloned().fold(0f32, f32::max);
    if mx <= 1e-9 {
        return vec![];
    }
    let floor = mx * 1e-3; // -60 dB
    let mut v = Vec::new();
    for k in k0.max(1)..k1 {
        let b = mag[k];
        if b > floor && b > mag[k - 1] && b >= mag[k + 1] {
            let (a, c) = ((mag[k - 1] + 1e-12).ln(), (mag[k + 1] + 1e-12).ln());
            let bl = b.ln();
            let den = a - 2.0 * bl + c;
            let p = if den.abs() > 1e-12 { 0.5 * (a - c) / den } else { 0.0 };
            let m = (bl - 0.25 * (a - c) * p).exp();
            v.push(Peak { f: (k as f32 + p) * bin_hz, m });
        }
    }
    v.sort_by(|x, y| y.m.total_cmp(&x.m));
    v.truncate(MAX_PEAKS);
    v
}

/// Offset of the recording's A from 440 Hz, in cents (-50..50).
pub fn tuning(frames: &[Frame]) -> f32 {
    let (mut sx, mut sy) = (0f64, 0f64);
    for fr in frames {
        for p in &fr.peaks {
            let ph = 12.0 * (p.f as f64 / 440.0).log2() * std::f64::consts::TAU;
            let w = p.m as f64;
            sx += w * ph.cos();
            sy += w * ph.sin();
        }
    }
    (sy.atan2(sx) / std::f64::consts::TAU * 100.0) as f32
}

/// How tightly the strong peaks sit on one semitone grid: ~0 for speech and noise, higher for
/// sustained notes.
pub fn tonality(frames: &[Frame]) -> f32 {
    let (mut sx, mut sy, mut sw) = (0f64, 0f64, 0f64);
    for fr in frames {
        let mx = fr.peaks.first().map_or(0.0, |q| q.m);
        for p in &fr.peaks {
            if p.f < 80.0 || p.f > 2500.0 || p.m < mx * 0.05 {
                continue;
            }
            let ph = 12.0 * (p.f as f64 / 440.0).log2() * std::f64::consts::TAU;
            let w = (p.m / mx) as f64;
            sx += w * ph.cos();
            sy += w * ph.sin();
            sw += w;
        }
    }
    ((sx * sx + sy * sy).sqrt() / sw.max(1e-9)) as f32
}

/// Pitch-class profile of a set of peaks (C = 0): `harmonics` sub-harmonics per peak with
/// weight `decay`^(h-1), magnitudes relative to the frame's strongest peak, to the power 0.5.
fn pcp(peaks: &[Peak], fref: f32, harmonics: usize, decay: f32) -> [f32; 12] {
    let mut h = [0f32; 36];
    let mx = peaks.first().map_or(0.0, |q| q.m).max(1e-12);
    for pk in peaks {
        let m = (pk.m / mx).sqrt();
        for hh in 1..=harmonics {
            let f0 = pk.f / hh as f32;
            if f0 < FMIN {
                break;
            }
            let w = m * decay.powi(hh as i32 - 1);
            let pos = 12.0 * (f0 / fref).log2() + 9.0;
            let b = (pos * 3.0).rem_euclid(36.0);
            let c = b.round() as i32;
            for j in c - 2..=c + 2 {
                let d = (b - j as f32).abs();
                if d < 2.0 {
                    h[j.rem_euclid(36) as usize] += w * (std::f32::consts::PI * d / 4.0).cos().powi(2);
                }
            }
        }
    }
    let mut c = [0f32; 12];
    for s in 0..12 {
        c[s] = h[3 * s] + 0.5 * (h[(3 * s + 35) % 36] + h[3 * s + 1]);
    }
    c
}

pub const D: usize = 36;

/// Per-frame feature contributions; a span's features are their sums, normalised per group.
pub fn frame_features(frames: &[Frame], tune: f32) -> Vec<[f32; D]> {
    let fref = 440.0 * 2f32.powf(tune / 1200.0);
    frames
        .par_iter()
        .map(|fr| {
            let mut f = [0f32; D];
            let mut tre = pcp(&fr.peaks, fref, 8, 0.6);
            let m = tre.iter().cloned().fold(0f32, f32::max);
            if m > 0.0 {
                for x in &mut tre {
                    *x /= m;
                }
            }
            let bass_peaks: Vec<Peak> = fr.peaks.iter().copied().filter(|p| p.f < 220.0).collect();
            let bass = pcp(&bass_peaks, fref, 1, 1.0);
            let bm = bass.iter().cloned().fold(0f32, f32::max);
            for i in 0..12 {
                f[i] = tre[i];
                if bm > 0.0 {
                    f[12 + i] = bass[i] / bm;
                }
                if tre[i] > 0.6 {
                    f[24 + i] = 1.0;
                }
            }
            f
        })
        .collect()
}

fn normalise(mut f: [f32; D]) -> [f32; D] {
    for g in 0..D / 12 {
        let s: f32 = f[g * 12..g * 12 + 12].iter().sum::<f32>().max(1e-9);
        for x in &mut f[g * 12..g * 12 + 12] {
            *x /= s;
        }
    }
    f
}

// Trained weights (see module docs): [major, minor] × [treble 12 | bass 12 | votes 12], tonic-relative.
const W: [[f32; D]; 2] = [
    [
        82.317505, -44.765427, 5.256374, -45.928875, 49.254684, -10.120735, -43.579456, 58.567406, -40.17906, -0.1990712, -25.240978, -11.595517,
        93.582214, 2.4003794, -9.14587, -27.356758, -4.2404346, 6.087598, -9.415298, 22.948948, -31.598356, -23.924482, -26.614834, -18.936878,
        193.61496, -90.97852, -0.82257617, -94.902664, 127.210434, -28.446793, -89.62694, 141.11038, -80.29531, -13.882906, -48.880363, -40.31129,
    ],
    [
        83.42291, -41.345493, -16.817501, 39.827106, -4.407685, -24.933838, -14.591785, 62.7219, -15.305626, -38.749523, 32.10041, -35.69972,
        119.4242, 5.3011622, -12.681484, 1.587157, 18.763924, -45.98996, -23.787067, 10.505452, 16.207754, -19.060318, -26.055195, -17.994492,
        186.61343, -89.301605, -41.496765, 83.3821, -11.3308525, -56.483334, -36.89669, 154.58406, -60.476807, -85.58142, 64.786766, -81.57528,
    ],
];
const B: [f32; 2] = [-0.18202096, 0.18210818];

/// Probabilities of the 24 keys (0..12 major on C..B, 12..24 minor) for summed frame features.
pub fn key_probs(sum: &[f32; D]) -> [f32; 24] {
    let f = normalise(*sum);
    let mut s = [0f32; 24];
    for k in 0..24 {
        let (t, m) = (k % 12, k / 12);
        let mut v = B[m];
        for g in 0..3 {
            for i in 0..12 {
                v += W[m][g * 12 + i] * f[g * 12 + (i + t) % 12];
            }
        }
        s[k] = v / TEMPERATURE;
    }
    let mx = s.iter().cloned().fold(f32::MIN, f32::max);
    let mut z = 0f32;
    for v in &mut s {
        *v = (*v - mx).exp();
        z += *v;
    }
    for v in &mut s {
        *v /= z;
    }
    s
}

// ── Results ─────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyGuess {
    /// Pitch class of the tonic, C = 0.
    pub tonic: u8,
    pub minor: bool,
    /// Calibrated probability, 0–1.
    pub confidence: f32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyResult {
    /// None: no clear key (not tonal music, or too ambiguous to say).
    pub key: Option<KeyGuess>,
    /// A close, musically related runner-up (relative, parallel or fifth), when it's a real contender.
    pub alt: Option<KeyGuess>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeySection {
    pub start: f64,
    pub end: f64,
    #[serde(flatten)]
    pub result: KeyResult,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct KeyReport {
    pub duration: f64,
    /// The whole file's key (for several songs: the one that covers the most time).
    #[serde(flatten)]
    pub overall: KeyResult,
    /// Cents from A = 440 Hz.
    pub tuning: f32,
    /// Two or more when the key changes (several songs, a modulation); empty otherwise.
    pub sections: Vec<KeySection>,
}

fn guess(k: usize, p: f32) -> KeyGuess {
    KeyGuess { tonic: (k % 12) as u8, minor: k >= 12, confidence: (p * 100.0).round() / 100.0 }
}

fn related(a: usize, b: usize) -> bool {
    let (at, am, bt, bm) = (a % 12, a >= 12, b % 12, b >= 12);
    if am == bm {
        return (at + 7) % 12 == bt || (bt + 7) % 12 == at; // fifth
    }
    if at == bt {
        return true; // parallel
    }
    // relative: A minor ↔ C major
    if am { (at + 3) % 12 == bt } else { (bt + 3) % 12 == at }
}

pub fn classify(sum: &[f32; D], tonal: f32) -> KeyResult {
    let p = key_probs(sum);
    let mut order: Vec<usize> = (0..24).collect();
    order.sort_by(|&a, &b| p[b].total_cmp(&p[a]));
    let (k1, k2) = (order[0], order[1]);
    let p1 = p[k1];
    if p1 < MIN_CONFIDENCE || (tonal < 0.06 && p1 < 0.5) {
        return KeyResult { key: None, alt: None };
    }
    let alt = (p[k2] >= 0.15 && related(k1, k2)).then(|| guess(k2, p[k2]));
    KeyResult { key: Some(guess(k1, p1)), alt }
}

// ── Sections ────────────────────────────────────────────────────────────────

/// Window and step of the key track, in frames (~12 s and ~3 s).
const WIN: usize = 64;
const STEP: usize = 16;
/// How eager the section finder is. Tuned on real music (see `tests::dataset`): single-key
/// tracks must stay whole, back-to-back songs in different keys must split near the join.
#[derive(Clone, Copy, Debug)]
pub struct SectionParams {
    /// Log-probability cost of changing key between two windows.
    pub switch_cost: f32,
    /// Shortest section we report, seconds; shorter key flickers fold into their neighbours.
    pub min_section: f64,
    /// Both sides of a boundary must name their key at least this confidently...
    pub min_conf: f32,
    /// ...and give the other side's key at most this probability.
    pub max_cross: f32,
}

pub const SECTIONS: SectionParams = SectionParams { switch_cost: 4.0, min_section: 25.0, min_conf: 0.45, max_cross: 0.1 };

fn span_sum(prefix: &[[f32; D]], a: usize, b: usize) -> [f32; D] {
    let mut s = [0f32; D];
    for i in 0..D {
        s[i] = prefix[b][i] - prefix[a][i];
    }
    s
}

/// Key sections by Viterbi decoding of windowed key probabilities, then cleanup and a fresh
/// classification of each section as a whole.
fn sections(frames: &[Frame], feats: &[[f32; D]], prefix: &[[f32; D]], sp: &SectionParams) -> Vec<(usize, usize)> {
    let n = feats.len();
    if (n as f64) * frame_secs() < 2.0 * sp.min_section || n < WIN + STEP {
        return vec![(0, n)];
    }
    let starts: Vec<usize> = (0..=(n - WIN) / STEP).map(|i| i * STEP).collect();
    let loud = frames.iter().map(|f| f.rms).fold(0f32, f32::max);
    let emis: Vec<[f32; 24]> = starts
        .par_iter()
        .map(|&s| {
            let rms = frames[s..s + WIN].iter().map(|f| f.rms).sum::<f32>() / WIN as f32;
            if rms < loud * 0.01 {
                return [(1.0f32 / 24.0).ln(); 24]; // silence says nothing about the key
            }
            let p = key_probs(&span_sum(prefix, s, s + WIN));
            let mut l = [0f32; 24];
            for k in 0..24 {
                l[k] = p[k].max(1e-6).ln();
            }
            l
        })
        .collect();
    // Viterbi
    let m = emis.len();
    let mut score = emis[0];
    let mut back = vec![[0u8; 24]; m];
    for t in 1..m {
        let (best_k, best) = (0..24).fold((0, f32::MIN), |acc, k| if score[k] > acc.1 { (k, score[k]) } else { acc });
        let mut next = [0f32; 24];
        for k in 0..24 {
            let (from, v) = if score[k] >= best - sp.switch_cost { (k, score[k]) } else { (best_k, best - sp.switch_cost) };
            next[k] = v + emis[t][k];
            back[t][k] = from as u8;
        }
        score = next;
    }
    let mut path = vec![0usize; m];
    path[m - 1] = (0..24).max_by(|&a, &b| score[a].total_cmp(&score[b])).unwrap_or(0);
    for t in (1..m).rev() {
        path[t - 1] = back[t][path[t]] as usize;
    }
    // Runs of windows → frame ranges; a change between windows t-1 and t sits at window t's centre minus half a step.
    let mut cuts = vec![0usize];
    for t in 1..m {
        if path[t] != path[t - 1] {
            cuts.push(starts[t] + WIN / 2 - STEP / 2);
        }
    }
    cuts.push(n);
    let mut segs: Vec<(usize, usize)> = cuts.windows(2).map(|w| (w[0], w[1])).filter(|s| s.1 > s.0).collect();
    // Fold short flickers into a neighbour (the shorter side first, so long songs stay intact).
    let min_frames = (sp.min_section / frame_secs()) as usize;
    while segs.len() > 1 {
        let Some((i, _)) = segs.iter().enumerate().filter(|(_, s)| s.1 - s.0 < min_frames).min_by_key(|(_, s)| s.1 - s.0) else { break };
        let j = if i == 0 {
            1
        } else if i == segs.len() - 1 {
            i - 1
        } else if segs[i - 1].1 - segs[i - 1].0 >= segs[i + 1].1 - segs[i + 1].0 {
            i - 1
        } else {
            i + 1
        };
        let (a, b) = (segs[i.min(j)].0, segs[i.max(j)].1);
        segs[i.min(j)] = (a, b);
        segs.remove(i.max(j));
    }
    // Move each boundary to the quietest moment nearby: songs meet at a gap or a fade.
    let reach = (4.0 / frame_secs()) as usize;
    for i in 1..segs.len() {
        let c = segs[i].0;
        let lo = c.saturating_sub(reach).max(segs[i - 1].0 + 1);
        let hi = (c + reach).min(segs[i].1 - 1);
        if lo < hi {
            let q = (lo..hi).min_by(|&a, &b| frames[a].rms.total_cmp(&frames[b].rms)).unwrap_or(c);
            segs[i - 1].1 = q;
            segs[i].0 = q;
        }
    }
    segs
}

/// Full analysis of decoded frames.
pub fn report(frames: &[Frame]) -> KeyReport {
    report_with(frames, &SECTIONS)
}

fn top(p: &[f32; 24]) -> usize {
    (0..24).max_by(|&a, &b| p[a].total_cmp(&p[b])).unwrap_or(0)
}

pub fn report_with(frames: &[Frame], sp: &SectionParams) -> KeyReport {
    let duration = frames.len() as f64 * frame_secs();
    let tune = tuning(frames);
    let feats = frame_features(frames, tune);
    let mut prefix = Vec::with_capacity(feats.len() + 1);
    prefix.push([0f32; D]);
    for f in &feats {
        let mut s = *prefix.last().unwrap();
        for i in 0..D {
            s[i] += f[i];
        }
        prefix.push(s);
    }
    let whole = classify(&span_sum(&prefix, 0, feats.len()), tonality(frames));
    let mut segs = sections(frames, &feats, &prefix, sp);
    // Keep a boundary only when both sides clearly disagree: each names its own key with
    // confidence and all but rules out the other's. The weakest boundary goes first.
    while segs.len() > 1 {
        let probs: Vec<[f32; 24]> = segs.iter().map(|&(a, b)| key_probs(&span_sum(&prefix, a, b))).collect();
        let strength = |i: usize| -> f32 {
            let (pa, pb) = (&probs[i], &probs[i + 1]);
            let (ka, kb) = (top(pa), top(pb));
            if ka == kb {
                return -1.0;
            }
            let conf = pa[ka].min(pb[kb]);
            let cross = pa[kb].max(pb[ka]);
            if conf < sp.min_conf || cross > sp.max_cross {
                return conf - cross - 1.0; // fails; less negative = closer to passing
            }
            conf - cross
        };
        let (i, s) = (0..segs.len() - 1).map(|i| (i, strength(i))).min_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
        if s >= 0.0 {
            break;
        }
        segs[i].1 = segs[i + 1].1;
        segs.remove(i + 1);
    }
    let mut out: Vec<KeySection> = Vec::new();
    if segs.len() > 1 {
        for &(a, b) in &segs {
            out.push(KeySection {
                start: a as f64 * frame_secs(),
                end: (b as f64 * frame_secs()).min(duration),
                result: classify(&span_sum(&prefix, a, b), tonality(&frames[a..b])),
            });
        }
    }
    // With sections, the headline key is the one that covers the most time.
    let overall = if out.is_empty() {
        whole
    } else {
        let mut time: Vec<((u8, bool), f64, KeyResult)> = Vec::new();
        for s in &out {
            if let Some(k) = s.result.key {
                match time.iter_mut().find(|t| t.0 == (k.tonic, k.minor)) {
                    Some(t) => t.1 += s.end - s.start,
                    None => time.push(((k.tonic, k.minor), s.end - s.start, s.result.clone())),
                }
            }
        }
        time.sort_by(|a, b| b.1.total_cmp(&a.1));
        time.first().map(|t| t.2.clone()).unwrap_or(whole)
    };
    KeyReport { duration, overall, tuning: (tune * 10.0).round() / 10.0, sections: out }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A chord progression in `tonic` (major or minor), synthesised with harmonics and a bass line.
    fn song(tonic: usize, minor: bool, secs: f32) -> Vec<f32> {
        let scale: [usize; 7] = if minor { [0, 2, 3, 5, 7, 8, 10] } else { [0, 2, 4, 5, 7, 9, 11] };
        // i/I – iv/IV – v/V(major V in minor) – i/I
        let prog: [[usize; 3]; 4] = [[0, 2, 4], [3, 5, 0], [4, 6, 1], [0, 2, 4]];
        let n = (secs * SR as f32) as usize;
        let mut out = vec![0f32; n];
        let bar = SR as usize * 2;
        for (i, o) in out.iter_mut().enumerate() {
            let chord = prog[(i / bar) % 4];
            let t = i as f32 / SR as f32;
            let mut v = 0.0;
            for (j, &deg) in chord.iter().enumerate() {
                let mut semi = scale[deg] as i32;
                if minor && deg == 6 {
                    semi = 11; // leading tone in the dominant chord
                }
                let midi = 60 + tonic as i32 + semi + if j == 0 { 0 } else { 0 };
                let f = 440.0 * 2f32.powf((midi as f32 - 69.0) / 12.0);
                for h in 1..5 {
                    v += (std::f32::consts::TAU * f * h as f32 * t).sin() * 0.2 / h as f32;
                }
            }
            let root = 36 + tonic as i32 + scale[chord[0]] as i32;
            let fb = 440.0 * 2f32.powf((root as f32 - 69.0) / 12.0);
            v += (std::f32::consts::TAU * fb * t).sin() * 0.3;
            *o = v * 0.3;
        }
        out
    }

    fn analyse(pcm: &[f32]) -> KeyReport {
        let mut a = Analyzer::new();
        for c in pcm.chunks(10_000) {
            a.push(c);
        }
        report(&a.finish())
    }

    #[test]
    fn finds_major_and_minor_keys() {
        for (tonic, minor) in [(0, false), (9, true), (7, false), (2, true), (10, false)] {
            let r = analyse(&song(tonic, minor, 30.0));
            let k = r.overall.key.expect("a key");
            assert_eq!((k.tonic as usize, k.minor), (tonic, minor), "tonic {tonic} minor {minor}: {r:?}");
            assert!(r.sections.is_empty());
        }
    }

    #[test]
    fn noise_has_no_key() {
        let mut x = 12345u32;
        let pcm: Vec<f32> = (0..SR as usize * 20)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 17;
                x ^= x << 5;
                (x as f32 / u32::MAX as f32 - 0.5) * 0.5
            })
            .collect();
        assert!(analyse(&pcm).overall.key.is_none());
    }

    #[test]
    fn two_songs_give_two_sections() {
        let mut pcm = song(0, false, 70.0);
        pcm.extend(std::iter::repeat_n(0.0, SR as usize));
        pcm.extend(song(6, true, 70.0));
        let r = analyse(&pcm);
        assert_eq!(r.sections.len(), 2, "{r:?}");
        let (a, b) = (r.sections[0].result.key.unwrap(), r.sections[1].result.key.unwrap());
        assert_eq!((a.tonic, a.minor, b.tonic, b.minor), (0, false, 6, true));
        assert!((r.sections[0].end - 70.5).abs() < 4.0, "boundary at {}", r.sections[0].end);
    }

    /// Manual: `MX_KEY_FILE=<audio> cargo test --release music::key::tests::timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn timing() {
        let path = std::env::var("MX_KEY_FILE").expect("MX_KEY_FILE");
        let t = std::time::Instant::now();
        let frames = super::super::decode_frames(&path, &std::sync::atomic::AtomicBool::new(false), |_| {}).unwrap();
        let d = t.elapsed().as_secs_f32();
        let r = report(&frames);
        println!("decode+frames {:.0} ms, model {:.0} ms, {:.0} s of audio: {:?}", d * 1000.0, (t.elapsed().as_secs_f32() - d) * 1000.0, r.duration, r);
    }

    /// Accuracy on a labelled set laid out like GiantSteps (`audio/*.mp3`, `annotations/key/*.key`):
    /// `MX_KEY_SET=<dir> cargo test music::key::tests::dataset -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn dataset() {
        let root = std::env::var("MX_KEY_SET").expect("MX_KEY_SET");
        let names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
        let flats = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
        let parse = |s: &str| -> Option<usize> {
            let mut it = s.split_whitespace();
            let t = it.next()?;
            let t = format!("{}{}", t[..1].to_uppercase(), &t[1..]);
            let m = it.next()?;
            let i = names.iter().position(|n| *n == t).or_else(|| flats.iter().position(|n| *n == t))?;
            Some(if m.starts_with("min") { 12 + i } else { i })
        };
        let mut items = vec![];
        for e in std::fs::read_dir(format!("{root}/audio")).unwrap().flatten() {
            let id = e.path().file_stem().unwrap().to_string_lossy().replace(".LOFI", "");
            let k = std::fs::read_to_string(format!("{root}/annotations/key/{id}.LOFI.key"))
                .or_else(|_| std::fs::read_to_string(format!("{root}/annotations/key/{id}.key")));
            if let Some(k) = k.ok().and_then(|k| parse(&k)) {
                items.push((e.path(), k));
            }
        }
        let t = std::time::Instant::now();
        let all: Vec<(usize, Vec<Frame>)> = items
            .par_iter()
            .map(|(p, k)| (*k, super::super::decode_frames(&p.to_string_lossy(), &std::sync::atomic::AtomicBool::new(false), |_| {}).unwrap()))
            .collect();
        println!("decoded {} files in {:.1}s", all.len(), t.elapsed().as_secs_f32());
        let t = std::time::Instant::now();
        let res: Vec<(usize, Option<KeyGuess>)> = all.par_iter().map(|(k, f)| (*k, report(f).overall.key)).collect();
        println!("analysed in {:.1}s", t.elapsed().as_secs_f32());
        let named: Vec<_> = res.iter().filter(|r| r.1.is_some()).collect();
        let right = named.iter().filter(|r| r.1.map(|g| g.tonic as usize + if g.minor { 12 } else { 0 }) == Some(r.0)).count();
        println!(
            "named {} of {} ({:.0}%), right {:.1}% of named, {:.1}% of all",
            named.len(),
            res.len(),
            named.len() as f32 * 100.0 / res.len() as f32,
            right as f32 * 100.0 / named.len().max(1) as f32,
            right as f32 * 100.0 / res.len() as f32
        );
        // Sections: singles must stay whole; spliced pairs in different keys must split near the join.
        let pairs: Vec<(usize, usize)> = (0..all.len()).step_by(2).filter_map(|i| {
            let j = (i * 7 + 3) % all.len();
            (all[i].0 != all[j].0 && i != j).then_some((i, j))
        }).take(250).collect();
        let grid = [
            SECTIONS,
            SectionParams { min_conf: 0.5, switch_cost: 6.0, ..SECTIONS },
            SectionParams { min_conf: 0.4, switch_cost: 6.0, ..SECTIONS },
        ];
        for sp in grid {
            let split_singles = all.par_iter().filter(|(_, f)| !report_with(f, &sp).sections.is_empty()).count();
            let found: Vec<(bool, bool)> = pairs
                .par_iter()
                .map(|&(i, j)| {
                    let join = all[i].1.len() as f64 * frame_secs();
                    let f: Vec<Frame> = all[i].1.iter().chain(all[j].1.iter()).map(|x| Frame { peaks: x.peaks.clone(), rms: x.rms }).collect();
                    let r = report_with(&f, &sp);
                    let split = r.sections.len() >= 2;
                    let near = r.sections.iter().skip(1).any(|s| (s.start - join).abs() < 6.0);
                    (split, near)
                })
                .collect();
            println!(
                "{sp:?}: singles split {:.1}% | pairs split {:.1}%, boundary within 6 s {:.1}%",
                split_singles as f32 * 100.0 / all.len() as f32,
                found.iter().filter(|x| x.0).count() as f32 * 100.0 / found.len() as f32,
                found.iter().filter(|x| x.1).count() as f32 * 100.0 / found.len() as f32
            );
        }
    }
}
