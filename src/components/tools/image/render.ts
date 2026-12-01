// Drawing shared by the live view (main thread) and the export worker, so what you see is what you save.
import { baseToS, Doc, Mark, markBounds, mul, outSize, Rect, redactBlock, RedactMode, apply, inv, srcToBase, sToOut } from './doc';

export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export const FONT = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
export const fontFor = (size: number) => `600 ${size}px ${FONT}`;
export const LINE_H = 1.22;

/** A base-space rectangle → the whole source pixels it covers (exact for quarter turns and flips). */
export function srcRectOf(d: Doc, r: Rect): Rect {
  const m = inv(srcToBase(d));
  const a = apply(m, r.x, r.y), b = apply(m, r.x + r.w, r.y + r.h);
  const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) + 1e-6)), y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) + 1e-6));
  const x1 = Math.min(d.sw, Math.ceil(Math.max(a.x, b.x) - 1e-6)), y1 = Math.min(d.sh, Math.ceil(Math.max(a.y, b.y) - 1e-6));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/**
 * The few numbers a redaction keeps of what it covers: the region averaged down to coarse blocks.
 * Everything drawn for the redaction comes from this tiny image, so the original pixels are gone.
 * `k` = px of `src` per source px (a downscaled preview has k < 1).
 */
export function redactTiny(src: CanvasImageSource, k: number, r: Rect, mode: RedactMode): OffscreenCanvas | null {
  if (mode === 'box' || r.w < 1 || r.h < 1) return null;
  const b = redactBlock(mode, r.w, r.h);
  const tw = Math.max(1, Math.ceil(r.w / b)), th = Math.max(1, Math.ceil(r.h / b));
  // Average in two steps (≤ 8× each) so every source pixel counts, not just sampled ones.
  let cur: CanvasImageSource = src, cx = r.x * k, cy = r.y * k, cw = r.w * k, ch = r.h * k;
  while (cw / tw > 8 || ch / th > 8) {
    const nw = Math.max(tw, Math.ceil(cw / 4)), nh = Math.max(th, Math.ceil(ch / 4));
    const step = new OffscreenCanvas(nw, nh);
    const sx = step.getContext('2d')!;
    sx.imageSmoothingEnabled = true;
    sx.imageSmoothingQuality = 'high';
    sx.drawImage(cur, cx, cy, cw, ch, 0, 0, nw, nh);
    cur = step; cx = 0; cy = 0; cw = nw; ch = nh;
  }
  const c = new OffscreenCanvas(tw, th);
  const x = c.getContext('2d')!;
  x.imageSmoothingEnabled = true;
  x.imageSmoothingQuality = 'high';
  x.drawImage(cur, cx, cy, cw, ch, 0, 0, tw, th);
  if (mode === 'blur') {
    // Soft look: upscale the blocks with a blur, padded so the edges stay fully opaque.
    const s = 6, pad = 2;
    const mid = new OffscreenCanvas((tw + pad * 2) * s, (th + pad * 2) * s);
    const mx = mid.getContext('2d')!;
    mx.imageSmoothingEnabled = true;
    mx.imageSmoothingQuality = 'high';
    // The padding holds a stretched copy, so the blur never pulls in transparency at the edges.
    mx.drawImage(c, 0, 0, tw, th, 0, 0, mid.width, mid.height);
    mx.drawImage(c, 0, 0, tw, th, pad * s, pad * s, tw * s, th * s);
    const out = new OffscreenCanvas(tw * s, th * s);
    const ox = out.getContext('2d')!;
    ox.filter = `blur(${s * 0.9}px)`;
    ox.drawImage(mid, -pad * s, -pad * s);
    ox.filter = 'none';
    // Any pixel the blur left translucent is filled from the plain blocks underneath.
    ox.globalCompositeOperation = 'destination-over';
    ox.imageSmoothingEnabled = true;
    ox.drawImage(c, 0, 0, tw * s, th * s);
    return out;
  }
  return c;
}

/** Paint one redaction in source space, replacing (not covering) what was there. */
export function paintRedaction(ctx: Ctx, r: Rect, mode: RedactMode, tiny: OffscreenCanvas | null) {
  if (r.w < 1 || r.h < 1) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.clip();
  ctx.globalCompositeOperation = 'copy';
  if (!tiny) { ctx.fillStyle = '#000'; ctx.fillRect(r.x, r.y, r.w, r.h); }
  else {
    ctx.imageSmoothingEnabled = mode !== 'pixelate';
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tiny, 0, 0, tiny.width, tiny.height, r.x, r.y, r.w, r.h);
  }
  ctx.restore();
}

// ── Annotations (base space) ─────────────────────────────────────────────────
function smoothPath(ctx: Ctx, pts: number[]) {
  ctx.beginPath();
  if (pts.length < 2) return;
  ctx.moveTo(pts[0], pts[1]);
  if (pts.length === 2) { ctx.lineTo(pts[0] + 0.01, pts[1]); return; }
  for (let i = 2; i < pts.length - 2; i += 2) {
    const mx = (pts[i] + pts[i + 2]) / 2, my = (pts[i + 1] + pts[i + 3]) / 2;
    ctx.quadraticCurveTo(pts[i], pts[i + 1], mx, my);
  }
  ctx.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
}

