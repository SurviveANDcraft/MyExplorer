// The edit document: everything the user did, as data. Undo/redo keeps whole snapshots (they are
// tiny: pixels are never copied), and the same document renders the live preview and the saved file.
//
// Spaces:
//   source — the decoded picture, EXIF orientation already applied (sw × sh)
//   base   — source turned by `rot` quarter turns and flipped (bw × bh). Marks live here, so they
//            stay glued to the picture through rotations, flips and straightening.
//   s      — base straightened by `angle` around its centre. The crop rectangle lives here.
//   out    — the saved picture: crop scaled by `scale`.

export type Rot = 0 | 1 | 2 | 3;
export interface Rect { x: number; y: number; w: number; h: number }
export type Pt = { x: number; y: number };
export type RedactMode = 'blur' | 'pixelate' | 'box';
export type Shape = 'arrow' | 'rect' | 'ellipse' | 'line' | 'pen' | 'hl' | 'text';

export type Mark =
  | { id: number; t: 'redact'; mode: RedactMode; x: number; y: number; w: number; h: number }
  | { id: number; t: 'rect' | 'ellipse'; x: number; y: number; w: number; h: number; color: string; size: number }
  | { id: number; t: 'arrow' | 'line'; x1: number; y1: number; x2: number; y2: number; color: string; size: number }
  | { id: number; t: 'pen' | 'hl'; pts: number[]; color: string; size: number }
  /** x, y: centre of the text block. size: font px in base space. */
  | { id: number; t: 'text'; x: number; y: number; text: string; color: string; size: number };

export interface Doc {
  sw: number; sh: number;
  rot: Rot; fx: boolean; fy: boolean;
  /** Straighten, degrees (−45…45). */
  angle: number;
  crop: Rect;
  /** Output scale relative to the crop (resize). null = 1:1. */
  scale: { x: number; y: number } | null;
  marks: Mark[];
}

export const newDoc = (sw: number, sh: number): Doc => ({ sw, sh, rot: 0, fx: false, fy: false, angle: 0, crop: { x: 0, y: 0, w: sw, h: sh }, scale: null, marks: [] });
export const baseSize = (d: Doc) => (d.rot % 2 ? { w: d.sh, h: d.sw } : { w: d.sw, h: d.sh });
export function outSize(d: Doc) {
  const s = d.scale ?? { x: 1, y: 1 };
  return { w: Math.max(1, Math.round(d.crop.w * s.x)), h: Math.max(1, Math.round(d.crop.h * s.y)) };
}
export const isEdited = (d: Doc) => d.rot !== 0 || d.fx || d.fy || d.angle !== 0 || d.scale !== null || d.marks.length > 0 ||
  d.crop.x !== 0 || d.crop.y !== 0 || d.crop.w !== baseSize(d).w || d.crop.h !== baseSize(d).h;

// ── Matrices (canvas order: x' = a·x + c·y + e, y' = b·x + d·y + f) ──────────
export type Mat = [number, number, number, number, number, number];
export const I: Mat = [1, 0, 0, 1, 0, 0];
export const mul = (m: Mat, n: Mat): Mat => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
export const apply = (m: Mat, x: number, y: number): Pt => ({ x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] });
export function inv(m: Mat): Mat {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(a * m[4] + c * m[5]), -(b * m[4] + d * m[5])];
}
const rotM = (rad: number): Mat => [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0];
const tr = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];

/** source → base */
export function srcToBase(d: Doc): Mat {
  const { sw, sh } = d;
  let m: Mat = d.rot === 1 ? [0, 1, -1, 0, sh, 0] : d.rot === 2 ? [-1, 0, 0, -1, sw, sh] : d.rot === 3 ? [0, -1, 1, 0, 0, sw] : [...I];
  const { w, h } = baseSize(d);
  if (d.fx) m = [-m[0], m[1], -m[2], m[3], w - m[4], m[5]];
  if (d.fy) m = [m[0], -m[1], m[2], -m[3], m[4], h - m[5]];
  return m;
}
/** base → s (straighten about the centre) */
export function baseToS(d: Doc): Mat {
  if (!d.angle) return [...I];
  const { w, h } = baseSize(d);
  return mul(tr(w / 2, h / 2), mul(rotM((d.angle * Math.PI) / 180), tr(-w / 2, -h / 2)));
}
/** s → out */
export function sToOut(d: Doc): Mat {
  const o = outSize(d);
  const kx = o.w / d.crop.w, ky = o.h / d.crop.h;
  return [kx, 0, 0, ky, -d.crop.x * kx, -d.crop.y * ky];
}

