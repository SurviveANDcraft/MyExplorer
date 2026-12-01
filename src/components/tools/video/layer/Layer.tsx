// The editing layer over the video: annotations (painted with the export's own code), selection
// handles, crop frame, snapping guides and the text caret. All direct manipulation happens here
// with real pointer events and pointer capture, applied locally first (so it's immediate) and
// reported to the editor page, which owns the document, keeps the undo history and drives the
// video engine (blur boxes are drawn by mpv underneath, see fx.rs).
import { batch, createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { emitTo, listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import type { Ann, Rect } from '../model';
import { caretAt, drawAnn, indexAt, measureText } from '../render';
import { annAlpha, st } from '../style';
import { constrainCrop, CropHandle, OvlMsg, OvlPos, OvlState } from '../ovlproto';

type Grip = 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se';
const GRIPS: Grip[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
const CURSOR: Record<Grip, string> = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize' };
const SNAP_PX = 6;
const MIN_PX = 4;

let seq = 0;
function send(m: OvlMsg) {
  m.seq = ++seq;
  emitTo('main', 'vxo:msg', m).catch(() => {});
  return m.seq;
}

/** Normalized box of an annotation (arrows: their endpoints' bounds). */
const box = (a: Ann): Rect => ({ x: Math.min(a.x, a.x + a.w), y: Math.min(a.y, a.y + a.h), w: Math.abs(a.w), h: Math.abs(a.h) });
function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1, dy = y2 - y1, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

// Frame timing of the last gestures (read by the test harness).
const perf = { frames: [] as number[], lat: [] as number[], moves: 0 };
(window as unknown as { __vxPerf: typeof perf }).__vxPerf = perf;

export function Layer() {
  const [S, setS] = createSignal<OvlState | null>(null);
  /** The document as edited locally during a gesture (null = mirror the page). */
  const [local, setLocal] = createSignal<Ann[] | null>(null);
  const [cropL, setCropL] = createSignal<Rect | null | undefined>(undefined);
  const [selL, setSelL] = createSignal<number | null | undefined>(undefined);
  const [pos, setPos] = createSignal(0);
  const [paused, setPaused] = createSignal(true);
  const [guides, setGuides] = createSignal<{ x: number[]; y: number[] }>({ x: [], y: [] });
  const [hover, setHover] = createSignal<number | null>(null);
  const [dragging, setDragging] = createSignal<string | null>(null);
  const [dpr, setDpr] = createSignal(window.devicePixelRatio || 1);
  const [vw, setVw] = createSignal({ w: window.innerWidth, h: window.innerHeight });
  /** Messages up to this seq must be reflected before page state replaces local edits. */
  let waitAck = 0;

  const anns = () => local() ?? S()?.anns ?? [];
  const sel = () => (selL() !== undefined ? selL()! : S()?.sel ?? null);
  const crop = () => (cropL() !== undefined ? cropL()! : S()?.crop ?? null);
  const annById = (id: number | null) => (id == null ? undefined : anns().find((a) => a.id === id));
  const selAnn = () => annById(sel());
  // Read by tests and the frame-timing harness.
  (window as unknown as { __vx: unknown }).__vx = { S, anns, sel, crop, local };

  // ── Geometry: picture px ↔ CSS px ────────────────────────────────────────
  const geo = createMemo(() => {
    const s = S();
    if (!s || !s.view.w || !s.fit.w) return null;
    const d = dpr();
    const f = { x: s.fit.x / d, y: s.fit.y / d, w: s.fit.w / d, h: s.fit.h / d };
    const k = f.w / s.view.w;
    return { f, k, v: s.view, X: (x: number) => f.x + (x - s.view.x) * k, Y: (y: number) => f.y + (y - s.view.y) * k };
  });
  const toPic = (e: { clientX: number; clientY: number }) => {
    const g = geo()!;
    return { x: (e.clientX - g.f.x) / g.k + g.v.x, y: (e.clientY - g.f.y) / g.k + g.v.y };
  };

  // ── Page link ──────────────────────────────────────────────────────────────
  onMount(() => {
    const offs = [
      listen<OvlState>('vxo:state', (e) => {
        const s = e.payload;
        batch(() => {
          setS(s);
          if (s.ack >= waitAck && !gesture) { setLocal(null); setCropL(undefined); setSelL(undefined); }
        });
        sched();
      }),
      listen<OvlPos>('vxo:pos', (e) => { if (paused()) { setPos(e.payload.pos); sched(); } }),
      listen<{ id: number; pos: number; paused: boolean; speed: number; fps: number; clip: number }>('vedit:state', (e) => {
        const p = e.payload;
        if (p.id !== S()?.player) return;
        setPaused(p.paused);
        speed = p.speed || 1;
        fps = p.fps > 1 ? p.fps : 30;
        clip = p.clip;
        base = p.pos; baseAt = performance.now();
        if (p.paused) { setPos(p.pos); sched(); }
      }),
    ];
    send({ t: 'ready' });
    offs.push(listen('vxo:hello', () => send({ t: 'ready' })));
    const onResize = () => { setVw({ w: window.innerWidth, h: window.innerHeight }); setDpr(window.devicePixelRatio || 1); sched(); };
    window.addEventListener('resize', onResize);
    // Files dropped on the video go to the editor (it opens dropped videos).
    let offDrop: (() => void) | undefined;
    import('@tauri-apps/api/webview').then(({ getCurrentWebview }) => getCurrentWebview().onDragDropEvent((ev) => {
      const p = ev.payload;
      send({ t: 'drop', type: p.type, paths: 'paths' in p ? p.paths : [] });
    })).then((f) => { offDrop = f; }).catch(() => {});
    onCleanup(() => { offs.forEach((o) => o.then((f) => f()).catch(() => {})); window.removeEventListener('resize', onResize); offDrop?.(); });
  });

  // ── Playhead clock (extrapolated while playing) ────────────────────────────
  // Whole frames only, and never past the clip being played: at a cut the next report (the next
  // clip's first frame) arrives after a seek, and footage beyond the cut must not flash meanwhile.
  let speed = 1, fps = 30, clip = 0, base = 0, baseAt = 0;
  let clock = 0;
  const tick = () => {
    clock = requestAnimationFrame(tick);
    if (paused()) return;
    let t = base + Math.floor(((performance.now() - baseAt) / 1000) * speed * fps + 1e-3) / fps;
    const r = S()?.clips?.[clip];
    // Mid-jump the report already names the next clip but the old frame is still on screen: hold it.
    if (r && (base < r[0] - 1e-3 || base >= r[1])) t = base;
    else if (r) t = Math.max(r[0], Math.min(t, r[1] - 1e-3));
    if (t === pos()) return;
    setPos(t);
    sched();
  };
  clock = requestAnimationFrame(tick);
  onCleanup(() => cancelAnimationFrame(clock));

  // ── Painting ───────────────────────────────────────────────────────────────
  let canvas!: HTMLCanvasElement;
  let raf = 0, lastKey = '';
  const sched = () => { if (!raf) raf = requestAnimationFrame(paint); };
  function paint(now: number) {
    raf = 0;
    if (gesture) perf.frames.push(now);
    const s = S();
    const d = dpr();
    const cw = Math.round(vw().w * d), ch = Math.round(vw().h * d);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; lastKey = ''; }
    const t = pos();
    const shown = !s || s.bare || !s.view.w ? [] : anns().map((a) => [a, annAlpha(a, t)] as const).filter(([a, al]) => al > 0.001 && a.kind !== 'blur');
    // During playback most frames change nothing: skip them.
    const key = s ? `${s.rev}|${local() ? Math.random() : ''}|${sel()}|${cw}x${ch}|${shown.map(([a, al]) => `${a.id}:${al.toFixed(3)}`).join(',')}` : '';
    if (key === lastKey) return;
    lastKey = key;
    const ctx = canvas.getContext('2d')!;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    if (!s || !shown.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(s.fit.x, s.fit.y, s.fit.w, s.fit.h);
    ctx.clip();
    const kd = s.fit.w / s.view.w;
    ctx.translate(s.fit.x - s.view.x * kd, s.fit.y - s.view.y * kd);
    for (const [a, al] of shown) drawAnn(ctx, a, kd, al / Math.max(1e-3, st(a).opacity));
    ctx.restore();
  }
  createEffect(() => { anns(); S(); sel(); vw(); dpr(); sched(); });

  // ── Hit testing ────────────────────────────────────────────────────────────
  const inRange = (a: Ann, t = pos()) => t >= a.start - 1e-4 && t < a.end - 1e-4;
  /** What can be clicked: what's in the picture now, plus the selection while paused (it stays
   *  editable outside its time range, shown as an outline only). */
  const visibleNow = () => anns().filter((a) => inRange(a) || (a.id === sel() && paused()));
  /** The selection's chrome: hidden while playing outside its time range. */
  const selShown = () => { const a = selAnn(); return a && (paused() || inRange(a)) ? a : undefined; };
  function hit(x: number, y: number): Ann | null {
    const g = geo()!;
    const tol = 6 / g.k;
    for (const a of [...visibleNow()].reverse()) {
      if (a.kind === 'arrow') { if (distToSeg(x, y, a.x, a.y, a.x + a.w, a.y + a.h) <= Math.max(tol, a.size)) return a; continue; }
      const b = box(a);
      if (x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol) return a;
    }
    return null;
  }

  // ── Gestures ───────────────────────────────────────────────────────────────
  type Gesture = { move: (e: PointerEvent) => void; up: (e: PointerEvent) => void; cursor: string };
  let gesture: Gesture | null = null;
  let root!: HTMLDivElement;
  const pend = new Map<number, Partial<Ann>>();
  let creating: number | null = null;
  let flushRaf = 0;
  const flush = () => { flushRaf = 0; for (const [id, patch] of pend) send({ t: 'live', id, patch }); pend.clear(); };
  /** Apply locally now; tell the page on the next frame (latest wins). */
  function patch(id: number, p: Partial<Ann>) {
    const cur = local() ?? S()?.anns ?? [];
    setLocal(cur.map((a) => (a.id === id ? { ...a, ...p } : a)));
    // A shape being drawn reaches the page once, finished (see startCreate).
    if (id === creating) return;
    pend.set(id, { ...(pend.get(id) ?? {}), ...p });
    if (!flushRaf) flushRaf = requestAnimationFrame(flush);
  }
  function begin(cursor: string, g: Omit<Gesture, 'cursor'>) {
    gesture = { ...g, cursor };
    perf.frames = []; perf.lat = []; perf.moves = 0;
    setDragging(cursor);
    if (!local()) setLocal(S()?.anns ?? []);
    send({ t: 'begin' });
  }
  function finish() {
    if (flushRaf) { cancelAnimationFrame(flushRaf); flush(); }
    waitAck = send({ t: 'end' });
    gesture = null;
    setDragging(null);
    setGuides({ x: [], y: [] });
  }

  /** Snap the moving edges/centre `xs` (picture px) to the frame's edges and centre. */
  function snap1(xs: number[], lo: number, len: number, on: boolean): { d: number; at: number[] } {
    if (!on) return { d: 0, at: [] };
    const thr = SNAP_PX / geo()!.k;
    const targets = [lo, lo + len / 2, lo + len];
    let best = { d: 0, dist: thr, at: [] as number[] };
    for (const c of xs) for (const t of targets) { const dd = t - c; if (Math.abs(dd) < best.dist) best = { d: dd, dist: Math.abs(dd), at: [t] }; }
    return { d: best.d, at: best.at };
  }

  function startMove(e: PointerEvent, a0: Ann) {
    const p0 = toPic(e);
    const b0 = box(a0);
    const v = geo()!.v;
    begin('move', {
      move(ev) {
        const p = toPic(ev);
        let dx = p.x - p0.x, dy = p.y - p0.y;
        if (ev.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
        const sx = snap1([b0.x + dx, b0.x + dx + b0.w / 2, b0.x + dx + b0.w], v.x, v.w, !ev.altKey);
        const sy = snap1([b0.y + dy, b0.y + dy + b0.h / 2, b0.y + dy + b0.h], v.y, v.h, !ev.altKey);
        dx += sx.d; dy += sy.d;
        // Part of it always stays on the picture, so it can't be lost off the edge.
        const kx = Math.min(b0.w, 24 / geo()!.k), ky = Math.min(b0.h, 24 / geo()!.k);
        dx = Math.max(v.x + kx - b0.x - b0.w, Math.min(v.x + v.w - kx - b0.x, dx));
        dy = Math.max(v.y + ky - b0.y - b0.h, Math.min(v.y + v.h - ky - b0.y, dy));
        setGuides({ x: sx.at, y: sy.at });
        patch(a0.id, { x: a0.x + dx, y: a0.y + dy });
      },
      up: finish,
    });
  }

  function startResize(e: PointerEvent, a0: Ann, h: Grip) {
    const p0 = toPic(e);
    const b0 = box(a0);
    const v = geo()!.v;
    const min = MIN_PX / geo()!.k;
    begin(CURSOR[h], {
      move(ev) {
        const p = toPic(ev);
        const dx = p.x - p0.x, dy = p.y - p0.y;
        let x0 = b0.x, y0 = b0.y, x1 = b0.x + b0.w, y1 = b0.y + b0.h;
        if (h.includes('w')) x0 += dx;
        if (h.includes('e')) x1 += dx;
        if (h.includes('n')) y0 += dy;
        if (h.includes('s')) y1 += dy;
        const gx: number[] = [], gy: number[] = [];
        if (!ev.altKey) {
          if (h.includes('w')) { const s = snap1([x0], v.x, v.w, true); x0 += s.d; gx.push(...s.at); }
          if (h.includes('e')) { const s = snap1([x1], v.x, v.w, true); x1 += s.d; gx.push(...s.at); }
          if (h.includes('n')) { const s = snap1([y0], v.y, v.h, true); y0 += s.d; gy.push(...s.at); }
          if (h.includes('s')) { const s = snap1([y1], v.y, v.h, true); y1 += s.d; gy.push(...s.at); }
        }
        // Never flip: the dragged side stops at the minimum size.
        if (x1 - x0 < min) { if (h.includes('w')) x0 = x1 - min; else x1 = x0 + min; }
        if (y1 - y0 < min) { if (h.includes('n')) y0 = y1 - min; else y1 = y0 + min; }
        const keep = ev.shiftKey || a0.kind === 'text';
        if (keep && b0.w > 0 && b0.h > 0) {
          const r = b0.w / b0.h;
          let w = x1 - x0, hh = y1 - y0;
          if (h === 'e' || h === 'w') hh = w / r;
          else if (h === 'n' || h === 's') w = hh * r;
          else if (w / b0.w > hh / b0.h) hh = w / r; else w = hh * r;
          if (h.includes('w')) x0 = x1 - w; else if (h.includes('e')) x1 = x0 + w; else { x0 = b0.x + (b0.w - w) / 2; x1 = x0 + w; }
          if (h.includes('n')) y0 = y1 - hh; else if (h.includes('s')) y1 = y0 + hh; else { y0 = b0.y + (b0.h - hh) / 2; y1 = y0 + hh; }
          gx.length = 0; gy.length = 0;
        }
        setGuides({ x: gx, y: gy });
        if (a0.kind === 'text') {
          const size = Math.max(6, a0.size * ((y1 - y0) / b0.h));
          const m = measureText(a0.text, size, st(a0).weight);
          patch(a0.id, { size, w: m.w, h: m.h, x: h.includes('w') ? x1 - m.w : h.includes('e') ? x0 : x0 + (x1 - x0 - m.w) / 2, y: h.includes('n') ? y1 - m.h : h.includes('s') ? y0 : y0 + (y1 - y0 - m.h) / 2 });
        } else patch(a0.id, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      },
      up: finish,
    });
  }

  function startEnd(e: PointerEvent, a0: Ann, which: 1 | 2) {
    const p0 = toPic(e);
    begin('move', {
      move(ev) {
        const p = toPic(ev);
        let dx = p.x - p0.x, dy = p.y - p0.y;
        // The other end stays put.
        const fx = which === 1 ? a0.x + a0.w : a0.x, fy = which === 1 ? a0.y + a0.h : a0.y;
        let ex = (which === 1 ? a0.x : a0.x + a0.w) + dx, ey = (which === 1 ? a0.y : a0.y + a0.h) + dy;
        if (ev.shiftKey) {
          const ang = Math.round(Math.atan2(ey - fy, ex - fx) / (Math.PI / 12)) * (Math.PI / 12), l = Math.hypot(ex - fx, ey - fy);
          ex = fx + Math.cos(ang) * l; ey = fy + Math.sin(ang) * l;
        }
        dx = 0; dy = 0;
        patch(a0.id, which === 1 ? { x: ex, y: ey, w: fx - ex, h: fy - ey } : { w: ex - fx, h: ey - fy });
      },
      up: finish,
    });
  }

  function startCreate(e: PointerEvent, kind: Ann['kind']) {
    const s = S()!;
    const tpl = s.tpl[kind];
    if (!tpl) return;
    const p0 = toPic(e);
    const id = Date.now() * 10 + Math.floor(Math.random() * 10);
    if (kind === 'text') {
      const m = measureText('', tpl.size, st(tpl).weight);
      const a: Ann = { ...tpl, id, text: '', x: p0.x - tpl.size * 0.25, y: p0.y - m.h / 2, w: m.w, h: m.h };
      setLocal([...(S()?.anns ?? []), a]);
      setSelL(id);
      waitAck = send({ t: 'create', ann: a, edit: true });
      return;
    }
    const a: Ann = { ...tpl, id, x: p0.x, y: p0.y, w: 0, h: 0 };
    begin('crosshair', {
      move(ev) {
        const p = toPic(ev);
        let w = p.x - p0.x, h = p.y - p0.y;
        if (ev.shiftKey && kind === 'arrow') { const ang = Math.round(Math.atan2(h, w) / (Math.PI / 12)) * (Math.PI / 12), l = Math.hypot(w, h); w = Math.cos(ang) * l; h = Math.sin(ang) * l; }
        if (ev.shiftKey && kind !== 'arrow') { const m = Math.max(Math.abs(w), Math.abs(h)); w = Math.sign(w || 1) * m; h = Math.sign(h || 1) * m; }
        patch(id, kind === 'arrow' ? { w, h } : { x: Math.min(p0.x, p0.x + w), y: Math.min(p0.y, p0.y + h), w: Math.abs(w), h: Math.abs(h) });
      },
      up() {
        const cur = annById(id);
        // A click without a drag still makes something useful.
        if (cur && Math.hypot(cur.w, cur.h) * geo()!.k < 8) {
          const sz = Math.min(s.view.w, s.view.h);
          patch(id, kind === 'arrow' ? { x: p0.x - sz * 0.12, y: p0.y + sz * 0.08, w: sz * 0.12, h: -sz * 0.08 } : { x: p0.x - sz * 0.1, y: p0.y - sz * 0.07, w: sz * 0.2, h: sz * 0.14 });
        }
        // Added to the document only now: it changes the page's layout (the timeline gets a row),
        // which must not happen under the pointer mid-drag.
        creating = null;
        const done = annById(id);
        if (done) send({ t: 'create', ann: done });
        finish();
        send({ t: 'placed' });
      },
    });
    creating = id;
    setLocal([...(local() ?? []), a]);
    setSelL(id);
  }

  // ── Crop ───────────────────────────────────────────────────────────────────
  const cropRect = () => crop() ?? { x: 0, y: 0, w: S()?.W ?? 0, h: S()?.H ?? 0 };
  function startCrop(e: PointerEvent, h: CropHandle) {
    const s = S()!;
    const o = cropRect();
    const p0 = toPic(e);
    const cur = h === 'move' ? 'move' : CURSOR[h as Grip];
    gesture = {
      cursor: cur,
      move(ev) {
        const p = toPic(ev);
        const dx = p.x - p0.x, dy = p.y - p0.y;
        let n: Rect = { ...o };
        if (h === 'move') n = { ...o, x: o.x + dx, y: o.y + dy };
        else {
          if (h.includes('w')) { n.x = o.x + dx; n.w = o.w - dx; }
          if (h.includes('e')) n.w = o.w + dx;
          if (h.includes('n')) { n.y = o.y + dy; n.h = o.h - dy; }
          if (h.includes('s')) n.h = o.h + dy;
        }
        const c = constrainCrop(n, h, o, s.W, s.H, s.ratio);
        const full = c.x <= 0.5 && c.y <= 0.5 && Math.abs(c.w - s.W) < 1 && Math.abs(c.h - s.H) < 1;
        const next = full && s.aspect === 'original' ? null : c;
        setCropL(next);
        if (!flushRaf) flushRaf = requestAnimationFrame(() => { flushRaf = 0; const v = cropL(); send({ t: 'crop', crop: v === undefined ? null : v, aspect: s.aspect === 'original' && v ? 'free' : s.aspect }); });
      },
      up() {
        if (flushRaf) { cancelAnimationFrame(flushRaf); flushRaf = 0; const v = cropL(); send({ t: 'crop', crop: v === undefined ? null : v, aspect: s.aspect === 'original' && v ? 'free' : s.aspect }); }
        waitAck = send({ t: 'end' });
        gesture = null;
        setDragging(null);
      },
    };
    perf.frames = []; perf.lat = []; perf.moves = 0;
    setDragging(cur);
    send({ t: 'begin' });
  }
  let wheelEnd = 0;
  const onWheel = (e: WheelEvent) => {
    const s = S();
    if (!s || s.tool !== 'crop') return;
    e.preventDefault();
    const o = cropRect();
    const f = Math.exp(e.deltaY * 0.0015);
    const ar = o.w / o.h;
    let w = Math.max(24, Math.min(s.W, o.w * f)), h = w / ar;
    if (h > s.H) { h = s.H; w = h * ar; }
    const cx = o.x + o.w / 2, cy = o.y + o.h / 2;
    const n = { x: Math.max(0, Math.min(s.W - w, cx - w / 2)), y: Math.max(0, Math.min(s.H - h, cy - h / 2)), w, h };
    if (!wheelEnd) send({ t: 'begin' });
    setCropL(n);
    send({ t: 'crop', crop: n, aspect: s.aspect === 'original' ? 'free' : s.aspect });
    clearTimeout(wheelEnd);
    wheelEnd = window.setTimeout(() => { wheelEnd = 0; waitAck = send({ t: 'end' }); }, 350);
  };

  // ── Pointer routing ────────────────────────────────────────────────────────
  const onDown = (e: PointerEvent) => {
    const s = S();
    if (!s || !geo() || e.button !== 0) return;
    invoke('vedit_ovl_activate').catch(() => {});
    root.setPointerCapture(e.pointerId);
    const el = e.target as HTMLElement;
    const p = toPic(e);
    if (s.tool === 'crop') {
      const h = (el.closest('[data-crop]') as HTMLElement | null)?.dataset.crop as CropHandle | undefined;
      if (h) startCrop(e, h);
      else { const c = cropRect(); if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) startCrop(e, 'move'); }
      return;
    }
    // Typing into a text: clicks inside place the caret (drag selects), outside finish typing.
    if (s.editing != null) {
      const a = annById(s.editing);
      if (a && p.x >= a.x && p.x <= a.x + a.w && p.y >= a.y && p.y <= a.y + a.h) {
        const i0 = indexAt(a, p.x - a.x, p.y - a.y);
        send({ t: 'caret', start: i0, end: i0 });
        gesture = {
          cursor: 'text',
          move(ev) { const q = toPic(ev); const i = indexAt(a, q.x - a.x, q.y - a.y); send({ t: 'caret', start: Math.min(i0, i), end: Math.max(i0, i) }); },
          up() { gesture = null; },
        };
        return;
      }
      send({ t: 'edit', id: -1 });
    }
    if (s.placing && s.tool === 'annotate') { startCreate(e, s.placing); return; }
    const grip = (el.closest('[data-grip]') as HTMLElement | null)?.dataset.grip;
    const cur = selAnn();
    if (grip && cur) {
      if (grip === 'p1' || grip === 'p2') startEnd(e, cur, grip === 'p1' ? 1 : 2);
      else startResize(e, cur, grip as Grip);
      return;
    }
    const a = hit(p.x, p.y);
    if (!a) {
      if (sel() != null) { setSelL(null); waitAck = send({ t: 'select', id: null }); }
      return;
    }
    if (sel() !== a.id) { setSelL(a.id); waitAck = send({ t: 'select', id: a.id }); }
    if (e.detail >= 2 && a.kind === 'text') { waitAck = send({ t: 'edit', id: a.id, index: indexAt(a, p.x - a.x, p.y - a.y) }); return; }
    startMove(e, a);
  };
  const onMove = (e: PointerEvent) => {
    if (gesture) {
      perf.moves++;
      perf.lat.push(performance.now() - e.timeStamp);
      // Coalesced events carry the in-between positions; the last is enough to draw.
      gesture.move(e);
      return;
    }
    const s = S();
    if (!s || !geo() || s.tool === 'crop' || s.placing) { setHover(null); return; }
    const p = toPic(e);
    const a = hit(p.x, p.y);
    setHover(a && a.id !== sel() ? a.id : null);
    root.style.cursor = a ? (s.editing === a.id ? 'text' : 'move') : '';
  };
  const onUp = (e: PointerEvent) => {
    if (root.hasPointerCapture(e.pointerId)) root.releasePointerCapture(e.pointerId);
    const g = gesture;
    if (g) g.up(e);
  };

  // ── View helpers ───────────────────────────────────────────────────────────
  const R = (r: Rect) => { const g = geo()!; return { left: `${g.X(r.x)}px`, top: `${g.Y(r.y)}px`, width: `${r.w * g.k}px`, height: `${r.h * g.k}px` }; };
  const accent = () => S()?.accent || '#2f6fea';
  const blurMarks = () => (S()?.tool === 'annotate' ? visibleNow().filter((a) => a.kind === 'blur' && a.id !== sel()) : []);
  const editingAnn = () => { const s = S(); return s?.editing != null ? annById(s.editing) : undefined; };

  return (
    <div class="L" ref={root} classList={{ placing: !!S()?.placing, dragging: !!dragging() }}
      style={{ '--accent': accent(), cursor: dragging() ?? (S()?.placing ? 'crosshair' : undefined) }}
      onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onWheel={onWheel}
      onPointerLeave={() => setHover(null)}>
      <canvas class="L-canvas" ref={canvas} style={{ width: `${vw().w}px`, height: `${vw().h}px` }} />
      <Show when={geo()}>
        {(g) => (
          <>
            <For each={blurMarks()}>{(a) => <div class="L-blur" classList={{ ellipse: st(a).shape === 'ellipse' }} style={R(box(a))} />}</For>
            <Show when={hover() != null && annById(hover())}>{(a) => <div class="L-hover" style={R(box(a()))} />}</Show>
            <Show when={S()?.tool !== 'crop' && selShown()} keyed={false}>
              {(a) => {
                const off = () => !inRange(a());
                return (
                  <>
                    <Show when={a().kind === 'arrow'} fallback={
                      <div class="L-sel" classList={{ editing: S()?.editing === a().id, off: off(), small: Math.min(Math.abs(a().w), Math.abs(a().h)) * g().k < 30 }} style={R(box(a()))}>
                        <Show when={S()?.editing !== a().id}>
                          <For each={GRIPS}>{(h) => <div class={`L-grip L-g-${h}`} data-grip={h} style={{ cursor: CURSOR[h] }} />}</For>
                        </Show>
                      </div>
                    }>
                      <Show when={off()}>
                        <svg class="L-offline" width="100%" height="100%"><line x1={g().X(a().x)} y1={g().Y(a().y)} x2={g().X(a().x + a().w)} y2={g().Y(a().y + a().h)} /></svg>
                      </Show>
                      <div class="L-grip L-pt" data-grip="p1" style={{ left: `${g().X(a().x)}px`, top: `${g().Y(a().y)}px` }} />
                      <div class="L-grip L-pt" data-grip="p2" style={{ left: `${g().X(a().x + a().w)}px`, top: `${g().Y(a().y + a().h)}px` }} />
                    </Show>
                    {/* Outside its time range: still editable, but not in the picture at this frame. */}
                    <Show when={off()}>
                      <div class="L-offtag" style={{ left: `${g().X(box(a()).x)}px`, top: `${g().Y(box(a()).y)}px` }}>Not visible at this time</div>
                    </Show>
                  </>
                );
              }}
            </Show>
            <Show when={editingAnn()}>
              {(a) => {
                const caret = () => S()?.caret ?? [0, 0];
                const c = () => caretAt(a(), caret()[1]);
                const selRects = () => {
                  const [s0, s1] = caret();
                  if (s0 === s1) return [];
                  const out: Rect[] = [];
                  let i = s0;
                  while (i < s1) {
                    const p = caretAt(a(), i);
                    // Extend to the end of this line or the selection.
                    let j = i;
                    while (j < s1 && a().text[j] !== '\n') j++;
                    const q = caretAt(a(), j);
                    out.push({ x: a().x + p.x, y: a().y + p.y, w: Math.max(2 / g().k, q.x - p.x), h: p.h });
                    i = j + 1;
                  }
                  return out;
                };
                return (
                  <>
                    <For each={selRects()}>{(r) => <div class="L-tsel" style={R(r)} />}</For>
                    <Show when={caret()[0] === caret()[1]}>
                      <div class="L-caret" style={{ left: `${g().X(a().x + c().x)}px`, top: `${g().Y(a().y + c().y)}px`, height: `${c().h * g().k}px`, background: a().color }} />
                    </Show>
                  </>
                );
              }}
            </Show>
            <For each={guides().x}>{(x) => <div class="L-guide v" style={{ left: `${g().X(x)}px`, top: `${g().f.y}px`, height: `${g().f.h}px` }} />}</For>
            <For each={guides().y}>{(y) => <div class="L-guide h" style={{ top: `${g().Y(y)}px`, left: `${g().f.x}px`, width: `${g().f.w}px` }} />}</For>
            <Show when={S()?.tool === 'crop'}>
              <CropUI g={g()} rect={cropRect()} free={!S()?.ratio} dragging={!!dragging()} />
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

function CropUI(p: { g: { f: Rect; k: number; X: (x: number) => number; Y: (y: number) => number }; rect: Rect; free: boolean; dragging: boolean }) {
  const r = () => ({ x: p.g.X(p.rect.x), y: p.g.Y(p.rect.y), w: p.rect.w * p.g.k, h: p.rect.h * p.g.k });
  const f = () => p.g.f;
  return (
    <>
      <svg class="L-dim" width="100%" height="100%">
        <path fill-rule="evenodd" d={`M${f().x} ${f().y}h${f().w}v${f().h}h${-f().w}Z M${r().x} ${r().y}h${r().w}v${r().h}h${-r().w}Z`} />
      </svg>
      <div class="L-crop" data-crop="move" style={{ left: `${r().x}px`, top: `${r().y}px`, width: `${r().w}px`, height: `${r().h}px` }} classList={{ dragging: p.dragging }}>
        <div class="L-thirds"><i /><i /><i /><i /></div>
        <For each={['nw', 'ne', 'sw', 'se'] as const}>{(h) => <div class={`L-cc L-cc-${h}`} data-crop={h} style={{ cursor: CURSOR[h] }} />}</For>
        <Show when={p.free}>
          <For each={['n', 's', 'e', 'w'] as const}>{(h) => <div class={`L-ce L-ce-${h}`} data-crop={h} style={{ cursor: CURSOR[h] }} />}</For>
        </Show>
        <Show when={p.dragging}><div class="L-size">{Math.round(p.rect.w)} × {Math.round(p.rect.h)}</div></Show>
      </div>
    </>
  );
}
