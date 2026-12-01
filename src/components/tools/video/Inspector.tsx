// The right-hand panel: properties of the selected annotation, or of the video when nothing is
// selected (colour, crop/rotation, sound). Every slider previews live and lands as one undo step.
import { createSignal, For, JSX, onCleanup, Show } from 'solid-js';
import type { Editor } from './editor';
import { ADJUST0, Adjust, Ann, ASPECTS, Channels, fmtTime } from './model';
import { COLORS, fitText } from './render';
import { adjustActive, PRESETS, presetAdjust, st } from './style';
import { VxIcon } from './icons';
import './inspector.css';

const KIND_LABEL: Record<Ann['kind'], string> = { rect: 'Box', arrow: 'Arrow', text: 'Text', blur: 'Redact' };

// ── Controls ─────────────────────────────────────────────────────────────────
/** Slider: drag previews live, release is one undo step; double-click resets. With `snap` (default for
 *  centred sliders) a drag that passes near the neutral `def` sticks to it; arrow keys still step freely. */
function Slider(p: {
  ed: Editor; label: string; value: number; min: number; max: number; step?: number; def: number;
  set: (v: number, live: boolean) => void; fmt?: (v: number) => string; center?: boolean; snap?: boolean;
}) {
  let dragging = false, held = false;
  const pct = (v: number) => ((v - p.min) / (p.max - p.min)) * 100;
  const snaps = () => (p.snap ?? !!p.center) && p.def > p.min && p.def < p.max;
  const fill = () => p.center ? [Math.min(pct(0), pct(p.value)), Math.max(pct(0), pct(p.value))] : [0, pct(p.value)];
  const start = () => { if (!dragging) { dragging = true; p.ed.hist.begin(); } };
  const end = () => { held = false; if (dragging) { dragging = false; p.ed.hist.end(); } };
  const input = (el: HTMLInputElement) => {
    start();
    let v = +el.value;
    // Magnetic zone of 2.5% of the range, only under the pointer: the value lands exactly on neutral.
    if (held && snaps() && v !== p.def && Math.abs(v - p.def) <= (p.max - p.min) * 0.025) { v = p.def; el.value = String(v); }
    p.set(v, true);
  };
  onCleanup(end);
  return (
    <label class="vxi-slider" classList={{ changed: Math.abs(p.value - p.def) > 1e-9 }} onDblClick={(e) => { e.preventDefault(); end(); p.set(p.def, false); }}
      data-tip="Double-click to reset">
      <span class="vxi-slider-top">
        <span class="vxi-label">{p.label}</span>
        <span class="vxi-val num">{p.fmt ? p.fmt(p.value) : Math.round(p.value)}</span>
      </span>
      <span class="vxi-track">
        <Show when={snaps()}><span class="vxi-tick" style={{ '--p': pct(p.def) / 100 }} /></Show>
        <input type="range" min={p.min} max={p.max} step={p.step ?? 1} value={p.value}
          style={{ '--a': `${fill()[0]}%`, '--b': `${fill()[1]}%` }}
          onPointerDown={() => { held = true; start(); }} onInput={(e) => input(e.currentTarget)} onChange={end}
          onPointerUp={(e) => { end(); e.currentTarget.blur(); }} onKeyUp={end} />
      </span>
    </label>
  );
}

function Colors(p: { value: string | null; set: (c: string) => void; none?: () => void; label?: string }) {
  let picker!: HTMLInputElement;
  const isPreset = () => !!p.value && COLORS.some((c) => c.toLowerCase() === p.value!.toLowerCase());
  return (
    <div class="vxi-colors" role="radiogroup" aria-label={p.label ?? 'Colour'}>
      <Show when={p.none}>
        <button class="vxi-sw vxi-sw-none" classList={{ on: !p.value }} role="radio" aria-checked={!p.value} aria-label="None" data-tip="None" onClick={() => p.none!()} />
      </Show>
      <For each={COLORS}>{(c) => (
        <button class="vxi-sw" classList={{ on: (p.value ?? '').toLowerCase() === c.toLowerCase() }} style={{ '--c': c }} role="radio"
          aria-checked={(p.value ?? '').toLowerCase() === c.toLowerCase()} aria-label={c} onClick={() => p.set(c)} />
      )}</For>
      <button class="vxi-sw vxi-sw-custom" classList={{ on: !!p.value && !isPreset() }} style={{ '--c': p.value && !isPreset() ? p.value : 'transparent' }}
        aria-label="Other colour" data-tip="Other colour" onClick={() => picker.click()} />
      <input ref={picker} type="color" class="vxi-picker" value={p.value ?? '#ffffff'} onInput={(e) => p.set(e.currentTarget.value)} tabIndex={-1} />
    </div>
  );
}

