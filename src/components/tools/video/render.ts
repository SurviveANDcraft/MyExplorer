// Annotation drawing. The same code paints the live overlay and the PNGs burned into the
// export, so what you see is exactly what you get.
import type { Ann, Rect } from './model';

export const ANN_FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
export const COLORS = ['#ffffff', '#111111', '#ff3b30', '#ff9f0a', '#ffd60a', '#34c759', '#0a84ff', '#bf5af2'];

const isDark = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 96;
};
const font = (px: number) => `650 ${px}px ${ANN_FONT}`;
const lines = (t: string) => (t || ' ').split('\n');

let measureCtx: CanvasRenderingContext2D | null = null;
/** Text box size (picture px) for `text` at font size `size`. */
export function measureText(text: string, size: number): { w: number; h: number } {
  measureCtx ??= document.createElement('canvas').getContext('2d');
  const ctx = measureCtx!;
  ctx.font = font(size);
  const ls = lines(text);
  const w = Math.max(...ls.map((l) => ctx.measureText(l).width));
  return { w: Math.ceil(w + size * 0.5), h: Math.ceil(ls.length * size * 1.22 + size * 0.24) };
}

/** Extra margin around an annotation's box that its stroke and shadow may cover (picture px). */
export const annPad = (a: Ann) => (a.kind === 'text' ? a.size * 0.4 : a.size * 4 + 6);

/** Bounds an annotation paints into (picture px). */
export function annBounds(a: Ann): Rect {
  const p = annPad(a);
  const x0 = Math.min(a.x, a.x + a.w), y0 = Math.min(a.y, a.y + a.h);
  return { x: x0 - p, y: y0 - p, w: Math.abs(a.w) + 2 * p, h: Math.abs(a.h) + 2 * p };
}

/** Paint `a` with picture→canvas scale `k` (the context is already translated to picture origin). */
export function drawAnn(ctx: CanvasRenderingContext2D, a: Ann, k: number) {
  const dark = isDark(a.color);
  const halo = dark ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.45)';
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  if (a.kind === 'text') {
    const px = a.size * k;
    ctx.font = font(px);
    ctx.textBaseline = 'alphabetic';
    const ls = lines(a.text);
    const x = (a.x + a.size * 0.25) * k;
    let y = (a.y + a.size * 0.12) * k + px * 0.98;
    for (const l of ls) {
      ctx.shadowColor = dark ? 'rgba(255,255,255,0.5)' : 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = px * 0.16;
      ctx.lineWidth = Math.max(1, px * 0.1);
      ctx.strokeStyle = halo;
      ctx.strokeText(l, x, y);
      ctx.shadowColor = 'transparent';
      ctx.fillStyle = a.color;
      ctx.fillText(l, x, y);
      y += px * 1.22;
    }
  } else if (a.kind === 'arrow') {
    const lw = Math.max(1, a.size * k);
    const x1 = a.x * k, y1 = a.y * k, x2 = (a.x + a.w) * k, y2 = (a.y + a.h) * k;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const len = Math.hypot(x2 - x1, y2 - y1);
    const head = Math.min(len * 0.6, Math.max(lw * 3.6, 10 * k));
    const hw = head * 0.62;
    const bx = x2 - Math.cos(ang) * head * 0.8, by = y2 - Math.sin(ang) * head * 0.8;
    const path = new Path2D();
    path.moveTo(x1, y1);
    path.lineTo(bx, by);
    const tip = new Path2D();
    tip.moveTo(x2, y2);
    tip.lineTo(x2 - Math.cos(ang) * head + Math.cos(ang + Math.PI / 2) * hw / 2, y2 - Math.sin(ang) * head + Math.sin(ang + Math.PI / 2) * hw / 2);
    tip.lineTo(x2 - Math.cos(ang) * head - Math.cos(ang + Math.PI / 2) * hw / 2, y2 - Math.sin(ang) * head - Math.sin(ang + Math.PI / 2) * hw / 2);
    tip.closePath();
    ctx.shadowColor = dark ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = lw * 1.2;
    ctx.strokeStyle = a.color;
    ctx.fillStyle = a.color;
    ctx.lineWidth = lw;
    ctx.stroke(path);
    ctx.lineWidth = Math.max(1, lw * 0.6);
    ctx.fill(tip);
    ctx.stroke(tip);
  } else if (a.kind === 'rect') {
    const lw = Math.max(1, a.size * k);
    const x = Math.min(a.x, a.x + a.w) * k, y = Math.min(a.y, a.y + a.h) * k;
    const w = Math.abs(a.w) * k, h = Math.abs(a.h) * k;
    const r = Math.min(lw * 1.6, w / 2, h / 2);
    ctx.shadowColor = dark ? 'rgba(255,255,255,0.55)' : 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = lw * 1.2;
    ctx.strokeStyle = a.color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.stroke();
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
