// Messages between the editor page and its editing layer (the transparent window over the video,
// vxo.html). The page owns the document; the layer is a mirror that edits locally (so dragging is
// immediate) and reports every change back.
import type { Ann, AnnKind, Aspect, Rect } from './model';

export const OVL_LABEL = 'vxo';
export type OvlTool = 'trim' | 'crop' | 'annotate';

/** Page → layer, whenever anything in it changes. */
export interface OvlState {
  rev: number;
  /** Last layer message (its seq) the page had applied when it sent this. */
  ack: number;
  player: number | null;
  /** Picture size (rotated) and the part of it on screen. */
  W: number; H: number;
  view: Rect;
  /** The picture inside the layer, physical px. */
  fit: Rect;
  tool: OvlTool;
  placing: AnnKind | null;
  sel: number | null;
  /** Text annotation being typed into, and the text selection [start, end]. */
  editing: number | null;
  caret: [number, number];
  anns: Ann[];
  crop: Rect | null;
  aspect: Aspect;
  /** Locked crop ratio (w/h), or null for free. */
  ratio: number | null;
  /** Annotation drawn by default when placing (kind's remembered style, current time range). */
  tpl: Partial<Record<AnnKind, Ann>>;
  accent: string;
  /** Hold-to-compare: show the picture without annotations. */
  bare: boolean;
  /** The timeline's clips as source ranges [a, b) in play order (the layer's playback clock
   *  never runs past the clip it is in), and the frame rate. */
  clips: [number, number][];
  fps: number;
}

/** Page → layer: the playhead while paused (the layer extrapolates it while playing). */
export interface OvlPos { pos: number }

/** Layer → page (each carries an increasing seq). */
export type OvlMsg = { seq?: number } & (
  | { t: 'ready' }
  | { t: 'begin' }
  | { t: 'end' }
  | { t: 'live'; id: number; patch: Partial<Ann> }
  | { t: 'crop'; crop: Rect | null; aspect: Aspect }
  | { t: 'create'; ann: Ann; edit?: boolean }
  | { t: 'select'; id: number | null }
  | { t: 'edit'; id: number; index?: number }
  | { t: 'caret'; start: number; end: number }
  | { t: 'placed' }
  | { t: 'drop'; type: 'enter' | 'over' | 'drop' | 'leave'; paths: string[] }
  | { t: 'perf'; frames: number[] });

// ── Crop geometry (shared by the layer and keyboard nudges) ──────────────────
export type CropHandle = 'move' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';
export const MIN_CROP = 24;

/** Constrain a dragged crop rect `n` (from `o`) to the picture W×H, the ratio and the anchor. */
export function constrainCrop(n: Rect, h: CropHandle, o: Rect, W: number, H: number, ar: number | null): Rect {
  let { x, y, w, h: hh } = n;
  if (h === 'move') {
    x = Math.max(0, Math.min(W - o.w, x)); y = Math.max(0, Math.min(H - o.h, y));
    return { x, y, w: o.w, h: o.h };
  }
  const minW = Math.min(MIN_CROP, W), minH = Math.min(MIN_CROP, H);
  const right = o.x + o.w, bottom = o.y + o.h;
  if (ar) {
    const byW = h === 'e' || h === 'w' ? true : h === 'n' || h === 's' ? false : Math.abs(w - o.w) / o.w >= Math.abs(hh - o.h) / o.h;
    if (byW) hh = w / ar; else w = hh * ar;
    const maxW = Math.min(h.includes('w') ? right : W - (h.includes('e') ? o.x : 0), (h.includes('n') ? bottom : H - (h.includes('s') ? o.y : 0)) * ar);
    if (w > maxW) { w = maxW; hh = w / ar; }
    if (w < minW) { w = minW; hh = w / ar; }
    if (hh < minH) { hh = minH; w = hh * ar; }
    x = h.includes('w') ? right - w : h === 'n' || h === 's' ? o.x + (o.w - w) / 2 : o.x;
    y = h.includes('n') ? bottom - hh : h === 'e' || h === 'w' ? o.y + (o.h - hh) / 2 : o.y;
    x = Math.max(0, Math.min(W - w, x)); y = Math.max(0, Math.min(H - hh, y));
    return { x, y, w, h: hh };
  }
  if (h.includes('w')) { x = Math.max(0, Math.min(right - minW, x)); w = right - x; }
  if (h.includes('e')) { w = Math.max(minW, Math.min(W - o.x, w)); x = o.x; }
  if (h.includes('n')) { y = Math.max(0, Math.min(bottom - minH, y)); hh = bottom - y; }
  if (h.includes('s')) { hh = Math.max(minH, Math.min(H - o.y, hh)); y = o.y; }
  if (h === 'n' || h === 's') { x = o.x; w = o.w; }
  if (h === 'e' || h === 'w') { y = o.y; hh = o.h; }
  return { x, y, w, h: hh };
}
