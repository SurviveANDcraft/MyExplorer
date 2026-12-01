// Video editor: a full-window overlay over the explorer (the folder view stays alive underneath,
// so the exported file can be selected there). Video on top, one timeline below.
import { batch, createEffect, createSignal, For, JSX, Match, on, onCleanup, onMount, Show, Switch, untrack } from 'solid-js';
import { revealPath } from '../../../commands/actions';
import { keyCapture, runCommand } from '../../../commands/registry';
import { IS_TAURI } from '../../../ipc/invoke';
import { baseName } from '../../../lib/fs';
import { setDropOverride } from '../../../state/drag';
import { openMenu, setQuickLook, toast } from '../../../state/ui';
import { closeVideoEditor, editorPath, isEditableVideo, openVideoEditor } from './index';
import { createEditor, Editor, Tool } from './editor';
import { AnnKind, ASPECTS, fmtTime } from './model';
import { COLORS, measureText } from './render';
import { Stage } from './Stage';
import { Start } from './Start';
import { Timeline, TimelineApi } from './Timeline';
import { ExportSheet } from './ExportSheet';
import { VxIcon, VxIconName } from './icons';
import '../../../styles/video-editor.css';

async function win() {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow();
}

/** Guard for leaving an edited video; resolved by the confirm dialog. */
const [confirmLeave, setConfirmLeave] = createSignal<null | ((discard: boolean) => void)>(null);
let dirtyCheck: () => boolean = () => false;
function guarded(then: () => void) {
  if (!dirtyCheck()) { then(); return; }
  setConfirmLeave(() => (discard: boolean) => { setConfirmLeave(null); if (discard) then(); });
}

export default function VideoEditor() {
  const [dropping, setDropping] = createSignal(false);
  // The explorer underneath must not react to keys while the editor is open (Delete would
  // delete files there); only closing the window still works.
  const guardKeys = (e: KeyboardEvent) => {
    keyCapture.active = true;
    if (e.altKey && e.key === 'F4') { e.preventDefault(); runCommand('app.quit'); }
  };
  onMount(() => {
    window.addEventListener('keydown', guardKeys, true);
    keyCapture.active = true;
    document.documentElement.classList.add('vx-open');
    setQuickLook(false);
    setDropOverride((type, paths) => {
      const video = paths.find(isEditableVideo);
      if (type === 'enter' || type === 'over') setDropping(!!video);
      else setDropping(false);
      if (type === 'drop' && video) guarded(() => openVideoEditor(video));
      else if (type === 'drop' && paths.length) toast({ kind: 'info', text: "That's not a video the editor can open." });
      return true;
    });
  });
  onCleanup(() => {
    window.removeEventListener('keydown', guardKeys, true);
    keyCapture.active = false;
    document.documentElement.classList.remove('vx-open');
    setDropOverride(null);
    dirtyCheck = () => false;
  });
  const close = () => guarded(closeVideoEditor);

  return (
    <div class="vx-root" role="application" aria-label="Video editor">
      <Show when={editorPath()} keyed fallback={<StartFrame close={close} dropping={dropping()} />}>
        {(path) => <EditorView path={path} close={close} dropping={dropping()} />}
      </Show>
      <Show when={confirmLeave()}>
        {(resolve) => <Confirm onResolve={resolve()} />}
      </Show>
    </div>
  );
}

// ── Chrome ───────────────────────────────────────────────────────────────────
function WinCtl() {
  const [max, setMax] = createSignal(false);
  let un = () => {};
  onMount(async () => {
    if (!IS_TAURI) return;
    try { const w = await win(); setMax(await w.isMaximized()); un = await w.onResized(async () => setMax(await w.isMaximized())); } catch { /* keep default */ }
  });
  onCleanup(() => un());
  const act = (f: (w: Awaited<ReturnType<typeof win>>) => Promise<void>) => async () => { if (IS_TAURI) try { await f(await win()); } catch { /* ignore */ } };
  return (
    <Show when={IS_TAURI}>
      <div class="winctl">
        <button title="Minimize" onClick={act((w) => w.minimize())}><svg width="10" height="10" viewBox="0 0 10 10"><path d="M0 5.5h10" stroke="currentColor" /></svg></button>
        <button title={max() ? 'Restore down' : 'Maximize'} onClick={act((w) => w.toggleMaximize())}>
          <Show when={max()} fallback={<svg width="10" height="10" viewBox="0 0 10 10"><rect x=".5" y=".5" width="9" height="9" rx="1" fill="none" stroke="currentColor" /></svg>}>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor"><rect x=".5" y="2.5" width="7" height="7" rx="1" /><path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" /></svg>
          </Show>
        </button>
        <button class="winctl-close" title="Close window" onClick={act((w) => w.close())}><svg width="10" height="10" viewBox="0 0 10 10"><path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" /></svg></button>
      </div>
    </Show>
  );
}

