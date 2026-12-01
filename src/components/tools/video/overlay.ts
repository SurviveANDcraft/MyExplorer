// Everything drawn over the picture goes through mpv, so it lands in the same frame as the video:
//  - chrome (crop frame, handles, selection) as ASS vector drawing, rebuilt on every change;
//  - annotations as bitmaps painted by render.ts (the code the export uses), one mpv overlay
//    each, re-sent only when their pixels change (moving one only moves it).
// Also: pointer input from the video window is replayed into the (invisible) page layout under
// it, and popups that overlap the video get a hole cut so they stay visible.
import { createEffect, onCleanup, onMount } from 'solid-js';
import { invoke as rawInvoke } from '@tauri-apps/api/core';
import { IS_TAURI, listen } from '../../../ipc/invoke';
import type { Editor } from './editor';
import type { Rect } from './model';
import { annBounds, drawAnn } from './render';

export interface Geom {
  /** Stage (= video window) in device px, relative to the window; dpr. */
  box: { x: number; y: number; w: number; h: number; dpr: number };
  /** Picture rect inside the video window, device px. */
  fit: { x: number; y: number; w: number; h: number };
}

// ── ASS helpers ──────────────────────────────────────────────────────────────
const r0 = (v: number) => Math.round(v);
function assColor(css: string) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(css.trim());
  return m ? `&H${m[3]}${m[2]}${m[1]}&` : '&HFFFFFF&';
}
/** opacity 0..1 → ASS alpha (00 opaque … FF clear). */
const assAlpha = (o: number) => `&H${Math.round((1 - Math.max(0, Math.min(1, o))) * 255).toString(16).padStart(2, '0').toUpperCase()}&`;
const shape = (path: string, color: string, opacity: number) => `{\\an7\\pos(0,0)\\bord0\\shad0\\blur0\\1c${color}\\1a${assAlpha(opacity)}\\p1}${path}{\\p0}`;
const rectPath = (x: number, y: number, w: number, h: number) => `m ${r0(x)} ${r0(y)} l ${r0(x + w)} ${r0(y)} ${r0(x + w)} ${r0(y + h)} ${r0(x)} ${r0(y + h)}`;
const rect = (x: number, y: number, w: number, h: number, color: string, opacity: number) => (w > 0 && h > 0 ? shape(rectPath(x, y, w, h), color, opacity) : '');
/** Outline of a rect, `t` px thick, inside it (four bars: crisp, never clipped by the window edge). */
const frame = (x: number, y: number, w: number, h: number, t: number, color: string, opacity: number) =>
  [rect(x, y, w, t, color, opacity), rect(x, y + h - t, w, t, color, opacity), rect(x, y + t, t, h - 2 * t, color, opacity), rect(x + w - t, y + t, t, h - 2 * t, color, opacity)].join('\n');
function circlePath(cx: number, cy: number, r: number) {
  const k = r * 0.5523;
  return `m ${r0(cx - r)} ${r0(cy)} b ${r0(cx - r)} ${r0(cy - k)} ${r0(cx - k)} ${r0(cy - r)} ${r0(cx)} ${r0(cy - r)} b ${r0(cx + k)} ${r0(cy - r)} ${r0(cx + r)} ${r0(cy - k)} ${r0(cx + r)} ${r0(cy)} b ${r0(cx + r)} ${r0(cy + k)} ${r0(cx + k)} ${r0(cy + r)} ${r0(cx)} ${r0(cy + r)} b ${r0(cx - k)} ${r0(cy + r)} ${r0(cx - r)} ${r0(cy + k)} ${r0(cx - r)} ${r0(cy)}`;
}
const label = (cx: number, by: number, text: string, px: number) =>
  `{\\an2\\pos(${r0(cx)},${r0(by)})\\fnSegoe UI Semibold\\fs${r0(px)}\\bord0\\shad0\\1c&HFFFFFF&\\1a&H00&}${text.replace(/[{}\\]/g, '')}`;

