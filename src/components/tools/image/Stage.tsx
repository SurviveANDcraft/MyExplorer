// The canvas: draws the document through one GPU-composited 2D context and turns pointer input
// into edits. Interaction always draws from a ≤4096 px preview; the full picture is used only
// when zoomed past it (and then only the visible part), so huge photos stay at 60 fps.
import { createEffect, createSignal, on, onCleanup, onMount, Show } from 'solid-js';
import { thumbUrl } from '../../../ipc/invoke';
import { motionScale, settings } from '../../../state/settings';
import {
  apply, baseSize, baseToS, clampToward, Doc, fitMark, inv, Mark, markBounds, Mat, maxCrop, moveMark, mul, nextMarkId, Pt, Rect, sameRect,
  shrinkToFit, snapCrop, srcToBase, strokeFor, textFor,
} from './doc';
import { boundsOf, drawMark, fontFor, LINE_H, paintRedaction, redactTiny, srcRectOf } from './render';
import { Ratio, Session, View } from './session';

type Handle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';
type Drag =
  | { kind: 'pan'; x0: number; y0: number; v0: View }
  | { kind: 'crop'; handle: Handle | 'move'; r0: Rect; p0: Pt; from: Doc }
  | { kind: 'create'; id: number; p0: Pt; from: Doc }
  | { kind: 'move'; id: number; p0: Pt; from: Doc; orig: Mark; moved: boolean }
  | { kind: 'resize'; id: number; handle: Handle; from: Doc; orig: Mark; b0: Rect }
  | { kind: 'end'; id: number; which: 1 | 2; from: Doc; orig: Mark };

const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const CURSOR: Record<Handle, string> = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' };
const ZMAX = 32;

export function aspectOf(r: Ratio, d: Doc, portrait: boolean): number | null {
  const { w, h } = baseSize(d);
  const a = r === 'free' ? null : r === 'original' ? w / h : r === '1:1' ? 1 : r === '4:3' ? 4 / 3 : r === '3:2' ? 3 / 2 : r === '16:9' ? 16 / 9 : 9 / 16;
  if (a == null) return null;
  return portrait && r !== '1:1' && r !== '9:16' ? 1 / a : a;
}

/** Straighten: the crop follows the new angle (largest fit if it was the largest, else shrunk to fit). */
export function straightened(from: Doc, angle: number): Doc {
  const aspect = from.crop.w / from.crop.h;
  const wasMax = sameRect(from.crop, maxCrop(from, aspect)) || sameRect(from.crop, snapCrop(from, maxCrop(from, aspect)));
  const nd: Doc = { ...from, angle };
  return { ...nd, crop: wasMax ? maxCrop(nd, aspect) : shrinkToFit(nd, from.crop) };
}

const distSeg = (p: Pt, ax: number, ay: number, bx: number, by: number) => {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p.x - ax) * dx + (p.y - ay) * dy) / L)) : 0;
  return Math.hypot(p.x - (ax + t * dx), p.y - (ay + t * dy));
};

export interface StageApi { fit: (animate?: boolean) => void; actual: () => void; zoomBy: (f: number) => void; zoomPct: () => number; editText: (id: number) => void }

