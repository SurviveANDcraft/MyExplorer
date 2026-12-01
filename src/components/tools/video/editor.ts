// Editor state and actions, independent of the UI that drives them.
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from 'solid-js';
import { createPlayer } from './player';
import {
  Ann, AnnKind, Aspect, aspectRatio, createHistory, Doc, emptyDoc, fitAspect, gaps, keptLength, Rect, rotAnn, rotRect,
  Rotation, segAt, snapFrame, toStorage,
} from './model';
import { measureText } from './render';
import { invoke } from '../../../ipc/invoke';
import type { Adjust } from './model';
import { adjustOf, fxBox, grade, STYLE_KEYS, st as annSt } from './style';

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

  // ── Playhead clock ─────────────────────────────────────────────────────────
  const [pos, setPos] = createSignal(0);
  let raf = 0;
  const tick = () => { raf = requestAnimationFrame(tick); const t = player.now(); if (Math.abs(t - pos()) > 1e-4) setPos(t); };
  raf = requestAnimationFrame(tick);
  onCleanup(() => cancelAnimationFrame(raf));
  const playing = () => !!st() && !st()!.paused;

  // ── Transport ──────────────────────────────────────────────────────────────
  const clampT = (t: number) => Math.max(0, Math.min(dur() - frame() * 0.5, t));
  function seek(t: number, exact = true) {
    t = exact ? snapFrame(clampT(t), fps()) : clampT(t);
    player.expect(t);
    player.ctl(exact ? 'seek' : 'scrub', t);
  }
  const lastEnd = () => { const s = doc().segs; return s.length ? s[s.length - 1].b : dur(); };
  const firstStart = () => doc().segs[0]?.a ?? 0;
  function togglePlay() {
    if (!ready()) return;
    if (playing()) { player.ctl('pause'); return; }
    const t = pos();
    // From the end (or past it), start over at the first kept frame.
    if (t >= lastEnd() - frame() * 1.5 || t < firstStart() - frame() * 0.5) seek(firstStart());
    player.ctl('play');
  }
  function step(n: number) {
    if (playing()) player.ctl('pause');
    const from = snapFrame(pos(), fps());
    let t = from + n * frame();
    // Stepping from kept video jumps over removed parts, like playback does.
    const inGap = (x: number) => gaps(doc().segs, dur()).find((g) => x >= g.a - 1e-6 && x < g.b - 1e-6);
    const g = inGap(t);
    if (g && !inGap(from)) {
      const last = doc().segs[doc().segs.length - 1];
      if (n > 0) t = g.b < dur() - 1e-6 && last && g.a < last.b ? g.b : from;
      else t = g.a > 1e-6 ? g.a - frame() : from;
    }
    seek(t);
  }

  // Keep the backend's skip list (removed parts) in sync.
  createEffect(on([() => doc().segs, ready], ([segs]) => {
    if (!ready()) return;
    player.skips(gaps(segs, dur()).map((g) => [g.a, g.b] as [number, number]), segs.length ? segs[segs.length - 1].b : dur());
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
  // Colour, vignette, sharpening and the redaction boxes run in one mpv shader (fx.rs) whose
  // parameters update in well under a millisecond, so dragging a blur box or a slider is live.
  const [compare, setCompare] = createSignal(false);
  const cropOrigin = () => {
    const v = view();
    if (!st() || (v.x === 0 && v.y === 0 && Math.abs(v.w - W()) < 1 && Math.abs(v.h - H()) < 1)) return { x: 0, y: 0 };
    const s = toStorage(v, W(), H(), (st()!.rotate + doc().rotate) % 360);
    return { x: Math.round(Math.max(0, s.x)), y: Math.round(Math.max(0, s.y)) };
  };
  const fxSpec = createMemo(() => {
    const s = st();
    if (!s || !ready()) return null;
    const adj = adjustOf(doc());
    const off = compare();
    const v = view();
    const o = cropOrigin();
    const selId = tool() === 'annotate' ? (sel() as { kind: string; id?: number } | null)?.id : undefined;
    return {
      grade: off ? grade({ ...adj, exposure: 0, contrast: 0, saturation: 0, vibrance: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0 }) : grade(adj),
      vignette: off ? 0 : adj.vignette / 100,
      sharpen: off ? 0 : adj.sharpen / 100,
      view: [v.x, v.y, v.w, v.h] as [number, number, number, number],
      rot: Math.round(((s.rotate + doc().rotate) % 360) / 90),
      sw: s.width, sh: s.height, cx: o.x, cy: o.y,
      boxes: doc().anns.filter((a) => a.kind === 'blur' && Math.abs(a.w) > 2 && Math.abs(a.h) > 2)
        .map((a) => ({ start: a.start, end: a.end, always: a.id === selId, v: fxBox(a, W(), H()) })),
    };
  });
  // One update in flight at a time, latest wins: mpv applies a change at its next frame, so
  // queueing more than that only adds lag while dragging.
  let fxBusy = false, fxNext: ReturnType<typeof fxSpec> = null;
  const sendFx = (spec: NonNullable<ReturnType<typeof fxSpec>>) => {
    const id = player.id();
    if (id == null) { fxLast = ''; return; }
    fxBusy = true;
    const t0 = performance.now();
    invoke('vedit_fx', { id, spec, pos: untrack(pos) }).catch(() => {}).finally(() => {
      // Dev builds keep the round trips for the frame-timing harness.
      if (import.meta.env.DEV) ((window as unknown as { __vxFx?: number[][] }).__vxFx ??= []).push([t0, performance.now() - t0]);
      fxBusy = false;
      const n = fxNext;
      fxNext = null;
      if (n) sendFx(n);
    });
  };
  let fxLast = '';
  createEffect(on(fxSpec, (spec) => {
    if (!spec) return;
    // Most document edits (trims, text) don't touch the picture effects.
    const key = JSON.stringify(spec);
    if (key === fxLast) return;
    fxLast = key;
    if (fxBusy) fxNext = spec;
    else sendFx(spec);
  }));
  const adjust = () => adjustOf(doc());
  function setAdjust(p: Partial<Adjust>, asLive = false, look?: Doc['look']) {
    const next = { ...adjust(), ...p };
    const patch: Partial<Doc> = { adjust: next };
    if (look !== undefined) patch.look = look;
    if (asLive) live(patch); else commit(patch);
  }
  // ── Edits ──────────────────────────────────────────────────────────────────
  const commit = (patch: Partial<Doc>) => hist.commit({ ...doc(), ...patch });
  const live = (patch: Partial<Doc>) => hist.live({ ...doc(), ...patch });

  function split() {
    const t = snapFrame(pos(), fps());
    const segs = doc().segs;
    const i = segAt(segs, t);
    if (i < 0) return false;
    const s = segs[i];
    if (t - s.a < frame() * 0.5 || s.b - t < frame() * 0.5) return false;
    commit({ segs: [...segs.slice(0, i), { a: s.a, b: t }, { a: t, b: s.b }, ...segs.slice(i + 1)] });
    setSel({ kind: 'seg', i: i + 1 });
    return true;
  }
  /** I: the part under the playhead (or the next one) starts here. */
  function setIn() {
    const t = snapFrame(pos(), fps());
    const segs = doc().segs;
    let i = segAt(segs, t);
    if (i < 0) i = segs.findIndex((s) => s.a > t);
    if (i < 0) return;
    const minA = i > 0 ? segs[i - 1].b : 0;
    const a = Math.max(minA, Math.min(t, segs[i].b - frame()));
    commit({ segs: segs.map((s, k) => (k === i ? { a, b: s.b } : s)) });
  }
  /** O: the part under the playhead (or the previous one) ends after this frame. */
  function setOut() {
    const t = snapFrame(pos(), fps()) + frame();
    const segs = doc().segs;
    let i = segAt(segs, t - frame());
    if (i < 0) { for (let k = segs.length - 1; k >= 0; k--) if (segs[k].b <= t) { i = k; break; } }
    if (i < 0) return;
    const maxB = i < segs.length - 1 ? segs[i + 1].a : dur();
    const b = Math.min(maxB, Math.max(t, segs[i].a + frame()));
    commit({ segs: segs.map((s, k) => (k === i ? { a: s.a, b } : s)) });
  }
  function removeSeg(i: number) {
    const segs = doc().segs;
    if (segs.length <= 1) return false;
    commit({ segs: segs.filter((_, k) => k !== i) });
    setSel(null);
    return true;
  }
  /** Put a removed range back (merging with its neighbours). */
  function restoreGap(a: number, b: number) {
    const segs = [...doc().segs, { a, b }].sort((x, y) => x.a - y.a);
    const out: { a: number; b: number }[] = [];
    for (const s of segs) {
      const last = out[out.length - 1];
      if (last && s.a <= last.b + 1e-6) last.b = Math.max(last.b, s.b);
      else out.push({ ...s });
    }
    commit({ segs: out });
    setSel(null);
  }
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
  /** Style the next annotation of each kind starts with (the last one you set), kept across sessions. */
  const [defaults, setDefaults] = createSignal<Partial<Record<AnnKind, Partial<Ann>>>>((() => { try { return JSON.parse(localStorage.getItem('vx.annStyle') || '{}'); } catch { return {}; } })());
  function remember(kind: AnnKind, p: Partial<Ann>) {
    const keep = Object.fromEntries(Object.entries(p).filter(([k]) => (STYLE_KEYS[kind] as string[]).includes(k)));
    if (!Object.keys(keep).length) return;
    const d = { ...defaults(), [kind]: { ...(defaults()[kind] ?? {}), ...keep } };
    setDefaults(d);
    try { localStorage.setItem('vx.annStyle', JSON.stringify(d)); } catch { /* private mode */ }
  }
  function newAnn(kind: AnnKind, r: { x: number; y: number; w: number; h: number }): Ann {
    const t = snapFrame(pos(), fps());
    const segEnd = (() => { const i = segAt(doc().segs, t); return i >= 0 ? doc().segs[i].b : dur(); })();
    const end = Math.min(dur(), Math.max(t + 1, Math.min(t + 3, segEnd)));
    const sz = style().size || defaultSize(kind);
    const d = defaults()[kind] ?? {};
    const a: Ann = { id: annSeq++, kind, start: t, end, ...r, color: kind === 'blur' ? '#000000' : style().color, size: sz, text: kind === 'text' ? 'Text' : '', ...d };
    // Remembered sizes are relative to this picture: keep them sensible on a different resolution.
    if (d.size && (d.size > defaultSize(kind) * 4 || d.size < defaultSize(kind) / 4)) a.size = sz;
    if (kind === 'text') { const m = measureText(a.text, a.size, annSt(a).weight); a.w = m.w; a.h = m.h; }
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
  /** Style change on an annotation from the inspector: also what the next one of its kind gets. */
  function styleAnn(id: number, p: Partial<Ann>, asLive = false) {
    const a = annById(id);
    if (!a) return;
    patchAnn(id, p, asLive);
    remember(a.kind, p);
  }
  /** Arrow keys: move the selection by dx, dy screen px (picture px when zoomed out). */
  function nudge(dx: number, dy: number) {
    const a = selAnn();
    if (!a) return false;
    patchAnn(a.id, { x: a.x + dx, y: a.y + dy });
    return true;
  }
  function duplicate() {
    const a = selAnn();
    if (!a) return false;
    const off = Math.max(8, Math.round(Math.min(W(), H()) * 0.02));
    const b: Ann = { ...a, id: annSeq++, x: a.x + off, y: a.y + off };
    addAnn(b);
    return true;
  }
  /** Text being typed: its selection [start, end] (the caret when equal). */
  const [caret, setCaret] = createSignal<[number, number]>([0, 0]);
  /** The editing layer is mid-gesture (keeps heavy work for its end). */
  const [layerDrag, setLayerDrag] = createSignal(false);
  /** The editing layer window is up and answering. */
  const [layerOk, setLayerOk] = createSignal(false);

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

  return {
    path, player, st, ready, dur, fps, frame, hist, doc, edited, W, H, view,
    tool, setTool, sel, setSel, placing, setPlacing, editingText, setEditingText, style, setStyle, scrubbing, setScrubbing, cropDrag, setCropDrag,
    pos, playing, seek, togglePlay, step, split, setIn, setOut, removeSeg, restoreGap, deleteSel,
    rotate, setAspect, resetCrop, commit, live,
    newAnn, addAnn, annById, patchAnn, selAnn, visibleAt, defaultSize, outLength, lastEnd, firstStart,
    compare, setCompare, adjust, setAdjust, defaults, remember, styleAnn, nudge, duplicate, caret, setCaret, layerDrag, setLayerDrag, layerOk, setLayerOk, cropOrigin,
  };
}
export type Editor = ReturnType<typeof createEditor>;
