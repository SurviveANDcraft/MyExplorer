// Key strip: a row above the player bar (never over the picture — a native video window would
// cover it) with the detected key, where it changes (several songs, modulations), and a key
// change you hear live and can save as a copy.
import { Accessor, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js';
import type { KeyGuess, KeyReport } from '../../ipc/types';
import { fmtTime } from './media';
import { camelot, fmtShift, keyAt, keyFileName, keyHue, keyName, KeyState, pct, relation, saveShifted, ShiftJob, tonicName, transpose } from './music';

const NOTE = 'M11.5 1.6v8.6a2.4 2.4 0 1 1-1.4-2.2V4.3L6.4 5.2v6.6a2.4 2.4 0 1 1-1.4-2.2V3.4c0-.4.3-.8.7-.9l5-1.4c.4-.1.8.2.8.5Z';
const MINUS = 'M3.5 7.25h9v1.5h-9z';
const PLUS = 'M7.25 3.5h1.5v3.75h3.75v1.5H8.75v3.75h-1.5V8.75H3.5v-1.5h3.75z';
const RESET = 'M8 2.5a5.5 5.5 0 1 1-5.2 3.7l1.4.5A4 4 0 1 0 8 4v2L4.8 3.2 8 .5v2Z';
const SAVE = 'M3 2h8.2L14 4.8V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Zm1 1.5v3h6.5v-3Zm4 5.5a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z';
const CLOSE = 'M4.3 3.2 8 6.9l3.7-3.7 1.1 1.1L9.1 8l3.7 3.7-1.1 1.1L8 9.1l-3.7 3.7-1.1-1.1L6.9 8 3.2 4.3z';
const CHECK = 'M6.4 11.6 2.8 8l1-1 2.6 2.5 5.8-5.8 1 1z';

const G = (p: { d: string; size?: number }) => (
  <svg width={p.size ?? 14} height={p.size ?? 14} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d={p.d} /></svg>
);

/** Three bars, like signal strength: how sure the detection is. */
function Meter(p: { value: number }) {
  const lit = () => (p.value >= 0.7 ? 3 : p.value >= 0.5 ? 2 : 1);
  return (
    <span class="key-meter" aria-hidden="true">
      <i classList={{ on: lit() >= 1 }} /><i classList={{ on: lit() >= 2 }} /><i classList={{ on: lit() >= 3 }} />
    </span>
  );
}

const MAX_SHIFT = 12;

export function KeyStrip(p: {
  path: string;
  mode: 'pane' | 'look';
  state: Accessor<KeyState>;
  pos: Accessor<number>;
  dur: Accessor<number>;
  onSeek: (t: number) => void;
  shift: Accessor<number>;
  setShift: (st: number) => void;
  /** Bumped when "Change key…" is chosen: focus the key control. */
  focusTick: Accessor<number>;
  onClose: () => void;
}) {
  const report = createMemo(() => { const s = p.state(); return s.s === 'done' ? s.r : null; });
  const now = createMemo(() => { const r = report(); return r ? keyAt(r, p.pos()) : null; });
  const nowKey = () => now()?.res.key ?? null;
  const sections = () => report()?.sections ?? [];
  const target = () => { const k = nowKey(); return k && p.shift() ? transpose(k, p.shift()) : null; };

  let stepper: HTMLDivElement | undefined;
  createEffect(on(p.focusTick, (t) => { if (t) queueMicrotask(() => stepper?.querySelector<HTMLButtonElement>('.key-up')?.focus()); }));

  const step = (d: number) => p.setShift(Math.max(-MAX_SHIFT, Math.min(MAX_SHIFT, p.shift() + d)));
  const onWheel = (e: WheelEvent) => { e.preventDefault(); step(e.deltaY < 0 ? 1 : -1); };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') step(1);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') step(-1);
    else if (e.key === '0' || e.key === 'Backspace') p.setShift(0);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  // ── Save a copy ──
  const [job, setJob] = createSignal<ShiftJob | null>(null);
  const [saved, setSaved] = createSignal<string | null>(null);
  let savedTimer = 0;
  onCleanup(() => clearTimeout(savedTimer));
  const label = () => {
    const r = report();
    const st = p.shift();
    // One key for the whole file: name the copy by its new key. Otherwise by the change itself.
    if (r?.key && !r.sections.length) return keyFileName(transpose(r.key, st));
    return `${st > 0 ? '+' : '-'}${Math.abs(st)} semitone${Math.abs(st) === 1 ? '' : 's'}`;
  };
  const save = () => {
    const j = job();
    if (j) { j.cancel(); return; }
    if (!p.shift()) return;
    const nj = saveShifted(p.path, p.shift(), label());
    setJob(nj);
    void nj.done.then((out) => {
      setJob(null);
      if (out) { setSaved(out); clearTimeout(savedTimer); savedTimer = window.setTimeout(() => setSaved(null), 2600); }
    });
  };
  createEffect(on(p.shift, () => setSaved(null), { defer: true }));

  const tip = (g: KeyGuess, r: KeyReport | null) => {
    const parts = [`${keyName(g)} · Camelot ${camelot(g)} · ${pct(g)} sure`];
    if (r && Math.abs(r.tuning) >= 8) parts.push(`Tuned ${Math.abs(Math.round(r.tuning))} cents ${r.tuning < 0 ? 'flat' : 'sharp'} of A440`);
    return parts.join('\n');
  };

  return (
    <div class={`key-strip key-${p.mode}`} role="group" aria-label="Key">
      <div class="key-badge" aria-live="polite">
        <span class="key-note"><G d={NOTE} /></span>
        <Show when={p.state().s !== 'loading'} fallback={
          <span class="key-loading">
            <span class="key-shimmer">Finding the key</span>
            <Show when={(() => { const s = p.state(); return s.s === 'loading' ? s.frac : null; })()}>
              {(f) => <span class="key-frac num">{Math.round(f() * 100)}%</span>}
            </Show>
          </span>
        }>
          <Show when={p.state().s !== 'error'} fallback={<span class="key-none" data-tip={(p.state() as { msg: string }).msg}>Couldn’t analyse</span>}>
            <Show when={nowKey()} fallback={
              <Show when={report()}>
                <span class="key-none" data-tip={'Not enough sustained, pitched sound to tell —\nspeech, effects, drums or noise'}>No clear key</span>
              </Show>
            }>
              {(k) => (
                <span class="key-found" data-tip={tip(k(), report())}>
                  {/* Keyed on the key itself: a new section's key animates in. */}
                  <Show when={`${k().tonic}${k().minor}`} keyed>
                    {(_) => (
                      <span class="key-name">
                        <b>{tonicName(k())}</b><span class="key-mode">{k().minor ? 'minor' : 'major'}</span>
                      </span>
                    )}
                  </Show>
                  <span class="key-cam" style={{ '--h': keyHue(k()) }}>{camelot(k())}</span>
                  <Meter value={k().confidence} />
                  <Show when={sections().length > 1}>
                    <span class="key-idx num">{(now()?.i ?? 0) + 1}/{sections().length}</span>
                  </Show>
                  <Show when={now()?.res.alt}>
                    {(a) => <span class="key-alt" data-tip={`Also plausible: ${keyName(a())}, the ${relation(k(), a())} key (${pct(a())})`}>or {keyName(a())}</span>}
                  </Show>
                </span>
              )}
            </Show>
          </Show>
        </Show>
      </div>

      <Show when={sections().length > 1} fallback={<div class="key-gap" />}>
        <div class="key-secs" role="list" aria-label="Key sections">
          <For each={sections()}>
            {(s, i) => {
              const dur = () => p.dur() || report()?.duration || 1;
              const k = s.key;
              const moved = () => (k && p.shift() ? transpose(k, p.shift()) : null);
              return (
                <button class="key-sec" role="listitem" classList={{ on: now()?.i === i(), none: !k }}
                  style={{ left: `${(s.start / dur()) * 100}%`, width: `${((s.end - s.start) / dur()) * 100}%`, '--h': k ? keyHue(k) : 0 }}
                  data-tip={`${fmtTime(s.start, dur() >= 3600)}–${fmtTime(s.end, dur() >= 3600)} · ${k ? `${keyName(k)} (${pct(k)})` : 'No clear key'}${moved() ? `\nPlaying in ${keyName(moved()!)}` : ''}`}
                  onClick={() => p.onSeek(s.start)}>
                  <span>{k ? `${tonicName(k)}${k.minor ? 'm' : ''}` : '–'}</span>
                </button>
              );
            }}
          </For>
          <div class="key-head" style={{ left: `${Math.min(100, (p.pos() / (p.dur() || report()?.duration || 1)) * 100)}%` }} />
        </div>
      </Show>

      <div class="key-shift" ref={stepper} onWheel={onWheel} onKeyDown={onKey} classList={{ on: p.shift() !== 0 }}>
        <button class="vid-btn key-down" aria-label="Key down a semitone" data-tip="Down a semitone" disabled={p.shift() <= -MAX_SHIFT} onClick={() => step(-1)}><G d={MINUS} /></button>
        <button class="key-val num" aria-label={`Key change: ${fmtShift(p.shift())} semitones`}
          data-tip={p.shift() ? 'Back to the original key' : 'Change the key: −/+, scroll or arrow keys'}
          onClick={() => p.setShift(0)}>
          {p.shift() ? fmtShift(p.shift()) : 'Key'}
        </button>
        <button class="vid-btn key-up" aria-label="Key up a semitone" data-tip="Up a semitone" disabled={p.shift() >= MAX_SHIFT} onClick={() => step(1)}><G d={PLUS} /></button>
      </div>
      <Show when={target()}>
        {(t) => <span class="key-target" data-tip={`Playing in ${keyName(t())} (Camelot ${camelot(t())})`}>→ <b>{tonicName(t())}</b> {t().minor ? 'minor' : 'major'}</span>}
      </Show>
      <Show when={p.shift() !== 0 && !target() && report()}>
        <span class="key-target">{fmtShift(p.shift())} st</span>
      </Show>

      <Show when={p.shift() !== 0 || job() || saved()}>
        <button class="key-save" classList={{ busy: !!job(), done: !!saved() }}
          style={{ '--p': `${Math.round((job()?.frac() ?? 0) * 100)}%` }}
          data-tip={job() ? 'Cancel' : saved() ? 'Saved next to the original' : `Save a copy in the new key\n“… (${label()})”`}
          aria-label={job() ? 'Cancel saving' : 'Save a copy in the new key'} onClick={save}>
          <Show when={!job()} fallback={<span class="num">Saving {Math.round((job()!.frac()) * 100)}%</span>}>
            <Show when={!saved()} fallback={<><G d={CHECK} /><span>Saved</span></>}>
              <G d={SAVE} /><span>Save copy</span>
            </Show>
          </Show>
        </button>
      </Show>
      <Show when={p.shift() !== 0 && !job()}>
        <button class="vid-btn key-reset" aria-label="Original key" data-tip="Original key" onClick={() => p.setShift(0)}><G d={RESET} /></button>
      </Show>
      <button class="vid-btn key-close" aria-label="Hide key" data-tip="Hide key" onClick={p.onClose}><G d={CLOSE} size={12} /></button>
    </div>
  );
}
