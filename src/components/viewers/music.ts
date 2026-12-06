// Music tools for the media preview: key names, the key analysis (cached, cancellable), live
// key-change preview, and saving a key-changed copy. UI in KeyStrip.tsx.
import { Accessor, createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js';
import { invoke, listen } from '../../ipc/invoke';
import type { AppError, KeyGuess, KeyReport } from '../../ipc/types';
import { revealPath } from '../../commands/actions';
import { toast, toastError, updateToast } from '../../state/ui';

// ── Names ───────────────────────────────────────────────────────────────────

// Conventional spellings: flats for the flat keys, sharps for the sharp ones.
const MAJOR = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const MINOR = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'B♭', 'B'];

export interface Key { tonic: number; minor: boolean }

export const tonicName = (k: Key) => (k.minor ? MINOR : MAJOR)[((k.tonic % 12) + 12) % 12];
export const keyName = (k: Key) => `${tonicName(k)} ${k.minor ? 'minor' : 'major'}`;
/** ASCII form for file names and tags ("F# major", "Bb minor"). */
export const keyFileName = (k: Key) => keyName(k).replace('♯', '#').replace('♭', 'b');
/** Camelot wheel code DJs mix by: C major = 8B, A minor = 8A. */
export function camelot(k: Key) {
  const major = k.minor ? (k.tonic + 3) % 12 : k.tonic;
  return `${((major * 7 + 7) % 12) + 1}${k.minor ? 'A' : 'B'}`;
}
/** Hue for a key, around the Camelot wheel (neighbouring keys look alike). */
export function keyHue(k: Key) {
  const n = parseInt(camelot(k), 10);
  return ((n - 1) * 30 + 200) % 360;
}
export const transpose = (k: Key, st: number): Key => ({ tonic: (((k.tonic + st) % 12) + 12) % 12, minor: k.minor });
export const sameKey = (a: Key | null | undefined, b: Key | null | undefined) => !!a && !!b && a.tonic === b.tonic && a.minor === b.minor;
export const fmtShift = (st: number) => (st > 0 ? `+${st}` : st < 0 ? `−${-st}` : '0');
/** How a relation reads next to the main key: "or C major (relative)". */
export function relation(a: Key, b: Key) {
  if (a.tonic === b.tonic) return 'parallel';
  const rel = a.minor ? (a.tonic + 3) % 12 === b.tonic : (b.tonic + 3) % 12 === a.tonic;
  if (a.minor !== b.minor && rel) return 'relative';
  return 'neighbour';
}
export const pct = (g: KeyGuess) => `${Math.round(g.confidence * 100)}%`;

// ── Analysis ────────────────────────────────────────────────────────────────

export type KeyState =
  | { s: 'idle' }
  | { s: 'loading'; frac: number | null }
  | { s: 'done'; r: KeyReport }
  | { s: 'error'; msg: string };

/**
 * The key report for `path`. A cached report shows at once (even before it's asked for, so a
 * known key is never "unknown"); otherwise it's analysed while `want()` is true. A request this
 * view no longer needs (another file, strip closed, view gone) is cancelled in the backend.
 */
export function useMusicKey(path: Accessor<string | null>, want: Accessor<boolean>, dur: Accessor<number>): Accessor<KeyState> {
  const [state, setState] = createSignal<KeyState>({ s: 'idle' });
  const file = createMemo(path);
  // Only whether the duration is known matters here (it's sent for progress on long files).
  const known = createMemo(() => dur() > 0);
  createEffect(on(file, (p) => {
    setState({ s: 'idle' });
    if (!p) return;
    let live = true;
    invoke('music_key_cached', { path: p }).then((r) => { if (live && r && state().s !== 'done') setState({ s: 'done', r }); }, () => {});
    onCleanup(() => { live = false; });
  }));
  createEffect(on([file, want, known], ([p, w]) => {
    if (!p || !w) return;
    const st = state();
    if (st.s === 'done' || st.s === 'error') return;
    let pending = true;
    setState({ s: 'loading', frac: null });
    let off: (() => void) | undefined;
    listen('music-key:progress', (e) => { if (pending && e.path === p) setState({ s: 'loading', frac: e.frac }); }).then((f) => { if (pending) off = f; else f(); });
    invoke('music_key', { path: p, duration: dur() || null }).then(
      (r) => { if (pending) { pending = false; off?.(); setState({ s: 'done', r }); } },
      (e) => {
        if (!pending) return;
        pending = false; off?.();
        const err = e as AppError;
        if (err.code !== 'cancelled') setState({ s: 'error', msg: err.code === 'unsupported' ? err.message : 'Couldn’t analyse the sound' });
      },
    );
    onCleanup(() => {
      if (!pending) return;
      pending = false; off?.();
      invoke('music_key_cancel', { path: p }).catch(() => {});
    });
  }, { defer: false }));
  return state;
}