function TopBar(p: { close: () => void; title: string; meta?: string; children?: JSX.Element }) {
  return (
    <header class="vx-top" data-tauri-drag-region>
      <button class="vx-icon-btn vx-back" data-tip="Back to files  (Esc)" aria-label="Back to files" onClick={p.close}><VxIcon name="back" size={16} /></button>
      <div class="vx-title" data-tauri-drag-region>
        <span class="vx-title-name">{p.title}</span>
        <Show when={p.meta}><span class="vx-title-meta num">{p.meta}</span></Show>
      </div>
      <div class="vx-top-fill" data-tauri-drag-region />
      {p.children}
      <WinCtl />
    </header>
  );
}

function StartFrame(p: { close: () => void; dropping: boolean }) {
  const onKey = (e: KeyboardEvent) => {
    if (outsideEditor(e) || confirmLeave()) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.close(); return; }
    if (e.ctrlKey && e.key.toLowerCase() === 'o') { e.preventDefault(); e.stopPropagation(); (document.querySelector('.vx-drop') as HTMLElement | null)?.click(); }
  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));
  return (
    <>
      <TopBar close={p.close} title="Video editor" />
      <Start onOpen={(path) => openVideoEditor(path)} dropping={p.dropping} />
    </>
  );
}

/** Keys meant for something drawn over the editor (a menu, a dialog) aren't ours. */
const outsideEditor = (e: KeyboardEvent) => {
  const t = e.target as HTMLElement | null;
  return !!t && t !== document.body && !t.closest('.vx-root');
};

