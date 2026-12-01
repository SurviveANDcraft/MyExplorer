// Shared bits of the preview's media players (video through mpv, audio through <audio>):
// remembered volume, glyphs, time format, and the opt-in waveform (toggle + peaks loading).
import { Accessor, createEffect, createMemo, createSignal, on, onCleanup } from 'solid-js';
import { invoke } from '../../ipc/invoke';
import type { AppError, AudioPeaks } from '../../ipc/types';
import { setSettings, settings } from '../../state/settings';

const store = {
  get(k: string, d: number) { try { const v = localStorage.getItem(k); return v == null ? d : Number(v); } catch { return d; } },
  set(k: string, v: number) { try { localStorage.setItem(k, String(v)); } catch { /* private mode */ } },
};
// Volume and mute carry over between previews (and launches).
const [volume, setVolumeSig] = createSignal(store.get('mx.video.volume', 80));
const [muted, setMutedSig] = createSignal(store.get('mx.video.muted', 0) === 1);
export { muted, volume };
export const setMuted = (m: boolean) => { setMutedSig(m); store.set('mx.video.muted', m ? 1 : 0); };
export const setVolume = (v: number) => { setVolumeSig(v); store.set('mx.video.volume', v); };

export const fmtTime = (t: number, long: boolean) => {
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const ss = String(s).padStart(2, '0');
  return long || h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
};

export const Glyph = (p: { d: string; size?: number }) => (
  <svg width={p.size ?? 16} height={p.size ?? 16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d={p.d} /></svg>
);
export const PLAY = 'M4.5 2.9v10.2c0 .6.7 1 1.2.6l7.6-5.1a.75.75 0 0 0 0-1.2L5.7 2.3c-.5-.4-1.2 0-1.2.6Z';
export const PAUSE = 'M4 2.5h2.5v11H4zM9.5 2.5H12v11H9.5z';
export const REPLAY = 'M8 2.5a5.5 5.5 0 1 1-5.2 3.7l1.4.5A4 4 0 1 0 8 4v2L4.8 3.2 8 .5v2Z';
export const VOL = 'M2 6h2.5L8 3v10L4.5 10H2zM10.2 5.2a4 4 0 0 1 0 5.6l-1-1a2.6 2.6 0 0 0 0-3.6zM12.3 3.1a7 7 0 0 1 0 9.8l-1-1a5.6 5.6 0 0 0 0-7.8z';
export const MUTE = 'M2 6h2.5L8 3v10L4.5 10H2zM10 6l1 -1 1.5 1.5L14 5l1 1-1.5 1.5L15 9l-1 1-1.5-1.5L11 10l-1-1 1.5-1.5z';
const WAVE = 'M1.6 6.6h1.5v2.8H1.6zM4.5 4.2H6v7.6H4.5zM7.3 1.8h1.5v12.4H7.3zM10.1 4.8h1.5v6.4h-1.5zM13 6.2h1.5v3.6H13z';

/** Small switch in the player bar: the waveform seek bar, remembered across files and launches. */
export function WaveToggle() {
  const on = () => settings.previewWaveform;
  return (
    <button class="vid-btn wf-toggle" classList={{ on: on() }} aria-pressed={on()} aria-label={on() ? 'Hide waveform' : 'Show waveform'}
      data-tip={on() ? 'Hide waveform' : 'Show waveform'} onClick={() => setSettings('previewWaveform', !on())}>
      <Glyph d={WAVE} />
    </button>
  );
}

/** Buckets per second for a file this long: about 4 000–8 000 buckets, from a fixed set so the backend cache hits. */
const perSecondFor = (dur: number) => [100, 50, 20, 10, 5, 2, 1, 0.5].find((ps) => ps * dur <= 8000) ?? 0.25;

export type PeaksState = 'idle' | 'loading' | 'none' | AudioPeaks;

/**
 * Peaks for `path` while `want()` is true and the duration is known. A request this view no
 * longer needs (another file, waveform switched off, view closed) is cancelled in the backend.
 * 'none': no audio, or the peaks failed; the waveform is simply not offered for this file.
 */
export function usePeaks(path: Accessor<string | null>, dur: Accessor<number>): Accessor<PeaksState> {
  const [state, setState] = createSignal<PeaksState>('idle');
  // Memos: the callers derive these from player state that updates several times a second;
  // the request must restart only when the file or the resolution really changes.
  const file = createMemo(path);
  const ps = createMemo(() => (dur() > 0 ? perSecondFor(dur()) : 0));
  createEffect(on([file, ps], ([p, perSecond]) => {
    if (!p || !perSecond) { if (state() !== 'none') setState('idle'); return; }
    if (state() === 'none') return;
    let pending = true;
    setState('loading');
    invoke('audio_peaks', { path: p, perSecond }).then(
      (r) => { if (pending) { pending = false; setState(r.peaks.length && r.peaks[0].length ? r : 'none'); } },
      (e) => { if (pending) { pending = false; if ((e as AppError).code !== 'cancelled') setState('none'); } },
    );
    onCleanup(() => {
      if (!pending) return;
      pending = false;
      invoke('audio_peaks_cancel', { path: p, perSecond }).catch(() => {});
    });
  }));
  return state;
}
