// Annotation drawing. The same code paints the editing layer, mpv's fallback bitmaps and the
// PNGs burned into the export, so what you see is exactly what you get.
import type { Ann, Rect } from './model';
import { st } from './style';

export const ANN_FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
export const COLORS = ['#ffffff', '#111111', '#ff3b30', '#ff9f0a', '#ffd60a', '#34c759', '#0a84ff', '#bf5af2'];

const isDark = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 96;
};
export const annFont = (px: number, weight = 650) => `${weight} ${px}px ${ANN_FONT}`;
const lines = (t: string) => (t || ' ').split('\n');
const rgba = (hex: string, a: number) => {
  const n = parseInt((hex || '#000000').slice(1), 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

let measureCtx: CanvasRenderingContext2D | null = null;
const mctx = () => (measureCtx ??= document.createElement('canvas').getContext('2d')!);
/** Text box size (picture px) for `text` at font size `size`. */
export function measureText(text: string, size: number, weight = 650): { w: number; h: number } {
  const ctx = mctx();
  ctx.font = annFont(size, weight);
  const ls = lines(text);
  const w = Math.max(...ls.map((l) => ctx.measureText(l).width));
  return { w: Math.ceil(w + size * 0.5), h: Math.ceil(ls.length * size * 1.22 + size * 0.24) };
}
/** Re-measured box for a text annotation (keeps the anchor implied by its alignment). */
export function fitText(a: Ann, patch: Partial<Ann> = {}): Partial<Ann> {
  const n = { ...a, ...patch };
  const m = measureText(n.text, n.size, st(n).weight);
  const al = st(n).align;
  const x = al === 'center' ? n.x + n.w / 2 - m.w / 2 : al === 'right' ? n.x + n.w - m.w : n.x;
  return { ...patch, x, w: m.w, h: m.h };
}

/** Where each text line starts (picture px, relative to the box) and its width. */
export function textLines(a: Ann): { text: string; x: number; y: number; w: number }[] {
  const ctx = mctx();
  ctx.font = annFont(a.size, st(a).weight);
  const al = st(a).align, inner = Math.abs(a.w) - a.size * 0.5;
  return lines(a.text).map((t, i) => {
    const w = ctx.measureText(t).width;
    const x = a.size * 0.25 + (al === 'center' ? (inner - w) / 2 : al === 'right' ? inner - w : 0);
    return { text: t, x, y: a.size * 0.12 + i * a.size * 1.22, w };
  });
}
/** Caret position (picture px, relative to the box) for a character index. */
export function caretAt(a: Ann, index: number): { x: number; y: number; h: number } {
  const ls = textLines(a);
  const ctx = mctx();
  ctx.font = annFont(a.size, st(a).weight);
  let i = Math.max(0, Math.min(index, a.text.length));
  for (const l of ls) {
    if (i <= l.text.length) return { x: l.x + ctx.measureText(l.text.slice(0, i)).width, y: l.y, h: a.size * 1.22 };
    i -= l.text.length + 1;
  }
  const l = ls[ls.length - 1];
  return { x: l.x + l.w, y: l.y, h: a.size * 1.22 };
}
/** Character index nearest to a point (picture px, relative to the box). */
export function indexAt(a: Ann, x: number, y: number): number {
  const ls = textLines(a);
  const ctx = mctx();
  ctx.font = annFont(a.size, st(a).weight);
  const li = Math.max(0, Math.min(ls.length - 1, Math.floor((y - a.size * 0.12) / (a.size * 1.22))));
  let base = 0;
  for (let i = 0; i < li; i++) base += ls[i].text.length + 1;
  const l = ls[li];
  let best = 0, bd = Infinity;
  for (let c = 0; c <= l.text.length; c++) {
    const d = Math.abs(l.x + ctx.measureText(l.text.slice(0, c)).width - x);
    if (d < bd) { bd = d; best = c; }
  }
  return base + best;
}

/** Extra margin around an annotation's box that its stroke and shadow may cover (picture px). */
export const annPad = (a: Ann) => (a.kind === 'text' ? a.size * 0.4 : a.size * 4 + 6);

/** Bounds an annotation paints into (picture px). */
export function annBounds(a: Ann): Rect {
  const p = annPad(a);
  const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
  return { x: x0 - p, y: y0 - p, w: Math.abs(a.w) + 2 * p, h: Math.abs(a.h) + 2 * p };
}

/** Paint `a` with picture→canvas scale `k` (the context is already translated to picture origin).
 *  `alpha` multiplies its opacity (fades). */
export function drawAnn(ctx: CanvasRenderingContext2D, a: Ann, k: number, alpha = 1) {
  if (a.kind === 'blur') return;
  const s = st(a);
  const dark = isDark(a.color);
  const halo = dark ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.45)';
  ctx.save();
  ctx.globalAlpha = Math.max(0, Math.min(1, s.opacity * alpha));
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (a.kind === 'text') {
    const px = a.size * k;
    ctx.font = annFont(px, s.weight);
    ctx.textBaseline = 'alphabetic';
    const ls = textLines(a);
    if (s.bg) {
      const pad = a.size * 0.18;
      ctx.fillStyle = rgba(s.bg, s.bgOpacity);
      ctx.beginPath();
      ctx.roundRect((a.x - pad) * k, (a.y - pad) * k, (a.w + pad * 2) * k, (a.h + pad * 2) * k, a.size * 0.28 * k);
      ctx.fill();
    }
    for (const l of ls) {
      const x = (a.x + l.x) * k, y = (a.y + l.y) * k + px * 0.98;
      if (!s.bg) {
        ctx.shadowColor = dark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.5)';
        ctx.shadowBlur = px * 0.16;
        ctx.lineWidth = Math.max(1, px * 0.1);
        ctx.strokeStyle = halo;
        ctx.strokeText(l.text, x, y);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = a.color;
      ctx.fillText(l.text, x, y);
    }
  } else if (a.kind === 'arrow') {
    const lw = Math.max(1, a.size * k);
    const x1 = a.x * k, y1 = a.y * k, x2 = (a.x + a.w) * k, y2 = (a.y + a.h) * k;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = Math.hypot(x2 - x1, y2 - y1);
    const head = s.head ? Math.min(len * 0.6, Math.max(lw * 3.6, 10 * k)) : 0;
    const hw = head * 0.62;
    const bx = x2 - Math.cos(ang) * head * 0.8, by = y2 - Math.sin(ang) * head * 0.8;
    ctx.shadowColor = dark ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = lw * 1.2;
    ctx.strokeStyle = a.color;
    ctx.fillStyle = a.color;
    ctx.lineWidth = lw;
    if (s.dash) ctx.setLineDash([lw * 2.2, lw * 2]);
    const path = new Path2D();
    path.moveTo(x1, y1);
    path.lineTo(s.head ? bx : x2, s.head ? by : y2);
    ctx.stroke(path);
    ctx.setLineDash([]);
    if (s.head) {
      const tip = new Path2D();
      tip.moveTo(x2, y2);
      tip.lineTo(x2 - Math.cos(ang) * head + Math.cos(ang + Math.PI / 2) * hw / 2, y2 - Math.sin(ang) * head + Math.sin(ang + Math.PI / 2) * hw / 2);
      tip.lineTo(x2 - Math.cos(ang) * head - Math.cos(ang + Math.PI / 2) * hw / 2, y2 - Math.sin(ang) * head - Math.sin(ang + Math.PI / 2) * hw / 2);
      tip.closePath();
      ctx.lineWidth = Math.max(1, lw * 0.6);
      ctx.setLineDash([]);
      ctx.fill(tip);
      ctx.stroke(tip);
    }
  } else if (a.kind === 'rect') {
    const lw = a.size * k;
    const x = Math.min(a.x, a.x + a.w) * k, y = Math.min(a.y, a.y + a.h) * k;
    const w = Math.abs(a.w) * k, h = Math.abs(a.h) * k;
    const path = new Path2D();
    if (s.shape === 'ellipse') path.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    else path.roundRect(x, y, w, h, Math.min(w, h) / 2 * (s.radius / 100));
    if (s.fill) {
      ctx.fillStyle = rgba(s.fill, s.fillOpacity);
      ctx.fill(path);
    }
    if (lw >= 0.5) {
      ctx.shadowColor = dark ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = lw * 1.2;
      ctx.strokeStyle = a.color;
      ctx.lineWidth = Math.max(1, lw);
      ctx.stroke(path);
    }
  }
  ctx.restore();
}

/** One annotation as a PNG at output scale. `s` maps picture px → output px, `ox/oy` the crop origin. */
export function annPng(a: Ann, s: number, ox: number, oy: number): { png: string; x: number; y: number } | null {
  const b = annBounds(a);
  const x = Math.floor((b.x - ox) * s), y = Math.floor((b.y - oy) * s);
  const w = Math.ceil(b.w * s) + 2, h = Math.ceil(b.h * s) + 2;
  if (w < 2 || h < 2 || w > 16384 || h > 16384) return null;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  // Picture point p lands at (p - o) * s - (x, y) on this canvas.
  ctx.translate(-ox * s - x, -oy * s - y);
  drawAnn(ctx, a, s);
  return { png: c.toDataURL('image/png'), x, y };
}
