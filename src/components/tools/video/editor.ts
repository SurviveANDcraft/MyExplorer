// Editor state and actions, independent of the UI that drives them.
import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from 'solid-js';
import { createPlayer } from './player';
import {
  Ann, AnnKind, Aspect, aspectRatio, createHistory, Doc, emptyDoc, fitAspect, keptLength, Rect, rotAnn, rotRect,
  Rotation, snapFrame, toStorage,
} from './model';
import { layout, moved, newClipId, toSource, totalOf } from './clips';
import { measureText } from './render';
import { invoke, listen } from '../../../ipc/invoke';
import type { AClip, Adjust } from './model';
import type { AudioPeaks } from '../../../ipc/types';
import { adjustOf, fxBox, grade, STYLE_KEYS, st as annSt } from './style';

export type Tool = 'trim' | 'crop' | 'annotate';
export type Sel = { kind: 'seg'; i: number } | { kind: 'gap'; a: number; b: number } | { kind: 'ann'; id: number } | { kind: 'aclip'; id: number } | null;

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
    return {
      grade: off ? grade({ ...adj, exposure: 0, contrast: 0, saturation: 0, vibrance: 0, temperature: 0, tint: 0, highlights: 0, shadows: 0 }) : grade(adj),
      vignette: off ? 0 : adj.vignette / 100,
      sharpen: off ? 0 : adj.sharpen / 100,
      view: [v.x, v.y, v.w, v.h] as [number, number, number, number],
      rot: Math.round(((s.rotate + doc().rotate) % 360) / 90),
      sw: s.width, sh: s.height, cx: o.x, cy: o.y,
      boxes: doc().anns.filter((a) => a.kind === 'blur' && Math.abs(a.w) > 2 && Math.abs(a.h) > 2)
        .map((a) => ({ start: a.start, end: a.end, v: fxBox(a, W(), H()) })),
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
    if (s.kind === 'aclip') return removeAClip(s.id);
    return false;
  }

  // ── Sound ──────────────────────────────────────────────────────────────────
  // Linked (doc.audio missing), the sound is the video clips' own and follows every edit.
  // Detached, it is its own clips (source range, timeline place, gain), moved and trimmed freely;
  // video edits leave them alone. Gaps are silence, overlaps mix (audio.rs mixes them, for the
  // preview and the export alike).
  const hasAudio = () => !!st()?.audio;
  const detached = () => !!doc().audio;
  /** The sound as clips in timeline time: the detached clips, or the video clips' own sound. */
  const aclips = createMemo((): AClip[] => doc().audio ?? clips().map((c) => ({ id: -c.id, a: c.a, b: c.b, o: c.o })));
  const aclipById = (id: number) => doc().audio?.find((c) => c.id === id);
  const selAClip = () => { const s = sel(); return s?.kind === 'aclip' ? aclipById(s.id) ?? null : null; };
  function detachAudio() {
    if (detached() || !hasAudio()) return;
    commit({ audio: clips().map((c) => ({ id: newClipId(), a: c.a, b: c.b, o: c.o })) });
  }
  function relinkAudio() {
    if (!detached()) return;
    batch(() => {
      commit({ audio: null });
      if (sel()?.kind === 'aclip') setSel(null);
    });
  }
  const patchAClip = (id: number, p: Partial<AClip>, asLive = false) => {
    const audio = doc().audio?.map((c) => (c.id === id ? { ...c, ...p } : c));
    if (!audio) return;
    if (asLive) live({ audio }); else commit({ audio });
  };
  function removeAClip(id: number) {
    const audio = doc().audio;
    if (!audio?.some((c) => c.id === id)) return false;
    batch(() => { commit({ audio: audio.filter((c) => c.id !== id) }); setSel(null); });
    return true;
  }
  /** S with a sound clip selected: split it at the playhead; the right half is selected. */
  function splitAClip(id: number) {
    const audio = doc().audio, c = aclipById(id);
    if (!audio || !c) return false;
    const t = snapFrame(opos(), fps());
    if (t - c.o < frame() * 0.5 || c.o + (c.b - c.a) - t < frame() * 0.5) return false;
    const s = c.a + (t - c.o), nid = newClipId();
    const i = audio.indexOf(c);
    batch(() => {
      commit({ audio: [...audio.slice(0, i), { ...c, b: s }, { ...c, id: nid, a: s, o: t }, ...audio.slice(i + 1)] });
      setSel({ kind: 'aclip', id: nid });
    });
    return true;
  }
  /** Where a sound clip plays in sync with the picture (the video clip with its footage nearest
   *  to it), and how far it is from there (seconds; null when its footage isn't in the video). */
  function syncOf(c: AClip): { o: number; off: number } | null {
    let best: { o: number; off: number } | null = null;
    for (const v of clips()) {
      if (Math.min(v.b, c.b) - Math.max(v.a, c.a) < frame() * 0.5) continue;
      const o = v.o + (c.a - v.a), off = c.o - o;
      if (!best || Math.abs(off) < Math.abs(best.off)) best = { o, off };
    }
    return best;
  }
  /** A sound clip is being dragged (the preview's mix is rebuilt when it ends). */
  const [audioDrag, setAudioDrag] = createSignal(false);
  // The preview's sound: the channel mapping, and (detached) the mix of the clips.
  let audioKey = '', audioTimer = 0, audioAt = 0;
  createEffect(() => {
    const id = player.id();
    if (id == null || !ready() || !hasAudio() || audioDrag()) return;
    const d = doc();
    const spec = {
      id, src: path, total: total(), channels: d.channels ?? 'stereo', balance: d.balance ?? 0,
      clips: d.audio ? d.audio.map((c) => ({ a: c.a, b: c.b, o: c.o, vol: c.mute ? 0 : c.vol ?? 1 })) : null,
    };
    const key = JSON.stringify(spec);
    if (key === audioKey) return;
    audioKey = key;
    // A slider drag changes it many times a second: at most every 120 ms, the last one always.
    clearTimeout(audioTimer);
    const go = () => { audioAt = performance.now(); invoke('vedit_audio', spec).catch(() => {}); };
    const wait = 120 - (performance.now() - audioAt);
    if (wait <= 0) go(); else audioTimer = window.setTimeout(go, wait);
  });
  onCleanup(() => clearTimeout(audioTimer));
  /** Preparing the detached sound (the first time, its PCM copy is made). */
  const [audioState, setAudioState] = createSignal<{ ready: boolean; error: string | null }>({ ready: true, error: null });
  const offAudio = listen('vedit:audio', (s) => { if (s.id === player.id()) setAudioState({ ready: s.ready, error: s.error }); });
  onCleanup(() => { offAudio.then((f) => f()).catch(() => {}); });
  /** The source's waveform (peaks per channel, source time), loaded once. */
  const [peaks, setPeaks] = createSignal<AudioPeaks | null>(null);
  createEffect(on([ready, hasAudio], ([r, a]) => {
    if (!r || !a || peaks()) return;
    const perSecond = Math.min(400, Math.max(50, Math.floor(300_000 / Math.max(1, dur()))));
    invoke('audio_peaks', { path, perSecond }).then((p) => setPeaks(p)).catch(() => {});
  }));
  /** The source is mono (channel options don't apply). */
  const mono = () => peaks()?.channels === 1;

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
    const segEnd = (() => { const c = clips()[clipIdx()]; return c && t >= c.a - 1e-6 && t < c.b ? c.b : dur(); })();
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
  function duplicateAnn() {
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

  const api = {
    path, player, st, ready, dur, fps, frame, hist, doc, edited, W, H, view,
    tool, setTool, sel, setSel, placing, setPlacing, editingText, setEditingText, style, setStyle, scrubbing, setScrubbing, cropDrag, setCropDrag,
    pos, opos, clipIdx, clips, total, playing, seek, togglePlay, step, split, setIn, setOut, removeSeg, moveClip, duplicate, restoreGap, deleteSel,
    rotate, setAspect, resetCrop, commit, live,
    newAnn, addAnn, annById, patchAnn, selAnn, visibleAt, defaultSize, outLength, lastEnd, firstStart,
    compare, setCompare, adjust, setAdjust, defaults, remember, styleAnn, nudge, duplicateAnn, caret, setCaret, layerDrag, setLayerDrag, layerOk, setLayerOk, cropOrigin,
    hasAudio, detached, aclips, aclipById, selAClip, detachAudio, relinkAudio, patchAClip, removeAClip, splitAClip, syncOf, audioDrag, setAudioDrag,
    audioState, peaks, mono,
  };
  // Dev builds: reachable from DevTools (and the timeline tests).
  if (import.meta.env.DEV) (window as unknown as { __vx?: unknown }).__vx = api;
  return api;
}
export type Editor = ReturnType<typeof createEditor>;