export function useMpvOverlays(ed: Editor, geom: () => Geom, extra: () => { covered: boolean; dropping: boolean; cropDrag: boolean }) {
  const accent = () => assColor(getComputedStyle(document.documentElement).getPropertyValue('--accent') || '#2f6fea');
  /** Picture px → video-window px. */
  const map = () => {
    const g = geom(), v = ed.view();
    const k = v.w ? g.fit.w / v.w : 1;
    return { k, X: (x: number) => g.fit.x + (x - v.x) * k, Y: (y: number) => g.fit.y + (y - v.y) * k };
  };

  // ── Chrome ─────────────────────────────────────────────────────────────────
  let lastAss = '';
  createEffect(() => {
    const id = ed.player.id();
    if (id == null || !ed.ready()) return;
    const g = geom();
    const d = g.box.dpr;
    const { k, X, Y } = map();
    const ev: string[] = [];
    const ex = extra();
    const white = '&HFFFFFF&', black = '&H000000&';
    // Crop frame and selection are drawn by the editing layer (layer/Layer.tsx); these stay as
    // the fallback for when no layer window could be made.
    if (ed.tool() === 'crop' && !ed.layerOk()) {
      const c: Rect = ed.doc().crop ?? { x: 0, y: 0, w: ed.W(), h: ed.H() };
      const x = X(c.x), y = Y(c.y), w = c.w * k, h = c.h * k;
      const f = g.fit;
      // Dim outside the crop.
      ev.push(rect(f.x, f.y, f.w, y - f.y, black, 0.55), rect(f.x, y + h, f.w, f.y + f.h - y - h, black, 0.55),
        rect(f.x, y, x - f.x, h, black, 0.55), rect(x + w, y, f.x + f.w - x - w, h, black, 0.55));
      if (ex.cropDrag) {
        for (const t of [1 / 3, 2 / 3]) ev.push(rect(x + w * t, y, Math.max(1, d), h, white, 0.45), rect(x, y + h * t, w, Math.max(1, d), white, 0.45));
      }
      ev.push(frame(x - 1, y - 1, w + 2, h + 2, 1, black, 0.3), frame(x, y, w, h, Math.max(1, Math.round(d)), white, 0.95));
      // Corner brackets.
      const L = 18 * d, T = 3 * d;
      const corner = (cx: number, cy: number, sx: number, sy: number) =>
        shape(`m ${r0(cx)} ${r0(cy)} l ${r0(cx + sx * L)} ${r0(cy)} ${r0(cx + sx * L)} ${r0(cy + sy * T)} ${r0(cx + sx * T)} ${r0(cy + sy * T)} ${r0(cx + sx * T)} ${r0(cy + sy * L)} ${r0(cx)} ${r0(cy + sy * L)}`, white, 1);
      ev.push(corner(x, y, 1, 1), corner(x + w, y, -1, 1), corner(x, y + h, 1, -1), corner(x + w, y + h, -1, -1));
      const free = ed.doc().aspect === 'free' || ed.doc().aspect === 'original';
      if (free && w > 70 * d && h > 70 * d) {
        const bw = 22 * d, bt = 4 * d;
        ev.push(rect(x + w / 2 - bw / 2, y, bw, bt, white, 1), rect(x + w / 2 - bw / 2, y + h - bt, bw, bt, white, 1),
          rect(x, y + h / 2 - bw / 2, bt, bw, white, 1), rect(x + w - bt, y + h / 2 - bw / 2, bt, bw, white, 1));
      }
      if (ex.cropDrag) {
        const txt = `${Math.round(c.w)} × ${Math.round(c.h)}`;
        const px = 12 * d, pw = (txt.length * 0.6 * px) + 16 * d, ph = px + 8 * d;
        const cx = x + w / 2, by = y + h - 10 * d;
        ev.push(shape(rectPath(cx - pw / 2, by - ph, pw, ph), black, 0.55), label(cx, by - 4 * d, txt, px));
      }
    } else if (ed.tool() === 'annotate' && !ed.layerOk()) {
      const t = ed.pos();
      const sel = ed.selAnn();
      for (const a of ed.doc().anns) {
        if (a.kind !== 'blur' || !(ed.visibleAt(a, t) || sel?.id === a.id)) continue;
        const x = X(Math.min(a.x, a.x + a.w)), y = Y(Math.min(a.y, a.y + a.h));
        ev.push(frame(x, y, Math.abs(a.w) * k, Math.abs(a.h) * k, Math.max(1, d), white, 0.7));
      }
      if (sel) {
        const grip = (cx: number, cy: number) => [shape(circlePath(cx, cy, 6.5 * d), accent(), 1), shape(circlePath(cx, cy, 5 * d), white, 1)];
        if (sel.kind === 'arrow') {
          ev.push(...grip(X(sel.x), Y(sel.y)), ...grip(X(sel.x + sel.w), Y(sel.y + sel.h)));
        } else {
          const b = annBounds({ ...sel, size: 0 });
          const x = X(b.x), y = Y(b.y), w = b.w * k, h = b.h * k;
          ev.push(frame(x, y, w, h, Math.max(1, Math.round(d * 1.5)), accent(), 1));
          ev.push(...grip(x, y), ...grip(x + w, y), ...grip(x, y + h), ...grip(x + w, y + h));
        }
      }
    }
    if (ex.dropping) ev.push(rect(0, 0, g.box.w, g.box.h, accent(), 0.18), frame(12 * d, 12 * d, g.box.w - 24 * d, g.box.h - 24 * d, 2 * d, accent(), 1));
    if (ex.covered) ev.push(rect(0, 0, g.box.w, g.box.h, black, 0.35));
    const ass = ev.filter(Boolean).join('\n');
    if (ass === lastAss) return;
    lastAss = ass;
    ed.player.osd(ass, g.box.w, g.box.h);
  });

  // ── Annotation bitmaps ─────────────────────────────────────────────────────
  const slots = new Map<number, number>(); // ann id → slot
  const keys = new Map<number, string>(); // slot → pixel key last sent
  let queued = 0;
  const send = () => {
    queued = 0;
    const id = ed.player.id();
    if (id == null || !IS_TAURI) return;
    const g = geom();
    const { k, X, Y } = map();
    const always = ed.tool() === 'annotate' ? ed.selAnn()?.id : undefined;
    // Moving one: the layer draws it meanwhile, mpv only needs the result.
    if (ed.layerDrag()) return;
    const items: { slot: number; x: number; y: number; w: number; h: number; start: number; end: number; always: boolean; off: number; keep: boolean }[] = [];
    const chunks: Uint8Array[] = [];
    let off = 0;
    const used = new Set<number>();
    for (const a of ed.doc().anns) {
      if (a.kind === 'blur') continue;
      let slot = slots.get(a.id);
      if (slot == null) {
        slot = 0;
        const taken = new Set(slots.values());
        while (taken.has(slot)) slot++;
        if (slot > 63) continue;
        slots.set(a.id, slot);
      }
      used.add(a.id);
      const b = annBounds(a);
      // Exact position, then clipped to the window.
      const ux = X(b.x), uy = Y(b.y), uw = b.w * k, uh = b.h * k;
      const x0 = Math.max(0, Math.floor(ux)), y0 = Math.max(0, Math.floor(uy));
      const x1 = Math.min(g.box.w, Math.ceil(ux + uw)), y1 = Math.min(g.box.h, Math.ceil(uy + uh));
      const w = x1 - x0, h = y1 - y0;
      if (w <= 0 || h <= 0) continue;
      const clipped = x0 > Math.floor(ux) || y0 > Math.floor(uy) || x1 < Math.ceil(ux + uw) || y1 < Math.ceil(uy + uh);
      // Everything that changes its pixels (any style field), not where it is or when.
      const { id: _i, x: _x, y: _y, start: _s, end: _e, ...look } = a;
      const key = JSON.stringify([look, k, w, h, clipped ? [ux - x0, uy - y0] : 0]);
      const keep = keys.get(slot) === key;
      const item = { slot, x: x0, y: y0, w, h, start: a.start, end: a.end, always: a.id === always, off, keep };
      if (!keep) {
        const c = new OffscreenCanvas(w, h);
        const ctx = c.getContext('2d')!;
        // Picture point p lands at X(p) - x0 on this bitmap.
        ctx.translate(g.fit.x - ed.view().x * k - x0, g.fit.y - ed.view().y * k - y0);
        drawAnn(ctx as unknown as CanvasRenderingContext2D, a, k);
        const px = new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer);
        chunks.push(px);
        off += px.length;
        keys.set(slot, key);
      }
      items.push(item);
    }
    for (const [aid, slot] of [...slots]) if (!used.has(aid)) { slots.delete(aid); keys.delete(slot); }
    const body = new Uint8Array(off);
    let p = 0;
    for (const c of chunks) { body.set(c, p); p += c.length; }
    rawInvoke('vedit_overlays', body, { headers: { 'x-vx': JSON.stringify({ id, items }) } }).catch(() => {});
  };
  createEffect(() => {
    // Track everything the bitmaps depend on.
    ed.doc().anns; ed.view(); geom(); ed.tool(); ed.selAnn(); ed.player.id(); ed.ready(); ed.layerDrag();
    if (!ed.ready()) return;
    if (!queued) queued = requestAnimationFrame(send);
  });
  onCleanup(() => cancelAnimationFrame(queued));
}

