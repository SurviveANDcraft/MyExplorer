// Editor state and actions, independent of the UI that drives them.
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js';
import { createPlayer } from './player';
import {
  Ann, AnnKind, Aspect, aspectRatio, createHistory, Doc, emptyDoc, fitAspect, gaps, keptLength, Rect, rotAnn, rotRect,
  Rotation, segAt, snapFrame, toStorage,
} from './model';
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
    seek(snapFrame(pos(), fps()) + n * frame());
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
  // Blur boxes preview live through an mpv filter (the same blur the export burns in).
  createEffect(on([() => doc().anns, ready, () => doc().rotate], () => {
    if (!ready()) return;
    const blurs = doc().anns.filter((a) => a.kind === 'blur' && Math.abs(a.w) > 4 && Math.abs(a.h) > 4);
    if (!blurs.length) { player.set('vf', ''); return; }
    const sw = st()!.width, sh = st()!.height, rot = (st()!.rotate + doc().rotate) % 360;
    let g = '', cur = '';
    blurs.forEach((a, i) => {
      const r = toStorage({ x: Math.min(a.x, a.x + a.w), y: Math.min(a.y, a.y + a.h), w: Math.abs(a.w), h: Math.abs(a.h) }, W(), H(), rot);
      const x = Math.max(0, Math.round(r.x / 2) * 2), y = Math.max(0, Math.round(r.y / 2) * 2);
      const w = Math.max(2, Math.min(sw - x, Math.round(r.w / 2) * 2)), h = Math.max(2, Math.min(sh - y, Math.round(r.h / 2) * 2));
      const sigma = Math.min(64, Math.max(12, Math.min(w, h) / 5)).toFixed(1);
      const inp = cur ? `[${cur}]` : '';
      const out = i === blurs.length - 1 ? '' : `[o${i}]`;
      g += `${g ? ';' : ''}${inp}split=2[m${i}][s${i}];[s${i}]crop=${w}:${h}:${x}:${y},gblur=sigma=${sigma}:steps=3[b${i}];[m${i}][b${i}]overlay=${x}:${y}:enable='between(t,${a.start.toFixed(3)},${a.end.toFixed(3)})'${out}`;
      cur = `o${i}`;
    });
    player.set('vf', `lavfi=[${g}]`);
  }));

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
  function newAnn(kind: AnnKind, r: { x: number; y: number; w: number; h: number }): Ann {
    const t = snapFrame(pos(), fps());
    const segEnd = (() => { const i = segAt(doc().segs, t); return i >= 0 ? doc().segs[i].b : dur(); })();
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

  return {
    path, player, st, ready, dur, fps, frame, hist, doc, edited, W, H, view,
    tool, setTool, sel, setSel, placing, setPlacing, editingText, setEditingText, style, setStyle, scrubbing, setScrubbing,
    pos, playing, seek, togglePlay, step, split, setIn, setOut, removeSeg, restoreGap, deleteSel,
    rotate, setAspect, resetCrop, commit, live,
    newAnn, addAnn, annById, patchAnn, selAnn, visibleAt, defaultSize, outLength, lastEnd, firstStart,
  };
}
export type Editor = ReturnType<typeof createEditor>;
