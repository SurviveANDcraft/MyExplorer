import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { invoke, listen } from '../../ipc/invoke';
import type { VideoCmd, VideoState } from '../../ipc/types';
import { trackSurface } from './surface';
import { isEditableVideo, openVideoEditor } from '../tools/video';

const store = {
  get(k: string, d: number) { try { const v = localStorage.getItem(k); return v == null ? d : Number(v); } catch { return d; } },
  set(k: string, v: number) { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } },
};
// Volume and mute carry over between previews (and launches).
const [volume, setVolume] = createSignal(store.get('mx.video.volume', 80));
const [muted, setMuted] = createSignal(store.get('mx.video.muted', 0) === 1);

const fmtTime = (t: number, long: boolean) => {
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const ss = String(s).padStart(2, '0');
  return long || h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};
const CODECS: [RegExp, string][] = [
  [/hevc|h\.?265/i, 'HEVC'], [/h\.?264|avc/i, 'H.264'], [/prores/i, 'ProRes'], [/av1/i, 'AV1'], [/vp9/i, 'VP9'], [/vp8/i, 'VP8'],
  [/dnx/i, 'DNxHD'], [/mpeg-?4|mpeg4/i, 'MPEG-4'], [/mpeg-?2/i, 'MPEG-2'], [/wmv|vc-?1/i, 'WMV'], [/cineform|cfhd/i, 'CineForm'],
];
const codecLabel = (c: string) => CODECS.find(([re]) => re.test(c))?.[1] ?? c.split(/[\s(]/)[0].toUpperCase();
const resLabel = (w: number, h: number) => {
  const l = Math.max(w, h), sh = Math.min(w, h);
  if (!l) return '';
  if (l >= 7000) return '8K';
  if (l >= 5000) return '5K';
  if (l >= 3800) return '4K';
  if (l >= 2500 && sh >= 1400) return '1440p';
  return `${sh >= 1070 && sh <= 1090 ? 1080 : sh >= 710 && sh <= 730 ? 720 : sh}p`;
};

const Glyph = (p: { d: string; size?: number }) => (
  <svg width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d={p.d} /></svg>
);
const PLAY = 'M4.5 2.9v10.2c0 .6.7 1 1.2.6l7.6-5.1a.75.75 0 0 0 0-1.2L5.7 2.3c-.5-.4-1.2 0-1.2.6Z';
const PAUSE = 'M4 2.5h2.5v11H4zM9.5 2.5H12v11H9.5z';
const REPLAY = 'M8 2.5a5.5 5.5 0 1 1-5.2 3.7l1.4.5A4 4 0 1 0 8 4v2L4.8 3.2 8 .5v2Z';
const VOL = 'M2 6h2.5L8 3v10L4.5 10H2zM10.2 5.2a4 4 0 0 1 0 5.6l-1-1a2.6 2.6 0 0 0 0-3.6zM12.3 3.1a7 7 0 0 1 0 9.8l-1-1a5.6 5.6 0 0 0 0-7.8z';
const MUTE = 'M2 6h2.5L8 3v10L4.5 10H2zM10 6l1 -1 1.5 1.5L14 5l1 1-1.5 1.5L15 9l-1 1-1.5-1.5L11 10l-1-1 1.5-1.5z';

export function VideoView(p: { path: string; mode: 'pane' | 'look'; onFail: () => void }) {
  let stage: HTMLDivElement | undefined;
  const [player, setPlayer] = createSignal<{ id: number; gen: number; hwnd: number } | null>(null);
  const [st, setSt] = createSignal<VideoState | null>(null);
  const [scrub, setScrub] = createSignal<number | null>(null);
  const [failed, setFailed] = createSignal<string | null>(null);
  const ctl = (cmd: VideoCmd, value?: number) => { const pl = player(); if (pl) invoke('video_control', { id: pl.id, cmd, value }).catch(() => {}); };

  let unlisten: (() => void) | undefined;
  onMount(async () => {
    unlisten = await listen('video-state', (s) => {
      const pl = player();
      if (!pl || s.id !== pl.id || s.gen !== pl.gen) return;
      setSt(s);
      if (s.error) { setFailed(s.error); p.onFail(); }
    });
    try {
      const opened = await invoke('video_open', { path: p.path, volume: volume(), muted: muted(), paused: false });
      if (disposed) { invoke('video_close', { id: opened.id }); return; }
      setPlayer(opened);
    } catch (e) {
      setFailed((e as { message?: string }).message ?? 'Unsupported');
      p.onFail();
    }
  });
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    unlisten?.();
    const pl = player();
    if (pl) invoke('video_close', { id: pl.id }).catch(() => {});
  });

  trackSurface(() => stage, p.mode, (r) => {
    const pl = player();
    if (pl) invoke('video_place', { id: pl.id, ...r, visible: r.visible && !failed() }).catch(() => {});
  }, () => !!player() && !failed());

  // Clicks on the video itself arrive from the native window.
  onMount(async () => {
    const off = await listen('surface-click', (c) => { if (player()?.hwnd === c.hwnd) ctl('toggle'); });
    onCleanup(off);
  });

  const onKey = (e: KeyboardEvent) => {
    if (p.mode !== 'look' || e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    const s = st();
    if (k === 'k') ctl('toggle');
    else if (k === 'j') ctl('skip', -5);
    else if (k === 'l') ctl('skip', 5);
    else if (k === 'm') toggleMute();
    else if (k === ',' && s?.paused) ctl('frame', -1);
    else if (k === '.' && s?.paused) ctl('frame', 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));

  const toggleMute = () => { const m = !muted(); setMuted(m); store.set('mx.video.muted', m ? 1 : 0); ctl('mute', m ? 1 : 0); };
  const setVol = (v: number) => {
    setVolume(v); store.set('mx.video.volume', v); ctl('volume', v);
    if (muted() && v > 0) toggleMute();
  };

  const dur = () => st()?.dur ?? 0;
  const pos = () => scrub() ?? st()?.pos ?? 0;
  const pct = () => (dur() ? Math.min(100, (pos() / dur()) * 100) : 0);
  let bar: HTMLDivElement | undefined;
  const seekAt = (e: PointerEvent) => {
    const b = bar!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)) * dur();
  };
  const onSeekDown = (e: PointerEvent) => {
    if (!dur()) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const t = seekAt(e);
    setScrub(t);
    ctl('scrub', t);
  };
  let lastScrub = 0;
  const onSeekMove = (e: PointerEvent) => {
    if (scrub() == null) return;
    const t = seekAt(e);
    setScrub(t);
    const now = performance.now();
    if (now - lastScrub > 40) { lastScrub = now; ctl('scrub', t); }
  };
  const onSeekUp = (e: PointerEvent) => {
    if (scrub() == null) return;
    ctl('seek', seekAt(e));
    // Keep showing the target until mpv reports the new position.
    setTimeout(() => setScrub(null), 120);
  };

  const meta = () => {
    const s = st();
    if (!s) return '';
    return [s.codec && codecLabel(s.codec), resLabel(s.width, s.height), s.fps ? `${Math.round(s.fps * 100) / 100} fps` : ''].filter(Boolean).join(' · ');
  };
  const long = () => dur() >= 3600;

  return (
    <div class={`vid vid-${p.mode}`}>
      <div class="vid-stage" ref={stage}>
        <Show when={failed()}>
          <div class="vid-msg">Can't play this video{failed() && failed() !== 'Unsupported' ? ` (${failed()})` : ''}</div>
        </Show>
      </div>
      <div class="vid-bar">
        <button class="vid-btn" aria-label={st()?.paused || st()?.ended ? 'Play' : 'Pause'} onClick={() => ctl('toggle')} disabled={!st()?.loaded}>
          <Glyph d={st()?.ended ? REPLAY : st()?.paused ? PLAY : PAUSE} />
        </button>
        <span class="vid-time num">{fmtTime(pos(), long())}</span>
        <div class="vid-seek" ref={bar} onPointerDown={onSeekDown} onPointerMove={onSeekMove} onPointerUp={onSeekUp} onPointerCancel={onSeekUp}
          classList={{ 'is-scrubbing': scrub() != null }} role="slider" aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(dur())} aria-valuenow={Math.round(pos())}>
          <div class="vid-seek-track"><div class="vid-seek-fill" style={{ width: `${pct()}%` }} /></div>
          <div class="vid-seek-knob" style={{ left: `${pct()}%` }} />
        </div>
        <span class="vid-time vid-dur num">{dur() ? fmtTime(dur(), long()) : '–:––'}</span>
        <div class="vid-vol">
          <button class="vid-btn" aria-label={muted() ? 'Unmute' : 'Mute'} onClick={toggleMute}><Glyph d={muted() || volume() === 0 ? MUTE : VOL} /></button>
          <input class="vid-vol-range" type="range" min="0" max="100" step="1" value={muted() ? 0 : volume()} aria-label="Volume"
            style={{ '--v': `${muted() ? 0 : volume()}%` }} onInput={(e) => setVol(Number(e.currentTarget.value))} />
        </div>
        <Show when={p.mode === 'look' && meta()}><span class="vid-meta">{meta()}</span></Show>
        <Show when={isEditableVideo(p.path)}>
          <button class="vid-btn" aria-label="Edit video" data-tip="Edit video: trim, crop, annotate" onClick={() => openVideoEditor(p.path)}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="4" cy="4.5" r="2" /><circle cx="4" cy="11.5" r="2" /><path d="M5.7 5.6 13.5 12M5.7 10.4 13.5 4" /></svg>
          </button>
        </Show>
      </div>
    </div>
  );
}
