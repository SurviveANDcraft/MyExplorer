// The editor's player: opens the file in libmpv (rendered under the page) and exposes its
// state, plus a smooth playhead clock that extrapolates between backend reports.
import { createSignal, onCleanup } from 'solid-js';
import { invoke, listen } from '../../../ipc/invoke';
import type { VideoEditCmd, VideoEditState } from '../../../ipc/types';

export interface Player {
  id: () => number | null;
  st: () => VideoEditState | null;
  error: () => string | null;
  /** Current position, extrapolated while playing (call from rAF). */
  now: () => number;
  ctl: (cmd: VideoEditCmd, value?: number) => void;
  set: (name: 'video-crop' | 'video-rotate' | 'vf' | 'background-color', value: string) => void;
  place: (r: { x: number; y: number; w: number; h: number; visible: boolean }) => void;
  skips: (gaps: [number, number][], end: number) => void;
  /** Optimistic position after a local seek, until the backend confirms it. */
  expect: (t: number) => void;
  /** Editing chrome drawn by mpv (ASS events in video-window px); '' clears it. */
  osd: (ass: string, w: number, h: number) => void;
  cursor: (css: string) => void;
  /** Holes (video-window px) where page popups show through. */
  clip: (holes: [number, number, number, number][]) => void;
}

export function createPlayer(path: string): Player {
  const [id, setId] = createSignal<number | null>(null);
  const [st, setSt] = createSignal<VideoEditState | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let gen = 0, recvAt = 0, disposed = false;
  let expected: { t: number; at: number } | null = null;

  const off = listen('vedit:state', (s) => {
    if (s.id !== id() || s.gen !== gen) return;
    recvAt = performance.now();
    if (expected && (Math.abs(s.pos - expected.t) < 0.06 || recvAt - expected.at > 1500)) expected = null;
    setSt(s);
    if (s.error) setError(s.error);
  });
  (async () => {
    try {
      await off;
      const o = await invoke('vedit_open', { path });
      if (disposed) { invoke('vedit_close', { id: o.id }).catch(() => {}); return; }
      gen = o.gen;
      setId(o.id);
    } catch (e) {
      setError((e as { message?: string }).message ?? "Couldn't open this video");
    }
  })();
  onCleanup(() => {
    disposed = true;
    off.then((f) => f()).catch(() => {});
    const i = id();
    if (i != null) invoke('vedit_close', { id: i }).catch(() => {});
  });

  const call = <T>(f: (i: number) => Promise<T>) => { const i = id(); if (i != null) f(i).catch(() => {}); };
  return {
    id, st, error,
    now() {
      const s = st();
      if (!s) return 0;
      if (expected) return expected.t;
      if (s.paused || !s.loaded) return s.pos;
      const t = s.pos + ((performance.now() - recvAt) / 1000) * (s.speed || 1);
      // Never run ahead of the next report by more than a couple of frames.
      return Math.min(t, s.pos + 0.25, s.dur);
    },
    ctl: (cmd, value) => call((i) => invoke('vedit_control', { id: i, cmd, value })),
    set: (name, value) => call((i) => invoke('vedit_set', { id: i, name, value })),
    place: (r) => call((i) => invoke('vedit_place', { id: i, ...r })),
    skips: (gaps, end) => call((i) => invoke('vedit_skips', { id: i, gaps, end })),
    expect: (t) => { expected = { t, at: performance.now() }; },
    osd: (ass, w, h) => call((i) => invoke('vedit_osd', { id: i, ass, w, h })),
    cursor: (css) => call((i) => invoke('vedit_cursor', { id: i, cursor: css })),
    clip: (holes) => call((i) => invoke('vedit_clip', { id: i, holes })),
  };
}
