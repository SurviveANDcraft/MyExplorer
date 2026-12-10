// Audio preview: the file's artwork/icon, the opt-in waveform, and the same player bar as video.
import { createEffect, createSignal, JSX, on, onCleanup, onMount, Show } from 'solid-js';
import type { AudioPeaks } from '../../ipc/types';
import { setSettings, settings } from '../../state/settings';
import type { MenuItem } from '../../state/ui';
import { toastError } from '../../state/ui';
import { fmtTime, Glyph, keyItems, maximizeItem, MoreButton, MUTE, muted, PAUSE, PLAY, REPLAY, setMuted, setVolume, useLookSpace, usePeaks, VOL, volume, waveItem } from './media';
import { KeyStrip } from './KeyStrip';
import { PitchPreview, useMusicKey } from './music';
import { Waveform } from './Waveform';

export function AudioView(p: { path: string; src: string; mode: 'pane' | 'look'; art: () => JSX.Element; onFail: () => void }) {
  let el!: HTMLAudioElement;
  const [dur, setDur] = createSignal(0);
  const [time, setTime] = createSignal(0);
  const [paused, setPaused] = createSignal(true);
  const [ended, setEnded] = createSignal(false);
  const [ready, setReady] = createSignal(false);
  const [scrub, setScrub] = createSignal<number | null>(null);

  const applyVolume = () => { el.volume = Math.max(0, Math.min(1, volume() / 100)); el.muted = muted(); };
  onMount(() => {
    applyVolume();
    el.play().catch(() => {});
  });
  onCleanup(() => { el.pause(); el.removeAttribute('src'); el.load(); });

  // Key: detected while the strip is shown; a key change plays live through Web Audio.
  const keyState = useMusicKey(() => p.path, () => settings.previewKey, dur);
  const [shift, setShift] = createSignal(0);
  const [focusKey, setFocusKey] = createSignal(0);
  let pitch: PitchPreview | undefined;
  createEffect(on(shift, (st) => {
    if (!st && !pitch) return;
    pitch ??= new PitchPreview(el);
    pitch.set(st).catch((e) => { toastError(e, 'Couldn’t preview the key change'); });
  }, { defer: true }));
  onCleanup(() => pitch?.dispose());
  const menuItems = (): MenuItem[] => [
    ...(peaks() !== 'none' ? [waveItem()] : []),
    ...keyItems(() => setFocusKey((n) => n + 1)),
    { sep: true },
    maximizeItem(p.mode),
  ];

  const toggle = () => { if (!ready()) return; if (el.paused || el.ended) void el.play().catch(() => {}); else el.pause(); };
  const toggleMute = () => { setMuted(!muted()); applyVolume(); };
  const setVol = (v: number) => { setVolume(v); if (muted() && v > 0) setMuted(false); applyVolume(); };
  const seekTo = (t: number) => { if (dur()) { el.currentTime = Math.max(0, Math.min(dur(), t)); setTime(el.currentTime); } };

  const onKey = (e: KeyboardEvent) => {
    if (p.mode !== 'look' || e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === 'k') toggle();
    else if (k === 'j') seekTo(el.currentTime - 5);
    else if (k === 'l') seekTo(el.currentTime + 5);
    else if (k === 'm') toggleMute();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));
  useLookSpace(p.mode, () => { if (!ready()) return false; toggle(); return true; });

  const pos = () => scrub() ?? time();
  const pct = () => (dur() ? Math.min(100, (pos() / dur()) * 100) : 0);
  const seek = (t: number, phase: 'start' | 'move' | 'end') => {
    if (phase === 'end') { seekTo(t); setScrub(null); return; }
    setScrub(t);
    seekTo(t); // <audio> seeks are instant: hear where you drag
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

  const peaks = usePeaks(() => (settings.previewWaveform ? p.path : null), dur);
  const wave = () => { const s = peaks(); return typeof s === 'object' ? (s as AudioPeaks) : null; };
  const showWave = () => settings.previewWaveform && !!wave();
  const playing = () => !paused() && !ended() && scrub() == null;
  const long = () => dur() >= 3600;

  return (
    <div class={`aud aud-${p.mode}`} classList={{ 'has-wave': showWave() }}>
      <audio ref={el} src={p.src} preload="auto" crossOrigin="anonymous"
        onLoadedMetadata={() => { setDur(Number.isFinite(el.duration) ? el.duration : 0); setReady(true); }}
        onDurationChange={() => setDur(Number.isFinite(el.duration) ? el.duration : 0)}
        onTimeUpdate={() => setTime(el.currentTime)}
        onPlay={() => { setPaused(false); setEnded(false); }} onPause={() => setPaused(true)} onEnded={() => { setEnded(true); setPaused(true); }}
        onSeeked={() => setTime(el.currentTime)}
        onError={() => p.onFail()} />
      <div class="aud-art">{p.art()}</div>
      <Show when={settings.previewKey}>
        <KeyStrip path={p.path} mode={p.mode} state={keyState} pos={pos} dur={dur} onSeek={(t) => { seekTo(t); if (el.paused) void el.play().catch(() => {}); }}
          shift={shift} setShift={setShift} focusTick={focusKey} onClose={() => { setShift(0); setSettings('previewKey', false); }} />
      </Show>
      <Show when={showWave() && wave()}>
        {(w) => <div class="wf-row"><Waveform peaks={w()} dur={dur} pos={pos} playing={playing} onSeek={seek} /></div>}
      </Show>
      <div class="vid-bar aud-bar">
        <button class="vid-btn" aria-label={paused() || ended() ? 'Play' : 'Pause'} onClick={toggle} disabled={!ready()}>
          <Glyph d={ended() ? REPLAY : paused() ? PLAY : PAUSE} />
        </button>
        <span class="vid-time num">{fmtTime(pos(), long())}</span>
        <Show when={!showWave()} fallback={<div class="vid-spacer" />}>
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
        <MoreButton items={menuItems} />
      </div>
    </div>
  );
}