/** The section (or whole-file result) playing at `t`. */
export function keyAt(r: KeyReport, t: number) {
  if (!r.sections.length) return { i: -1, res: r as { key: KeyGuess | null; alt: KeyGuess | null } };
  let i = r.sections.findIndex((s) => t < s.end);
  if (i < 0) i = r.sections.length - 1;
  return { i, res: r.sections[i] };
}

// ── Live preview (audio files: <audio> → Web Audio → Signalsmith worklet) ─────

type StretchModule = typeof import('../../vendor/signalsmith-stretch.mjs');

/**
 * Routes an <audio> element through a pitch shifter while the shift is non-zero; at zero it's a
 * straight wire (no latency, no colouring). Built lazily on the first shift.
 */
export class PitchPreview {
  private ctx: AudioContext | null = null;
  private src: MediaElementAudioSourceNode | null = null;
  private node: Awaited<ReturnType<StretchModule['default']>> | null = null;
  private building: Promise<void> | null = null;
  private wired: 'direct' | 'stretch' | null = null;
  private want = 0;
  private dead = false;

  constructor(private el: HTMLAudioElement) {}

  private async build() {
    const [{ default: create }, { default: url }] = await Promise.all([
      import('../../vendor/signalsmith-stretch.mjs'),
      import('../../vendor/signalsmith-stretch.mjs?url'),
    ]);
    if (this.dead) return;
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    // Register the processor from our own origin (the library's default is a blob: URL, which the CSP blocks).
    await ctx.audioWorklet.addModule(url);
    const node = await create(ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    if (this.dead) { void ctx.close(); return; }
    this.ctx = ctx;
    this.node = node;
    this.src = ctx.createMediaElementSource(this.el);
    await node.start();
  }

  /** Move the pitch by `st` semitones (0 = original). Resolves once it's audible. */
  async set(st: number) {
    this.want = st;
    if (!st && !this.src) return; // never routed: nothing to undo
    this.building ??= this.build();
    await this.building;
    const { ctx, src, node } = this;
    if (!ctx || !src || !node || this.dead) return;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const target = this.want ? 'stretch' : 'direct';
    await node.schedule({ semitones: this.want, tonalityHz: 8000 });
    if (target === this.wired) return;
    src.disconnect();
    node.disconnect();
    if (target === 'stretch') { src.connect(node); node.connect(ctx.destination); } else src.connect(ctx.destination);
    this.wired = target;
  }

  dispose() {
    this.dead = true;
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}

// ── Save a key-changed copy ─────────────────────────────────────────────────

let jobSeq = Date.now() % 1e6;

export interface ShiftJob { job: number; frac: Accessor<number>; done: Promise<string | null>; cancel: () => void }

/** Start saving a copy of `path` moved by `st` semitones; progress and the result toast are handled here. */
export function saveShifted(path: string, st: number, label: string): ShiftJob {
  const job = ++jobSeq;
  const [frac, setFrac] = createSignal(0);
  let off: (() => void) | undefined;
  let finished = false;
  void listen('music-shift:progress', (e) => { if (e.job === job) setFrac(e.frac); }).then((f) => { if (finished) f(); else off = f; });
  // Long files get a progress toast too (the button may scroll away or the preview may close).
  let tid = 0;
  const slow = setTimeout(() => {
    if (!finished) tid = toast({ kind: 'progress', text: `Changing key to ${label}…`, progress: frac(), action: { label: 'Cancel', run: () => cancel() } });
  }, 1500);
  const tick = setInterval(() => { if (tid) updateToast(tid, { progress: frac() }); }, 200);
  const cancel = () => { invoke('music_shift_cancel', { job }).catch(() => {}); };
  const done = invoke('music_shift', { job, path, semitones: st, label }).then(
    (out) => {
      const name = out.split('\\').pop() ?? out;
      const ok = { kind: 'success' as const, text: `Saved “${name}”`, action: { label: 'Show in folder', run: () => revealPath(out) } };
      if (tid) updateToast(tid, { ...ok, progress: undefined }, 6000); else toast(ok, 6000);
      return out;
    },
    (e) => {
      const err = e as AppError;
      if (err.code === 'cancelled') { if (tid) updateToast(tid, { kind: 'info', text: 'Key change cancelled', progress: undefined, action: undefined }, 2500); }
      else if (tid) updateToast(tid, { kind: 'error', text: 'Couldn’t save the copy', detail: err.message, progress: undefined, action: undefined }, 7000);
      else toastError(e, 'Couldn’t save the copy');
      return null;
    },
  ).finally(() => { finished = true; off?.(); clearTimeout(slow); clearInterval(tick); });
  return { job, frac, done, cancel };
}
