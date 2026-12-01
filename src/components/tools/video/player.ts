// The editor's player: opens the file in libmpv (rendered under the page) and exposes its
// state, plus a smooth playhead clock that extrapolates between backend reports.
//
// Two clocks: source time (`now`, the frame of the original file on screen) and timeline time
// (`onow`, the position in the edited video). The backend plays the timeline's clips in order
// (see `ranges`) and reports both, plus the clip it is in.
import { createSignal, onCleanup } from 'solid-js';
import { invoke, listen } from '../../../ipc/invoke';
import type { VideoEditCmd, VideoEditState } from '../../../ipc/types';

export interface Player {
  id: () => number | null;
  st: () => VideoEditState | null;
  error: () => string | null;
  /** Source position, extrapolated while playing (call from rAF). */
  now: () => number;
  /** Timeline position, extrapolated while playing. */
  onow: () => number;
  /** Timeline clip being shown. */
  clipIdx: () => number;
  ctl: (cmd: VideoEditCmd, value?: number) => void;
  set: (name: 'video-crop' | 'video-rotate' | 'vf' | 'background-color', value: string) => void;
  place: (r: { x: number; y: number; w: number; h: number; visible: boolean }) => void;
  /** The timeline's clips (source ranges in play order) and the clip the playhead is in. */
  ranges: (r: [number, number][], clip: number) => void;
  /** Show source time t of timeline clip `clip` (o: its timeline time). */
  goto: (clip: number, t: number, o: number, exact: boolean) => void;
  /** Optimistic position after a local change, until the backend confirms it. */
  expect: (o: number, t: number, clip: number) => void;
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
  let expected: { o: number; t: number; clip: number; at: number } | null = null;
  let plan: { ranges: [number, number][]; offs: number[]; total: number } = { ranges: [], offs: [], total: 0 };

  const off = listen('vedit:state', (s) => {
    if (s.id !== id() || s.gen !== gen) return;
    recvAt = performance.now();
    // Confirmed only by the frame itself (a report for an earlier step a frame away doesn't count).
    const tol = Math.min(0.06, 0.4 / (s.fps > 1 ? s.fps : 30));
    if (expected && ((Math.abs(s.pos - expected.t) < tol && s.clip === expected.clip) || recvAt - expected.at > 1500)) expected = null;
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
  /** Seconds played since the last report (0 while paused). */
  const ahead = (s: VideoEditState) => (s.paused || !s.loaded ? 0 : Math.min(0.25, ((performance.now() - recvAt) / 1000) * (s.speed || 1)));
  const clipNow = () => expected?.clip ?? st()?.clip ?? 0;
  const p: Player = {
    id, st, error,
    clipIdx: clipNow,
    now() {
      const s = st();
      if (!s) return 0;
      if (expected) return expected.t;
      const r = plan.ranges[s.clip];
      if (!r) return Math.min(s.pos + ahead(s), s.dur);
      // Mid-jump to the next clip the old position is still reported: show the new clip's start.
      if (s.pos < r[0] - 0.3 || s.pos > r[1] + 0.3) return r[0];
      return Math.max(r[0], Math.min(s.pos + ahead(s), r[1]));
    },
    onow() {
      const s = st();
      if (!s) return 0;
      if (expected) return expected.o;
      const end = plan.total || s.dur;
      return Math.min(s.opos + ahead(s), end);
    },
    ctl: (cmd, value) => call((i) => invoke('vedit_control', { id: i, cmd, value })),
    set: (name, value) => call((i) => invoke('vedit_set', { id: i, name, value })),
    place: (r) => call((i) => invoke('vedit_place', { id: i, ...r })),
    ranges(r, clip) {
      let t = 0;
      plan = { ranges: r, offs: r.map(([a, b]) => { const o = t; t += b - a; return o; }), total: t };
      call((i) => invoke('vedit_ranges', { id: i, ranges: r, clip }));
    },
    goto(clip, t, o, exact) {
      expected = { o, t, clip, at: performance.now() };
      call((i) => invoke('vedit_goto', { id: i, clip, t, exact }));
    },
    expect: (o, t, clip) => { expected = { o, t, clip, at: performance.now() }; },
    osd: (ass, w, h) => call((i) => invoke('vedit_osd', { id: i, ass, w, h })),
    cursor: (css) => call((i) => invoke('vedit_cursor', { id: i, cursor: css })),
    clip: (holes) => call((i) => invoke('vedit_clip', { id: i, holes })),
  };
  return p;
}
