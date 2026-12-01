// The timeline shows the edited video: its clips back to back from 0, no holes. The ruler shows
// timeline time; the playhead is dragged on the ruler only. On the track, a click selects a clip
// and moves the playhead there; dragging a clip moves it (the others make room); its edges trim.
// Annotation bars sit under the clips they were placed on. Drags snap to the playhead, clip edges
// and annotation edges (hold Alt to place freely).
import { batch, createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { fileSrc, invoke, listen } from '../../../ipc/invoke';
import type { Editor } from './editor';
import { Ann, fmtTime, snapFrame } from './model';
import { annPieces, Clip, moved, Piece, toSource } from './clips';
import { VxIcon, VxIconName } from './icons';
import { channelMatrix, drawWave, pyramid, WaveItem } from './wave';

const THUMB_H = 50;
const LANE_H = 24;
/** Snapping reach, and how far a snapped drag has to pull to come loose. */
const SNAP_PX = 8;
const UNSNAP_PX = 13;
/** Auto-scroll zone at the track's ends while dragging. */
const EDGE_PX = 40;
const ANN_ICON: Record<Ann['kind'], VxIconName> = { text: 'text', arrow: 'arrow', rect: 'rect', blur: 'blur' };
const ANN_LABEL: Record<Ann['kind'], string> = { text: 'Text', arrow: 'Arrow', rect: 'Box', blur: 'Blur' };
let reqSeq = 0;

type Drag =
  | { k: 'move'; id: number; from: number; to: number; ghost: number }
  | { k: 'trim'; i: number; lead: number }
  | null;
interface Shown { o: number; len: number }
interface Tile { x: number; slot: number; t: number }
interface DragH { move: (ev: PointerEvent) => void; up: (ev: PointerEvent) => void; scroll?: boolean }

export function Timeline(p: { ed: Editor; api: (a: TimelineApi) => void }) {
  const ed = p.ed;
  let root!: HTMLDivElement, track!: HTMLDivElement;
  const [width, setWidth] = createSignal(0);
  /** Pixels per timeline second, and the timeline time at the left edge. */
  const [pps, setPps] = createSignal(1);
  const [start, setStart] = createSignal(0);
  const [fitted, setFitted] = createSignal(true);
  const [hover, setHover] = createSignal<number | null>(null);
  /** Playhead while scrubbing or trimming (timeline time), ahead of the player's report. */
  const [scrubO, setScrubO] = createSignal<number | null>(null);
  const [snapAt, setSnapAt] = createSignal<number | null>(null);
  const [drag, setDrag] = createSignal<Drag>(null);
  /** Clips glide to their new places (after an edit, or making room during a drag). */
  const [anim, setAnim] = createSignal(false);

  onMount(() => {
    const ro = new ResizeObserver(() => setWidth(track.clientWidth));
    ro.observe(track);
    setWidth(track.clientWidth);
    onCleanup(() => ro.disconnect());
  });

  // ── Scale ──────────────────────────────────────────────────────────────────
  const total = () => Math.max(ed.total(), ed.frame());
  const fitPps = () => Math.max(1e-6, width() / total());
  const maxPps = () => ed.fps() * 14;
  const span = () => width() / pps();
  const clampStart = (s: number) => Math.max(0, Math.min(Math.max(0, total() - span()), s));
  const tx = (t: number) => (t - start()) * pps();
  const tAt = (clientX: number) => start() + (clientX - track.getBoundingClientRect().left) / pps();
  const clampT = (t: number) => Math.max(0, Math.min(total(), t));

  const fit = () => batch(() => { setPps(fitPps()); setStart(0); setFitted(true); });
  function zoomTo(np: number, anchorT: number, anchorX = tx(anchorT)) {
    const lo = Math.min(fitPps(), pps());
    np = Math.max(lo, Math.min(maxPps(), np));
    batch(() => {
      setPps(np);
      setStart(clampStart(anchorT - anchorX / np));
      setFitted(Math.abs(np / fitPps() - 1) < 1e-3);
    });
  }
  p.api({
    zoomIn: () => zoomTo(pps() * 1.6, ed.opos()),
    zoomOut: () => zoomTo(pps() / 1.6, ed.opos()),
    fit,
    zoom: () => pps() / fitPps(),
    maxZoom: () => maxPps() / fitPps(),
  });
  createEffect(on(width, () => { if (untrack(fitted)) fit(); else setStart(clampStart(untrack(start))); }));
  // A fresh document (just opened, or every edit undone) fits the width. Edits keep the scale, so
  // a removed clip visibly closes up instead of everything rescaling.
  createEffect(on(() => ed.total(), () => untrack(() => {
    if (!ed.hist.canUndo() || pps() * total() < width() * 0.02) fit();
    else setStart(clampStart(start()));
  })));
  const zoomedOut = () => Math.abs(pps() / fitPps() - 1) > 0.01 || start() > 1e-6;

  // Keep the playhead in view while playing (page like a book, not a jittery follow).
  createEffect(() => {
    const t = ed.opos();
    if (!ed.playing() || drag()) return;
    untrack(() => { if (t > start() + span() * 0.98 || t < start()) setStart(clampStart(t - span() * 0.08)); });
  });
  /** Bring t into view (keyboard stepping, I/O, edits). */
  const reveal = (t: number) => {
    if (t < start() + span() * 0.02 || t > start() + span() * 0.98) setStart(clampStart(t - span() / 2));
  };
  createEffect(on(() => ed.opos(), (t) => { if (!ed.playing() && scrubO() == null && !drag()) untrack(() => reveal(t)); }));

  /** Ctrl+wheel (and touchpad pinch) zooms around the pointer; the wheel scrolls sideways. */
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? width() : 1;
    if (e.ctrlKey || e.metaKey) { zoomTo(pps() * Math.exp(-e.deltaY * unit * 0.0025), clampT(tAt(e.clientX))); return; }
    const d = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
    setStart(clampStart(start() + d / pps()));
    if (active) active.move(lastEv!);
  };

  // ── Clips as drawn ─────────────────────────────────────────────────────────
  const byId = createMemo(() => new Map(ed.clips().map((c) => [c.id, c])));
  const ids = createMemo(() => ed.clips().map((c) => c.id), undefined, { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) });
  /** Where each clip is drawn: the document's layout, or a drag's preview of it. */
  const shown = createMemo(() => {
    const cl = ed.clips(), d = drag();
    const m = new Map<number, Shown>();
    if (d?.k === 'move') {
      let o = 0;
      for (const c of moved(cl, d.from, d.to)) { m.set(c.id, { o: c.id === d.id ? d.ghost : o, len: c.len }); o += c.len; }
    } else if (d?.k === 'trim' && d.lead > 0) {
      for (const c of cl) m.set(c.id, { o: c.i >= d.i ? c.o + d.lead : c.o, len: c.len });
    } else for (const c of cl) m.set(c.id, { o: c.o, len: c.len });
    return m;
  });
  let animTimer = 0;
  const glide = () => { setAnim(true); clearTimeout(animTimer); animTimer = window.setTimeout(() => { if (drag()?.k !== 'move') setAnim(false); }, 260); };
  onCleanup(() => clearTimeout(animTimer));
  // Edits from the keyboard or undo glide too.
  createEffect(on(() => ed.doc().segs, () => { if (!untrack(drag) && !untrack(ed.scrubbing)) glide(); }, { defer: true }));

  // ── Thumbnails ─────────────────────────────────────────────────────────────
  // The filmstrip is cut from one strip of the source: tile j shows source time (j + ½)·tw, so a
  // clip's pictures stay with its footage when it moves or is trimmed.
  const tileW = () => {
    const v = ed.view();
    return Math.max(28, Math.round(THUMB_H * (v.w && v.h ? v.w / v.h : 16 / 9)));
  };
  /** Thumbnail slots over the whole source: about one per tile, a power of two so zoom levels share them. */
  const slotN = createMemo(() => {
    const raw = (ed.dur() * pps()) / tileW();
    return Math.max(1, Math.min(256, Math.pow(2, Math.round(Math.log2(Math.max(1, raw))))));
  });
  function tilesOf(c: Clip, s: Shown): Tile[] {
    const P = pps(), tw = tileW() / P;
    const v0 = Math.max(s.o, start() - tw), v1 = Math.min(s.o + s.len, start() + span() + tw);
    if (v1 <= v0 || !(tw > 0)) return [];
    const s0 = c.a + (v0 - s.o), s1 = c.a + (v1 - s.o);
    const n = slotN(), sd = ed.dur() / n;
    const out: Tile[] = [];
    for (let j = Math.floor(s0 / tw), j1 = Math.floor(s1 / tw); j <= j1 && out.length < 160; j++) {
      const t = (j + 0.5) * tw;
      out.push({ x: Math.round(j * tileW() - c.a * P), slot: Math.max(0, Math.min(n - 1, Math.floor(t / sd))), t });
    }
    return out;
  }
  /** Loaded thumbnails per slot count. */
  const maps = new Map<number, Map<number, string>>();
  const reqN = new Map<number, number>();
  const [thumbVer, setThumbVer] = createSignal(0);
  let verRaf = 0;
  const unlisten = listen('vedit:thumb', (t) => {
    const n = reqN.get(t.req);
    const src = fileSrc(t.path);
    if (n == null || !src) return;
    let m = maps.get(n);
    if (!m) { m = new Map(); maps.set(n, m); }
    m.set(t.i, src);
    if (!verRaf) verRaf = requestAnimationFrame(() => { verRaf = 0; setThumbVer((v) => v + 1); });
  });
  let curReq = 0, tTimer = 0;
  onCleanup(() => {
    unlisten.then((f) => f()).catch(() => {});
    cancelAnimationFrame(verRaf);
    clearTimeout(tTimer);
    if (curReq) invoke('vedit_thumbs_cancel', { req: curReq }).catch(() => {});
  });
  const thumbSrc = (slot: number, t: number) => {
    thumbVer();
    const n = slotN();
    const hit = maps.get(n)?.get(slot);
    if (hit) return hit;
    // Until this zoom level's picture arrives, show the closest one already loaded.
    let best: string | undefined, bestD = Infinity;
    for (const [m, list] of maps) {
      if (m === n) continue;
      const src = list.get(Math.min(m - 1, Math.floor(t / (ed.dur() / m))));
      const d = Math.abs(Math.log2(m / n));
      if (src && d < bestD) { best = src; bestD = d; }
    }
    return best;
  };
  createEffect(() => {
    if (!ed.ready() || width() < 10) return;
    const n = slotN(), sh = shown(), have = maps.get(n);
    thumbVer();
    const need = new Set<number>();
    for (const c of ed.clips()) { const s = sh.get(c.id); if (s) for (const t of tilesOf(c, s)) if (!have?.has(t.slot)) need.add(t.slot); }
    clearTimeout(tTimer);
    if (!need.size) return;
    const want = [...need].sort((a, b) => a - b);
    tTimer = window.setTimeout(() => {
      const req = ++reqSeq;
      curReq = req;
      reqN.set(req, n);
      // Keep the cache to a few zoom levels.
      while (maps.size > 4) { const k = maps.keys().next().value!; if (k === n) break; maps.delete(k); }
      const h = Math.round((THUMB_H * (window.devicePixelRatio || 1)) / 8) * 8;
      invoke('vedit_thumbs', { req, path: ed.path, count: n, height: h, dur: ed.dur(), first: want[0], last: want[want.length - 1], only: want }).catch(() => {});
    }, 70);
  });

  // ── Ruler ──────────────────────────────────────────────────────────────────
  const ticks = createMemo(() => {
    const steps = [1 / ed.fps(), 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const step = steps.find((s) => s * pps() >= 84) ?? 3600;
    const out: { t: number; label: string }[] = [];
    const t0 = Math.floor(start() / step) * step;
    for (let t = t0; t <= start() + span() + step; t += step) {
      if (t < -1e-9 || t > total() + 1e-6) continue;
      out.push({ t, label: fmtTime(t, step < 1, total() >= 3600) });
    }
    return out;
  });

  // ── Annotation bars ────────────────────────────────────────────────────────
  /** One bar per piece of footage an annotation is on; rows are shared where they don't overlap. */
  const annRows = createMemo(() => {
    const cl = ed.clips();
    const items: { a: Ann; p: Piece }[] = [];
    const spans: { id: number; o0: number; o1: number }[] = [];
    for (const a of ed.doc().anns) {
      const ps = annPieces(a, cl);
      if (!ps.length) continue;
      for (const p of ps) items.push({ a, p });
      spans.push({ id: a.id, o0: ps[0].o0, o1: Math.max(...ps.map((x) => x.o1)) });
    }
    spans.sort((x, y) => x.o0 - y.o0 || x.id - y.id);
    const ends: number[] = [];
    const lane = new Map<number, number>();
    for (const s of spans) {
      let i = ends.findIndex((e) => e <= s.o0 + 1e-6);
      if (i < 0) { i = ends.length; ends.push(0); }
      ends[i] = s.o1;
      lane.set(s.id, i);
    }
    return { items, lane, count: Math.max(1, ends.length) };
  });
  /** A piece as drawn: it moves with its clip during a drag. */
  const pieceAt = (p: Piece) => {
    const s = shown().get(p.clip.id);
    const d = s ? s.o - p.clip.o : 0;
    return { o0: p.o0 + d, o1: p.o1 + d };
  };
  const annEdges = (skipId?: number) => {
    const out: number[] = [];
    for (const { a, p } of annRows().items) if (a.id !== skipId) out.push(p.o0, p.o1);
    return out;
  };

  // ── Dragging ───────────────────────────────────────────────────────────────
  // Every drag captures the pointer on the timeline itself (which never re-renders), so a drag
  // keeps going wherever the pointer goes, and scrolls the timeline near its ends.
  let active: DragH | null = null, lastEv: PointerEvent | null = null, auto = 0;
  function startDrag(e: PointerEvent, h: DragH) {
    const pid = e.pointerId;
    try { root.setPointerCapture(pid); } catch { /* not capturable (synthetic) */ }
    active = h; lastEv = e; stick = null;
    const mv = (ev: PointerEvent) => { if (ev.pointerId !== pid) return; lastEv = ev; h.move(ev); };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== pid || active !== h) return;
      done();
      h.up(ev.type === 'lostpointercapture' ? lastEv ?? ev : ev);
    };
    const done = () => {
      root.removeEventListener('pointermove', mv);
      root.removeEventListener('pointerup', end);
      root.removeEventListener('pointercancel', end);
      root.removeEventListener('lostpointercapture', end);
      cancelAnimationFrame(auto); auto = 0;
      active = null; stick = null;
      setSnapAt(null);
      try { if (root.hasPointerCapture(pid)) root.releasePointerCapture(pid); } catch { /* gone */ }
    };
    root.addEventListener('pointermove', mv);
    root.addEventListener('pointerup', end);
    root.addEventListener('pointercancel', end);
    root.addEventListener('lostpointercapture', end);
    if (h.scroll) auto = requestAnimationFrame(autoScroll);
  }
  onCleanup(() => cancelAnimationFrame(auto));
  function autoScroll() {
    auto = requestAnimationFrame(autoScroll);
    const ev = lastEv;
    if (!ev || !active) return;
    const b = track.getBoundingClientRect();
    let v = 0;
    if (ev.clientX < b.left + EDGE_PX) v = -Math.min(1, (b.left + EDGE_PX - ev.clientX) / EDGE_PX);
    else if (ev.clientX > b.right - EDGE_PX) v = Math.min(1, (ev.clientX - (b.right - EDGE_PX)) / EDGE_PX);
    if (!v) return;
    const ns = clampStart(start() + (v * Math.abs(v) * 24) / pps());
    if (Math.abs(ns - start()) > 1e-9) { setStart(ns); active.move(ev); }
  }

  /** The snap target a drag is held by (it has to pull further to come loose). */
  let stick: number | null = null;
  /** Snap an object whose edges sit at x + offs[k] to the nearest target; returns the new x. */
  function snap(x: number, offs: number[], targets: number[], free: boolean): number {
    if (free) { stick = null; setSnapAt(null); return x; }
    const P = pps();
    let best: { d: number; at: number } | null = null;
    for (const t of targets) {
      const lim = (stick != null && Math.abs(stick - t) < 1e-6 ? UNSNAP_PX : SNAP_PX) / P;
      for (const e of offs) {
        const d = t - (x + e);
        if (Math.abs(d) <= lim && (!best || Math.abs(d) < Math.abs(best.d))) best = { d, at: t };
      }
    }
    if (!best) { stick = null; setSnapAt(null); return x; }
    stick = best.at;
    setSnapAt(best.at);
    return x + best.d;
  }
  const clipEdges = (skip?: (c: Clip) => boolean) => {
    const out = [0, ed.total()];
    for (const c of ed.clips()) if (!skip?.(c)) out.push(c.o, c.o + c.len);
    return out;
  };
  const fr = (t: number) => snapFrame(t, ed.fps());

  // ── Showing a frame while dragging ─────────────────────────────────────────
  let lastGo = 0, restTimer = 0;
  /** Show clip `i`'s source frame `s` (drawn at timeline time o): throttled exact seeks, and the
   *  exact frame once the pointer rests. */
  function preview(o: number, i: number, s: number) {
    setScrubO(o);
    ed.player.expect(o, s, i);
    const now = performance.now();
    clearTimeout(restTimer);
    if (now - lastGo > 34) { lastGo = now; ed.player.goto(i, s, o, true); }
    restTimer = window.setTimeout(() => ed.player.goto(i, s, o, true), 80);
  }
  const previewAt = (o: number) => { const at = toSource(ed.clips(), Math.min(o, ed.total() - ed.frame() * 0.5)); if (at) preview(o, at.c.i, at.s); };
  const endPreview = () => { clearTimeout(restTimer); window.setTimeout(() => setScrubO(null), 60); };
  onCleanup(() => clearTimeout(restTimer));
  const pause = () => { if (ed.playing()) ed.player.ctl('pause'); };

  // ── Ruler: the only place the playhead is dragged ──────────────────────────
  function scrub(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    pause();
    const targets = [...clipEdges(), ...annEdges()];
    const at = (ev: PointerEvent) => {
      const t = snap(clampT(tAt(ev.clientX)), [0], targets, ev.altKey);
      return Math.min(fr(t), fr(ed.total()) - ed.frame());
    };
    previewAt(at(e));
    startDrag(e, {
      scroll: true,
      move: (ev) => previewAt(at(ev)),
      up: (ev) => { const t = at(ev); endPreview(); ed.seek(t); },
    });
  }

  // ── Track: click seeks (and selects), drag moves a clip ────────────────────
  const selIdx = () => { const s = ed.sel(); return s?.kind === 'seg' ? s.i : -1; };
  function clickSeek(ev: PointerEvent, select: number | null) {
    const t = clampT(tAt(ev.clientX));
    ed.seek(Math.min(fr(t), fr(ed.total()) - ed.frame()));
    if (ed.tool() === 'trim') ed.setSel(select == null ? null : { kind: 'seg', i: select });
  }
  function trackDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    // Empty track: a click seeks; a drag does nothing (the playhead is dragged on the ruler).
    startDrag(e, { move: () => {}, up: (ev) => { if (Math.abs(ev.clientX - e.clientX) < 4) clickSeek(ev, null); } });
  }
  function clipDown(e: PointerEvent, id: number) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX, t0 = tAt(e.clientX);
    let moving = false;
    startDrag(e, {
      scroll: true,
      move(ev) {
        const c = byId().get(id);
        if (!c) return;
        if (!moving) {
          if (Math.abs(ev.clientX - x0) < 4 || ed.clips().length < 2) return;
          moving = true;
          pause();
          if (ed.tool() !== 'trim') ed.setTool('trim');
          ed.setSel({ kind: 'seg', i: c.i });
          setAnim(true);
          clearTimeout(animTimer);
        }
        const others = ed.clips().filter((x) => x.id !== id);
        const rest = others.reduce((s, x) => s + x.len, 0);
        const raw = c.o + tAt(ev.clientX) - t0;
        const g0 = Math.max(0, Math.min(rest, raw));
        // The drop slot follows the pointer: past a neighbour's middle, the clip goes after it.
        const grab = Math.max(0, Math.min(c.len, t0 - c.o));
        const slotOf = (pt: number) => {
          let to = 0, acc = 0;
          for (const x of others) { if (pt > acc + x.len / 2) { to++; acc += x.len; } else break; }
          return { to, at: acc };
        };
        // Snap to: the slot it would drop into, the playhead, and the other clips' edges as they
        // stand while making room.
        const slot = slotOf(raw + grab);
        const targets = [0, rest + c.len, slot.at, ed.opos()];
        let acc = 0;
        others.forEach((x, k) => { if (k === slot.to) acc += c.len; targets.push(acc, acc + x.len); acc += x.len; });
        const g = Math.max(0, Math.min(rest, snap(g0, [0, c.len], targets, ev.altKey)));
        setDrag({ k: 'move', id, from: c.i, to: slotOf(raw + grab + (g - g0)).to, ghost: g });
      },
      up(ev) {
        const c = byId().get(id);
        if (!moving) { clickSeek(ev, c ? c.i : null); return; }
        const d = drag();
        batch(() => {
          setDrag(null);
          if (d?.k === 'move' && d.to !== d.from) ed.moveClip(d.from, d.to);
        });
        glide();
      },
    });
  }

  /** Drag a clip's start or end: reveals or hides footage, the clips after it follow. */
  function trimDown(e: PointerEvent, id: number, edge: 'a' | 'b') {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const c0 = byId().get(id);
    if (!c0) return;
    pause();
    if (ed.tool() !== 'trim') ed.setTool('trim');
    ed.setSel({ kind: 'seg', i: c0.i });
    const f = ed.frame(), i = c0.i, o = c0.o, a0 = c0.a, b0 = c0.b;
    const cl = ed.clips(), prev = cl[i - 1], next = cl[i + 1];
    // Limits: the source's own ends, and the neighbour's footage where it continues this clip's
    // (so trimming back reveals the removed part without repeating the neighbour's frames).
    const lo = edge === 'a' ? (prev && prev.b <= a0 + 1e-6 ? prev.b : 0) : a0 + f;
    const hi = edge === 'a' ? b0 - f : (next && next.a >= b0 - 1e-6 ? next.a : ed.dur());
    const t0 = tAt(e.clientX);
    const targets = [...clipEdges((x) => x.i >= i), ed.opos(), ...annEdges()];
    ed.hist.begin();
    ed.setScrubbing(true);
    setDrag({ k: 'trim', i, lead: 0 });
    let v = edge === 'a' ? a0 : b0;
    startDrag(e, {
      scroll: true,
      move(ev) {
        const d = tAt(ev.clientX) - t0;
        if (edge === 'a') {
          // The edge follows the pointer while it hides footage; revealing grows the clip in place.
          let x = o + Math.max(0, d);
          if (d > 0) x = snap(x, [0], targets, ev.altKey); else setSnapAt(null);
          v = Math.max(lo, Math.min(hi, fr(d > 0 ? a0 + (x - o) : a0 + d)));
          setDrag({ k: 'trim', i, lead: Math.max(0, v - a0) });
          ed.live({ segs: ed.doc().segs.map((s, k) => (k === i ? { ...s, a: v } : s)) });
          preview(o + Math.max(0, v - a0), i, v);
        } else {
          const x = snap(o + (b0 - a0) + d, [0], targets, ev.altKey);
          v = Math.max(lo, Math.min(hi, fr(a0 + (x - o))));
          ed.live({ segs: ed.doc().segs.map((s, k) => (k === i ? { ...s, b: v } : s)) });
          preview(o + (v - a0) - f, i, Math.max(a0, v - f));
        }
      },
      up() {
        ed.hist.end();
        batch(() => { setDrag(null); ed.setScrubbing(false); });
        glide();
        endPreview();
        const c = ed.clips()[i];
        if (c) ed.seek(edge === 'a' ? c.o : c.o + c.len - f);
      },
    });
  }

  /** Move an annotation in time, or change when it starts or ends. It stays on its footage. */
  function annDown(e: PointerEvent, a: Ann, piece: Piece, mode: 'move' | 'start' | 'end') {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    pause();
    if (ed.tool() !== 'annotate') ed.setTool('annotate');
    ed.setSel({ kind: 'ann', id: a.id });
    const t0 = tAt(e.clientX), f = ed.frame(), len = a.end - a.start;
    const min = Math.max(f, 0.1);
    // Source offset of the grabbed piece's start from the annotation's start (> 0 when the
    // annotation begins in footage that isn't on the timeline).
    const pieceSrc = piece.clip.a + (piece.o0 - piece.clip.o);
    const lead = pieceSrc - a.start;
    const targets = [...clipEdges(), ...annEdges(a.id), ed.opos()];
    let moved_ = false;
    ed.hist.begin();
    startDrag(e, {
      scroll: true,
      move(ev) {
        moved_ = true;
        const d = tAt(ev.clientX) - t0;
        if (mode === 'move') {
          const w = piece.o1 - piece.o0;
          const x = Math.max(0, Math.min(ed.total() - f, snap(piece.o0 + d, [0, w], targets, ev.altKey)));
          const at = toSource(ed.clips(), x);
          if (!at) return;
          const s = fr(Math.max(0, Math.min(ed.dur() - len, at.s - lead)));
          ed.patchAnn(a.id, { start: s, end: s + len }, true);
        } else if (mode === 'start') {
          const x = snap(piece.o0 + d, [0], targets, ev.altKey);
          const s = fr(Math.max(0, Math.min(a.end - min, piece.clip.a + (x - piece.clip.o))));
          ed.patchAnn(a.id, { start: s }, true);
          const o = piece.clip.o + (s - piece.clip.a);
          if (s >= piece.clip.a && s < piece.clip.b) preview(o, piece.clip.i, s);
        } else {
          const x = snap(piece.o1 + d, [0], targets, ev.altKey);
          const en = fr(Math.min(ed.dur(), Math.max(a.start + min, piece.clip.a + (x - piece.clip.o))));
          ed.patchAnn(a.id, { end: en }, true);
          const s = Math.max(a.start, en - f);
          if (s >= piece.clip.a && s < piece.clip.b) preview(piece.clip.o + (s - piece.clip.a), piece.clip.i, s);
        }
      },
      up() {
        ed.hist.end();
        endPreview();
        const cur = ed.annById(a.id);
        if (!cur) return;
        const ps = annPieces(cur, ed.clips());
        if (!ps.length) return;
        // Show it: put the playhead on it if it isn't (or on the edge that was dragged).
        if (mode === 'end') { const p1 = ps[ps.length - 1]; ed.seek(p1.o1 - f); }
        else if (mode === 'start' || !moved_ || !ed.visibleAt(cur, ed.pos())) ed.seek(ps[0].o0);
      },
    });
  }

  // ── Sound lane ─────────────────────────────────────────────────────────────
  // Linked: a slim waveform of the video clips' own sound, following every edit. Detached: the
  // sound clips, moved, trimmed and split on their own, in rows where they overlap (they mix).
  const [aExp, setAExp] = createSignal((() => { try { return localStorage.getItem('vx.aexp') === '1'; } catch { return false; } })());
  const toggleExp = () => { const v = !aExp(); setAExp(v); try { localStorage.setItem('vx.aexp', v ? '1' : '0'); } catch { /* private mode */ } };
  const stereo = () => (ed.peaks()?.channels ?? 2) > 1;
  const split = () => aExp() && stereo();
  const rowH = () => (ed.detached() ? 32 : 24) * (split() ? 1.75 : 1);
  /** Detached clips in rows: a clip goes down a row only where it overlaps one before it. */
  const aRows = createMemo(() => {
    const row = new Map<number, number>();
    const list = [...(ed.doc().audio ?? [])].sort((x, y) => x.o - y.o || x.id - y.id);
    const ends: number[] = [];
    for (const c of list) {
      let i = ends.findIndex((e) => e <= c.o + 1e-6);
      if (i < 0) { i = ends.length; ends.push(0); }
      ends[i] = c.o + (c.b - c.a);
      row.set(c.id, i);
    }
    return { row, count: Math.max(1, ends.length) };
  });
  const aIds = createMemo(() => (ed.doc().audio ?? []).map((c) => c.id), undefined, { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) });
  const laneH = () => (ed.detached() ? aRows().count : 1) * rowH() + 4;
  const pyr = createMemo(() => { const p = ed.peaks(); return p ? pyramid(p) : null; });
  const selAId = () => { const s = ed.sel(); return s?.kind === 'aclip' ? s.id : null; };
  const waveItems = (): WaveItem[] => {
    const d = ed.doc(), master = d.mute ? 0 : d.volume ?? 1;
    if (d.audio) return d.audio.map((c) => ({ o: c.o, a: c.a, b: c.b, row: aRows().row.get(c.id) ?? 0, gain: c.mute ? 0 : (c.vol ?? 1) * master, hi: selAId() === c.id }));
    const sh = shown();
    return ed.clips().map((c) => ({ o: sh.get(c.id)?.o ?? c.o, a: c.a, b: c.b, row: 0, gain: master }));
  };
  let canvas: HTMLCanvasElement | undefined, waveRaf = 0;
  const [themeVer, setThemeVer] = createSignal(0);
  onMount(() => {
    const mo = new MutationObserver(() => setThemeVer((v) => v + 1));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    onCleanup(() => mo.disconnect());
  });
  const drawLane = () => {
    waveRaf = 0;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1, w = width(), h = laneH();
    const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
    if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
    const cs = getComputedStyle(canvas);
    const d = ed.doc();
    drawWave(canvas.getContext('2d')!, {
      py: pyr(), items: waveItems(), start: start(), pps: pps(), w, h, dpr, rowH: rowH(), top: 2, split: split(),
      m: channelMatrix(stereo() ? d.channels ?? 'stereo' : 'stereo', d.balance ?? 0),
      color: cs.getPropertyValue(ed.detached() ? '--wave' : '--wave-linked').trim() || '#888', hi: cs.getPropertyValue('--wave-hi').trim() || '#fff', line: cs.getPropertyValue('--wave-flat').trim() || '#888',
    });
  };
  // Redrawn only when something it shows changed, at most once per frame.
  createEffect(() => {
    if (!ed.hasAudio()) return;
    waveItems(); pps(); start(); width(); pyr(); split(); laneH(); themeVer(); ed.doc().channels; ed.doc().balance;
    if (!waveRaf) waveRaf = requestAnimationFrame(drawLane);
  });
  onCleanup(() => cancelAnimationFrame(waveRaf));

  /** Move a sound clip, or trim its start or end (the sound under the other edge stays put). */
  function aclipDown(e: PointerEvent, id: number, mode: 'move' | 'a' | 'b') {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const c0 = ed.aclipById(id);
    if (!c0) return;
    pause();
    ed.setSel({ kind: 'aclip', id });
    const t0 = tAt(e.clientX), x0 = e.clientX, len = c0.b - c0.a, f = ed.frame();
    const targets = [...clipEdges(), ed.opos()];
    for (const x of ed.doc().audio ?? []) if (x.id !== id) targets.push(x.o, x.o + x.b - x.a);
    // Dragging it back to where it plays in sync snaps there too.
    const sy = ed.syncOf(c0);
    if (sy) targets.push(sy.o, sy.o + len);
    let moved_ = false;
    ed.hist.begin();
    ed.setAudioDrag(true);
    startDrag(e, {
      scroll: true,
      move(ev) {
        if (!moved_ && Math.abs(ev.clientX - x0) < 3) return;
        moved_ = true;
        const d = tAt(ev.clientX) - t0;
        if (mode === 'move') {
          const o = fr(Math.max(0, Math.min(ed.total() - f, snap(c0.o + d, [0, len], targets, ev.altKey))));
          ed.patchAClip(id, { o }, true);
        } else if (mode === 'a') {
          const x = snap(c0.o + d, [0], targets, ev.altKey);
          const da = Math.max(-c0.a, -c0.o, Math.min(len - f, fr(x - c0.o)));
          ed.patchAClip(id, { a: c0.a + da, o: c0.o + da }, true);
        } else {
          const x = snap(c0.o + len + d, [0], targets, ev.altKey);
          ed.patchAClip(id, { b: Math.max(c0.a + f, Math.min(ed.dur(), fr(c0.a + (x - c0.o)))) }, true);
        }
      },
      up(ev) {
        ed.hist.end();
        ed.setAudioDrag(false);
        if (!moved_) { const t = clampT(tAt(ev.clientX)); ed.seek(Math.min(fr(t), fr(ed.total()) - f)); }
      },
    });
  }
  const offText = (off: number) => `${off > 0 ? '+' : '−'}${Math.abs(off) < 0.995 ? `${Math.round(Math.abs(off) * 1000)} ms` : `${Math.abs(off).toFixed(2)} s`}`;

  // ── Scrollbar ──────────────────────────────────────────────────────────────
  function scrollDown(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const bar = e.currentTarget as HTMLElement, b = bar.getBoundingClientRect();
    const s0 = start(), x0 = e.clientX, k = total() / b.width;
    const thumbL = (s0 / total()) * b.width, thumbR = thumbL + (span() / total()) * b.width;
    // Off the thumb: jump there first.
    if (e.clientX < b.left + thumbL || e.clientX > b.left + thumbR) setStart(clampStart((e.clientX - b.left) * k - span() / 2));
    const base = start();
    startDrag(e, { move: (ev) => setStart(clampStart(base + (ev.clientX - x0) * k)), up: () => {} });
  }

  const headT = () => scrubO() ?? ed.opos();
  const annLabel = (a: Ann) => (a.kind === 'text' ? a.text.split('\n')[0] || 'Text' : ANN_LABEL[a.kind]);
  const annSel = (a: Ann) => { const s = ed.sel(); return s?.kind === 'ann' && s.id === a.id; };

  return (
    <div class="vx-tl" classList={{ anim: anim(), dragging: drag()?.k === 'move' }} ref={root} onWheel={onWheel}>
      <div class="vx-tl-in">
        <div class="vx-ruler" onPointerDown={scrub} onPointerMove={(e) => { if (!active) setHover(tAt(e.clientX)); }} onPointerLeave={() => setHover(null)}>
          <For each={ticks()}>{(t) => <span class="vx-tick num" style={{ transform: `translateX(${tx(t.t)}px)` }}>{t.label}</span>}</For>
          <Show when={zoomedOut()}>
            <button class="vx-fit" onPointerDown={(e) => e.stopPropagation()} onClick={fit} data-tip="Show the whole video  (0)" aria-label="Zoom to fit">
              <VxIcon name="fit" size={14} />
            </button>
          </Show>
        </div>
        <div class="vx-track" ref={track} onPointerDown={trackDown}
          onPointerMove={(e) => { if (!active) setHover(tAt(e.clientX)); }} onPointerLeave={() => setHover(null)}>
          <div class="vx-clips" style={{ transform: `translateX(${-start() * pps()}px)` }}>
            <For each={ids()}>{(id) => {
              const c = () => byId().get(id);
              const s = () => shown().get(id);
              const tiles = createMemo(() => { const cc = c(), ss = s(); return cc && ss ? tilesOf(cc, ss) : []; });
              const sel = () => { const cc = c(); return !!cc && selIdx() === cc.i; };
              const lifted = () => { const d = drag(); return d?.k === 'move' && d.id === id; };
              return (
                <Show when={c() && s()}>
                  <div class="vx-clip" classList={{ sel: sel(), lift: lifted(), one: ids().length === 1 }}
                    style={{ transform: `translateX(${s()!.o * pps()}px)`, width: `${Math.max(2, s()!.len * pps())}px` }}
                    onPointerDown={(e) => clipDown(e, id)}>
                    <div class="vx-clip-body">
                      <Index each={tiles()}>{(t) => (
                        <div class="vx-tile" style={{ transform: `translateX(${t().x}px)`, width: `${tileW()}px` }}>
                          <Show when={thumbSrc(t().slot, t().t)}>{(src) => <img src={src()} alt="" draggable={false} onLoad={(e) => e.currentTarget.classList.add('in')} />}</Show>
                        </div>
                      )}</Index>
                      <Show when={sel() && s()!.len * pps() > 76}>
                        <span class="vx-clip-len num">{fmtTime(s()!.len / (ed.doc().speed || 1), true, false)}</span>
                      </Show>
                    </div>
                    <div class="vx-clip-h vx-clip-ha" data-tip="Drag to trim the start  (I)" onPointerDown={(e) => trimDown(e, id, 'a')}><i /></div>
                    <div class="vx-clip-h vx-clip-hb" data-tip="Drag to trim the end  (O)" onPointerDown={(e) => trimDown(e, id, 'b')}><i /></div>
                  </div>
                </Show>
              );
            }}</For>
          </div>
        </div>
        <Show when={ed.hasAudio()}>
          <div class="vx-alane" classList={{ detached: ed.detached() }} style={{ height: `${laneH()}px` }} onPointerDown={trackDown}
            onPointerMove={(e) => { if (!active) setHover(tAt(e.clientX)); }} onPointerLeave={() => setHover(null)}>
            <canvas class="vx-wave" ref={canvas} style={{ width: `${width()}px`, height: `${laneH()}px` }} />
            <Show when={ed.detached()}>
              <div class="vx-aclips" style={{ transform: `translateX(${-start() * pps()}px)` }}>
                <For each={aIds()}>{(id) => {
                  const c = { id };
                  const live = () => ed.aclipById(id) ?? { id, a: 0, b: 0, o: 0 };
                  const off = () => { const s = ed.syncOf(live()); return s && Math.abs(s.off) >= ed.frame() * 0.5 ? s : null; };
                  return (
                    <div class="vx-aclip" classList={{ sel: selAId() === c.id, muted: !!live().mute }}
                      style={{
                        transform: `translate(${live().o * pps()}px, ${2 + (aRows().row.get(c.id) ?? 0) * rowH()}px)`,
                        width: `${Math.max(4, (live().b - live().a) * pps())}px`, height: `${rowH() - 2}px`,
                      }}
                      onPointerDown={(e) => aclipDown(e, c.id, 'move')}>
                      <Show when={off()}>{(s) => (
                        <button class="vx-async num" onPointerDown={(e) => e.stopPropagation()} onClick={() => ed.patchAClip(c.id, { o: s().o })}
                          data-tip="Out of sync with the picture. Click to put it back">{offText(s().off)}</button>
                      )}</Show>
                      <div class="vx-aclip-h vx-aclip-ha" data-tip="Drag to trim the start" onPointerDown={(e) => aclipDown(e, c.id, 'a')} />
                      <div class="vx-aclip-h vx-aclip-hb" data-tip="Drag to trim the end" onPointerDown={(e) => aclipDown(e, c.id, 'b')} />
                    </div>
                  );
                }}</For>
              </div>
            </Show>
            <Show when={ed.detached() && !ed.audioState().ready}>
              <span class="vx-alane-note">{ed.audioState().error ?? 'Preparing the sound…'}</span>
            </Show>
            <div class="vx-alane-acts" onPointerDown={(e) => e.stopPropagation()}>
              <Show when={stereo()}>
                <button class="vx-alane-btn" classList={{ on: aExp() }} onClick={toggleExp} data-tip={aExp() ? 'Show the channels together' : 'Show left and right channels'} aria-label="Channels" aria-pressed={aExp()}>
                  <VxIcon name="channels" size={14} />
                </button>
              </Show>
              <button class="vx-alane-btn" onClick={() => (ed.detached() ? ed.relinkAudio() : ed.detachAudio())}
                data-tip={ed.detached() ? 'Re-link audio: the sound follows the video clips again' : 'Detach audio: move, trim and split the sound on its own'}
                aria-label={ed.detached() ? 'Re-link audio' : 'Detach audio'}>
                <VxIcon name={ed.detached() ? 'link' : 'unlink'} size={14} /><span>{ed.detached() ? 'Re-link' : 'Detach'}</span>
              </button>
            </div>
          </div>
        </Show>
        <Show when={annRows().items.length}>
          <div class="vx-lanes" style={{ height: `${annRows().count * LANE_H}px` }}>
            <Index each={annRows().items}>{(it) => {
              const at = () => pieceAt(it().p);
              return (
                <div class="vx-abar" classList={{ sel: annSel(it().a), light: it().a.color === '#ffffff' || it().a.kind === 'blur' }}
                  style={{
                    transform: `translate(${tx(at().o0)}px, ${(annRows().lane.get(it().a.id) ?? 0) * LANE_H}px)`,
                    width: `${Math.max(6, (at().o1 - at().o0) * pps())}px`, '--c': it().a.kind === 'blur' ? 'var(--text-3)' : it().a.color,
                  }}
                  onPointerDown={(e) => annDown(e, it().a, it().p, 'move')} data-tip={`${annLabel(it().a)}: drag to move in time, drag an edge to change when it shows`}>
                  <div class="vx-abar-e vx-abar-s" onPointerDown={(e) => annDown(e, it().a, it().p, 'start')} />
                  <VxIcon name={ANN_ICON[it().a.kind]} size={12} />
                  <span class="vx-abar-label">{annLabel(it().a)}</span>
                  <div class="vx-abar-e vx-abar-en" onPointerDown={(e) => annDown(e, it().a, it().p, 'end')} />
                </div>
              );
            }}</Index>
          </div>
        </Show>
        <Show when={hover() != null && !active && scrubO() == null && hover()! <= ed.total()}>
          <div class="vx-hover" style={{ transform: `translateX(${tx(hover()!)}px)` }} />
        </Show>
        <Show when={snapAt() != null}>
          <div class="vx-snapline" style={{ transform: `translateX(${tx(snapAt()!)}px)` }} />
        </Show>
        <div class="vx-playhead" classList={{ live: scrubO() != null }} style={{ transform: `translateX(${tx(headT())}px)` }}>
          <div class="vx-playhead-knob" onPointerDown={scrub} />
        </div>
        <Show when={total() > span() * 1.001 || start() > 1e-6}>
          <div class="vx-scroll" onPointerDown={scrollDown}>
            <div class="vx-scroll-thumb" style={{ left: `${(start() / total()) * 100}%`, width: `${Math.min(100, (span() / total()) * 100)}%` }} />
          </div>
        </Show>
      </div>
    </div>
  );
}

export interface TimelineApi { zoomIn: () => void; zoomOut: () => void; fit: () => void; zoom: () => number; maxZoom: () => number }
