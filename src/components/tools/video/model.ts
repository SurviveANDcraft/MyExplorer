// The editor's document: everything the user changed, as plain data. The source file is never
// touched; export turns this into a new file. Every change goes through `commit` (one undo step)
// or `begin`/`live`/`end` (a drag: many updates, one undo step).
import { createSignal } from 'solid-js';

/** A clip on the timeline: source seconds, frames with a <= t < b. `doc.segs` lists the clips in
 *  play order (any order; footage may repeat). `id` stays with the clip through edits. */
export interface Seg { a: number; b: number; id?: number }
/** A rectangle in picture pixels (the source frame, upright, after rotation). */
export interface Rect { x: number; y: number; w: number; h: number }
export type AnnKind = 'text' | 'arrow' | 'rect' | 'blur';
export interface Ann {
  id: number;
  kind: AnnKind;
  /** Source seconds it shows in: start <= t < end. */
  start: number;
  end: number;
  /** Box in picture pixels. Arrows go from (x, y) to (x + w, y + h); w/h may be negative. */
  x: number; y: number; w: number; h: number;
  color: string;
  /** Font size (text) or stroke width (arrow, rect), in picture pixels. */
  size: number;
  text: string;
  // Optional style (missing = the defaults in style.ts, so older documents stay valid).
  /** 0..1 */
  opacity?: number;
  /** Seconds. */
  fadeIn?: number;
  fadeOut?: number;
  /** Box and blur. */
  shape?: 'rect' | 'ellipse';
  /** Box: fill colour (null = outline only), its opacity 0..1, corner radius 0..100 (%). */
  fill?: string | null;
  fillOpacity?: number;
  radius?: number;
  /** Arrow: arrowhead (false = a plain line), dashed. */
  head?: boolean;
  dash?: boolean;
  /** Text: weight, background plate colour (null = none) and its opacity, alignment. */
  weight?: number;
  bg?: string | null;
  bgOpacity?: number;
  align?: 'left' | 'center' | 'right';
  /** Blur: method, strength 0..100, soft edge 0..100. Solid uses `color`. */
  blur?: 'blur' | 'pixelate' | 'solid';
  strength?: number;
  feather?: number;
}
/** Colour adjustment, every slider -100..100 (sharpen and vignette 0..100). */
export interface Adjust {
  exposure: number; contrast: number; saturation: number; vibrance: number;
  temperature: number; tint: number; highlights: number; shadows: number;
  sharpen: number; vignette: number;
}
export const ADJUST0: Adjust = { exposure: 0, contrast: 0, saturation: 0, vibrance: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0, sharpen: 0, vignette: 0 };
export type Aspect = 'original' | 'free' | '16:9' | '9:16' | '1:1' | '4:5' | '4:3';
export type Rotation = 0 | 90 | 180 | 270;
export type OutSize = 'original' | '2160' | '1080' | '720' | '480' | 'custom';
export type Quality = 'best' | 'balanced' | 'small';

export interface Doc {
  segs: Seg[];
  crop: Rect | null;
  aspect: Aspect;
  rotate: Rotation;
  mute: boolean;
  speed: number;
  anns: Ann[];
  outSize: OutSize;
  /** Custom output height (width follows the picture's aspect). */
  customH: number;
  quality: Quality;
  /** Colour adjustment (all zero = untouched). */
  adjust?: Adjust;
  /** The look (preset) the adjustment came from, and its intensity 0..100. */
  look?: { key: string; amount: number } | null;
  /** Audio gain 0..1 and fades in seconds. */
  volume?: number;
  afadeIn?: number;
  afadeOut?: number;
  /** Detached sound: its own clips (missing/null = linked: the sound follows the video clips). */
  audio?: AClip[] | null;
  /** Channel mapping and balance (-1 left .. 1 right) of the whole sound. */
  channels?: Channels;
  balance?: number;
}
/** A piece of detached sound: source seconds [a, b) playing from timeline second o. */
export interface AClip { id: number; a: number; b: number; o: number; vol?: number; mute?: boolean }
export type Channels = 'stereo' | 'mono' | 'left' | 'right' | 'swap';

export const emptyDoc = (dur: number): Doc => ({
  segs: [{ a: 0, b: dur, id: 1 }], crop: null, aspect: 'original', rotate: 0, mute: false, speed: 1, anns: [],
  outSize: 'original', customH: 720, quality: 'balanced',
});