function Seg<T extends string | boolean | number>(p: { value: T; options: { v: T; label: string | JSX.Element; tip?: string }[]; set: (v: T) => void }) {
  return (
    <div class="seg vxi-seg">
      <For each={p.options}>{(o) => <button classList={{ on: p.value === o.v }} data-tip={o.tip} onClick={() => p.set(o.v)}>{o.label}</button>}</For>
    </div>
  );
}

function Section(p: { title: string; children: JSX.Element; right?: JSX.Element; id: string }) {
  const key = `vx.sec.${p.id}`;
  const [open, setOpen] = createSignal((() => { try { return localStorage.getItem(key) !== '0'; } catch { return true; } })());
  const toggle = () => { const v = !open(); setOpen(v); try { localStorage.setItem(key, v ? '1' : '0'); } catch { /* ignore */ } };
  return (
    <section class="vxi-sec" classList={{ closed: !open() }}>
      <header class="vxi-sec-head">
        <button class="vxi-sec-toggle" onClick={toggle} aria-expanded={open()}>
          <svg class="vxi-chev" width="10" height="10" viewBox="0 0 10 10"><path d="M3 2l3.5 3L3 8" fill="none" stroke="currentColor" stroke-width="1.4" /></svg>
          {p.title}
        </button>
        {p.right}
      </header>
      <Show when={open()}><div class="vxi-sec-body">{p.children}</div></Show>
    </section>
  );
}

function Row(p: { label: string; children: JSX.Element }) {
  return <div class="vxi-row"><span class="vxi-label">{p.label}</span><div class="vxi-row-ctl">{p.children}</div></div>;
}

function Num(p: { value: number; set: (v: number) => void; label: string; min?: number }) {
  return (
    <label class="vxi-num">
      <span>{p.label}</span>
      <input type="number" class="num" value={Math.round(p.value)} min={p.min}
        onChange={(e) => { const v = parseFloat(e.currentTarget.value); if (Number.isFinite(v)) p.set(p.min != null ? Math.max(p.min, v) : v); }}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur(); }} />
    </label>
  );
}

// ── Panel ────────────────────────────────────────────────────────────────────
export function Inspector(p: { ed: Editor; onSaveFrame: () => void }) {
  const ed = p.ed;
  return (
    <aside class="vxi" aria-label="Properties">
      {/* Keyed by id: edits replace the annotation object, the panel (and a slider mid-drag) stays. */}
      <Show when={ed.selAnn()?.id} keyed fallback={
        <Show when={ed.selAClip()?.id} keyed fallback={<VideoProps ed={ed} onSaveFrame={p.onSaveFrame} />}>
          {(id) => <AClipProps ed={ed} id={id} />}
        </Show>
      }>
        {(id) => <AnnProps ed={ed} id={id} />}
      </Show>
    </aside>
  );
}

