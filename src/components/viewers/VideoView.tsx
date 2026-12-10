import { createEffect, createSignal, on, onCleanup, onMount, Show } from 'solid-js';
import { invoke, listen } from '../../ipc/invoke';
import type { AudioPeaks, VideoCmd, VideoState } from '../../ipc/types';
import { setSettings, settings } from '../../state/settings';
import type { MenuItem } from '../../state/ui';
import { trackSurface } from './surface';
import { isEditableVideo, openVideoEditor } from '../tools/video';
import { fmtTime, Glyph, keyItems, maximizeItem, MoreButton, MUTE, muted, PAUSE, PLAY, REPLAY, setMuted, setVolume, useLookSpace, usePeaks, VOL, volume, waveItem } from './media';
import { KeyStrip } from './KeyStrip';
import { useMusicKey } from './music';
import { Waveform } from './Waveform';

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
  useLookSpace(p.mode, () => { if (failed() || !player()) return false; ctl('toggle'); return true; });

  const toggleMute = () => { const m = !muted(); setMuted(m); ctl('mute', m ? 1 : 0); };
  const setVol = (v: number) => {
    setVolume(v); ctl('volume', v);
    if (muted() && v > 0) toggleMute();
  };

  const dur = () => st()?.dur ?? 0;
  const pos = () => scrub() ?? st()?.pos ?? 0;
  const pct = () => (dur() ? Math.min(100, (pos() / dur()) * 100) : 0);

  let lastScrub = 0;
  const seek = (t: number, phase: 'start' | 'move' | 'end') => {
    if (phase === 'start') { setScrub(t); ctl('scrub', t); return; }
    if (phase === 'move') {
      setScrub(t);
      const now = performance.now();
      if (now - lastScrub > 40) { lastScrub = now; ctl('scrub', t); }
      return;
    }
    ctl('seek', t);
    // Keep showing the target until mpv reports the new position.
    setTimeout(() => setScrub(null), 120);
  };
  let bar: HTMLDivElement | undefined;
  const seekAt = (e: PointerEvent) => {
    const b = bar!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)) * dur();
  };
  const onSeekDown = (e: PointerEvent) => {
    if (!dur()) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    seek(seekAt(e), 'start');
  };
  const onSeekMove = (e: PointerEvent) => { if (scrub() != null) seek(seekAt(e), 'move'); };
  const onSeekUp = (e: PointerEvent) => { if (scrub() != null) seek(seekAt(e), 'end'); };

  // Opt-in waveform: offered once mpv reports an audio track; hidden if the file has none.
  const hasAudio = () => !!st()?.audio;
  const peaks = usePeaks(() => (settings.previewWaveform && hasAudio() ? p.path : null), dur);
  const wave = () => { const s = peaks(); return typeof s === 'object' ? (s as AudioPeaks) : null; };
  const playing = () => { const s = st(); return !!s && !s.paused && !s.ended && !s.buffering && scrub() == null; };

  // Key: detected while the strip is shown; a key change is previewed by mpv (the saved copy
  // uses the high-quality engine).
  const keyState = useMusicKey(() => (hasAudio() ? p.path : null), () => settings.previewKey, dur);
  const [shift, setShift] = createSignal(0);
  const [focusKey, setFocusKey] = createSignal(0);
  createEffect(on([shift, player], ([st, pl]) => { if (pl) ctl('pitch', st); }, { defer: true }));
  const menuItems = (): MenuItem[] => [
    ...(hasAudio() && peaks() !== 'none' ? [waveItem()] : []),
    ...(hasAudio() ? keyItems(() => setFocusKey((n) => n + 1)) : []),
    ...(hasAudio() ? [{ sep: true } satisfies MenuItem] : []),
    maximizeItem(p.mode),
    ...(isEditableVideo(p.path) ? [{ sep: true }, { label: 'Edit video…', icon: 'video', run: () => openVideoEditor(p.path) } satisfies MenuItem] : []),
  ];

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
      <Show when={settings.previewKey && hasAudio()}>
        <KeyStrip path={p.path} mode={p.mode} state={keyState} pos={pos} dur={dur} onSeek={(t) => { ctl('seek', t); if (st()?.paused) ctl('play'); }}
          shift={shift} setShift={setShift} focusTick={focusKey} onClose={() => { setShift(0); setSettings('previewKey', false); }} />
      </Show>
      <Show when={settings.previewWaveform && wave()}>
        {(w) => <div class="wf-row"><Waveform peaks={w()} dur={dur} pos={pos} playing={playing} onSeek={seek} /></div>}
      </Show>
      <div class="vid-bar">
        <button class="vid-btn" aria-label={st()?.paused || st()?.ended ? 'Play' : 'Pause'} onClick={() => ctl('toggle')} disabled={!st()?.loaded}>
          <Glyph d={st()?.ended ? REPLAY : st()?.paused ? PLAY : PAUSE} />
        </button>
        <span class="vid-time num">{fmtTime(pos(), long())}</span>
        <Show when={!(settings.previewWaveform && wave())} fallback={<div class="vid-spacer" />}>
          <div class="vid-seek" ref={bar} onPointerDown={onSeekDown} onPointerMove={onSeekMove} onPointerUp={onSeekUp} onPointerCancel={onSeekUp}
            classList={{ 'is-scrubbing': scrub() != null }} role="slider" aria-label="Seek" aria-valuemin={0} aria-valuemax={Math.round(dur())} aria-valuenow={Math.round(pos())}>
            <div class="vid-seek-track"><div class="vid-seek-fill" style={{ width: `${pct()}%` }} /></div>
            <div class="vid-seek-knob" style={{ left: `${pct()}%` }} />
          </div>
        </Show>
        <span class="vid-time vid-dur num">{dur() ? fmtTime(dur(), long()) : '–:––'}</span>
        <div class="vid-vol">
          <button class="vid-btn" aria-label={muted() ? 'Unmute' : 'Mute'} onClick={toggleMute}><Glyph d={muted() || volume() === 0 ? MUTE : VOL} /></button>
          <input class="vid-vol-range" type="range" min="0" max="100" step="1" value={muted() ? 0 : volume()} aria-label="Volume"
            style={{ '--v': `${muted() ? 0 : volume()}%` }} onInput={(e) => setVol(Number(e.currentTarget.value))} />
        </div>
        <Show when={p.mode === 'look' && meta()}><span class="vid-meta">{meta()}</span></Show>
        <MoreButton items={menuItems} />
      </div>
    </div>
  );
}