// ── Editor ───────────────────────────────────────────────────────────────────
function EditorView(p: { path: string; close: () => void; dropping: boolean }) {
  const ed = createEditor(p.path);
  let tl: TimelineApi | undefined;
  const [exporting, setExporting] = createSignal(false);
  const [saved, setSaved] = createSignal(ed.doc());
  dirtyCheck = () => ed.edited() && ed.doc() !== saved();
  onCleanup(() => { dirtyCheck = () => false; });

  // Mirror the document's playback settings into the preview.
  createEffect(on([() => ed.doc().speed, ed.ready], ([s]) => { if (ed.ready()) ed.player.ctl('speed', s); }));
  createEffect(on([() => ed.doc().mute, ed.ready], ([m]) => { if (ed.ready()) ed.player.ctl('mute', m ? 1 : 0); }));

  const meta = () => {
    const s = ed.st();
    if (!s || !ed.ready()) return '';
    const fps = s.fps ? `${Math.round(s.fps * 100) / 100} fps` : '';
    return [`${ed.W()} × ${ed.H()}`, fps, fmtTime(ed.dur(), false, ed.dur() >= 3600)].filter(Boolean).join(' · ');
  };

  const undo = () => { if (ed.hist.undo()) fixSel(); };
  const redo = () => { if (ed.hist.redo()) fixSel(); };
  const fixSel = () => {
    const s = ed.sel();
    if (s?.kind === 'seg' && s.i >= ed.doc().segs.length) ed.setSel(null);
    if (s?.kind === 'ann' && !ed.annById(s.id)) ed.setSel(null);
    if (s?.kind === 'gap') ed.setSel(null);
  };
  const openExport = () => { if (ed.ready()) { if (ed.playing()) ed.player.ctl('pause'); setExporting(true); } };

  const pickAnn = (k: AnnKind) => { if (ed.tool() !== 'annotate') ed.setTool('annotate'); ed.setPlacing(ed.placing() === k ? null : k); };

  // ── Keyboard ───────────────────────────────────────────────────────────────
  const onKey = (e: KeyboardEvent) => {
    if (outsideEditor(e) || exporting() || confirmLeave()) return;
    const t = e.target as HTMLElement;
    if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA') return;
    const k = e.key, ctrl = e.ctrlKey || e.metaKey, lk = k.toLowerCase();
    let handled = true;
    if (ctrl && lk === 'z' && !e.shiftKey) undo();
    else if (ctrl && (lk === 'y' || (lk === 'z' && e.shiftKey))) redo();
    else if (ctrl && lk === 'e') openExport();
    else if (ctrl && lk === 's') openExport();
    else if (ctrl) handled = false;
    else if (k === ' ' || lk === 'k') ed.togglePlay();
    else if (k === 'ArrowLeft') ed.step(e.shiftKey ? -Math.round(ed.fps()) : -1);
    else if (k === 'ArrowRight') ed.step(e.shiftKey ? Math.round(ed.fps()) : 1);
    else if (k === ',' ) ed.step(-1);
    else if (k === '.') ed.step(1);
    else if (k === 'Home') ed.seek(e.shiftKey ? 0 : ed.firstStart());
    else if (k === 'End') ed.seek(Math.max(0, (e.shiftKey ? ed.dur() : ed.lastEnd()) - ed.frame()));
    else if (lk === 'i') ed.setIn();
    else if (lk === 'o') ed.setOut();
    else if (lk === 's') ed.split();
    else if (k === 'Delete' || k === 'Backspace') { if (!ed.deleteSel()) handled = ed.sel() != null; }
    else if (lk === 't' && !e.shiftKey) ed.setTool('trim');
    else if (lk === 'c') ed.setTool('crop');
    else if (lk === 'a') ed.setTool('annotate');
    else if (lk === 'r' && !e.shiftKey) ed.rotate();
    else if (lk === 'm') ed.commit({ mute: !ed.doc().mute });
    else if (k === '=' || k === '+') tl?.zoomIn();
    else if (k === '-') tl?.zoomOut();
    else if (k === '0') tl?.fit();
    else if (e.shiftKey && lk === 't') pickAnn('text');
    else if (e.shiftKey && lk === 'w') pickAnn('arrow');
    else if (e.shiftKey && lk === 'r') pickAnn('rect');
    else if (e.shiftKey && lk === 'b') pickAnn('blur');
    else if (k === 'Escape') {
      if (ed.placing()) ed.setPlacing(null);
      else if (ed.sel()) ed.setSel(null);
      else if (ed.tool() !== 'trim') ed.setTool('trim');
      else p.close();
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));

  const speedMenu = (e: MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    openMenu({
      x: r.left, y: r.top - 6, items: [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4].map((v) => ({
        label: v === 1 ? 'Normal speed' : `${v}×`, checked: ed.doc().speed === v, run: () => ed.commit({ speed: v }),
      })),
    });
  };

  /** Where the playhead is in the edited video (the total next to it is the edited length too). */
  const outPos = () => {
    const t = ed.pos();
    let acc = 0;
    for (const s of ed.doc().segs) {
      if (t < s.a) break;
      acc += Math.min(t, s.b) - s.a;
    }
    return acc / (ed.doc().speed || 1);
  };
  const time = () => fmtTime(outPos(), true, ed.dur() >= 3600);
  const outTime = () => fmtTime(ed.outLength(), true, ed.outLength() >= 3600);
  const trimmed = () => ed.doc().segs.length !== 1 || ed.doc().segs[0].a > 1e-6 || Math.abs(ed.doc().segs[0].b - ed.dur()) > 1e-3;

  return (
    <>
      <TopBar close={p.close} title={baseName(p.path)} meta={meta()}>
        <div class="vx-top-actions">
          <button class="vx-icon-btn" disabled={!ed.hist.canUndo()} onClick={undo} data-tip="Undo  (Ctrl+Z)" aria-label="Undo"><VxIcon name="undo" size={16} /></button>
          <button class="vx-icon-btn" disabled={!ed.hist.canRedo()} onClick={redo} data-tip="Redo  (Ctrl+Y)" aria-label="Redo"><VxIcon name="redo" size={16} /></button>
          <button class="btn btn-text vx-primary" disabled={!ed.ready()} onClick={openExport} data-tip="Export a new file next to the original  (Ctrl+E)">
            <VxIcon name="export" size={15} />Export
          </button>
        </div>
      </TopBar>
      <div class="vx-main">
        <Stage ed={ed} covered={exporting() || !!confirmLeave()} dropping={p.dropping} />
      </div>
      <div class="vx-dock" classList={{ 'is-loading': !ed.ready() }}>
        <div class="vx-bar">
          <div class="vx-bar-l">
            <div class="vx-tools" role="tablist" aria-label="Tool">
              <ToolBtn ed={ed} t="trim" icon="trim" label="Trim" keyHint="T" />
              <ToolBtn ed={ed} t="crop" icon="crop" label="Crop" keyHint="C" />
              <ToolBtn ed={ed} t="annotate" icon="annotate" label="Annotate" keyHint="A" />
            </div>
          </div>
          <div class="vx-transport">
            <button class="vx-icon-btn" onClick={() => ed.seek(ed.firstStart())} data-tip="Go to start  (Home)" aria-label="Go to start"><VxIcon name="toStart" size={16} /></button>
            <button class="vx-icon-btn" onClick={() => ed.step(-1)} data-tip="Previous frame  (←)" aria-label="Previous frame"><VxIcon name="stepBack" size={16} /></button>
            <button class="vx-play" onClick={ed.togglePlay} data-tip={ed.playing() ? 'Pause  (Space)' : 'Play  (Space)'} aria-label={ed.playing() ? 'Pause' : 'Play'}>
              <VxIcon name={ed.playing() ? 'pause' : 'play'} size={18} />
            </button>
            <button class="vx-icon-btn" onClick={() => ed.step(1)} data-tip="Next frame  (→)" aria-label="Next frame"><VxIcon name="stepFwd" size={16} /></button>
            <button class="vx-icon-btn" onClick={() => ed.seek(Math.max(0, ed.lastEnd() - ed.frame()))} data-tip="Go to end  (End)" aria-label="Go to end"><VxIcon name="toEnd" size={16} /></button>
            <div class="vx-time num" aria-live="off">
              <span class="vx-time-now">{time()}</span>
              <span class="vx-time-sep">/</span>
              <span data-tip={trimmed() ? 'Length after your cuts' : 'Length'}>{outTime()}</span>
            </div>
          </div>
          <div class="vx-bar-r">
            <button class="vx-icon-btn" onClick={ed.rotate} data-tip="Rotate 90°  (R)" aria-label="Rotate"><VxIcon name="rotate" size={16} /></button>
            <Show when={ed.st()?.audio}>
              <button class="vx-icon-btn" classList={{ on: ed.doc().mute }} onClick={() => ed.commit({ mute: !ed.doc().mute })}
                data-tip={ed.doc().mute ? 'Sound is removed. Click to keep it  (M)' : 'Remove sound  (M)'} aria-label="Mute" aria-pressed={ed.doc().mute}>
                <VxIcon name={ed.doc().mute ? 'muted' : 'sound'} size={16} />
              </button>
            </Show>
            <button class="vx-speed num" classList={{ on: ed.doc().speed !== 1 }} onClick={speedMenu} data-tip="Playback speed of the exported video">
              {ed.doc().speed === 1 ? '1×' : `${ed.doc().speed}×`}
            </button>
          </div>
        </div>
        <ToolOptions ed={ed} tl={() => tl} />
        <Timeline ed={ed} api={(a) => (tl = a)} />
      </div>
      <Show when={exporting()}>
        <ExportSheet ed={ed} onClose={() => setExporting(false)}
          onDone={(path) => { setSaved(untrack(ed.doc)); revealPath(path); }}
          onShow={() => { batch(() => { setExporting(false); closeVideoEditor(); }); }} />
      </Show>
    </>
  );
}