function AnnProps(p: { ed: Editor; id: number }) {
  const ed = p.ed;
  const a = () => ed.annById(p.id)!;
  const s = () => st(a());
  const set = (patch: Partial<Ann>, live = false) => {
    const cur = a();
    if (!cur) return;
    ed.styleAnn(cur.id, cur.kind === 'text' && ('size' in patch || 'weight' in patch || 'align' in patch) ? fitText(cur, patch) : patch, live);
  };
  const short = () => Math.min(ed.W(), ed.H()) || 720;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const box = () => ({ x: Math.min(a().x, a().x + a().w), y: Math.min(a().y, a().y + a().h), w: Math.abs(a().w), h: Math.abs(a().h) });
  const setT = (k: 'start' | 'end', v: number) => {
    const cur = a();
    const t = Math.max(0, Math.min(ed.dur(), v));
    if (k === 'start') ed.patchAnn(cur.id, { start: Math.min(t, cur.end - ed.frame()) });
    else ed.patchAnn(cur.id, { end: Math.max(t, cur.start + ed.frame()) });
  };
  const whole = () => a().start <= 1e-6 && a().end >= ed.dur() - 1e-3;
  return (
    <Show when={a()}>
      <div class="vxi-head">
        <span class="vxi-title">{KIND_LABEL[a().kind]}</span>
        <span class="flex" />
        <button class="vx-icon-btn" onClick={() => ed.duplicateAnn()} data-tip="Duplicate  (Ctrl+D)" aria-label="Duplicate"><VxIcon name="copy" size={15} /></button>
        <button class="vx-icon-btn" onClick={() => ed.deleteSel()} data-tip="Delete  (Delete)" aria-label="Delete"><VxIcon name="trash" size={15} /></button>
      </div>
      <Show when={a().kind === 'blur'}>
        <Section title="Redaction" id="blur">
          <Seg value={s().blur} set={(v) => set({ blur: v })} options={[{ v: 'blur', label: 'Blur' }, { v: 'pixelate', label: 'Pixelate' }, { v: 'solid', label: 'Solid' }]} />
          <Show when={s().blur !== 'solid'} fallback={<Colors value={a().color} set={(c) => set({ color: c })} />}>
            <Slider ed={ed} label="Strength" value={s().strength} min={5} max={100} def={50} set={(v, l) => set({ strength: v }, l)} />
          </Show>
          <Slider ed={ed} label="Soft edge" value={s().feather} min={0} max={100} def={0} set={(v, l) => set({ feather: v }, l)} />
          <Row label="Shape">
            <Seg value={s().shape} set={(v) => set({ shape: v })} options={[{ v: 'rect', label: 'Rectangle' }, { v: 'ellipse', label: 'Ellipse' }]} />
          </Row>
        </Section>
      </Show>
      <Show when={a().kind === 'rect'}>
        <Section title="Shape" id="rect">
          <Seg value={s().shape} set={(v) => set({ shape: v })} options={[{ v: 'rect', label: 'Rectangle' }, { v: 'ellipse', label: 'Ellipse' }]} />
          <Row label="Outline"><span /></Row>
          <Colors value={a().size > 0 ? a().color : null} set={(c) => set({ color: c, size: a().size > 0 ? a().size : ed.defaultSize('rect') })} none={() => set({ size: 0 })} />
          <Show when={a().size > 0}>
            <Slider ed={ed} label="Thickness" value={a().size} min={1} max={Math.max(8, Math.round(short() * 0.04))} def={ed.defaultSize('rect')} set={(v, l) => set({ size: v }, l)} />
          </Show>
          <Row label="Fill"><span /></Row>
          <Colors value={s().fill} set={(c) => set({ fill: c })} none={() => set({ fill: null })} label="Fill" />
          <Show when={s().fill}>
            <Slider ed={ed} label="Fill opacity" value={s().fillOpacity * 100} min={5} max={100} def={35} fmt={(v) => `${Math.round(v)}%`} set={(v, l) => set({ fillOpacity: v / 100 }, l)} />
          </Show>
          <Show when={s().shape === 'rect'}>
            <Slider ed={ed} label="Corner radius" value={s().radius} min={0} max={100} def={20} set={(v, l) => set({ radius: v }, l)} />
          </Show>
        </Section>
      </Show>
      <Show when={a().kind === 'arrow'}>
        <Section title="Line" id="arrow">
          <Colors value={a().color} set={(c) => set({ color: c })} />
          <Slider ed={ed} label="Thickness" value={a().size} min={1} max={Math.max(8, Math.round(short() * 0.04))} def={ed.defaultSize('arrow')} set={(v, l) => set({ size: v }, l)} />
          <Row label="End">
            <Seg value={s().head} set={(v) => set({ head: v })} options={[{ v: true, label: 'Arrow' }, { v: false, label: 'Line' }]} />
          </Row>
          <Row label="Style">
            <Seg value={s().dash} set={(v) => set({ dash: v })} options={[{ v: false, label: 'Solid' }, { v: true, label: 'Dashed' }]} />
          </Row>
        </Section>
      </Show>
      <Show when={a().kind === 'text'}>
        <Section title="Text" id="text">
          <Colors value={a().color} set={(c) => set({ color: c })} />
          <Slider ed={ed} label="Size" value={a().size} min={8} max={Math.max(40, Math.round(short() * 0.25))} def={ed.defaultSize('text')} set={(v, l) => set({ size: v }, l)} />
          <Row label="Weight">
            <Seg value={s().weight} set={(v) => set({ weight: v })} options={[{ v: 400, label: 'Regular' }, { v: 650, label: 'Bold' }, { v: 850, label: 'Heavy' }]} />
          </Row>
          <Row label="Align">
            <Seg value={s().align} set={(v) => set({ align: v })} options={[{ v: 'left', label: 'Left' }, { v: 'center', label: 'Center' }, { v: 'right', label: 'Right' }]} />
          </Row>
          <Row label="Background"><span /></Row>
          <Colors value={s().bg} set={(c) => set({ bg: c })} none={() => set({ bg: null })} label="Background" />
          <Show when={s().bg}>
            <Slider ed={ed} label="Background opacity" value={s().bgOpacity * 100} min={10} max={100} def={70} fmt={(v) => `${Math.round(v)}%`} set={(v, l) => set({ bgOpacity: v / 100 }, l)} />
          </Show>
        </Section>
      </Show>
      <Section title="Timing" id="timing">
        <div class="vxi-times">
          <button class="vxi-time num" onClick={() => setT('start', ed.pos())} data-tip="Start at the playhead">{fmtTime(a().start, true)}</button>
          <span class="vxi-dash">–</span>
          <button class="vxi-time num" onClick={() => setT('end', ed.pos() + ed.frame())} data-tip="End after this frame">{fmtTime(a().end, true)}</button>
          <span class="flex" />
          <button class="vxi-chip" classList={{ on: whole() }} onClick={() => ed.patchAnn(a().id, { start: 0, end: ed.dur() })} data-tip="Show for the whole video">Whole video</button>
        </div>
        <span class="vxi-hint">Click a time to set it to the playhead</span>
        <Show when={a().kind !== 'blur'}>
          <Slider ed={ed} label="Fade in" value={s().fadeIn} min={0} max={2} step={0.1} def={0} fmt={(v) => (v ? `${v.toFixed(1)} s` : 'Off')} set={(v, l) => set({ fadeIn: v }, l)} />
          <Slider ed={ed} label="Fade out" value={s().fadeOut} min={0} max={2} step={0.1} def={0} fmt={(v) => (v ? `${v.toFixed(1)} s` : 'Off')} set={(v, l) => set({ fadeOut: v }, l)} />
        </Show>
      </Section>
      <Section title="Layout" id="layout">
        <Show when={a().kind !== 'blur'}>
          <Slider ed={ed} label="Opacity" value={s().opacity * 100} min={5} max={100} def={100} fmt={(v) => pct(v / 100)} set={(v, l) => set({ opacity: v / 100 }, l)} />
        </Show>
        <div class="vxi-nums">
          <Num label="X" value={box().x} set={(v) => ed.patchAnn(a().id, { x: a().x + (v - box().x) })} />
          <Num label="Y" value={box().y} set={(v) => ed.patchAnn(a().id, { y: a().y + (v - box().y) })} />
          <Show when={a().kind !== 'text' && a().kind !== 'arrow'}>
            <Num label="W" min={2} value={box().w} set={(v) => ed.patchAnn(a().id, { x: box().x, w: v })} />
            <Num label="H" min={2} value={box().h} set={(v) => ed.patchAnn(a().id, { y: box().y, h: v })} />
          </Show>
        </div>
      </Section>
    </Show>
  );
}

