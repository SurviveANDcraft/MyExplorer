// Export arithmetic that isn't UI: fitting a file size limit, and GIF sizes.
import { even } from './model';

/** File size limits offered (MB = 1 000 000 bytes, so the file fits whichever way a site counts). */
export const LIMITS = [10, 25, 50];
export const GIF_WIDTHS = [320, 480, 640, 800];
export const GIF_FPS = [10, 15, 20, 25];
export const GIF_MAX_SECONDS = 60;

/** H.264 bits per pixel per frame: below GOOD it starts to show, below POOR it falls apart. */
const GOOD_BPP = 0.05;
const POOR_BPP = 0.025;
/** Short sides to fall back to, largest first. */
const STEPS = [1080, 720, 540, 480, 360, 240];

export interface SizePlan {
  dims: { w: number; h: number };
  /** Video and audio bits per second. */
  video: number;
  audio: number;
  /** The picture was made smaller than asked so the limit could be met sharply. */
  scaled: boolean;
  /** The limit is roomy: the best quality setting already fits, so the file comes out smaller. */
  roomy: boolean;
  verdict: 'good' | 'low' | 'poor';
}

/** Pick bitrate, audio rate and (only when needed) a smaller picture so `seconds` of video land
 *  under `bytes`. Never more bits than the best quality setting would use. */
export function sizePlan(o: {
  bytes: number; seconds: number; fps: number; audio: boolean;
  dims: { w: number; h: number }; base: { w: number; h: number };
  bestBitrate: (d: { w: number; h: number }) => number;
}): SizePlan {
  const secs = Math.max(0.1, o.seconds);
  // 4 % for the container and the encoder's aim.
  const bits = (o.bytes * 8 * 0.96) / secs;
  const audio = !o.audio ? 0 : bits > 3_000_000 ? 160_000 : bits > 1_000_000 ? 128_000 : bits > 400_000 ? 96_000 : 64_000;
  const video = Math.max(50_000, bits - audio);
  const bpp = (d: { w: number; h: number }) => video / (d.w * d.h * o.fps);
  const short = Math.min(o.dims.w, o.dims.h);
  const at = (s: number) => {
    const k = s / Math.min(o.base.w, o.base.h);
    return { w: even(o.base.w * k), h: even(o.base.h * k) };
  };
  const cands = [o.dims, ...STEPS.filter((s) => s < short - 8).map(at)];
  let dims = cands.find((d) => bpp(d) >= GOOD_BPP) ?? cands[cands.length - 1];
  const verdict = bpp(dims) >= GOOD_BPP ? 'good' : bpp(dims) >= POOR_BPP ? 'low' : 'poor';
  // A low-quality fit: the largest size that still reaches the poor line looks better than the smallest.
  if (verdict === 'low') dims = cands.find((d) => bpp(d) >= POOR_BPP * 1.4) ?? dims;
  const best = o.bestBitrate(dims);
  return { dims, video: Math.round(Math.min(video, best)), audio, scaled: dims !== o.dims, verdict, roomy: best < video };
}

/** GIF picture: `width` wide (never wider than the source), height from the aspect. */
export function gifDims(base: { w: number; h: number }, width: number) {
  const w = Math.min(width, even(base.w));
  return { w: even(w), h: even((w * base.h) / base.w) };
}
