// Editor state and actions, independent of the UI that drives them.
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from 'solid-js';
import { createPlayer } from './player';
import {
  Ann, AnnKind, Aspect, aspectRatio, createHistory, Doc, emptyDoc, fitAspect, keptLength, Rect, rotAnn, rotRect,
  Rotation, snapFrame, toStorage,
} from './model';
import { layout, moved, newClipId, toSource, totalOf } from './clips';
import { measureText } from './render';

export type Tool = 'trim' | 'crop' | 'annotate';
export type Sel = { kind: 'seg'; i: number } | { kind: 'gap'; a: number; b: number } | { kind: 'ann'; id: number } | null;

let annSeq = 1;

export function createEditor(path: string) {
  const player = createPlayer(path);
  const st = player.st;
  const dur = () => st()?.dur ?? 0;
  const fps = () => (st()?.fps && st()!.fps > 1 ? st()!.fps : 30);
  const frame = () => 1 / fps();
  const ready = createMemo(() => { const s = st(); return !!s && s.loaded && s.dur > 0 && s.width > 0; });

  const hist = createHistory(emptyDoc(1));
  const doc = hist.doc;
  let initialized = false;
  createEffect(() => { if (ready() && !initialized) { initialized = true; hist.reset(emptyDoc(dur())); } });
  const edited = () => hist.canUndo();

  // Picture size: decoded frame, upright per the container, then the user's rotation.
  const baseW = () => { const s = st(); return !s ? 0 : s.rotate % 180 ? s.height : s.width; };
  const baseH = () => { const s = st(); return !s ? 0 : s.rotate % 180 ? s.width : s.height; };
  const W = () => (doc().rotate % 180 ? baseH() : baseW());
  const H = () => (doc().rotate % 180 ? baseW() : baseH());

  const [tool, setToolSig] = createSignal<Tool>('trim');
  const [sel, setSel] = createSignal<Sel>(null);
  /** Annotation kind being drawn (annotate tool), or null = select/move. */
  const [placing, setPlacing] = createSignal<AnnKind | null>(null);
  const [editingText, setEditingText] = createSignal<number | null>(null);
  const [style, setStyle] = createSignal({ color: '#ffffff', size: 0 });
  /** While a trim handle is dragged: the edge time being previewed. */
  const [scrubbing, setScrubbing] = createSignal(false);
  /** The crop frame is being dragged (shows the thirds grid and the size). */
  const [cropDrag, setCropDrag] = createSignal(false);

  /** The part of the picture on screen: the crop, except while cropping. */
  const view = (): Rect => {
    const c = doc().crop;
    return tool() === 'crop' || !c ? { x: 0, y: 0, w: W(), h: H() } : c;
  };

  // ── Timeline ───────────────────────────────────────────────────────────────
  // doc.segs are the clips in play order; the timeline runs through them back to back (clips.ts).
  const clips = createMemo(() => layout(doc().segs));
  /** Length of the edited video (timeline seconds, before speed). */
  const total = () => totalOf(doc().segs);

  // ── Playhead clock ─────────────────────────────────────────────────────────
  /** Source time of the frame on screen (what annotations and the stage go by). */
  const [pos, setPos] = createSignal(0);
  /** Timeline time of the playhead. */
  const [opos, setOpos] = createSignal(0);
  /** Index of the clip the playhead is in. */
  const [clipIdx, setClipIdx] = createSignal(0);
  let raf = 0;
  const tick = () => {
    raf = requestAnimationFrame(tick);
    const t = player.now(), o = player.onow(), c = player.clipIdx();
    batch(() => {
      if (Math.abs(t - pos()) > 1e-4) setPos(t);
      if (Math.abs(o - opos()) > 1e-4) setOpos(o);
      if (c !== clipIdx()) setClipIdx(c);
    });
  };
  raf = requestAnimationFrame(tick);
  onCleanup(() => cancelAnimationFrame(raf));
  const playing = () => !!st() && !st()!.paused;

  // ── Transport (timeline time) ──────────────────────────────────────────────
  /** A frame time inside the timeline (the last frame at most). */
  const clampO = (o: number) => Math.max(0, Math.min(snapFrame(Math.max(0, o), fps()), snapFrame(total(), fps()) - frame()));
  /** Show timeline time o: exact, or (scrubbing) the nearest keyframe. */
  function seek(o: number, exact = true) {
    const t = exact ? clampO(o) : Math.max(0, Math.min(total() - frame() * 0.5, o));
    const at = toSource(clips(), t);
    if (!at) return;
    player.goto(at.c.i, at.s, t, exact);
  }
  /** Timeline end and start (kept for callers from before the timeline had clips). */
  const lastEnd = () => total();
  const firstStart = () => 0;
  function togglePlay() {
    if (!ready()) return;
    if (playing()) { player.ctl('pause'); return; }
    // From the end, start over.
    if (opos() >= total() - frame() * 1.5) seek(0);
    player.ctl('play');
  }
  /** Frame steps in timeline time: across joins, like playback. */
  function step(n: number) {
    if (playing()) player.ctl('pause');
    // From the player's latest position, not the per-frame signal: key repeat outruns frames.
    seek(snapFrame(player.onow(), fps()) + n * frame());
  }

  /** Where the playhead goes after the next edit (default: it keeps its timeline time). */
  let landAt: number | null = null;
  // Keep the backend's clip list in sync; the playhead keeps its timeline time through edits.
  createEffect(on([clips, ready], ([cl]) => {
    if (!ready() || !cl.length) return;
    untrack(() => {
      const o = landAt ?? opos();
      landAt = null;
      const t = clampO(o);
      const at = toSource(cl, t)!;
      player.ranges(cl.map((c) => [c.a, c.b] as [number, number]), at.c.i);
      if (scrubbing()) return;
      if (Math.abs(at.s - pos()) > frame() * 0.75) seek(t);
      else player.expect(t, pos(), at.c.i);
    });
  }));
  // Rotation and the cropped view are applied by mpv (GPU), so editing costs nothing.
  createEffect(on([() => doc().rotate, ready], ([r]) => { if (ready()) player.set('video-rotate', String(r)); }));
  createEffect(on([view, ready, () => doc().rotate], () => {
    if (!ready()) return;
    const v = view();
    if (v.x === 0 && v.y === 0 && Math.abs(v.w - W()) < 1 && Math.abs(v.h - H()) < 1) { player.set('video-crop', '0x0+0+0'); return; }
    const s = toStorage(v, W(), H(), (st()!.rotate + doc().rotate) % 360);
    const sw = st()!.width, sh = st()!.height;
    // Storage size is pre-rotation; toStorage undid every rotation.
    const r = { x: Math.round(Math.max(0, s.x)), y: Math.round(Math.max(0, s.y)), w: Math.round(Math.min(sw, s.w)), h: Math.round(Math.min(sh, s.h)) };
    player.set('video-crop', `${r.w}x${r.h}+${r.x}+${r.y}`);
  }));
  // Blur boxes preview live through an mpv filter (the same blur the export burns in). Each change
  // rebuilds mpv's filter chain, so changes are coalesced (a drag sends one at most every 120 ms).
  let vfLast = '', vfWant = '', vfTimer = 0, vfAt = 0;
  const sendVf = () => {
    vfTimer = 0;
    if (vfWant === vfLast) return;
    vfLast = vfWant; vfAt = performance.now();
    player.set('vf', vfWant);
  };
  const setVf = (v: string) => {
    vfWant = v;
    if (vfTimer) return;
    vfTimer = window.setTimeout(sendVf, Math.max(0, 120 - (performance.now() - vfAt)));
  };
  onCleanup(() => clearTimeout(vfTimer));
  createEffect(on([() => doc().anns, ready, () => doc().rotate], () => {
    if (!ready()) return;
    const blurs = doc().anns.filter((a) => a.kind === 'blur' && Math.abs(a.w) > 4 && Math.abs(a.h) > 4);
    if (!blurs.length) { setVf(''); return; }
    const sw = st()!.width, sh = st()!.height, rot = (st()!.rotate + doc().rotate) % 360;
    let g = '', cur = '';
    blurs.forEach((a, i) => {
      const r = toStorage({ x: Math.min(a.x, a.x + a.w), y: Math.min(a.y, a.y + a.h), w: Math.abs(a.w), h: Math.abs(a.h) }, W(), H(), rot);
      const x = Math.max(0, Math.round(r.x / 2) * 2), y = Math.max(0, Math.round(r.y / 2) * 2);
      const w = Math.max(2, Math.min(sw - x, Math.round(r.w / 2) * 2)), h = Math.max(2, Math.min(sh - y, Math.round(r.h / 2) * 2));
      // Shrink hard, grow back smoothly, soften: same recipe as the export (export.rs). (gblur on
      // a cropped branch crashes mpv when the chain is rebuilt; boxblur isn't LGPL.)
      const m = Math.min(w, h);
      const f = Math.min(40, Math.max(4, Math.round(m / 10)));
      const bw = Math.max(2, Math.round(w / f)), bh = Math.max(2, Math.round(h / f));
      const soft = Math.max(1, Math.min(Math.round(f / 2), Math.floor(m / 2) - 1));
      const inp = cur ? `[${cur}]` : '';
      const out = i === blurs.length - 1 ? '' : `[o${i}]`;
      g += `${g ? ';' : ''}${inp}split=2[m${i}][s${i}];[s${i}]crop=${w}:${h}:${x}:${y},scale=${bw}:${bh}:flags=area,scale=${w}:${h}:flags=bilinear,avgblur=sizeX=${soft}[b${i}];[m${i}][b${i}]overlay=${x}:${y}:enable='gte(t,${(a.start - 0.0005).toFixed(4)})*lt(t,${(a.end - 0.0005).toFixed(4)})'${out}`;
      cur = `o${i}`;
    });
    setVf(`lavfi=[${g}]`);
  }));

  // ── Edits ──────────────────────────────────────────────────────────────────
  const commit = (patch: Partial<Doc>) => hist.commit({ ...doc(), ...patch });
  const live = (patch: Partial<Doc>) => hist.live({ ...doc(), ...patch });

  /** The clip under the playhead and the source frame shown. */
  const here = () => toSource(clips(), snapFrame(opos(), fps()));
  /** S: split the clip under the playhead; the right half is selected. */
  function split() {
    const at = here();
    if (!at) return false;
    const { c, s } = at;
    if (s - c.a < frame() * 0.5 || c.b - s < frame() * 0.5) return false;
    const segs = doc().segs;
    commit({ segs: [...segs.slice(0, c.i), { a: c.a, b: s, id: c.id }, { a: s, b: c.b, id: newClipId() }, ...segs.slice(c.i + 1)] });
    setSel({ kind: 'seg', i: c.i + 1 });
    return true;
  }
  /** I: the clip under the playhead starts at this frame (the playhead stays on it). */
  function setIn() {
    const at = here();
    if (!at) return;
    const { c, s } = at;
    const a = Math.min(s, c.b - frame());
    if (Math.abs(a - c.a) < 1e-6) return;
    landAt = c.o;
    commit({ segs: doc().segs.map((x, k) => (k === c.i ? { ...x, a } : x)) });
  }
  /** O: the clip under the playhead ends after this frame. */
  function setOut() {
    const at = here();
    if (!at) return;
    const { c, s } = at;
    const b = Math.max(c.a + frame(), Math.min(c.b, s + frame()));
    if (Math.abs(b - c.b) < 1e-6) return;
    commit({ segs: doc().segs.map((x, k) => (k === c.i ? { ...x, b } : x)) });
  }
  /** Remove a clip; the ones after it close up. */
  function removeSeg(i: number) {
    const segs = doc().segs;
    if (segs.length <= 1 || !segs[i]) return false;
    // The playhead was on it: land at the join.
    if (clipIdx() === i) landAt = clips()[i].o;
    commit({ segs: segs.filter((_, k) => k !== i) });
    setSel(null);
    return true;
  }
  /** Drag a clip to another place: it ends up at index `to`. */
  function moveClip(from: number, to: number) {
    const segs = doc().segs;
    if (!segs[from] || from === to) return;
    commit({ segs: moved(segs, from, to) });
    setSel({ kind: 'seg', i: Math.max(0, Math.min(segs.length - 1, to)) });
  }
  /** Ctrl+D: a copy of the clip right after it. */
  function duplicate(i: number) {
    const segs = doc().segs;
    const s = segs[i];
    if (!s) return false;
    commit({ segs: [...segs.slice(0, i + 1), { a: s.a, b: s.b, id: newClipId() }, ...segs.slice(i + 1)] });
    setSel({ kind: 'seg', i: i + 1 });
    return true;
  }
  /** Removed footage now simply isn't on the timeline (nothing to restore in place). */
  function restoreGap(_a: number, _b: number) { setSel(null); }
  function deleteSel() {
    const s = sel();
    if (!s) return false;
    if (s.kind === 'seg') return removeSeg(s.i);
    if (s.kind === 'ann') { commit({ anns: doc().anns.filter((a) => a.id !== s.id) }); setSel(null); return true; }
    return false;
  }

  function rotate() {
    const turns = 1;
    const d = doc();
    const w = W(), h = H();
    batch(() => {
      commit({
        rotate: ((d.rotate + 90) % 360) as Rotation,
        crop: d.crop ? rotRect(d.crop, w, h, turns) : null,
        aspect: d.aspect === '16:9' ? '9:16' : d.aspect === '9:16' ? '16:9' : d.aspect === '4:5' ? 'free' : d.aspect === '4:3' ? 'free' : d.aspect,
        anns: d.anns.map((a) => rotAnn(a, w, h, turns)),
      });
    });
  }
  function setAspect(a: Aspect) {
    const r = aspectRatio(a, W(), H());
    const cur = doc().crop ?? { x: 0, y: 0, w: W(), h: H() };
    if (a === 'free') { commit({ aspect: a }); return; }
    if (a === 'original') { commit({ aspect: a, crop: null }); return; }
    commit({ aspect: a, crop: fitAspect(r!, W(), H(), cur) });
  }
  function resetCrop() { commit({ aspect: 'original', crop: null }); }

  // ── Annotations ────────────────────────────────────────────────────────────
  const defaultSize = (k: AnnKind) => {
    const short = Math.min(W(), H()) || 720;
    return k === 'text' ? Math.round(short * 0.065) : Math.max(2, Math.round(short * 0.008));
  };
  function newAnn(kind: AnnKind, r: { x: number; y: number; w: number; h: number }): Ann {
    const t = snapFrame(pos(), fps());
    const segEnd = (() => { const c = clips()[clipIdx()]; return c && t >= c.a - 1e-6 && t < c.b ? c.b : dur(); })();
    const end = Math.min(dur(), Math.max(t + 1, Math.min(t + 3, segEnd)));
    const sz = style().size || defaultSize(kind);
    const a: Ann = { id: annSeq++, kind, start: t, end, ...r, color: kind === 'blur' ? '#000000' : style().color, size: sz, text: kind === 'text' ? 'Text' : '' };
    if (kind === 'text') { const m = measureText(a.text, a.size); a.w = m.w; a.h = m.h; }
    return a;
  }
  function addAnn(a: Ann) {
    commit({ anns: [...doc().anns, a] });
    setSel({ kind: 'ann', id: a.id });
  }
  const annById = (id: number) => doc().anns.find((a) => a.id === id);
  const patchAnn = (id: number, p: Partial<Ann>, asLive = false) => {
    const anns = doc().anns.map((a) => (a.id === id ? { ...a, ...p } : a));
    if (asLive) live({ anns }); else commit({ anns });
  };
  /** Selected annotation, if any. */
  const selAnn = () => { const s = sel(); return s?.kind === 'ann' ? annById(s.id) ?? null : null; };
  const visibleAt = (a: Ann, t: number) => t >= a.start - 1e-4 && t < a.end - 1e-4;

  function setTool(t: Tool) {
    batch(() => {
      setToolSig(t);
      setPlacing(null);
      setEditingText(null);
      const s = sel();
      if (t === 'annotate' ? s?.kind !== 'ann' : s?.kind === 'ann') setSel(null);
    });
  }

  const outLength = () => keptLength(doc().segs) / (doc().speed || 1);

  const api = {
    path, player, st, ready, dur, fps, frame, hist, doc, edited, W, H, view,
    tool, setTool, sel, setSel, placing, setPlacing, editingText, setEditingText, style, setStyle, scrubbing, setScrubbing, cropDrag, setCropDrag,
    pos, opos, clipIdx, clips, total, playing, seek, togglePlay, step, split, setIn, setOut, removeSeg, moveClip, duplicate, restoreGap, deleteSel,
    rotate, setAspect, resetCrop, commit, live,
    newAnn, addAnn, annById, patchAnn, selAnn, visibleAt, defaultSize, outLength, lastEnd, firstStart,
  };
  // Dev builds: reachable from DevTools (and the timeline tests).
  if (import.meta.env.DEV) (window as unknown as { __vx?: unknown }).__vx = api;
  return api;
}
export type Editor = ReturnType<typeof createEditor>;