function ToolBtn(p: { ed: Editor; t: Tool; icon: VxIconName; label: string; keyHint: string }) {
  return (
    <button class="vx-tool" classList={{ on: p.ed.tool() === p.t }} role="tab" aria-selected={p.ed.tool() === p.t}
      onClick={() => p.ed.setTool(p.t)} data-tip={`${p.label}  (${p.keyHint})`}>
      <VxIcon name={p.icon} size={15} /><span>{p.label}</span>
    </button>
  );
}

// ── Options for the active tool ──────────────────────────────────────────────
function ToolOptions(p: { ed: Editor; tl: () => TimelineApi | undefined }) {
  const ed = p.ed;
  const segSel = () => { const s = ed.sel(); return s?.kind === 'seg' ? s.i : -1; };
  const gapSel = () => { const s = ed.sel(); return s?.kind === 'gap' ? s : null; };
  return (
    <div class="vx-opts">
      <Switch>
        <Match when={ed.tool() === 'trim'}>
          <button class="vx-opt" onClick={ed.setIn} data-tip="Start the part here  (I)"><VxIcon name="inPoint" size={15} />Set start</button>
          <button class="vx-opt" onClick={ed.setOut} data-tip="End the part after this frame  (O)"><VxIcon name="outPoint" size={15} />Set end</button>
          <button class="vx-opt" onClick={ed.split} data-tip="Split at the playhead  (S)"><VxIcon name="split" size={15} />Split</button>
          <span class="vx-opt-sep" />
          <Show when={gapSel()} fallback={
            <button class="vx-opt" disabled={segSel() < 0 || ed.doc().segs.length < 2} onClick={() => ed.removeSeg(segSel())}
              data-tip={ed.doc().segs.length < 2 ? 'Split first, then select a part to remove' : 'Remove the selected part  (Delete)'}>
              <VxIcon name="trash" size={15} />Remove part
            </button>
          }>
            {(g) => <button class="vx-opt" onClick={() => ed.restoreGap(g().a, g().b)} data-tip="Put the removed part back"><VxIcon name="restore" size={15} />Restore part</button>}
          </Show>
          <span class="flex" />
          <span class="vx-opt-hint">Drag the edges of a part to trim · click a part to select it</span>
        </Match>
        <Match when={ed.tool() === 'crop'}>
          <div class="seg vx-aspects">
            <For each={ASPECTS}>{(a) => (
              <button classList={{ on: ed.doc().aspect === a.key }} onClick={() => ed.setAspect(a.key)}>{a.label}</button>
            )}</For>
          </div>
          <span class="flex" />
          <span class="vx-opt-hint">Drag the frame to move it · scroll to zoom</span>
          <button class="vx-opt" disabled={!ed.doc().crop} onClick={ed.resetCrop} data-tip="Show the whole picture"><VxIcon name="reset" size={15} />Reset</button>
          <button class="vx-opt vx-opt-done" onClick={() => ed.setTool('trim')} data-tip="Done  (Esc)"><VxIcon name="check" size={15} />Done</button>
        </Match>
        <Match when={ed.tool() === 'annotate'}>
          <AnnKindBtn ed={ed} k="text" icon="text" label="Text" keyHint="Shift+T" />
          <AnnKindBtn ed={ed} k="arrow" icon="arrow" label="Arrow" keyHint="Shift+W" />
          <AnnKindBtn ed={ed} k="rect" icon="rect" label="Box" keyHint="Shift+R" />
          <AnnKindBtn ed={ed} k="blur" icon="blur" label="Blur" keyHint="Shift+B" />
          <span class="vx-opt-sep" />
          <StylePicker ed={ed} />
          <span class="flex" />
          <Show when={ed.selAnn()?.kind === 'text'}>
            <TextField ed={ed} />
          </Show>
          <Show when={ed.selAnn()} fallback={<span class="vx-opt-hint">{ed.placing() ? 'Click or drag on the video' : 'Pick a shape, then draw on the video'}</span>}>
            <span class="vx-opt-hint num">Shows {fmtTime(ed.selAnn()!.start)} – {fmtTime(ed.selAnn()!.end)}</span>
            <button class="vx-opt" onClick={() => ed.deleteSel()} data-tip="Delete  (Delete)"><VxIcon name="trash" size={15} />Delete</button>
          </Show>
        </Match>
      </Switch>
    </div>
  );
}