// ── Crop fitting (the crop never shows empty corners of a straightened picture) ─
const EPS = 0.01;
export function cropFits(d: Doc, r: Rect): boolean {
  const { w, h } = baseSize(d);
  if (r.w < 1 || r.h < 1) return false;
  const m = inv(baseToS(d));
  for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]]) {
    const p = apply(m, x, y);
    if (p.x < -EPS || p.y < -EPS || p.x > w + EPS || p.y > h + EPS) return false;
  }
  return true;
}
/** Largest crop of this aspect (w/h) centred in the straightened picture. */
export function maxCrop(d: Doc, aspect: number): Rect {
  const { w: W, h: H } = baseSize(d);
  const t = (Math.abs(d.angle) * Math.PI) / 180;
  const c = Math.cos(t), s = Math.sin(t);
  const h = Math.min(W / (aspect * c + s), H / (aspect * s + c));
  const w = aspect * h;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}
const lerpRect = (a: Rect, b: Rect, t: number): Rect => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t });
/** Go from `from` (valid) toward `to` as far as the crop stays inside the picture. */
export function clampToward(d: Doc, from: Rect, to: Rect): Rect {
  if (cropFits(d, to)) return to;
  if (!cropFits(d, from)) return from;
  let lo = 0, hi = 1;
  for (let i = 0; i < 18; i++) { const m = (lo + hi) / 2; if (cropFits(d, lerpRect(from, to, m))) lo = m; else hi = m; }
  return lerpRect(from, to, lo);
}
/** Shrink a crop about its centre (keeping its shape) until it fits. */
export function shrinkToFit(d: Doc, r: Rect): Rect {
  if (cropFits(d, r)) return r;
  const { w, h } = baseSize(d);
  let cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  const ip = apply(inv(baseToS(d)), cx, cy);
  if (ip.x < 0 || ip.y < 0 || ip.x > w || ip.y > h) { cx = w / 2; cy = h / 2; }
  let lo = 0, hi = 1;
  const at = (k: number): Rect => ({ x: cx - (r.w * k) / 2, y: cy - (r.h * k) / 2, w: r.w * k, h: r.h * k });
  for (let i = 0; i < 22; i++) { const m = (lo + hi) / 2; if (cropFits(d, at(m))) lo = m; else hi = m; }
  return at(Math.max(lo, 0.0001));
}
export const roundRect = (r: Rect): Rect => {
  const x = Math.round(r.x), y = Math.round(r.y);
  return { x, y, w: Math.max(1, Math.round(r.x + r.w) - x), h: Math.max(1, Math.round(r.y + r.h) - y) };
};
/** Crop rounded to whole pixels, still inside the picture. */
export function snapCrop(d: Doc, r: Rect): Rect {
  const s = roundRect(r);
  if (cropFits(d, s)) return s;
  const inner = { x: Math.ceil(r.x), y: Math.ceil(r.y), w: Math.floor(r.x + r.w) - Math.ceil(r.x), h: Math.floor(r.y + r.h) - Math.ceil(r.y) };
  return cropFits(d, inner) ? inner : r;
}
const near = (a: number, b: number) => Math.abs(a - b) < 0.75;
export const sameRect = (a: Rect, b: Rect) => near(a.x, b.x) && near(a.y, b.y) && near(a.w, b.w) && near(a.h, b.h);

