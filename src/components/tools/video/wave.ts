// Waveform drawing for the timeline's sound lane: peaks (source time) reduced into a max pyramid
// once, so any zoom reads at most a few values per device pixel column, and drawn as one path per
// colour. What's drawn is what plays: each clip's footage at its timeline place, through the
// channel mapping and gain.
import type { AudioPeaks } from '../../../ipc/types';
import type { Channels } from './model';

export interface Pyramid { ps: number; ch: number; dur: number; levels: Float32Array[][] }

/** levels[k][channel][i] = max of buckets [i·2^k, (i+1)·2^k). */
export function pyramid(p: AudioPeaks): Pyramid {
  const levels: Float32Array[][] = [p.peaks.map((a) => Float32Array.from(a))];
  for (;;) {
    const prev = levels[levels.length - 1];
    if (prev[0].length <= 1 || levels.length > 30) break;
    levels.push(prev.map((a) => {
      const o = new Float32Array(Math.ceil(a.length / 2));
      for (let i = 0; i < o.length; i++) { const x = a[2 * i], y = a[2 * i + 1] ?? 0; o[i] = x > y ? x : y; }
      return o;
    }));
  }
  return { ps: p.perSecond, ch: p.peaks.length, dur: p.duration, levels };
}

/** Loudest peak of channel c over source seconds [t0, t1). */
function peak(py: Pyramid, c: number, t0: number, t1: number) {
  const b0 = Math.max(0, Math.floor(t0 * py.ps)), b1 = Math.max(b0 + 1, Math.ceil(t1 * py.ps));
  const L = Math.min(py.levels.length - 1, Math.floor(Math.log2(b1 - b0)));
  const arr = py.levels[L][Math.min(c, py.ch - 1)];
  let m = 0;
  for (let i = b0 >> L, e = (b1 - 1) >> L; i <= e && i < arr.length; i++) if (arr[i] > m) m = arr[i];
  return m;
}

/** The channel mapping: out[k] = m[k][0]·L + m[k][1]·R (audio.rs `pan`, same numbers). */
export function channelMatrix(ch: Channels, balance: number): [[number, number], [number, number]] {
  const m: [[number, number], [number, number]] =
    ch === 'mono' ? [[0.5, 0.5], [0.5, 0.5]] : ch === 'left' ? [[1, 0], [1, 0]] : ch === 'right' ? [[0, 1], [0, 1]] : ch === 'swap' ? [[0, 1], [1, 0]] : [[1, 0], [0, 1]];
  const b = Math.max(-1, Math.min(1, balance));
  const g = [Math.min(1, 1 - b), Math.min(1, 1 + b)];
  return [[m[0][0] * g[0], m[0][1] * g[0]], [m[1][0] * g[1], m[1][1] * g[1]]];
}

export interface WaveItem {
  /** Timeline start, source range. */
  o: number; a: number; b: number;
  row: number;
  /** Gain (0 = silent: drawn as a flat line). */
  gain: number;
  hi?: boolean;
}

/** Draw the lane: `rows` of height rowH (css px); split = left and right channels each in half a row. */
export function drawWave(ctx: CanvasRenderingContext2D, o: {
  py: Pyramid | null; items: WaveItem[]; start: number; pps: number; w: number; h: number; dpr: number;
  rowH: number; top: number; split: boolean; m: [[number, number], [number, number]]; color: string; hi: string; line: string;
}) {
  const { dpr } = o;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, Math.round(o.w * dpr), Math.round(o.h * dpr));
  const W = Math.round(o.w * dpr);
  const paths = { n: new Path2D(), hi: new Path2D(), flat: new Path2D() };
  const lanes = o.split ? 2 : 1;
  for (const it of o.items) {
    const len = it.b - it.a;
    const px0 = Math.max(0, Math.floor((it.o - o.start) * o.pps * dpr));
    const px1 = Math.min(W, Math.ceil((it.o + len - o.start) * o.pps * dpr));
    if (px1 <= px0) continue;
    const rowY = (o.top + it.row * o.rowH) * dpr;
    const laneH = ((o.rowH - 4) * dpr) / lanes;
    const half = laneH / 2 - 1 * dpr;
    const path = it.hi ? paths.hi : paths.n;
    if (!o.py || it.gain <= 0) {
      for (let k = 0; k < lanes; k++) paths.flat.rect(px0, Math.round(rowY + 2 * dpr + laneH * k + laneH / 2) - dpr / 2, px1 - px0, Math.max(1, dpr));
      continue;
    }
    const spp = 1 / (o.pps * dpr);
    for (let px = px0; px < px1; px++) {
      // Source time under this column.
      const t0 = it.a + (o.start + px * spp - it.o);
      const t1 = t0 + spp;
      if (t1 <= it.a || t0 >= it.b) continue;
      const l = peak(o.py, 0, t0, t1), r = o.py.ch > 1 ? peak(o.py, 1, t0, t1) : l;
      const L = Math.min(1, (o.m[0][0] * l + o.m[0][1] * r) * it.gain), R = Math.min(1, (o.m[1][0] * l + o.m[1][1] * r) * it.gain);
      const amps = o.split ? [L, R] : [Math.max(L, R)];
      for (let k = 0; k < lanes; k++) {
        // A gentle curve, so quiet speech still reads.
        const v = Math.sqrt(amps[k]) * half;
        const cy = rowY + 2 * dpr + laneH * k + laneH / 2;
        const hh = Math.max(dpr * 0.5, v);
        path.rect(px, cy - hh, 1, hh * 2);
      }
    }
  }
  ctx.fillStyle = o.line;
  ctx.fill(paths.flat);
  ctx.fillStyle = o.color;
  ctx.fill(paths.n);
  ctx.fillStyle = o.hi;
  ctx.fill(paths.hi);
}