function AnnKindBtn(p: { ed: Editor; k: AnnKind; icon: VxIconName; label: string; keyHint: string }) {
  return (
    <button class="vx-opt" classList={{ on: p.ed.placing() === p.k }} onClick={() => p.ed.setPlacing(p.ed.placing() === p.k ? null : p.k)}
      data-tip={`${p.label}  (${p.keyHint})`} aria-pressed={p.ed.placing() === p.k}>
      <VxIcon name={p.icon} size={15} />{p.label}
    </button>
  );
}

/** Colour and size: applies to the selected annotation, and to new ones. */
function StylePicker(p: { ed: Editor }) {
  const ed = p.ed;
  const target = () => ed.selAnn();
  const color = () => target()?.color ?? ed.style().color;
  const isBlur = () => target()?.kind === 'blur' || (!target() && ed.placing() === 'blur');
  const setColor = (c: string) => {
    ed.setStyle({ ...ed.style(), color: c });
    const a = target();
    if (a && a.kind !== 'blur') ed.patchAnn(a.id, { color: c });
  };
  const kind = () => target()?.kind ?? ed.placing() ?? 'arrow';
  const sizes = () => {
    const base = ed.defaultSize(kind());
    return [{ l: 'S', v: Math.max(1, Math.round(base * 0.6)) }, { l: 'M', v: base }, { l: 'L', v: Math.round(base * 1.6) }];
  };
  const curSize = () => target()?.size ?? (ed.style().size || ed.defaultSize(kind()));
  const setSize = (v: number) => {
    ed.setStyle({ ...ed.style(), size: v });
    const a = target();
    if (!a || a.kind === 'blur') return;
    if (a.kind === 'text') {
      const m = measureText(a.text, v);
      ed.patchAnn(a.id, { size: v, w: m.w, h: m.h });
    } else ed.patchAnn(a.id, { size: v });
  };
  createEffect(on(() => ed.selAnn()?.id, () => { const a = ed.selAnn(); if (a && a.kind !== 'blur') ed.setStyle({ color: a.color, size: 0 }); }));
  return (
    <Show when={!isBlur()} fallback={<span class="vx-opt-hint">Blur hides what's under it in the exported video</span>}>
      <div class="vx-swatches" role="radiogroup" aria-label="Colour">
        <For each={COLORS}>{(c) => (
          <button class="vx-swatch" classList={{ on: color().toLowerCase() === c.toLowerCase() }} style={{ '--c': c }} role="radio"
            aria-checked={color().toLowerCase() === c.toLowerCase()} aria-label={c} onClick={() => setColor(c)} />
        )}</For>
      </div>
      <div class="seg vx-sizes" aria-label="Size">
        <For each={sizes()}>{(s) => (
          <button classList={{ on: Math.abs(curSize() - s.v) <= Math.max(1, s.v * 0.12) }} onClick={() => setSize(s.v)} data-tip={kind() === 'text' ? 'Text size' : 'Line width'}>{s.l}</button>
        )}</For>
      </div>
    </Show>
  );
}

// ── Leave confirmation ───────────────────────────────────────────────────────
function Confirm(p: { onResolve: (discard: boolean) => void }) {
  let keep!: HTMLButtonElement;
  onMount(() => keep.focus());
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.onResolve(false); }


  };
  onMount(() => window.addEventListener('keydown', onKey, true));
  onCleanup(() => window.removeEventListener('keydown', onKey, true));
  return (
    <div class="vx-sheet-scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) p.onResolve(false); }}>
      <div class="vx-sheet vx-confirm" role="alertdialog" aria-label="Discard edits?" data-modal>
        <div class="vx-sheet-title">Discard your edits?</div>
        <div class="vx-sheet-sub">You haven't exported them. The original video stays as it is.</div>
        <div class="vx-sheet-foot">
          <span class="flex" />
          <button class="btn btn-text btn-outline" ref={keep} onClick={() => p.onResolve(false)}>Keep editing</button>
          <button class="btn btn-text vx-danger" onClick={() => p.onResolve(true)}>Discard</button>
        </div>
      </div>
    </div>
  );
}

/** The selected text annotation's text. Focused right after placing one (or on double-click). */
function TextField(p: { ed: Editor }) {
  const ed = p.ed;
  let input!: HTMLInputElement;
  const a = () => ed.selAnn();
  createEffect(on(ed.editingText, (id) => { if (id != null && id === a()?.id) queueMicrotask(() => { input?.focus(); input?.select(); }); }));
  let began = false;
  const onInput = () => {
    const cur = a();
    if (!cur) return;
    if (!began) { ed.hist.begin(); began = true; }
    const m = measureText(input.value, cur.size);
    ed.patchAnn(cur.id, { text: input.value, w: m.w, h: m.h }, true);
  };
  const done = () => {
    if (began) { ed.hist.end(); began = false; }
    const cur = a();
    if (cur && !cur.text.trim()) ed.deleteSel();
    ed.setEditingText(null);
  };
  onCleanup(() => { if (began) ed.hist.end(); });
  return (
    <input ref={input} class="vx-text-field" type="text" value={a()?.text ?? ''} placeholder="Type the text" aria-label="Text" spellcheck={false}
      onInput={onInput} onBlur={done}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); input.blur(); } }} />
  );
}