// ── Geometry edits (marks and crop follow the picture exactly) ───────────────
type PtMap = (x: number, y: number) => Pt;
function mapRect(r: { x: number; y: number; w: number; h: number }, f: PtMap) {
  const a = f(r.x, r.y), b = f(r.x + r.w, r.y + r.h);
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}
function mapMark(m: Mark, f: PtMap): Mark {
  switch (m.t) {
    case 'redact': case 'rect': case 'ellipse': return { ...m, ...mapRect(m, f) };
    case 'arrow': case 'line': { const a = f(m.x1, m.y1), b = f(m.x2, m.y2); return { ...m, x1: a.x, y1: a.y, x2: b.x, y2: b.y }; }
    case 'pen': case 'hl': {
      const pts = m.pts.slice();
      for (let i = 0; i < pts.length; i += 2) { const p = f(pts[i], pts[i + 1]); pts[i] = p.x; pts[i + 1] = p.y; }
      return { ...m, pts };
    }
    case 'text': { const p = f(m.x, m.y); return { ...m, x: p.x, y: p.y }; }
  }
}
/** A quarter turn clockwise (dir 1) or counter-clockwise (dir −1). */
export function turn(d: Doc, dir: 1 | -1): Doc {
  const { w, h } = baseSize(d);
  const f: PtMap = dir === 1 ? (x, y) => ({ x: h - y, y: x }) : (x, y) => ({ x: y, y: w - x });
  // Turn ∘ flip-x = flip-y ∘ turn: the flips trade axes.
  const rot = (((d.rot + dir) % 4) + 4) % 4 as Rot;
  return { ...d, rot, fx: d.fy, fy: d.fx, crop: mapRect(d.crop, f), marks: d.marks.map((m) => mapMark(m, f)), scale: d.scale ? { x: d.scale.y, y: d.scale.x } : null };
}
export function flip(d: Doc, axis: 'x' | 'y'): Doc {
  const { w, h } = baseSize(d);
  const f: PtMap = axis === 'x' ? (x, y) => ({ x: w - x, y }) : (x, y) => ({ x, y: h - y });
  return { ...d, fx: axis === 'x' ? !d.fx : d.fx, fy: axis === 'y' ? !d.fy : d.fy, angle: -d.angle || 0, crop: mapRect(d.crop, f), marks: d.marks.map((m) => mapMark(m, f)) };
}

// ── Marks ────────────────────────────────────────────────────────────────────
let markSeq = 1;
export const nextMarkId = () => markSeq++;
export function markBounds(m: Mark, measure?: (m: Extract<Mark, { t: 'text' }>) => { w: number; h: number }): Rect {
  switch (m.t) {
    case 'redact': case 'rect': case 'ellipse': return { x: m.x, y: m.y, w: m.w, h: m.h };
    case 'arrow': case 'line': return { x: Math.min(m.x1, m.x2), y: Math.min(m.y1, m.y2), w: Math.abs(m.x2 - m.x1), h: Math.abs(m.y2 - m.y1) };
    case 'pen': case 'hl': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < m.pts.length; i += 2) { x0 = Math.min(x0, m.pts[i]); x1 = Math.max(x1, m.pts[i]); y0 = Math.min(y0, m.pts[i + 1]); y1 = Math.max(y1, m.pts[i + 1]); }
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    case 'text': { const s = measure ? measure(m) : { w: m.size * m.text.length * 0.55, h: m.size * 1.25 }; return { x: m.x - s.w / 2, y: m.y - s.h / 2, w: s.w, h: s.h }; }
  }
}
export function moveMark(m: Mark, dx: number, dy: number): Mark {
  return mapMark(m, (x, y) => ({ x: x + dx, y: y + dy }));
}
/** Map a mark from bounds `a` to bounds `b` (resize by handles). Text scales its font. */
export function fitMark(m: Mark, a: Rect, b: Rect): Mark {
  const sx = a.w ? b.w / a.w : 1, sy = a.h ? b.h / a.h : 1;
  const f: PtMap = (x, y) => ({ x: b.x + (x - a.x) * sx, y: b.y + (y - a.y) * sy });
  const r = mapMark(m, f);
  if (r.t === 'text' && m.t === 'text') return { ...r, size: Math.max(4, m.size * Math.max(Math.abs(sx), Math.abs(sy))) };
  return r;
}

/** Stroke widths and text sizes scale with the picture so marks read the same on any resolution. */
export const SIZES = [0, 1, 2] as const;
export function strokeFor(d: Doc, level: number) {
  // Relative to what is visible (the crop), so marks read the same on any picture size.
  const L = Math.max(d.crop.w, d.crop.h);
  return Math.max([3, 5, 8][level], L * [0.003, 0.0055, 0.01][level]);
}
export function textFor(d: Doc, level: number) {
  const L = Math.max(d.crop.w, d.crop.h);
  return Math.max([16, 24, 36][level], L * [0.025, 0.04, 0.065][level]);
}
/** Redaction block size in source px: coarse enough that text underneath can't be read or reconstructed. */
export function redactBlock(mode: RedactMode, w: number, h: number) {
  const m = Math.min(w, h);
  return mode === 'pixelate' ? Math.max(12, Math.round(m / 3)) : Math.max(10, Math.round(m / 5));
}