/** Replay the video window's mouse input into the page layout underneath it. */
export function useForwarder(ed: Editor, stage: () => HTMLElement | undefined) {
  let captured: Element | null = null;
  let lastCursor = '';
  const POINTER_ID = 41;
  onMount(() => {
    const off = listen('vedit:pointer', (e) => {
      if (e.id !== ed.player.id()) return;
      const s = stage();
      if (!s) return;
      const r = s.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const cx = r.left + e.x / dpr, cy = r.top + e.y / dpr;
      const init = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy, screenX: cx, screenY: cy, shiftKey: e.shift, ctrlKey: e.ctrl, altKey: e.alt, pointerId: POINTER_ID, pointerType: 'mouse', isPrimary: true };
      const hit = () => document.elementFromPoint(cx, cy) ?? s;
      if (e.k === 'down') {
        captured = hit();
        captured.dispatchEvent(new PointerEvent('pointerdown', { ...init, button: e.b, buttons: e.b === 2 ? 2 : 1, detail: e.n }));
        if (e.b === 2) captured.dispatchEvent(new MouseEvent('contextmenu', { ...init, button: 2 }));
      } else if (e.k === 'up') {
        const t = captured ?? hit();
        captured = null;
        t.dispatchEvent(new PointerEvent('pointerup', { ...init, button: e.b, buttons: 0 }));
      } else if (e.k === 'move') {
        const t = captured ?? hit();
        t.dispatchEvent(new PointerEvent('pointermove', { ...init, button: -1, buttons: captured ? 1 : 0 }));
        if (!captured) {
          const c = getComputedStyle(t).cursor || 'default';
          if (c !== lastCursor) { lastCursor = c; ed.player.cursor(c); }
        }
      } else if (e.k === 'wheel') {
        hit().dispatchEvent(new WheelEvent('wheel', { ...init, deltaY: (-e.d / 120) * 100, deltaMode: 0 }));
      } else if (e.k === 'leave' && !captured) {
        lastCursor = '';
      }
    });
    onCleanup(() => { off.then((f) => f()).catch(() => {}); });
  });
}