const ADJ: { k: keyof Adjust; label: string; min: number }[] = [
  { k: 'exposure', label: 'Exposure', min: -100 },
  { k: 'contrast', label: 'Contrast', min: -100 },
  { k: 'highlights', label: 'Highlights', min: -100 },
  { k: 'shadows', label: 'Shadows', min: -100 },
  { k: 'saturation', label: 'Saturation', min: -100 },
  { k: 'vibrance', label: 'Vibrance', min: -100 },
  { k: 'temperature', label: 'Temperature', min: -100 },
  { k: 'tint', label: 'Tint', min: -100 },
  { k: 'sharpen', label: 'Sharpen', min: 0 },
  { k: 'vignette', label: 'Vignette', min: 0 },
];

function VideoProps(p: { ed: Editor; onSaveFrame: () => void }) {
  const ed = p.ed;
  const adj = () => ed.adjust();
  const look = () => ed.doc().look ?? null;
  const pickLook = (key: string) => {
    if (look()?.key === key) { ed.setAdjust({ ...ADJUST0 }, false, null); return; }
    const pr = PRESETS.find((x) => x.key === key)!;
    ed.setAdjust(presetAdjust(pr, 100), false, { key, amount: 100 });
  };
  const setAmount = (v: number, live: boolean) => {
    const l = look();
    if (!l) return;
    const pr = PRESETS.find((x) => x.key === l.key)!;
    ed.setAdjust(presetAdjust(pr, v), live, { key: l.key, amount: v });
  };
  // Hold to compare with the original colours.
  const holdOn = (e: PointerEvent) => { (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); ed.setCompare(true); };
  const holdOff = () => ed.setCompare(false);
  const aspectLabel = () => ASPECTS.find((x) => x.key === ed.doc().aspect)?.label ?? 'Original';
  const crop = () => ed.doc().crop;
  const vol = () => ed.doc().volume ?? 1;
  return (
    <>
      <div class="vxi-head">
        <span class="vxi-title">Video</span>
        <span class="flex" />
        <button class="vx-icon-btn" onClick={p.onSaveFrame} data-tip="Save this frame as an image and copy it" aria-label="Save frame"><VxIcon name="camera" size={15} /></button>
      </div>
      <Section title="Adjust" id="adjust" right={
        <span class="vxi-sec-acts">
          <Show when={adjustActive(adj())}>
            <button class="vxi-chip" onPointerDown={holdOn} onPointerUp={holdOff} onPointerCancel={holdOff} onLostPointerCapture={holdOff} onBlur={holdOff} onKeyDown={(e) => { if (e.key === ' ') ed.setCompare(true); }} onKeyUp={holdOff}
              classList={{ on: ed.compare() }} data-tip="Hold to see the original">Compare</button>
            <button class="vxi-chip" onClick={() => ed.setAdjust({ ...ADJUST0 }, false, null)} data-tip="Back to the original colours">Reset</button>
          </Show>
        </span>
      }>
        <div class="vxi-looks">
          <For each={PRESETS}>{(pr) => (
            <button class="vxi-look" classList={{ on: look()?.key === pr.key }} onClick={() => pickLook(pr.key)}>{pr.label}</button>
          )}</For>
        </div>
        <Show when={look()}>
          <Slider ed={ed} label="Intensity" value={look()!.amount} min={0} max={100} def={100} fmt={(v) => `${Math.round(v)}%`} set={setAmount} />
        </Show>
        <For each={ADJ}>{(d) => (
          <Slider ed={ed} label={d.label} value={adj()[d.k]} min={d.min} max={100} def={0} center={d.min < 0}
            fmt={(v) => (v > 0 && d.min < 0 ? `+${Math.round(v)}` : `${Math.round(v)}`)}
            set={(v, l) => ed.setAdjust({ [d.k]: v }, l, null)} />
        )}</For>
      </Section>
      <Section title="Frame" id="frame">
        <Row label="Crop"><span class="vxi-val num">{crop() ? `${Math.round(crop()!.w)} × ${Math.round(crop()!.h)}` : 'None'}{crop() ? ` · ${aspectLabel()}` : ''}</span></Row>
        <Row label="Rotation"><span class="vxi-val num">{ed.doc().rotate ? `${ed.doc().rotate}°` : 'None'}</span></Row>
        <div class="vxi-btns">
          <button class="vx-opt" onClick={() => ed.setTool('crop')}><VxIcon name="crop" size={15} />Crop</button>
          <button class="vx-opt" onClick={ed.rotate}><VxIcon name="rotate" size={15} />Rotate</button>
        </div>
      </Section>
      <Show when={ed.st()?.audio}>
        <Section title="Sound" id="sound">
          <Row label="Sound">
            <Seg value={ed.doc().mute} set={(v) => ed.commit({ mute: v })} options={[{ v: false, label: 'Keep' }, { v: true, label: 'Remove' }]} />
          </Row>
          <Show when={!ed.doc().mute}>
            <Row label="Track">
              <Seg value={ed.detached()} set={(v) => (v ? ed.detachAudio() : ed.relinkAudio())}
                options={[{ v: false, label: 'Linked', tip: 'The sound follows the video clips' }, { v: true, label: 'Detached', tip: 'Move, trim and split the sound on its own' }]} />
            </Row>
            <Show when={!ed.mono()}>
              <Row label="Channels"><span /></Row>
              <Seg value={ed.doc().channels ?? 'stereo'} set={(v) => ed.commit({ channels: v })} options={CHANNELS} />
            </Show>
            <Slider ed={ed} label="Balance" value={(ed.doc().balance ?? 0) * 100} min={-100} max={100} def={0} center
              fmt={(v) => (Math.abs(v) < 0.5 ? 'Center' : `${Math.round(Math.abs(v))} ${v < 0 ? 'L' : 'R'}`)} set={(v, l) => (l ? ed.live : ed.commit)({ balance: v / 100 })} />
            <Slider ed={ed} label="Volume" value={vol() * 100} min={0} max={100} def={100} fmt={(v) => `${Math.round(v)}%`} set={(v, l) => (l ? ed.live : ed.commit)({ volume: v / 100 })} />
            <Slider ed={ed} label="Fade in" value={ed.doc().afadeIn ?? 0} min={0} max={5} step={0.1} def={0} fmt={(v) => (v ? `${v.toFixed(1)} s` : 'Off')} set={(v, l) => (l ? ed.live : ed.commit)({ afadeIn: v })} />
            <Slider ed={ed} label="Fade out" value={ed.doc().afadeOut ?? 0} min={0} max={5} step={0.1} def={0} fmt={(v) => (v ? `${v.toFixed(1)} s` : 'Off')} set={(v, l) => (l ? ed.live : ed.commit)({ afadeOut: v })} />
          </Show>
        </Section>
      </Show>
    </>
  );
}

