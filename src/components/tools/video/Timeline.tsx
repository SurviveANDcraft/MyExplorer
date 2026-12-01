// One timeline: filmstrip of the source with the kept parts framed, removed parts dimmed,
// trim handles on every part, the playhead, and annotation bars underneath.
import { batch, createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show } from 'solid-js';
import { fileSrc, invoke, listen } from '../../../ipc/invoke';
import type { Editor } from './editor';
import { Ann, fmtTime, gaps, snapFrame } from './model';
import { VxIcon, VxIconName } from './icons';

const THUMB_H = 52;
const LANE_H = 24;
const ANN_ICON: Record<Ann['kind'], VxIconName> = { text: 'text', arrow: 'arrow', rect: 'rect', blur: 'blur' };
const ANN_LABEL: Record<Ann['kind'], string> = { text: 'Text', arrow: 'Arrow', rect: 'Box', blur: 'Blur' };
let reqSeq = 0;

export function Timeline(p: { ed: Editor; api: (a: TimelineApi) => void }) {
  const ed = p.ed;
  let root!: HTMLDivElement, track!: HTMLDivElement;
  const [width, setWidth] = createSignal(0);
  const [zoom, setZoom] = createSignal(1);
  const [start, setStart] = createSignal(0);
  const [hover, setHover] = createSignal<number | null>(null);
  const [scrubT, setScrubT] = createSignal<number | null>(null);

  onMount(() => {
    const ro = new ResizeObserver(() => setWidth(track.clientWidth));
    ro.observe(track);
    setWidth(track.clientWidth);
    onCleanup(() => ro.disconnect());
  });

  const dur = () => Math.max(ed.dur(), 0.001);
  const maxZoom = () => Math.max(1, (dur() * ed.fps() * 14) / Math.max(1, width()));
  const pps = () => (width() * zoom()) / dur();
  const span = () => width() / pps();
  const clampStart = (s: number) => Math.max(0, Math.min(dur() - span(), s));
  const tx = (t: number) => (t - start()) * pps();
  const tAt = (clientX: number) => {
    const b = track.getBoundingClientRect();
    return Math.max(0, Math.min(dur(), start() + (clientX - b.left) / pps()));
  };
  function zoomTo(z: number, anchorT: number) {
    const ax = tx(anchorT);
    const nz = Math.max(1, Math.min(maxZoom(), z));
    batch(() => {
      setZoom(nz);
      setStart(clampStart(anchorT - ax / pps()));
    });
  }
  p.api({
    zoomIn: () => zoomTo(zoom() * 1.6, ed.pos()),
    zoomOut: () => zoomTo(zoom() / 1.6, ed.pos()),
    fit: () => batch(() => { setZoom(1); setStart(0); }),
    zoom, maxZoom,
  });
  createEffect(on(width, () => setStart(clampStart(start()))));

  // Keep the playhead in view while playing (page like a book, not a jittery follow).
  createEffect(() => {
    const t = ed.pos();
    if (!ed.playing() || zoom() <= 1) return;
    if (t > start() + span() * 0.98 || t < start()) setStart(clampStart(t - span() * 0.08));
  });
  /** Bring t into view (keyboard stepping, I/O). */
  const reveal = (t: number) => {
    if (zoom() <= 1) return;
    if (t < start() + span() * 0.04 || t > start() + span() * 0.96) setStart(clampStart(t - span() / 2));
  };
  createEffect(on(() => ed.pos(), (t) => { if (!ed.playing() && scrubT() == null) reveal(t); }));

  /** Wheel zooms around the pointer; horizontal wheel or Shift+wheel pans. */
  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const horiz = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
    if (horiz) setStart(clampStart(start() + (e.shiftKey ? e.deltaY : e.deltaX) / pps()));
    else zoomTo(zoom() * Math.exp(-e.deltaY * 0.0025), tAt(e.clientX));
  };
  // ── Thumbnails ─────────────────────────────────────────────────────────────
  const tileW = () => {
    const v = ed.view();
    return Math.max(24, Math.round(THUMB_H * (v.w && v.h ? v.w / v.h : 16 / 9)));
  };
  /** Slot count, quantized by zoom level so cached strips are reused. */
  const slots = createMemo(() => {
    const zq = Math.pow(2, Math.ceil(Math.log2(Math.max(1, zoom()) - 1e-9)));
    return Math.max(1, Math.ceil((width() * zq) / tileW()));
  });
  const [thumbs, setThumbs] = createSignal<Map<number, string>>(new Map());
  let curReq = 0, curCount = 0;
  const unlisten = listen('vedit:thumb', (t) => {
    if (t.req !== curReq) return;
    const src = fileSrc(t.path);
    if (!src) return;
    setThumbs((m) => new Map(m).set(t.i, src));
  });
  onCleanup(() => { unlisten.then((f) => f()).catch(() => {}); if (curReq) invoke('vedit_thumbs_cancel', { req: curReq }).catch(() => {}); });
  let tTimer = 0;
  createEffect(on([slots, start, width, ed.ready, () => ed.doc().rotate], () => {
    if (!ed.ready() || width() < 10) return;
    clearTimeout(tTimer);
    const n = slots();
    if (n !== curCount) { curCount = n; setThumbs(new Map()); }
    tTimer = window.setTimeout(() => {
      const sd = dur() / n;
      const first = Math.max(0, Math.floor(start() / sd) - 2);
      const last = Math.min(n - 1, Math.ceil((start() + span()) / sd) + 2);
      const req = ++reqSeq;
      curReq = req;
      const h = Math.round((THUMB_H * (window.devicePixelRatio || 1)) / 8) * 8;
      invoke('vedit_thumbs', { req, path: ed.path, count: n, height: h, dur: ed.dur(), first, last }).catch(() => {});
    }, curCount === n ? 90 : 0);
  }));
  const visibleSlots = createMemo(() => {
    const n = slots(), sd = dur() / n;
    const first = Math.max(0, Math.floor(start() / sd));
    const last = Math.min(n - 1, Math.ceil((start() + span()) / sd));
    const out: number[] = [];
    for (let i = first; i <= last; i++) out.push(i);
    return out;
  });

  // ── Ruler ──────────────────────────────────────────────────────────────────
  const ticks = createMemo(() => {
    const steps = [1 / ed.fps(), 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    const step = steps.find((s) => s * pps() >= 84) ?? 3600;
    const out: { t: number; label: string }[] = [];
    const t0 = Math.floor(start() / step) * step;
    for (let t = t0; t <= start() + span() + step; t += step) {
      if (t < 0 || t > dur() + 1e-6) continue;
      out.push({ t, label: fmtTime(t, step < 1, dur() >= 3600) });
    }
    return { step, out };
  });

  // ── Interaction ────────────────────────────────────────────────────────────
  let lastSeek = 0, restTimer = 0;
  const scrubSeek = (t: number) => {
    setScrubT(t);
    ed.player.expect(t);
    const now = performance.now();
    clearTimeout(restTimer);
    if (now - lastSeek > 34) { lastSeek = now; ed.player.ctl('seek', t); }
    // Resting pointer: make sure the exact frame lands.
    restTimer = window.setTimeout(() => ed.player.ctl('seek', t), 80);
  };
  function scrub(e: PointerEvent) {
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    if (ed.playing()) ed.player.ctl('pause');
    const t0 = snapFrame(tAt(e.clientX), ed.fps());
    const startX = e.clientX;
    let moved = false;
    scrubSeek(t0);
    ed.setScrubbing(true);
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) > 3) moved = true;
      scrubSeek(snapFrame(tAt(ev.clientX), ed.fps()));
    };
    const up = (ev: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      clearTimeout(restTimer);
      const t = snapFrame(tAt(ev.clientX), ed.fps());
      ed.seek(t);
      setTimeout(() => setScrubT(null), 60);
      ed.setScrubbing(false);
      if (!moved && ed.tool() === 'trim') {
        // A click also selects what's under it (Delete removes a part, Restore brings one back).
        const segs = ed.doc().segs;
        const i = segs.findIndex((s) => t >= s.a && t < s.b);
        if (i >= 0) ed.setSel({ kind: 'seg', i });
        else { const g = gaps(segs, ed.dur()).find((g) => t >= g.a && t < g.b); ed.setSel(g ? { kind: 'gap', a: g.a, b: g.b } : null); }
      }
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  /** Drag a part's start or end. Shows the frame at the edge while dragging. */
  function trimEdge(e: PointerEvent, i: number, edge: 'a' | 'b') {
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    if (ed.playing()) ed.player.ctl('pause');
    const f = ed.frame();
    ed.hist.begin();
    ed.setSel({ kind: 'seg', i });
    ed.setScrubbing(true);
    const move = (ev: PointerEvent) => {
      const segs = ed.doc().segs;
      const s = segs[i];
      let t = snapFrame(tAt(ev.clientX), ed.fps());
      // Snap to the playhead.
      const ph = ed.pos();
      if (Math.abs(tx(t) - tx(ph)) < 7) t = snapFrame(ph, ed.fps());
      if (edge === 'a') {
        const lo = i > 0 ? segs[i - 1].b : 0;
        t = Math.max(lo, Math.min(s.b - f, t));
      } else {
        const hi = i < segs.length - 1 ? segs[i + 1].a : ed.dur();
        t = Math.max(s.a + f, Math.min(hi, t));
      }
      ed.live({ segs: segs.map((x, k) => (k === i ? (edge === 'a' ? { a: t, b: x.b } : { a: x.a, b: t }) : x)) });
      scrubSeek(edge === 'a' ? t : Math.max(0, t - f));
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      clearTimeout(restTimer);
      ed.hist.end();
      ed.setScrubbing(false);
      const s = ed.doc().segs[i];
      if (s) ed.seek(edge === 'a' ? s.a : Math.max(0, s.b - f));
      setTimeout(() => setScrubT(null), 60);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  /** Move or resize an annotation in time. */
  function annDrag(e: PointerEvent, a: Ann, mode: 'move' | 'start' | 'end') {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    if (ed.tool() !== 'annotate') ed.setTool('annotate');
    ed.setSel({ kind: 'ann', id: a.id });
    const t0 = tAt(e.clientX);
    const min = Math.max(ed.frame(), 0.1);
    let moved = false;
    ed.hist.begin();
    const move = (ev: PointerEvent) => {
      moved = true;
      const d = tAt(ev.clientX) - t0;
      let s = a.start, en = a.end;
      if (mode === 'move') { const len = a.end - a.start; s = Math.max(0, Math.min(ed.dur() - len, a.start + d)); en = s + len; }
      if (mode === 'start') s = Math.max(0, Math.min(a.end - min, a.start + d));
      if (mode === 'end') en = Math.min(ed.dur(), Math.max(a.start + min, a.end + d));
      s = snapFrame(s, ed.fps()); en = snapFrame(en, ed.fps());
      ed.patchAnn(a.id, { start: s, end: en }, true);
      if (mode !== 'move') scrubSeek(mode === 'start' ? s : Math.max(0, en - ed.frame()));
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      ed.hist.end();
      clearTimeout(restTimer);
      setTimeout(() => setScrubT(null), 60);
      const cur = ed.annById(a.id);
      // Show it: put the playhead inside its time if it isn't.
      if (cur && !moved && !ed.visibleAt(cur, ed.pos())) ed.seek(cur.start);
      else if (cur && mode !== 'move') ed.seek(mode === 'start' ? cur.start : Math.max(cur.start, cur.end - ed.frame()));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }

  const headT = () => scrubT() ?? ed.pos();
  const segSel = (i: number) => { const s = ed.sel(); return s?.kind === 'seg' && s.i === i; };
  const gapList = createMemo(() => gaps(ed.doc().segs, ed.dur()));
  const annLabel = (a: Ann) => (a.kind === 'text' ? a.text.split('\n')[0] || 'Text' : ANN_LABEL[a.kind]);
  const W = (a: number, b: number) => Math.max(0, tx(b) - tx(a));
  /** Annotations that don't overlap in time share a row. */
  const lanes = createMemo(() => {
    const ends: number[] = [];
    const of = new Map<number, number>();
    for (const a of [...ed.doc().anns].sort((x, y) => x.start - y.start || x.id - y.id)) {
      let i = ends.findIndex((e) => e <= a.start + 1e-6);
      if (i < 0) { i = ends.length; ends.push(0); }
      ends[i] = a.end;
      of.set(a.id, i);
    }
    return { of, count: Math.max(1, ends.length) };
  });

  return (
    <div class="vx-tl" ref={root} onWheel={onWheel}><div class="vx-tl-in">
      <div class="vx-ruler">
        <For each={ticks().out}>{(t) => <span class="vx-tick num" style={{ transform: `translateX(${tx(t.t)}px)` }}>{t.label}</span>}</For>
      </div>
      <div class="vx-track" ref={track} onPointerDown={(e) => { if (e.button === 0) scrub(e); }}
        onPointerMove={(e) => setHover(tAt(e.clientX))} onPointerLeave={() => setHover(null)}>
        <div class="vx-strip">
          <Index each={visibleSlots()}>{(i) => {
            const n = () => slots();
            const x = () => tx((i() * dur()) / n());
            const w = () => (dur() / n()) * pps();
            return (
              <div class="vx-tile" style={{ transform: `translateX(${x()}px)`, width: `${Math.ceil(w()) + 1}px` }}>
                <Show when={thumbs().get(i())}>{(src) => <img src={src()} alt="" draggable={false} onLoad={(e) => e.currentTarget.classList.add('in')} />}</Show>
              </div>
            );
          }}</Index>
        </div>
        <For each={gapList()}>{(g) => (
          <div class="vx-gap" classList={{ sel: ed.sel()?.kind === 'gap' && (ed.sel() as { a: number }).a === g.a }}
            style={{ transform: `translateX(${tx(g.a)}px)`, width: `${W(g.a, g.b)}px` }} />
        )}</For>
        <Index each={ed.doc().segs}>{(s, i) => (
          <div class="vx-seg" classList={{ sel: segSel(i), solo: ed.doc().segs.length === 1 && s().a === 0 && Math.abs(s().b - ed.dur()) < 1e-3 }}
            style={{ transform: `translateX(${tx(s().a)}px)`, width: `${W(s().a, s().b)}px` }}>
            <div class="vx-h vx-h-a" data-tip="Drag to trim the start  (I)" onPointerDown={(e) => trimEdge(e, i, 'a')}><i /></div>
            <div class="vx-h vx-h-b" data-tip="Drag to trim the end  (O)" onPointerDown={(e) => trimEdge(e, i, 'b')}><i /></div>
          </div>
        )}</Index>
        <Show when={hover() != null && scrubT() == null}>
          <div class="vx-hover" style={{ transform: `translateX(${tx(hover()!)}px)` }}><span class="num">{fmtTime(hover()!, true, dur() >= 3600)}</span></div>
        </Show>
      </div>
      <Show when={ed.doc().anns.length}>
        <div class="vx-lanes" style={{ height: `${lanes().count * LANE_H}px` }}>
          <For each={ed.doc().anns}>{(a) => (
            <div class="vx-abar" classList={{ sel: ed.sel()?.kind === 'ann' && (ed.sel() as { id: number }).id === a.id, light: a.color === '#ffffff' || a.kind === 'blur' }}
              style={{ transform: `translate(${tx(a.start)}px, ${(lanes().of.get(a.id) ?? 0) * LANE_H}px)`, width: `${Math.max(6, W(a.start, a.end))}px`, '--c': a.kind === 'blur' ? 'var(--text-3)' : a.color }}
              onPointerDown={(e) => annDrag(e, a, 'move')} data-tip={`${annLabel(a)}: drag to move in time, drag an edge to change when it shows`}>
              <div class="vx-abar-e vx-abar-s" onPointerDown={(e) => annDrag(e, a, 'start')} />
              <VxIcon name={ANN_ICON[a.kind]} size={12} />
              <span class="vx-abar-label">{annLabel(a)}</span>
              <div class="vx-abar-e vx-abar-en" onPointerDown={(e) => annDrag(e, a, 'end')} />
            </div>
          )}</For>
        </div>
      </Show>
      <div class="vx-playhead" classList={{ live: scrubT() != null }} style={{ transform: `translateX(${tx(headT())}px)` }}
        onPointerDown={(e) => { if (e.button === 0) { e.stopPropagation(); scrub(e); } }}>
        <div class="vx-playhead-knob" />
      </div>
      <Show when={zoom() > 1.0001}>
        <div class="vx-scroll"><div class="vx-scroll-thumb" style={{ left: `${(start() / dur()) * 100}%`, width: `${(span() / dur()) * 100}%` }} /></div>
      </Show>
    </div></div>
  );
}

export interface TimelineApi { zoomIn: () => void; zoomOut: () => void; fit: () => void; zoom: () => number; maxZoom: () => number }