/** Popups (menus, tooltips, toasts, sheets) that overlap the video get a hole in it. */
export function useOccluders(ed: Editor, stage: () => HTMLElement | undefined) {
  const SEL = '.menu, .tooltip, .toast, .vx-sheet, .vx-occlude';
  let last = '';
  let raf = 0;
  const update = () => {
    raf = 0;
    const s = stage();
    if (!s || ed.player.id() == null) return;
    const r = s.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const holes: [number, number, number, number][] = [];
    document.querySelectorAll<HTMLElement>(SEL).forEach((el) => {
      const b = el.getBoundingClientRect();
      if (b.width < 1 || b.height < 1) return;
      const x0 = Math.max(b.left, r.left), y0 = Math.max(b.top, r.top), x1 = Math.min(b.right, r.right), y1 = Math.min(b.bottom, r.bottom);
      if (x1 <= x0 || y1 <= y0) return;
      holes.push([Math.floor((x0 - r.left) * dpr), Math.floor((y0 - r.top) * dpr), Math.ceil((x1 - x0) * dpr) + 1, Math.ceil((y1 - y0) * dpr) + 1]);
    });
    const key = JSON.stringify(holes);
    if (key === last) return;
    last = key;
    ed.player.clip(holes);
    if (ed.layerOk()) rawInvoke('vedit_ovl_clip', { holes }).catch(() => {});
  };
  const queue = () => { if (!raf) raf = requestAnimationFrame(update); };
  onMount(() => {
    const mo = new MutationObserver(queue);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    // Popups animate in: follow them for a moment after any change.
    let follow = 0;
    const tick = () => { update(); if (performance.now() < follow) requestAnimationFrame(tick); };
    const mo2 = new MutationObserver(() => { const was = follow > performance.now(); follow = performance.now() + 300; if (!was) requestAnimationFrame(tick); });
    mo2.observe(document.body, { childList: true, subtree: true });
    onCleanup(() => { mo.disconnect(); mo2.disconnect(); cancelAnimationFrame(raf); });
  });
  createEffect(() => { if (ed.player.id() != null) { last = ''; queue(); } });
}