const CHANNELS: { v: Channels; label: string; tip: string }[] = [
  { v: 'stereo', label: 'Stereo', tip: 'As recorded' },
  { v: 'mono', label: 'Mono', tip: 'Both channels mixed, on both sides' },
  { v: 'left', label: 'Left', tip: 'The left channel on both sides' },
  { v: 'right', label: 'Right', tip: 'The right channel on both sides' },
  { v: 'swap', label: 'Swap', tip: 'Left and right swapped' },
];

/** A detached sound clip: gain, mute, and where it sits against the picture. */
function AClipProps(p: { ed: Editor; id: number }) {
  const ed = p.ed;
  const c = () => ed.aclipById(p.id)!;
  const sync = () => ed.syncOf(c());
  const offText = (off: number) => `${Math.abs(off) < 0.995 ? `${Math.round(Math.abs(off) * 1000)} ms` : `${Math.abs(off).toFixed(2)} s`} ${off > 0 ? 'late' : 'early'}`;
  return (
    <Show when={c()}>
      <div class="vxi-head">
        <span class="vxi-title">Sound clip</span>
        <span class="flex" />
        <button class="vx-icon-btn" onClick={() => ed.splitAClip(p.id)} data-tip="Split at the playhead  (S)" aria-label="Split"><VxIcon name="split" size={15} /></button>
        <button class="vx-icon-btn" onClick={() => ed.removeAClip(p.id)} data-tip="Delete  (Delete)" aria-label="Delete"><VxIcon name="trash" size={15} /></button>
      </div>
      <Section title="Sound" id="aclip">
        <Row label="Sound">
          <Seg value={!!c().mute} set={(v) => ed.patchAClip(p.id, { mute: v })} options={[{ v: false, label: 'On' }, { v: true, label: 'Muted' }]} />
        </Row>
        <Show when={!c().mute}>
          <Slider ed={ed} label="Volume" value={(c().vol ?? 1) * 100} min={0} max={200} def={100} snap fmt={(v) => `${Math.round(v)}%`}
            set={(v, l) => ed.patchAClip(p.id, { vol: v / 100 }, l)} />
        </Show>
        <Row label="Sync">
          <Show when={sync()} fallback={<span class="vxi-val">Footage not in the video</span>}>
            {(s) => (
              <Show when={Math.abs(s().off) >= ed.frame() * 0.5} fallback={<span class="vxi-val">In sync</span>}>
                <button class="vxi-chip" onClick={() => ed.patchAClip(p.id, { o: s().o })} data-tip="Move it back in sync with the picture">{offText(s().off)} · Sync</button>
              </Show>
            )}
          </Show>
        </Row>
        <Row label="Plays"><span class="vxi-val num">{fmtTime(c().o)} – {fmtTime(c().o + c().b - c().a)}</span></Row>
      </Section>
      <div class="vxi-btns" style={{ padding: '4px 16px 16px' }}>
        <button class="vx-opt" onClick={ed.relinkAudio} data-tip="Put the sound back with the video clips">Re-link audio</button>
      </div>
    </Show>
  );
}