export function arrowHead(size: number, len: number) { return Math.min(len * 0.55, size * 3 + 10); }

export function drawMark(ctx: Ctx, m: Mark) {
  if (m.t === 'redact') return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = m.color;
  ctx.fillStyle = m.color;
  switch (m.t) {
    case 'rect': {
      ctx.lineWidth = m.size;
      const r = Math.min(m.size * 1.2, Math.abs(m.w) / 2, Math.abs(m.h) / 2);
      ctx.beginPath();
      ctx.roundRect(m.x, m.y, m.w, m.h, r);
      ctx.stroke();
      break;
    }
    case 'ellipse':
      ctx.lineWidth = m.size;
      ctx.beginPath();
      ctx.ellipse(m.x + m.w / 2, m.y + m.h / 2, Math.abs(m.w / 2), Math.abs(m.h / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    case 'line':
      ctx.lineWidth = m.size;
      ctx.beginPath(); ctx.moveTo(m.x1, m.y1); ctx.lineTo(m.x2, m.y2); ctx.stroke();
      break;
    case 'arrow': {
      const dx = m.x2 - m.x1, dy = m.y2 - m.y1, L = Math.hypot(dx, dy);
      if (L < 0.5) break;
      const ux = dx / L, uy = dy / L;
      const head = arrowHead(m.size, L), hw = head * 0.58;
      ctx.lineWidth = m.size;
      ctx.beginPath(); ctx.moveTo(m.x1, m.y1); ctx.lineTo(m.x2 - ux * head * 0.7, m.y2 - uy * head * 0.7); ctx.stroke();
      const bx = m.x2 - ux * head, by = m.y2 - uy * head;
      ctx.lineWidth = Math.max(1, m.size * 0.5);
      ctx.beginPath();
      ctx.moveTo(m.x2, m.y2);
      ctx.lineTo(bx - uy * hw, by + ux * hw);
      ctx.lineTo(bx + uy * hw, by - ux * hw);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
      break;
    }
    case 'pen':
      ctx.lineWidth = m.size;
      smoothPath(ctx, m.pts);
      ctx.stroke();
      break;
    case 'hl':
      ctx.globalAlpha = 0.4;
      ctx.globalCompositeOperation = 'multiply';
      ctx.lineCap = 'square';
      ctx.lineWidth = m.size;
      smoothPath(ctx, m.pts);
      ctx.stroke();
      break;
    case 'text': {
      ctx.font = fontFor(m.size);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const lines = m.text.split('\n');
      const lh = m.size * LINE_H;
      lines.forEach((l, i) => ctx.fillText(l, m.x, m.y + (i - (lines.length - 1) / 2) * lh));
      break;
    }
  }
  ctx.restore();
}

let measureCtx: OffscreenCanvasRenderingContext2D | null = null;
export function measureText(m: Extract<Mark, { t: 'text' }>) {
  measureCtx ??= new OffscreenCanvas(1, 1).getContext('2d')!;
  measureCtx.font = fontFor(m.size);
  const lines = m.text.split('\n');
  const w = Math.max(m.size * 0.6, ...lines.map((l) => measureCtx!.measureText(l).width));
  return { w, h: lines.length * m.size * LINE_H };
}
export const boundsOf = (m: Mark) => markBounds(m, measureText);

/**
 * The saved picture. `src` is the full-resolution source with redactions already applied
 * (see applyRedactions), so no original pixel of a redacted region can reach the output.
 */
export function renderOut(ctx: Ctx, d: Doc, src: CanvasImageSource, opaqueBg: string | null) {
  const o = outSize(d);
  ctx.save();
  if (opaqueBg) { ctx.fillStyle = opaqueBg; ctx.fillRect(0, 0, o.w, o.h); }
  const sb = mul(sToOut(d), baseToS(d));
  ctx.setTransform(...mul(sb, srcToBase(d)));
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0);
  ctx.setTransform(...sb);
  for (const m of d.marks) drawMark(ctx, m);
  ctx.restore();
}

/** Copy of the source with every redaction burned in at full resolution (whole pixels, no blending). */
export function applyRedactions(d: Doc, src: CanvasImageSource): CanvasImageSource {
  const red = d.marks.filter((m): m is Extract<Mark, { t: 'redact' }> => m.t === 'redact');
  if (!red.length) return src;
  const c = new OffscreenCanvas(d.sw, d.sh);
  const x = c.getContext('2d')!;
  x.drawImage(src, 0, 0);
  for (const m of red) {
    const r = srcRectOf(d, m);
    paintRedaction(x, r, m.mode, redactTiny(src, 1, r, m.mode));
  }
  return c;
}