// ── History ──────────────────────────────────────────────────────────────────
export function createHistory(initial: Doc) {
  const [doc, setDoc] = createSignal<Doc>(initial);
  const [past, setPast] = createSignal<Doc[]>([]);
  const [future, setFuture] = createSignal<Doc[]>([]);
  let dragStart: Doc | null = null;
  const push = (prev: Doc) => { setPast((p) => [...p.slice(-199), prev]); setFuture([]); };
  return {
    doc,
    canUndo: () => past().length > 0,
    canRedo: () => future().length > 0,
    /** One undoable change. */
    commit(next: Doc) { const prev = doc(); if (next === prev) return; push(prev); setDoc(next); },
    /** Start a gesture: updates until `end` collapse into one undo step. */
    begin() { dragStart ??= doc(); },
    live(next: Doc) { setDoc(next); },
    end() { const s = dragStart; dragStart = null; if (s && s !== doc() && JSON.stringify(s) !== JSON.stringify(doc())) push(s); },
    undo() { const p = past(); if (!p.length) return false; setFuture((f) => [doc(), ...f]); setDoc(p[p.length - 1]); setPast(p.slice(0, -1)); return true; },
    redo() { const f = future(); if (!f.length) return false; setPast((p) => [...p, doc()]); setDoc(f[0]); setFuture(f.slice(1)); return true; },
    reset(d: Doc) { setDoc(d); setPast([]); setFuture([]); dragStart = null; },
  };
}
export type History = ReturnType<typeof createHistory>;

// ── Time ─────────────────────────────────────────────────────────────────────
export const keptLength = (segs: Seg[]) => segs.reduce((s, g) => s + (g.b - g.a), 0);
/** Removed ranges inside [0, dur]. */
export function gaps(segs: Seg[], dur: number): Seg[] {
  const out: Seg[] = [];
  let t = 0;
  for (const s of segs) { if (s.a > t + 1e-6) out.push({ a: t, b: s.a }); t = s.b; }
  if (dur > t + 1e-6) out.push({ a: t, b: dur });
  return out;
}
export const segAt = (segs: Seg[], t: number) => segs.findIndex((s) => t >= s.a - 1e-6 && t < s.b - 1e-6);
/** Snap to the frame grid. */
export const snapFrame = (t: number, fps: number) => (fps > 0 ? Math.round(t * fps) / fps : t);

export function fmtTime(t: number, withFrac = true, long = false) {
  const neg = t < 0;
  t = Math.abs(t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const cs = Math.floor((t - Math.floor(t)) * 100 + 1e-6);
  const ss = String(s).padStart(2, '0');
  const base = long || h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  return (neg ? '−' : '') + (withFrac ? `${base}.${String(cs).padStart(2, '0')}` : base);
}

// ── Geometry ─────────────────────────────────────────────────────────────────
export const ASPECTS: { key: Aspect; label: string; ratio: number | null }[] = [
  { key: 'original', label: 'Original', ratio: null },
  { key: 'free', label: 'Free', ratio: null },
  { key: '16:9', label: '16:9', ratio: 16 / 9 },
  { key: '9:16', label: '9:16', ratio: 9 / 16 },
  { key: '1:1', label: '1:1', ratio: 1 },
  { key: '4:5', label: '4:5', ratio: 4 / 5 },
  { key: '4:3', label: '4:3', ratio: 4 / 3 },
];
export const aspectRatio = (a: Aspect, W: number, H: number) => (a === 'original' ? W / H : ASPECTS.find((x) => x.key === a)?.ratio ?? null);

/** The largest centered rect of `ratio` inside W×H. */
export function fitAspect(ratio: number, W: number, H: number, around?: Rect): Rect {
  let w = W, h = W / ratio;
  if (h > H) { h = H; w = H * ratio; }
  const cx = around ? around.x + around.w / 2 : W / 2, cy = around ? around.y + around.h / 2 : H / 2;
  const x = Math.max(0, Math.min(W - w, cx - w / 2)), y = Math.max(0, Math.min(H - h, cy - h / 2));
  return { x, y, w, h };
}

/** Rotate a picture-space point 90° clockwise `turns` times in a W×H picture. */
function rotPt(x: number, y: number, W: number, H: number, turns: number): [number, number] {
  for (let i = 0; i < turns; i++) { [x, y] = [H - y, x]; [W, H] = [H, W]; }
  return [x, y];
}
export function rotRect(r: Rect, W: number, H: number, turns: number): Rect {
  const [x1, y1] = rotPt(r.x, r.y, W, H, turns), [x2, y2] = rotPt(r.x + r.w, r.y + r.h, W, H, turns);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}
/** Arrows keep their direction through a rotation; boxes stay normalized. */
export function rotAnn(a: Ann, W: number, H: number, turns: number): Ann {
  if (a.kind === 'arrow') {
    const [x1, y1] = rotPt(a.x, a.y, W, H, turns), [x2, y2] = rotPt(a.x + a.w, a.y + a.h, W, H, turns);
    return { ...a, x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
  }
  if (a.kind === 'text') {
    // Text stays upright: move its center.
    const [cx, cy] = rotPt(a.x + a.w / 2, a.y + a.h / 2, W, H, turns);
    return { ...a, x: cx - a.w / 2, y: cy - a.h / 2 };
  }
  return { ...a, ...rotRect(a, W, H, turns) };
}
/** Picture rect → rect in the decoded (storage) frame, for mpv's video-crop. */
export function toStorage(r: Rect, W: number, H: number, totalRot: number): Rect {
  // Undo `totalRot` clockwise = rotate (4 - turns) more quarter turns.
  const turns = ((totalRot / 90) % 4 + 4) % 4;
  return turns ? rotRect(r, W, H, (4 - turns) % 4) : r;
}

export const even = (v: number) => Math.max(2, Math.round(v / 2) * 2);