export function Stage(p: { s: Session; api: (a: StageApi) => void; straightening: () => boolean; onZoom: (pct: number) => void }) {
  const s = p.s;
  let host!: HTMLDivElement, canvas!: HTMLCanvasElement, ta: HTMLTextAreaElement | undefined;
  let ctx!: CanvasRenderingContext2D;
  let W = 1, H = 1, dpr = 1;
  let drag: Drag | null = null;
  let space = false;
  let fitted = true;
  let anim = 0;
  const [cursor, setCursor] = createSignal('default');
  const [hover, setHover] = createSignal<number | null>(null);
  const [editing, setEditing] = createSignal<{ id: number; isNew: boolean; from: Doc } | null>(null);
  const [ready, setReady] = createSignal(false);
  const [vtick, setVtick] = createSignal(0);
  const tiny = new Map<number, { key: string; c: OffscreenCanvas | null }>();

  const cropping = () => s.tool() === 'crop';
  const kOf = () => (cropping() ? { x: 1, y: 1 } : s.doc().scale ?? { x: 1, y: 1 });
  const view = () => s.view ?? { z: 1, cx: 0, cy: 0 };
  /** s → device px */
  const vm = (): Mat => { const v = view(), k = kOf(); return [v.z * k.x, 0, 0, v.z * k.y, W / 2 - v.cx * v.z * k.x, H / 2 - v.cy * v.z * k.y]; };
  const devOf = (e: { clientX: number; clientY: number }) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr }; };
  const toS = (d: Pt) => apply(inv(vm()), d.x, d.y);
  const toBase = (d: Pt) => { const q = toS(d); return apply(inv(baseToS(s.doc())), q.x, q.y); };
  /** device px per base px */
  const scale = () => { const v = view(), k = kOf(); return v.z * Math.sqrt(k.x * k.y); };

  // ── Drawing ────────────────────────────────────────────────────────────────
  let raf = 0;
  const invalidate = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); };
  let checker: CanvasPattern | null = null;
  function checkerPattern() {
    if (checker) return checker;
    const n = Math.round(8 * dpr);
    const c = new OffscreenCanvas(n * 2, n * 2);
    const x = c.getContext('2d')!;
    const dark = document.documentElement.dataset.theme === 'dark';
    x.fillStyle = dark ? '#3a3b3f' : '#ffffff'; x.fillRect(0, 0, n * 2, n * 2);
    x.fillStyle = dark ? '#2e2f33' : '#e9eaed'; x.fillRect(0, 0, n, n); x.fillRect(n, n, n, n);
    checker = ctx.createPattern(c, 'repeat');
    return checker;
  }
  function tinyFor(m: Extract<Mark, { t: 'redact' }>, r: Rect) {
    const img = s.img()!;
    const key = `${m.mode}|${r.x},${r.y},${r.w},${r.h}`;
    const c = tiny.get(m.id);
    if (c?.key === key) return c.c;
    const t = redactTiny(img.preview, img.pk, r, m.mode);
    tiny.set(m.id, { key, c: t });
    return t;
  }

  function draw() {
    const img = s.img();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!img || !s.view) return;
    const d = s.doc();
    const V = vm(), S = baseToS(d), B = srcToBase(d);
    const ed = editing()?.id;
    ctx.save();
    if (!cropping()) { ctx.setTransform(...V); ctx.beginPath(); ctx.rect(d.crop.x, d.crop.y, d.crop.w, d.crop.h); ctx.clip(); }
    const VSB = mul(V, mul(S, B));
    ctx.setTransform(...VSB);
    const devPerSrc = scale();
    ctx.imageSmoothingEnabled = devPerSrc < 2.5;
    ctx.imageSmoothingQuality = devPerSrc < 0.5 ? 'high' : 'medium';
    if (devPerSrc > img.pk * 1.05 && img.full !== img.preview) {
      // Zoomed past the preview: draw only the visible part of the full picture.
      const iv = inv(VSB);
      const pts = [apply(iv, 0, 0), apply(iv, W, 0), apply(iv, 0, H), apply(iv, W, H)];
      const x0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q.x))) - 1), y0 = Math.max(0, Math.floor(Math.min(...pts.map((q) => q.y))) - 1);
      const x1 = Math.min(img.w, Math.ceil(Math.max(...pts.map((q) => q.x))) + 1), y1 = Math.min(img.h, Math.ceil(Math.max(...pts.map((q) => q.y))) + 1);
      if (x1 > x0 && y1 > y0) ctx.drawImage(img.full, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);
    } else ctx.drawImage(img.preview, 0, 0, img.w, img.h);
    const live = new Set<number>();
    for (const m of d.marks) {
      if (m.t !== 'redact') continue;
      live.add(m.id);
      const r = srcRectOf(d, m);
      paintRedaction(ctx, r, m.mode, tinyFor(m, r));
    }
    for (const id of tiny.keys()) if (!live.has(id)) tiny.delete(id);
    const { w: bw, h: bh } = baseSize(d);
    ctx.setTransform(...mul(V, S));
    const pat = img.hasAlpha ? checkerPattern() : null;
    if (pat) {
      pat.setTransform(ctx.getTransform().inverse());
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = pat;
      ctx.fillRect(0, 0, bw, bh);
      ctx.globalCompositeOperation = 'source-over';
    }
    for (const m of d.marks) if (m.t !== 'redact' && m.id !== ed) drawMark(ctx, m);
    ctx.restore();
    if (cropping()) drawCropOverlay(d, V);
    else drawSelection(mul(V, S));
  }

  function drawCropOverlay(d: Doc, V: Mat) {
    const a = apply(V, d.crop.x, d.crop.y), b = apply(V, d.crop.x + d.crop.w, d.crop.y + d.crop.h);
    const x = a.x, y = a.y, w = b.x - a.x, h = b.y - a.y;
    ctx.save();
    ctx.fillStyle = document.documentElement.dataset.theme === 'dark' ? 'rgba(20,21,24,0.62)' : 'rgba(28,30,34,0.5)';
    ctx.beginPath(); ctx.rect(0, 0, W, H); ctx.rect(x, y, w, h); ctx.fill('evenodd');
    const dragging = drag?.kind === 'crop';
    const grid = p.straightening() ? 8 : 3;
    ctx.strokeStyle = `rgba(255,255,255,${dragging || p.straightening() ? 0.55 : 0.3})`;
    ctx.lineWidth = Math.max(1, dpr * 0.75);
    ctx.beginPath();
    for (let i = 1; i < grid; i++) {
      const gx = Math.round(x + (w * i) / grid) + 0.5, gy = Math.round(y + (h * i) / grid) + 0.5;
      ctx.moveTo(gx, y); ctx.lineTo(gx, y + h); ctx.moveTo(x, gy); ctx.lineTo(x + w, gy);
    }
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255,255,255,0.95)';
    ctx.lineWidth = Math.max(1, dpr);
    ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 4 * dpr;
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w) - 1, Math.round(h) - 1);
    // Corner brackets and edge bars.
    const L = Math.min(18 * dpr, w / 3, h / 3), t = 3 * dpr;
    const bracket = (cx: number, cy: number, sx: number, sy: number) => {
      ctx.beginPath();
      ctx.moveTo(cx + sx * L, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy + sy * L);
      ctx.lineWidth = t; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#fff'; ctx.stroke();
    };
    bracket(x, y, 1, 1); bracket(x + w, y, -1, 1); bracket(x, y + h, 1, -1); bracket(x + w, y + h, -1, -1);
    const E = Math.min(12 * dpr, w / 5, h / 5);
    ctx.beginPath();
    ctx.moveTo(x + w / 2 - E, y); ctx.lineTo(x + w / 2 + E, y);
    ctx.moveTo(x + w / 2 - E, y + h); ctx.lineTo(x + w / 2 + E, y + h);
    ctx.moveTo(x, y + h / 2 - E); ctx.lineTo(x, y + h / 2 + E);
    ctx.moveTo(x + w, y + h / 2 - E); ctx.lineTo(x + w, y + h / 2 + E);
    ctx.stroke();
    ctx.shadowBlur = 0;
    if (dragging) pill(`${Math.round(d.crop.w)} × ${Math.round(d.crop.h)}`, x + w / 2, y + h - 14 * dpr);
    ctx.restore();
  }

  function pill(text: string, cx: number, cy: number) {
    ctx.save();
    ctx.font = `600 ${11 * dpr}px "Segoe UI Variable Text", "Segoe UI", sans-serif`;
    const tw = ctx.measureText(text).width, ph = 20 * dpr, pw = tw + 16 * dpr;
    ctx.fillStyle = 'rgba(0,0,0,0.6)';
    ctx.beginPath(); ctx.roundRect(cx - pw / 2, cy - ph / 2, pw, ph, ph / 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy + 0.5 * dpr);
    ctx.restore();
  }

  const markOf = (id: number | null) => (id == null ? undefined : s.doc().marks.find((m) => m.id === id));
  const isBoxy = (m: Mark) => m.t === 'rect' || m.t === 'ellipse' || m.t === 'redact';
  const handlesOf = (m: Mark): Handle[] => (isBoxy(m) ? HANDLES : ['nw', 'ne', 'se', 'sw']);
  const handlePt = (b: Rect, h: Handle): Pt => ({
    x: h.includes('w') ? b.x : h.includes('e') ? b.x + b.w : b.x + b.w / 2,
    y: h.includes('n') ? b.y : h.includes('s') ? b.y + b.h : b.y + b.h / 2,
  });

  function drawSelection(M: Mat) {
    const accent = settings.accent;
    const outline = (m: Mark, strong: boolean) => {
      const b = boundsOf(m);
      const pad = (m.t === 'redact' ? 0 : ('size' in m && m.t !== 'text' ? m.size / 2 : 0)) + 3 * dpr / scale();
      const q = [apply(M, b.x - pad, b.y - pad), apply(M, b.x + b.w + pad, b.y - pad), apply(M, b.x + b.w + pad, b.y + b.h + pad), apply(M, b.x - pad, b.y + b.h + pad)];
      ctx.beginPath(); q.forEach((pt, i) => (i ? ctx.lineTo(pt.x, pt.y) : ctx.moveTo(pt.x, pt.y))); ctx.closePath();
      ctx.strokeStyle = strong ? accent : `${accent}99`;
      ctx.lineWidth = (strong ? 1.5 : 1) * dpr;
      ctx.setLineDash(strong ? [] : [4 * dpr, 3 * dpr]);
      ctx.stroke(); ctx.setLineDash([]);
    };
    ctx.save();
    const hv = markOf(hover());
    if (hv && hv.id !== s.selected() && !drag) outline(hv, false);
    const m = markOf(s.selected());
    if (m && editing()?.id !== m.id) {
      const knob = (pt: Pt) => {
        ctx.beginPath(); ctx.arc(pt.x, pt.y, 4.5 * dpr, 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 1.5 * dpr; ctx.strokeStyle = accent; ctx.stroke();
      };
      ctx.shadowColor = 'rgba(0,0,0,0.25)'; ctx.shadowBlur = 3 * dpr;
      if (m.t === 'arrow' || m.t === 'line') { knob(apply(M, m.x1, m.y1)); knob(apply(M, m.x2, m.y2)); }
      else {
        ctx.shadowBlur = 0;
        outline(m, true);
        ctx.shadowBlur = 3 * dpr;
        const b = boundsOf(m);
        for (const h of handlesOf(m)) { const q = handlePt(b, h); knob(apply(M, q.x, q.y)); }
      }
    }
    ctx.restore();
  }

  // ── View ───────────────────────────────────────────────────────────────────
  /** What the view frames: the crop, or the whole straightened picture while cropping. */
  function frame(): Rect {
    const d = s.doc();
    if (!cropping()) return d.crop;
    const { w, h } = baseSize(d);
    const S = baseToS(d);
    const q = [apply(S, 0, 0), apply(S, w, 0), apply(S, 0, h), apply(S, w, h)];
    const x0 = Math.min(...q.map((v) => v.x)), y0 = Math.min(...q.map((v) => v.y));
    return { x: x0, y: y0, w: Math.max(...q.map((v) => v.x)) - x0, h: Math.max(...q.map((v) => v.y)) - y0 };
  }
  function fitView(): View {
    const r = frame(), k = kOf();
    const padX = 40 * dpr, padTop = 32 * dpr, padBottom = (s.tool() === 'none' ? 64 : 92) * dpr;
    const z = Math.min((W - padX * 2) / (r.w * k.x), (H - padTop - padBottom) / (r.h * k.y), dpr);
    // Centre the picture in the space above the floating bar.
    const shift = (padBottom - padTop) / 2 / (z * k.y);
    return { z: Math.max(z, 0.001), cx: r.x + r.w / 2, cy: r.y + r.h / 2 + shift };
  }
  function setView(v: View, fit = false) {
    s.view = v;
    fitted = fit;
    setVtick((n) => n + 1);
    invalidate();
  }
  function animateTo(v: View, fit = false) {
    cancelAnimationFrame(anim);
    const from = s.view;
    const dur = 200 * motionScale();
    if (!from || dur <= 0) { setView(v, fit); return; }
    const t0 = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - t0) / dur);
      const e = 1 - Math.pow(1 - t, 3);
      const z = Math.exp(Math.log(from.z) + (Math.log(v.z) - Math.log(from.z)) * e);
      setView({ z, cx: from.cx + (v.cx - from.cx) * e, cy: from.cy + (v.cy - from.cy) * e }, fit);
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  const clampZ = (z: number) => Math.max(Math.min(fitView().z * 0.5, 0.02), Math.min(ZMAX, z));
  function zoomAt(f: number, at?: Pt) {
    cancelAnimationFrame(anim);
    const v = view();
    const z = clampZ(v.z * f);
    const pt = at ?? { x: W / 2, y: H / 2 };
    const sp = toS(pt);
    setView({ z, cx: sp.x - (sp.x - v.cx) * (v.z / z), cy: sp.y - (sp.y - v.cy) * (v.z / z) });
  }
  const pct = () => (vtick(), Math.round(view().z * 100));
  createEffect(() => p.onZoom(pct()));

  p.api({
    fit: (a = true) => (a ? animateTo(fitView(), true) : setView(fitView(), true)),
    actual: () => { const v = view(); animateTo({ z: 1, cx: v.cx, cy: v.cy }); },
    zoomBy: (f) => { const v = view(); animateTo({ ...v, z: clampZ(v.z * f) }); },
    zoomPct: pct,
    editText: (id) => startTextEdit(id, false),
  });

  // ── Hit testing ────────────────────────────────────────────────────────────
  const tol = () => (7 * dpr) / scale();
  function hitMark(b: Pt, kinds: 'redact' | 'annotate' | 'any'): number | null {
    const d = s.doc(), t = tol();
    for (let i = d.marks.length - 1; i >= 0; i--) {
      const m = d.marks[i];
      if (kinds === 'redact' && m.t !== 'redact') continue;
      if (kinds === 'annotate' && m.t === 'redact') continue;
      if (hits(m, b, t)) return m.id;
    }
    return null;
  }
  function hits(m: Mark, b: Pt, t: number): boolean {
    switch (m.t) {
      case 'redact': case 'text': { const r = boundsOf(m); return b.x >= r.x - t && b.x <= r.x + r.w + t && b.y >= r.y - t && b.y <= r.y + r.h + t; }
      case 'rect': {
        const r = boundsOf(m), e = t + m.size / 2;
        const inO = b.x >= r.x - e && b.x <= r.x + r.w + e && b.y >= r.y - e && b.y <= r.y + r.h + e;
        const inI = b.x > r.x + e && b.x < r.x + r.w - e && b.y > r.y + e && b.y < r.y + r.h - e;
        return inO && !inI;
      }
      case 'ellipse': {
        const rx = Math.abs(m.w / 2), ry = Math.abs(m.h / 2), cx = m.x + m.w / 2, cy = m.y + m.h / 2;
        if (rx < 1 || ry < 1) return false;
        const k = Math.hypot((b.x - cx) / rx, (b.y - cy) / ry);
        return Math.abs(k - 1) * Math.min(rx, ry) <= t + m.size / 2;
      }
      case 'arrow': case 'line': return distSeg(b, m.x1, m.y1, m.x2, m.y2) <= t + m.size / 2;
      case 'pen': case 'hl': {
        for (let i = 0; i + 3 < m.pts.length; i += 2) if (distSeg(b, m.pts[i], m.pts[i + 1], m.pts[i + 2], m.pts[i + 3]) <= t + m.size / 2) return true;
        return m.pts.length === 2 && Math.hypot(b.x - m.pts[0], b.y - m.pts[1]) <= t + m.size / 2;
      }
    }
  }
  function hitHandle(dev: Pt): { id: number; handle: Handle | 1 | 2 } | null {
    const m = markOf(s.selected());
    if (!m) return null;
    const M = mul(vm(), baseToS(s.doc()));
    const r = 9 * dpr;
    if (m.t === 'arrow' || m.t === 'line') {
      for (const which of [2, 1] as const) {
        const q = apply(M, which === 1 ? m.x1 : m.x2, which === 1 ? m.y1 : m.y2);
        if (Math.hypot(q.x - dev.x, q.y - dev.y) <= r) return { id: m.id, handle: which };
      }
      return null;
    }
    const b = boundsOf(m);
    for (const h of handlesOf(m)) { const q = apply(M, ...Object.values(handlePt(b, h)) as [number, number]); if (Math.hypot(q.x - dev.x, q.y - dev.y) <= r) return { id: m.id, handle: h }; }
    return null;
  }
  function hitCrop(dev: Pt): Handle | 'move' | null {
    const d = s.doc(), V = vm();
    const a = apply(V, d.crop.x, d.crop.y), b = apply(V, d.crop.x + d.crop.w, d.crop.y + d.crop.h);
    const r = 14 * dpr;
    const nearX = (x: number) => Math.abs(dev.x - x) <= r, nearY = (y: number) => Math.abs(dev.y - y) <= r;
    const inX = dev.x > a.x - r && dev.x < b.x + r, inY = dev.y > a.y - r && dev.y < b.y + r;
    if (!inX || !inY) return null;
    const v = nearY(a.y) ? 'n' : nearY(b.y) ? 's' : '';
    const h = nearX(a.x) ? 'w' : nearX(b.x) ? 'e' : '';
    if (v || h) return (v + h) as Handle;
    return dev.x > a.x && dev.x < b.x && dev.y > a.y && dev.y < b.y ? 'move' : null;
  }

  // ── Pointer ────────────────────────────────────────────────────────────────
  const color = (shape: string) => (shape === 'hl' ? s.hlColor() : s.color());
  function onDown(e: PointerEvent) {
    if (!s.img() || !s.view) return;
    if (editing()) { commitText(); if (e.button === 0) return; }
    host.focus({ preventScroll: true });
    const dev = devOf(e);
    cancelAnimationFrame(anim);
    const startPan = () => { drag = { kind: 'pan', x0: dev.x, y0: dev.y, v0: { ...view() } }; setCursor('grabbing'); };
    if (e.button === 1 || e.button === 2 || space) { startPan(); capture(e); return; }
    if (e.button !== 0) return;
    const d = s.doc();
    const tool = s.tool();
    if (tool === 'crop') {
      const h = hitCrop(dev);
      if (h) drag = { kind: 'crop', handle: h, r0: { ...d.crop }, p0: toS(dev), from: d };
      else startPan();
      capture(e); invalidate(); return;
    }
    const b = toBase(dev);
    const hh = hitHandle(dev);
    if (hh) {
      const m = markOf(hh.id)!;
      drag = typeof hh.handle === 'number' ? { kind: 'end', id: m.id, which: hh.handle, from: d, orig: m } : { kind: 'resize', id: m.id, handle: hh.handle, from: d, orig: m, b0: boundsOf(m) };
      capture(e); return;
    }
    const kinds = tool === 'redact' ? 'redact' : tool === 'annotate' ? 'annotate' : 'any';
    const hit = tool === 'resize' ? null : hitMark(b, kinds);
    if (hit != null) {
      const m = markOf(hit)!;
      s.setSelected(hit);
      if (tool === 'none') s.setTool(m.t === 'redact' ? 'redact' : 'annotate');
      if (m.t === 'text' && e.detail >= 2) { startTextEdit(hit, false); return; }
      drag = { kind: 'move', id: hit, p0: b, from: d, orig: m, moved: false };
      capture(e); return;
    }
    s.setSelected(null);
    if (tool === 'redact' || tool === 'annotate') {
      const shape = tool === 'redact' ? 'redact' : s.shape();
      if (shape === 'text') { createText(b); return; }
      const id = nextMarkId();
      const lvl = s.level();
      let m: Mark;
      if (shape === 'redact') m = { id, t: 'redact', mode: s.redactMode(), x: b.x, y: b.y, w: 0, h: 0 };
      else if (shape === 'rect' || shape === 'ellipse') m = { id, t: shape, x: b.x, y: b.y, w: 0, h: 0, color: color(shape), size: strokeFor(d, lvl) };
      else if (shape === 'arrow' || shape === 'line') m = { id, t: shape, x1: b.x, y1: b.y, x2: b.x, y2: b.y, color: color(shape), size: strokeFor(d, lvl) };
      else m = { id, t: shape, pts: [b.x, b.y], color: color(shape), size: shape === 'hl' ? strokeFor(d, lvl) * 4.5 : strokeFor(d, lvl) };
      s.preview({ ...d, marks: [...d.marks, m] });
      drag = { kind: 'create', id, p0: b, from: d };
      capture(e); return;
    }
    startPan(); capture(e);
  }
  const capture = (e: PointerEvent) => { try { canvas.setPointerCapture(e.pointerId); } catch { /* gone */ } };

  function onMove(e: PointerEvent) {
    const dev = devOf(e);
    if (!drag) { hoverAt(dev); return; }
    const d0 = drag;
    if (d0.kind === 'pan') {
      const k = kOf();
      setView({ z: d0.v0.z, cx: d0.v0.cx - (dev.x - d0.x0) / (d0.v0.z * k.x), cy: d0.v0.cy - (dev.y - d0.y0) / (d0.v0.z * k.y) });
      return;
    }
    if (d0.kind === 'crop') { s.preview({ ...d0.from, crop: cropDrag(d0, toS(dev), e.shiftKey) }); return; }
    const b = toBase(dev);
    const cur = s.doc();
    const replace = (m: Mark) => s.preview({ ...cur, marks: cur.marks.map((x) => (x.id === m.id ? m : x)) });
    if (d0.kind === 'move') {
      const dx = b.x - d0.p0.x, dy = b.y - d0.p0.y;
      if (!d0.moved && Math.hypot(dx, dy) * scale() < 3 * dpr) return;
      d0.moved = true;
      replace(moveMark(d0.orig, dx, dy));
      return;
    }
    if (d0.kind === 'end') {
      const o = d0.orig as Extract<Mark, { t: 'arrow' | 'line' }>;
      const anchor = d0.which === 1 ? { x: o.x2, y: o.y2 } : { x: o.x1, y: o.y1 };
      const q = e.shiftKey ? snap45(anchor, b) : b;
      replace(d0.which === 1 ? { ...o, x1: q.x, y1: q.y } : { ...o, x2: q.x, y2: q.y });
      return;
    }
    if (d0.kind === 'resize') {
      const o = d0.b0, h = d0.handle;
      let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
      if (h.includes('w')) x0 = b.x; if (h.includes('e')) x1 = b.x;
      if (h.includes('n')) y0 = b.y; if (h.includes('s')) y1 = b.y;
      const uniform = !isBoxy(d0.orig) || e.shiftKey;
      if (uniform && o.w > 0 && o.h > 0) {
        const ax = h.includes('w') ? o.x + o.w : o.x, ay = h.includes('n') ? o.y + o.h : o.y;
        const k = Math.max(Math.abs(x1 - x0) / o.w, Math.abs(y1 - y0) / o.h, 0.05);
        const nw = o.w * k, nh = o.h * k;
        x0 = h.includes('w') ? ax - nw : ax; x1 = x0 + nw;
        y0 = h.includes('n') ? ay - nh : ay; y1 = y0 + nh;
      }
      const nb = { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.max(1, Math.abs(x1 - x0)), h: Math.max(1, Math.abs(y1 - y0)) };
      replace(fitMark(d0.orig, o, nb));
      return;
    }
    if (d0.kind === 'create') {
      const m = cur.marks.find((x) => x.id === d0.id);
      if (!m) return;
      if (m.t === 'pen' || m.t === 'hl') {
        const lx = m.pts[m.pts.length - 2], ly = m.pts[m.pts.length - 1];
        if (Math.hypot(b.x - lx, b.y - ly) * scale() < 1.5 * dpr) return;
        replace({ ...m, pts: [...m.pts, b.x, b.y] });
      } else if (m.t === 'arrow' || m.t === 'line') {
        const q = e.shiftKey ? snap45(d0.p0, b) : b;
        replace({ ...m, x2: q.x, y2: q.y });
      } else if (m.t === 'rect' || m.t === 'ellipse' || m.t === 'redact') {
        let w = b.x - d0.p0.x, h = b.y - d0.p0.y;
        if (e.shiftKey && m.t !== 'redact') { const L = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * L; h = Math.sign(h || 1) * L; }
        replace({ ...m, x: Math.min(d0.p0.x, d0.p0.x + w), y: Math.min(d0.p0.y, d0.p0.y + h), w: Math.abs(w), h: Math.abs(h) });
      }
    }
  }
  const snap45 = (a: Pt, b: Pt): Pt => {
    const ang = Math.round(Math.atan2(b.y - a.y, b.x - a.x) / (Math.PI / 4)) * (Math.PI / 4), L = Math.hypot(b.x - a.x, b.y - a.y);
    return { x: a.x + Math.cos(ang) * L, y: a.y + Math.sin(ang) * L };
  };

  function onUp() {
    const d0 = drag;
    drag = null;
    if (!d0) return;
    if (d0.kind === 'pan') { setCursor(space ? 'grab' : 'default'); return; }
    if (d0.kind === 'crop') {
      const cur = s.doc();
      const c = snapCrop(cur, cur.crop);
      s.commit(sameRect(c, d0.from.crop) ? d0.from : { ...cur, crop: c }, d0.from);
      invalidate();
      return;
    }
    const cur = s.doc();
    if (d0.kind === 'create') {
      const m = cur.marks.find((x) => x.id === d0.id);
      const b = m && markBounds(m);
      const tiny = !m || (m.t !== 'pen' && m.t !== 'hl' && Math.max(b!.w, b!.h) * scale() < 4 * dpr);
      if (tiny) { s.preview(d0.from); return; }
      s.commit(cur, d0.from);
      s.setSelected(d0.id);
      return;
    }
    if (d0.kind === 'move' && !d0.moved) { s.preview(d0.from); return; }
    s.commit(cur, d0.from);
  }

  function cropDrag(d0: Extract<Drag, { kind: 'crop' }>, q: Pt, shift: boolean): Rect {
    const doc = d0.from, r0 = d0.r0;
    const dx = q.x - d0.p0.x, dy = q.y - d0.p0.y;
    if (d0.handle === 'move') {
      const a = clampToward(doc, r0, { ...r0, x: r0.x + dx });
      return clampToward(doc, a, { ...a, y: a.y + dy });
    }
    const h = d0.handle;
    const min = Math.max(8, (24 * dpr) / view().z);
    let x0 = r0.x, y0 = r0.y, x1 = r0.x + r0.w, y1 = r0.y + r0.h;
    if (h.includes('w')) x0 = Math.min(x1 - min, r0.x + dx);
    if (h.includes('e')) x1 = Math.max(x0 + min, r0.x + r0.w + dx);
    if (h.includes('n')) y0 = Math.min(y1 - min, r0.y + dy);
    if (h.includes('s')) y1 = Math.max(y0 + min, r0.y + r0.h + dy);
    const A = aspectOf(s.ratio(), doc, s.portrait()) ?? (shift ? r0.w / r0.h : null);
    if (A) {
      let w = x1 - x0, hh = y1 - y0;
      if (h.length === 2) { if (w / hh > A) hh = w / A; else w = hh * A; }
      else if (h === 'e' || h === 'w') hh = w / A;
      else w = hh * A;
      // Anchor: the opposite corner / edge centre.
      if (h.includes('w')) x0 = x1 - w; else if (h.includes('e')) x1 = x0 + w; else { const cx = r0.x + r0.w / 2; x0 = cx - w / 2; x1 = cx + w / 2; }
      if (h.includes('n')) y0 = y1 - hh; else if (h.includes('s')) y1 = y0 + hh; else { const cy = r0.y + r0.h / 2; y0 = cy - hh / 2; y1 = cy + hh / 2; }
    }
    return clampToward(doc, r0, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }

  function hoverAt(dev: Pt) {
    if (!s.img() || !s.view) return;
    if (space) { setCursor('grab'); return; }
    const tool = s.tool();
    if (tool === 'crop') {
      const h = hitCrop(dev);
      setCursor(h === 'move' ? 'move' : h ? CURSOR[h] : 'grab');
      return;
    }
    const hh = hitHandle(dev);
    if (hh) { setCursor(typeof hh.handle === 'number' ? 'crosshair' : CURSOR[hh.handle]); setHover(null); return; }
    const kinds = tool === 'redact' ? 'redact' : tool === 'annotate' ? 'annotate' : 'any';
    const hit = tool === 'resize' ? null : hitMark(toBase(dev), kinds);
    setHover(hit);
    if (hit != null) setCursor(markOf(hit)?.t === 'text' && tool === 'annotate' ? 'move' : 'move');
    else setCursor(tool === 'annotate' ? (s.shape() === 'text' ? 'text' : 'crosshair') : tool === 'redact' ? 'crosshair' : 'grab');
  }

  function onWheel(e: WheelEvent) {
    if (!s.img() || !s.view) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0022)), devOf(e));
  }

  // ── Text ───────────────────────────────────────────────────────────────────
  const [taStyle, setTaStyle] = createSignal<Record<string, string>>({});
  function createText(b: Pt) {
    const d = s.doc();
    const id = nextMarkId();
    const m: Mark = { id, t: 'text', x: b.x, y: b.y, text: '', color: s.color(), size: textFor(d, s.level()) };
    s.preview({ ...d, marks: [...d.marks, m] });
    s.setSelected(id);
    setEditing({ id, isNew: true, from: d });
    placeTextarea();
  }
  function startTextEdit(id: number, isNew: boolean) {
    const m = markOf(id);
    if (!m || m.t !== 'text') return;
    s.setSelected(id);
    setEditing({ id, isNew, from: s.doc() });
    placeTextarea();
  }
  function placeTextarea() {
    const e = editing();
    const m = e && markOf(e.id);
    if (!m || m.t !== 'text') return;
    const M = mul(vm(), baseToS(s.doc()));
    const c = apply(M, m.x, m.y);
    const sz = (m.size * scale()) / dpr;
    setTaStyle({
      left: `${c.x / dpr}px`, top: `${c.y / dpr}px`, 'font-size': `${sz}px`, 'line-height': `${LINE_H}`, color: m.color,
      font: fontFor(sz).replace(/\d+(\.\d+)?px/, `${sz}px`), transform: `translate(-50%, -50%) rotate(${s.doc().angle}deg)`,
    });
    queueMicrotask(() => { if (!ta) return; ta.value = m.text; autosize(); ta.focus(); ta.select(); });
  }
  function autosize() {
    if (!ta) return;
    ta.style.width = '0px';
    ta.style.height = '0px';
    ta.style.width = `${Math.max(ta.scrollWidth + 4, 24)}px`;
    ta.style.height = `${ta.scrollHeight}px`;
  }
  function onTextInput() {
    const e = editing();
    if (!e || !ta) return;
    autosize();
    const d = s.doc();
    s.preview({ ...d, marks: d.marks.map((m) => (m.id === e.id && m.t === 'text' ? { ...m, text: ta!.value } : m)) });
  }
  function commitText() {
    const e = editing();
    if (!e) return;
    setEditing(null);
    const d = s.doc();
    const m = d.marks.find((x) => x.id === e.id);
    const text = m && m.t === 'text' ? m.text.trim() : '';
    if (!text) {
      // Empty text: nothing to keep (a new one vanishes; an emptied one is a delete).
      const next = { ...d, marks: d.marks.filter((x) => x.id !== e.id) };
      if (e.isNew) s.preview(e.from); else s.commit(next, e.from);
      s.setSelected(null);
    } else s.commit(d, e.from);
    host.focus({ preventScroll: true });
    invalidate();
  }
  function cancelText() {
    const e = editing();
    if (!e) return;
    setEditing(null);
    s.preview(e.from);
    if (e.isNew) s.setSelected(null);
    host.focus({ preventScroll: true });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  onMount(() => {
    ctx = canvas.getContext('2d', { alpha: true })!;
    const ro = new ResizeObserver(() => {
      const ndpr = window.devicePixelRatio || 1;
      if (ndpr !== dpr) checker = null;
      dpr = ndpr;
      const r = host.getBoundingClientRect();
      const nw = Math.max(1, Math.round(r.width * dpr)), nh = Math.max(1, Math.round(r.height * dpr));
      if (nw === W && nh === H) return;
      W = canvas.width = nw; H = canvas.height = nh;
      if (s.img() && (!s.view || fitted)) setView(fitView(), true);
      else invalidate();
      if (editing()) placeTextarea();
    });
    ro.observe(host);
    const key = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || (e.target as HTMLElement)?.tagName === 'TEXTAREA' || (e.target as HTMLElement)?.tagName === 'INPUT') return;
      const down = e.type === 'keydown';
      if (down && !host.contains(document.activeElement) && document.activeElement !== host) return;
      if (space !== down) { space = down; if (!drag) setCursor(down ? 'grab' : 'default'); }
      e.preventDefault(); e.stopPropagation();
    };
    window.addEventListener('keydown', key, true);
    window.addEventListener('keyup', key, true);
    const theme = new MutationObserver(() => { checker = null; invalidate(); });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    onCleanup(() => { ro.disconnect(); theme.disconnect(); window.removeEventListener('keydown', key, true); window.removeEventListener('keyup', key, true); cancelAnimationFrame(raf); cancelAnimationFrame(anim); });
  });
  // First paint of a loaded picture: fit, then fade in over the thumbnail.
  createEffect(on(s.img, (img) => {
    if (!img) return;
    if (!s.view && W > 1) setView(fitView(), true);
    requestAnimationFrame(() => setReady(true));
    invalidate();
  }));
  createEffect(on([s.doc, s.selected, hover, editing, p.straightening, () => settings.accent], invalidate));
  // Entering or leaving crop reframes the view; resizing reframes when it was fitted.
  createEffect(on(s.tool, (t, prev) => {
    if (prev === undefined) return;
    if (t === 'crop' || prev === 'crop' || fitted) animateTo(fitView(), true);
    if (editing()) commitText();
    invalidate();
  }, { defer: true }));
  createEffect(on(() => s.doc().scale, () => { if (fitted && s.view) setView(fitView(), true); }, { defer: true }));
  createEffect(on(() => { const d = s.doc(); return `${d.rot}|${d.fx}|${d.fy}`; }, () => { if (s.view) animateTo(fitView(), true); }, { defer: true }));

  const thumb = () => thumbUrl(s.path, 256, 0);
  return (
    <div ref={host} class="ie-stage" tabindex="-1" style={{ cursor: cursor() }}>
      <Show when={!ready()}>
        <div class="ie-placeholder" classList={{ gone: !!s.img() }}>
          <Show when={thumb()}><img src={thumb()!} alt="" draggable={false} /></Show>
        </div>
      </Show>
      <canvas ref={canvas} class="ie-canvas" classList={{ ready: ready() }}
        onPointerDown={onDown} onMouseDown={(e) => e.preventDefault()} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
        onPointerLeave={() => { if (!drag) setHover(null); }}
        onWheel={onWheel} onContextMenu={(e) => e.preventDefault()}
        onDblClick={(e) => { if (s.tool() === 'none' || s.tool() === 'resize') { const v = view(); if (Math.abs(v.z - fitView().z) < 0.01) zoomAt(Math.max(1, v.z * 2) / v.z, devOf(e)); else animateTo(fitView(), true); } }} />
      <Show when={editing()}>
        <textarea ref={ta} class="ie-text" style={taStyle()} spellcheck={false} rows={1} aria-label="Text"
          onInput={onTextInput} onBlur={commitText}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); if (ta?.value.trim()) commitText(); else cancelText(); }
            else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitText(); }
          }} />
      </Show>
    </div>
  );
}
