// Image editor tool page: a welcome screen (drop / choose / recent pictures) or the editor itself.
import { createEffect, createMemo, createResource, createSignal, For, JSX, on, onCleanup, onMount, Show } from 'solid-js';
import '../../../styles/image-editor.css';
import { diskChanged } from '../../../commands/actions';
import { eventChord } from '../../../commands/registry';
import { invoke, thumbUrl } from '../../../ipc/invoke';
import { baseName, extOf, fmtDate, fmtSize, parentOf, samePath } from '../../../lib/fs';
import { animate } from '../../../lib/motion';
import { known } from '../../../state/system';
import { activeId, currentDir, expectSelection, navigate, newTab, refresh, splitShowing, Tab, tabs } from '../../../state/tabs';
import { dismissToast, menu, paletteOpen, picker, quickLook, settingsOpen, toast, toastError } from '../../../state/ui';
import { openTool } from '../../../tools/actions';
import type { ToolPageProps } from '../../../tools/registry';
import { baseSize, Doc, flip, isEdited, Mark, maxCrop, outSize, RedactMode, Shape, snapCrop, strokeFor, textFor, turn } from './doc';
import { EdIcon, EdIconName } from './icons';
import { canEdit, copyPng, Format, recentPictures, saveImage, workerRender } from './io';
import { Ratio, Session, sessionFor, endSession, Tool } from './session';
import { aspectOf, Stage, StageApi, straightened } from './Stage';

const FORMATS_TEXT = 'PNG, JPEG, WebP, GIF, BMP and AVIF';
const COLORS = ['#ff3b30', '#ff9500', '#ffd60a', '#34c759', '#0a84ff', '#1c1c1e', '#ffffff'];
const COLOR_NAMES = ['Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Black', 'White'];

export default function ImageEditor(p: ToolPageProps) {
  return (
    <Show when={p.path} keyed fallback={<Welcome tab={p.tab} />}>
      {(path) => <Editor tab={p.tab} path={path} />}
    </Show>
  );
}

/** Open dropped / chosen files: the first picture here, the rest in new tabs. */
function openFiles(tab: Tab, paths: string[], replaceHere: boolean) {
  const pics = paths.filter((x) => canEdit(baseName(x)));
  if (!pics.length) { toast({ kind: 'info', text: "That isn't a picture the editor can open", detail: `It opens ${FORMATS_TEXT} files.` }); return; }
  pics.slice(0, 8).forEach((path, i) => openTool('image', { path, tab, newTab: i > 0 || !replaceHere }));
}
const useDrop = (tab: Tab, replaceHere: () => boolean) => (el: HTMLElement) => {
  const h = (e: Event) => openFiles(tab, (e as CustomEvent<string[]>).detail, replaceHere());
  el.addEventListener('mx-open-files', h);
  onCleanup(() => el.removeEventListener('mx-open-files', h));
};

async function choose(tab: Tab, here = true) {
  try {
    const path = await invoke('image_pick', { start: known()?.pictures ?? null });
    if (path) openFiles(tab, [path], here);
  } catch (e) { toastError(e, "Couldn't show the file picker"); }
}

// ── Welcome ──────────────────────────────────────────────────────────────────
function Welcome(p: { tab: Tab }) {
  let el!: HTMLDivElement;
  const [recent] = createResource(() => recentPictures(12));
  onMount(() => animate(el, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 'nav'));
  return (
    <div class="ie-welcome" ref={(e) => { el = e; useDrop(p.tab, () => true)(e); }} data-drop-open="Edit in Image editor">
      <div class="ie-welcome-inner">
        <div class="ie-drop">
          <div class="ie-drop-icon"><EdIcon name="image" size={28} /></div>
          <h1>Edit a picture</h1>
          <p>Drop a picture here or choose one. Crop and straighten, resize, hide private details and mark it up.</p>
          <button class="btn btn-text ie-primary" onClick={() => choose(p.tab)}><EdIcon name="folder" size={16} />Choose picture…</button>
          <span class="ie-formats">{FORMATS_TEXT}</span>
        </div>
        <Show when={recent()?.length}>
          <section class="ie-recent">
            <h2>Recent pictures</h2>
            <div class="ie-recent-grid">
              <For each={recent()}>{(r) => (
                <button class="ie-rec" title={r.path} onClick={() => openTool('image', { path: r.path, tab: p.tab })}
                  onAuxClick={(e) => { if (e.button === 1) openTool('image', { path: r.path, tab: p.tab, newTab: true }); }}>
                  <span class="ie-rec-thumb"><img src={thumbUrl(r.path, 256, r.modified) ?? ''} alt="" loading="lazy" draggable={false} /></span>
                  <span class="ie-rec-name">{baseName(r.path)}</span>
                  <span class="ie-rec-sub num">{fmtDate(r.time)}</span>
                </button>
              )}</For>
            </div>
          </section>
        </Show>
      </div>
    </div>
  );
}

// ── Editor ───────────────────────────────────────────────────────────────────
function Btn(p: { icon: EdIconName; tip: string; onClick: () => void; disabled?: boolean; on?: boolean; label?: string; class?: string }) {
  return (
    <button class={`btn btn-sm ${p.label ? 'btn-text' : 'btn-icon'} ${p.class ?? ''}`} classList={{ on: !!p.on }} data-tip={p.tip} aria-label={p.tip}
      aria-pressed={p.on === undefined ? undefined : p.on} disabled={p.disabled} onClick={() => p.onClick()}>
      <EdIcon name={p.icon} size={16} />{p.label}
    </button>
  );
}
const Sep = () => <span class="ie-sep" />;

function Editor(p: { tab: Tab; path: string }) {
  const s: Session = sessionFor(p.tab.id, p.path);
  let root!: HTMLDivElement;
  let stage: StageApi | null = null;
  const [zoom, setZoom] = createSignal(100);
  const [straightening, setStraightening] = createSignal(false);
  const [saveOpen, setSaveOpen] = createSignal(false);
  const [busy, setBusy] = createSignal<null | 'copy' | 'replace' | 'clip'>(null);
  const ready = () => !!s.img();
  const doc = s.doc;
  const name = baseName(p.path);
  const out = () => outSize(doc());

  // ── Edits ──────────────────────────────────────────────────────────────────
  const selectedMark = () => doc().marks.find((m) => m.id === s.selected());
  const patchSelected = (f: (m: Mark) => Mark) => {
    const m = selectedMark();
    if (!m) return false;
    const d = doc();
    s.commit({ ...d, marks: d.marks.map((x) => (x.id === m.id ? f(x) : x)) }, d);
    return true;
  };
  const deleteSelected = () => {
    const m = selectedMark();
    if (!m) return false;
    const d = doc();
    s.commit({ ...d, marks: d.marks.filter((x) => x.id !== m.id) }, d);
    s.setSelected(null);
    return true;
  };
  const setTool = (t: Tool) => {
    if (!ready()) return;
    const next = s.tool() === t && t !== 'none' ? 'none' : t;
    if (next !== 'redact' && next !== 'annotate') s.setSelected(null);
    else { const m = selectedMark(); if (m && (m.t === 'redact') !== (next === 'redact')) s.setSelected(null); }
    s.setTool(next);
  };
  const setRatio = (r: Ratio, portrait = s.portrait()) => {
    s.setRatio(r);
    s.setPortrait(portrait);
    const d = doc();
    const a = aspectOf(r, d, portrait);
    if (a) s.commit({ ...d, crop: snapCrop(d, maxCrop(d, a)) }, d);
  };
  let straightenFrom: Doc | null = null;
  const onStraighten = (v: number) => {
    straightenFrom ??= doc();
    s.preview(straightened(straightenFrom, Math.round(v * 10) / 10));
  };
  const endStraighten = () => {
    setStraightening(false);
    if (!straightenFrom) return;
    const from = straightenFrom;
    straightenFrom = null;
    const d = doc();
    s.commit(d.angle === from.angle ? from : { ...d, crop: snapCrop(d, d.crop) }, from);
  };
  const shapeLevelChange = (lvl: number) => {
    s.setLevel(lvl);
    const d = doc();
    patchSelected((m) => m.t === 'text' ? { ...m, size: textFor(d, lvl) } : m.t === 'redact' ? m : { ...m, size: m.t === 'hl' ? strokeFor(d, lvl) * 4.5 : strokeFor(d, lvl) });
  };
  const colorChange = (c: string) => {
    if ((selectedMark()?.t ?? s.shape()) === 'hl') s.setHlColor(c); else s.setColor(c);
    patchSelected((m) => (m.t === 'redact' ? m : { ...m, color: c }));
  };
  const redactModeChange = (mode: RedactMode) => {
    s.setRedactMode(mode);
    patchSelected((m) => (m.t === 'redact' ? { ...m, mode } : m));
  };
  // Selecting a mark shows its own colour and size in the bar.
  createEffect(on(s.selected, () => {
    const m = selectedMark();
    if (!m || m.t === 'redact') { if (m) s.setRedactMode(m.mode); return; }
    s.setShape(m.t as Shape);
    if (m.t === 'hl') s.setHlColor(m.color); else s.setColor(m.color);
    const d = doc();
    const want = m.t === 'text' ? [0, 1, 2].map((l) => textFor(d, l)) : [0, 1, 2].map((l) => strokeFor(d, l) * (m.t === 'hl' ? 4.5 : 1));
    let best = 0;
    want.forEach((v, i) => { if (Math.abs(v - m.size) < Math.abs(want[best] - m.size)) best = i; });
    s.setLevel(best);
  }, { defer: true }));

  // ── Estimates (real encodes of a downscaled render, scaled up) ─────────────
  const [estimate, setEstimate] = createSignal<{ size: number; exact: boolean } | null>(null);
  let estSeq = 0, estTimer = 0;
  createEffect(on([doc, s.format, s.quality, () => s.tool() === 'resize' || saveOpen(), ready], ([d, f, q, want, r]) => {
    clearTimeout(estTimer);
    if (!want || !r) return;
    const id = ++estSeq;
    setEstimate((e) => (e ? { ...e } : null));
    estTimer = window.setTimeout(() => {
      workerRender(s.key, s.img()!.blob, d, f, q, 1_200_000).then((res) => { if (id === estSeq) setEstimate({ size: res.size, exact: !res.scaled }); }, () => { if (id === estSeq) setEstimate(null); });
    }, 220);
  }));
  onCleanup(() => clearTimeout(estTimer));

  // ── Save / copy ────────────────────────────────────────────────────────────
  const origExt = extOf(name);
  const extFor = (f: Format) => (f === 'jpg' && (origExt === 'jpeg' || origExt === 'jpg') ? origExt : f);
  async function save(mode: 'copy' | 'replace') {
    if (!ready() || busy()) return;
    setBusy(mode);
    setSaveOpen(false);
    let toastId = 0;
    const slow = window.setTimeout(() => { if (busy()) toastId = toast({ kind: 'progress', text: mode === 'copy' ? 'Saving a copy…' : 'Replacing the original…', progress: null }); }, 700);
    try {
      const r = await workerRender(s.key, s.img()!.blob, doc(), s.format(), s.quality());
      const saved = await saveImage(p.path, extFor(s.format()), mode, r.bytes);
      s.markSaved();
      afterSave(saved.path, mode, saved.undo);
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (err.code !== 'cancelled') toastError(e, mode === 'copy' ? "Couldn't save the copy" : "Couldn't replace the original");
    } finally {
      clearTimeout(slow);
      if (toastId) dismissToast(toastId);
      setBusy(null);
    }
  }
  function afterSave(path: string, mode: 'copy' | 'replace', undo: number | null) {
    const dir = parentOf(path)!;
    diskChanged(dir);
    for (const t of tabs()) if (t !== p.tab && samePath(currentDir(t), dir) && !t.search()) { expectSelection(t, [baseName(path)]); refresh(t); }
    const tab = p.tab;
    endSession(tab.id);
    // Back to the folder with the new file selected (index and thumbnails follow the file watcher).
    navigate(tab, { kind: 'dir', path: dir }, { sel: [baseName(path)] });
    if (mode === 'copy') toast({ kind: 'success', text: `Saved “${baseName(path)}”`, detail: 'The original is unchanged.', action: { label: 'Edit again', run: () => openTool('image', { path, tab }) } });
    else toast({
      kind: 'success', text: `Replaced “${baseName(p.path)}”`, detail: 'The original is in the Recycle Bin.',
      action: undo != null ? { label: 'Undo', run: () => undoReplace(undo, path, tab) } : undefined,
    }, 8000);
  }
  async function undoReplace(token: number, edited: string, tab: Tab) {
    try {
      const back = await invoke('image_undo_replace', { token });
      const dir = parentOf(back)!;
      diskChanged(dir, parentOf(edited));
      for (const t of tabs()) if (samePath(currentDir(t), dir) && !t.search()) { expectSelection(t, [baseName(back)]); refresh(t); }
      if (!tabs().includes(tab)) newTab({ kind: 'dir', path: dir });
      toast({ kind: 'info', text: `Restored “${baseName(back)}”`, detail: 'The edited version is in the Recycle Bin.' });
    } catch (e) { toastError(e, "Couldn't undo the replace"); }
  }
  async function copyImage() {
    if (!ready() || busy()) return;
    setBusy('clip');
    try {
      await copyPng(workerRender(s.key, s.img()!.blob, doc(), 'png', 1).then((r) => new Blob([r.bytes], { type: 'image/png' })));
      toast({ kind: 'success', text: 'Copied to the clipboard', detail: `${out().w} × ${out().h} PNG` }, 2500);
    } catch (e) { toastError(e, "Couldn't copy the picture"); }
    finally { setBusy(null); }
  }

  // ── Keyboard ───────────────────────────────────────────────────────────────
  const active = () => activeId() === p.tab.id && (!splitShowing() || root.contains(document.activeElement));
  onMount(() => {
    root.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !active() || paletteOpen() || settingsOpen() || quickLook() || picker() || menu()) return;
      const el = e.target as HTMLElement;
      if (el.closest?.('[data-modal]:not(.ie-save-panel)')) return;
      const typing = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'range');
      const chord = eventChord(e);
      if (!chord) return;
      const run = (f: () => unknown) => { e.preventDefault(); e.stopPropagation(); f(); };
      if (saveOpen() && chord === 'Escape') return run(() => setSaveOpen(false));
      switch (chord) {
        case 'Ctrl+Z': if (!typing) return run(() => s.undo()); return;
        case 'Ctrl+Y': case 'Ctrl+Shift+Z': if (!typing) return run(() => s.redo()); return;
        case 'Ctrl+S': return run(() => save('copy'));
        case 'Ctrl+Shift+S': return run(() => save('replace'));
        case 'Ctrl+C': if (!typing && !window.getSelection()?.toString()) return run(copyImage); return;
        case 'Ctrl+0': return run(() => stage?.fit());
        case 'Ctrl+1': return run(() => stage?.actual());
        case 'Ctrl+=': case 'Ctrl+Shift+=': case 'Ctrl++': return run(() => stage?.zoomBy(1.5));
        case 'Ctrl+-': return run(() => stage?.zoomBy(1 / 1.5));
      }
      if (typing) return;
      const tool = s.tool();
      switch (chord) {
        case 'C': return run(() => setTool('crop'));
        case 'R': return run(() => setTool('resize'));
        case 'X': return run(() => setTool('redact'));
        case 'A': return run(() => setTool('annotate'));
        case 'V': return run(() => setTool('none'));
        case 'Escape':
          if (s.selected() != null) return run(() => s.setSelected(null));
          if (tool !== 'none') return run(() => setTool('none'));
          return;
        case 'Enter':
          if (tool === 'crop') return run(() => setTool('none'));
          { const m = selectedMark(); if (m?.t === 'text') return run(() => stage?.editText(m.id)); }
          return;
        case 'Delete': case 'Backspace': if (s.selected() != null) return run(deleteSelected); return;
        case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown':
        case 'Shift+ArrowLeft': case 'Shift+ArrowRight': case 'Shift+ArrowUp': case 'Shift+ArrowDown': {
          if (s.selected() == null) return;
          const step = e.shiftKey ? 10 : 1;
          const k = e.key;
          const dx = k === 'ArrowLeft' ? -step : k === 'ArrowRight' ? step : 0, dy = k === 'ArrowUp' ? -step : k === 'ArrowDown' ? step : 0;
          return run(() => nudge(dx, dy, e.repeat));
        }
      }
      if (tool === 'annotate' && /^[1-7]$/.test(chord)) return run(() => s.setShape(SHAPES[Number(chord) - 1][0]));
      if (tool === 'redact' && /^[1-3]$/.test(chord)) return run(() => redactModeChange(MODES[Number(chord) - 1][0]));
    };
    window.addEventListener('keydown', onKey, true);
    onCleanup(() => window.removeEventListener('keydown', onKey, true));
  });
  let nudgeFrom: Doc | null = null, nudgeTimer = 0;
  function nudge(dx: number, dy: number, repeat: boolean) {
    const d = doc();
    const m = selectedMark();
    if (!m) return;
    // Held arrow keys are one undo step.
    if (!repeat || !nudgeFrom) nudgeFrom = d;
    const moved = { ...d, marks: d.marks.map((x) => (x.id === m.id ? moveMarkBy(x, dx, dy) : x)) };
    s.preview(moved);
    clearTimeout(nudgeTimer);
    const from = nudgeFrom;
    nudgeTimer = window.setTimeout(() => { s.commit(doc(), from); nudgeFrom = null; }, 350);
  }

  // Unsaved edits survive tab switches (the session lives on); leaving the page closes popovers.
  onCleanup(() => { if (nudgeFrom) { s.commit(doc(), nudgeFrom); nudgeFrom = null; } });

  const dims = () => (ready() ? `${out().w.toLocaleString()} × ${out().h.toLocaleString()}` : '');
  const edited = () => s.dirty();
  return (
    <div class="ie" ref={(e) => { root = e; useDrop(p.tab, () => !s.dirty())(e); }} tabindex="-1" data-drop-open="Edit in Image editor">
      <header class="ie-bar">
        <div class="ie-title" title={p.path}>
          <span class="ie-name">{name}</span>
          <span class="ie-dims num">{dims()}</span>
          <Show when={edited()}><span class="ie-edited" data-tip="Unsaved changes">Edited</span></Show>
        </div>
        <div class="seg ie-tools" role="toolbar" aria-label="Tools">
          <For each={TOOLS}>{([id, label, icon, key]) => (
            <button classList={{ on: s.tool() === id }} disabled={!ready()} data-tip={`${label} (${key})`} aria-pressed={s.tool() === id} onClick={() => setTool(id)}>
              <EdIcon name={icon} size={16} /><span class="ie-tool-label">{label}</span>
            </button>
          )}</For>
        </div>
        <div class="ie-actions">
          <div class="ie-zoom">
            <Btn icon="minus" tip="Zoom out (Ctrl+−)" disabled={!ready()} onClick={() => stage?.zoomBy(1 / 1.5)} />
            <button class="ie-zoom-pct num" disabled={!ready()} data-tip="Actual size (Ctrl+1)" onClick={() => stage?.actual()}>{ready() ? `${zoom()}%` : '–'}</button>
            <Btn icon="plus" tip="Zoom in (Ctrl+=)" disabled={!ready()} onClick={() => stage?.zoomBy(1.5)} />
            <Btn icon="fit" tip="Fit to window (Ctrl+0)" disabled={!ready()} onClick={() => stage?.fit()} />
          </div>
          <Sep />
          <Btn icon="undo" tip="Undo (Ctrl+Z)" disabled={!s.canUndo()} onClick={() => s.undo()} />
          <Btn icon="redo" tip="Redo (Ctrl+Y)" disabled={!s.canRedo()} onClick={() => s.redo()} />
          <Btn icon="revert" tip="Reset all edits" disabled={!ready() || !isEdited(doc())} onClick={() => s.reset()} />
          <Sep />
          <Btn icon="copy" tip="Copy picture (Ctrl+C)" disabled={!ready() || !!busy()} onClick={copyImage} />
          <div class="ie-save-wrap">
            <button class="btn btn-sm btn-text ie-save" classList={{ open: saveOpen() }} disabled={!ready() || !!busy()} data-tip="Save (Ctrl+S saves a copy)"
              aria-haspopup="dialog" aria-expanded={saveOpen()} onClick={() => setSaveOpen((v) => !v)}>
              <Show when={busy() === 'copy' || busy() === 'replace'} fallback={<EdIcon name="save" size={16} />}><span class="spinner ie-spin" /></Show>
              Save<EdIcon name="chevronDown" size={12} />
            </button>
            <Show when={saveOpen()}>
              <SavePanel s={s} name={name} out={out()} estimate={estimate()} onClose={() => setSaveOpen(false)} onSave={save} />
            </Show>
          </div>
        </div>
      </header>
      <div class="ie-body">
        <Show when={!s.error()} fallback={<LoadError tab={p.tab} path={p.path} message={s.error()!} />}>
          <Stage s={s} api={(a) => (stage = a)} straightening={straightening} onZoom={setZoom} />
          <Show when={ready() && s.tool() !== 'none'}>
            <Options s={s} tool={s.tool()} setRatio={setRatio} onStraighten={onStraighten} startStraighten={() => setStraightening(true)} endStraighten={endStraighten}
              shapeLevelChange={shapeLevelChange} colorChange={colorChange} redactModeChange={redactModeChange} deleteSelected={deleteSelected}
              estimate={estimate()} done={() => setTool('none')} />
          </Show>
        </Show>
      </div>
    </div>
  );
}

const moveMarkBy = (m: Mark, dx: number, dy: number): Mark => {
  switch (m.t) {
    case 'arrow': case 'line': return { ...m, x1: m.x1 + dx, y1: m.y1 + dy, x2: m.x2 + dx, y2: m.y2 + dy };
    case 'pen': case 'hl': return { ...m, pts: m.pts.map((v, i) => v + (i % 2 ? dy : dx)) };
    default: return { ...m, x: m.x + dx, y: m.y + dy };
  }
};

const TOOLS: [Tool, string, EdIconName, string][] = [
  ['crop', 'Crop', 'crop', 'C'], ['resize', 'Resize', 'resize', 'R'], ['redact', 'Redact', 'redact', 'X'], ['annotate', 'Annotate', 'annotate', 'A'],
];
const SHAPES: [Shape, string, EdIconName][] = [
  ['arrow', 'Arrow', 'arrow'], ['rect', 'Rectangle', 'rect'], ['ellipse', 'Ellipse', 'ellipse'], ['line', 'Line', 'line'],
  ['pen', 'Pen', 'pen'], ['hl', 'Highlighter', 'hl'], ['text', 'Text', 'text'],
];
const MODES: [RedactMode, string, EdIconName][] = [['blur', 'Blur', 'blur'], ['pixelate', 'Pixelate', 'pixelate'], ['box', 'Solid box', 'box']];
const RATIOS: [Ratio, string][] = [['free', 'Free'], ['original', 'Original'], ['1:1', '1:1'], ['4:3', '4:3'], ['3:2', '3:2'], ['16:9', '16:9'], ['9:16', '9:16']];

function Options(p: {
  s: Session; tool: Tool; setRatio: (r: Ratio, portrait?: boolean) => void;
  onStraighten: (v: number) => void; startStraighten: () => void; endStraighten: () => void;
  shapeLevelChange: (l: number) => void; colorChange: (c: string) => void; redactModeChange: (m: RedactMode) => void; deleteSelected: () => boolean;
  estimate: { size: number; exact: boolean } | null; done: () => void;
}) {
  const s = p.s;
  let el!: HTMLDivElement;
  onMount(() => animate(el, [{ opacity: 0, transform: 'translate(-50%, 6px) scale(0.98)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], 'menu'));
  const d = s.doc;
  const swappable = () => { const r = s.ratio(); return r === '4:3' || r === '3:2' || r === '16:9' || (r === 'original' && baseSize(d()).w !== baseSize(d()).h); };
  const commitGeom = (f: (x: Doc) => Doc) => { const x = d(); s.commit(f(x), x); };
  const sel = () => d().marks.find((m) => m.id === s.selected());
  const curColor = () => ((sel()?.t ?? s.shape()) === 'hl' ? s.hlColor() : s.color());
  return (
    <div class="ie-options ie-float" ref={el} role="toolbar" aria-label="Tool options" onPointerDown={(e) => e.stopPropagation()}>
      <Show when={p.tool === 'crop'}>
        <div class="seg seg-sm ie-ratios">
          <For each={RATIOS}>{([r, label]) => (
            <button classList={{ on: s.ratio() === r }} data-tip={r === 'free' ? 'Free crop (hold Shift to keep the shape)' : r === 'original' ? 'Original shape' : `${label} crop`} onClick={() => p.setRatio(r)}>{label}</button>
          )}</For>
        </div>
        <Btn icon="orient" tip="Swap portrait / landscape" disabled={!swappable()} on={s.portrait() && swappable()} onClick={() => p.setRatio(s.ratio(), !s.portrait())} />
        <Sep />
        <label class="ie-straighten" data-tip="Straighten (double-click to reset)">
          <EdIcon name="straighten" size={16} />
          <input type="range" min="-45" max="45" step="0.1" value={d().angle} aria-label="Straighten"
            onPointerDown={() => p.startStraighten()} onInput={(e) => p.onStraighten(Number(e.currentTarget.value))}
            onChange={() => p.endStraighten()} onPointerUp={() => p.endStraighten()} onKeyUp={() => p.endStraighten()}
            onDblClick={() => { p.onStraighten(0); p.endStraighten(); }} />
          <span class="ie-deg num">{d().angle.toFixed(1)}°</span>
        </label>
        <Sep />
        <Btn icon="rotL" tip="Rotate left" onClick={() => commitGeom((x) => turn(x, -1))} />
        <Btn icon="rotR" tip="Rotate right" onClick={() => commitGeom((x) => turn(x, 1))} />
        <Btn icon="flipH" tip="Flip horizontally" onClick={() => commitGeom((x) => flip(x, 'x'))} />
        <Btn icon="flipV" tip="Flip vertically" onClick={() => commitGeom((x) => flip(x, 'y'))} />
        <Sep />
        <button class="btn btn-sm btn-text ie-done" data-tip="Done (Enter)" onClick={p.done}><EdIcon name="check" size={14} />Done</button>
      </Show>
      <Show when={p.tool === 'resize'}>
        <ResizeOptions s={s} estimate={p.estimate} />
      </Show>
      <Show when={p.tool === 'redact'}>
        <div class="seg seg-sm">
          <For each={MODES}>{([m, label, icon], i) => (
            <button classList={{ on: s.redactMode() === m }} data-tip={`${label} (${i() + 1})`} onClick={() => p.redactModeChange(m)}><EdIcon name={icon} size={14} />{label}</button>
          )}</For>
        </div>
        <span class="ie-hint">{sel() ? 'Drag to move, handles to resize' : 'Drag over what you want to hide'}</span>
        <Show when={sel()}><Sep /><Btn icon="trash" tip="Delete (Del)" onClick={() => p.deleteSelected()} /></Show>
      </Show>
      <Show when={p.tool === 'annotate'}>
        <div class="seg seg-sm ie-shapes">
          <For each={SHAPES}>{([sh, label, icon], i) => (
            <button classList={{ on: s.shape() === sh }} data-tip={`${label} (${i() + 1})`} aria-label={label} onClick={() => { s.setShape(sh); s.setSelected(null); }}><EdIcon name={icon} size={16} /></button>
          )}</For>
        </div>
        <Sep />
        <div class="ie-swatches" role="radiogroup" aria-label="Colour">
          <For each={COLORS}>{(c, i) => (
            <button class="ie-swatch" classList={{ on: curColor().toLowerCase() === c }} style={{ '--c': c }} role="radio" aria-checked={curColor().toLowerCase() === c}
              data-tip={COLOR_NAMES[i()]} aria-label={COLOR_NAMES[i()]} onClick={() => p.colorChange(c)} />
          )}</For>
        </div>
        <Sep />
        <div class="ie-sizes" role="radiogroup" aria-label="Thickness">
          <For each={['Thin', 'Medium', 'Thick']}>{(label, i) => (
            <button class="ie-size" classList={{ on: s.level() === i() }} role="radio" aria-checked={s.level() === i()} data-tip={(s.shape() === 'text' ? ['Small', 'Medium', 'Large'] : ['Thin', 'Medium', 'Thick'])[i()]}
              aria-label={label} onClick={() => p.shapeLevelChange(i())}><span style={{ width: `${[4, 7, 11][i()]}px`, height: `${[4, 7, 11][i()]}px` }} /></button>
          )}</For>
        </div>
        <Show when={sel()}><Sep /><Btn icon="trash" tip="Delete (Del)" onClick={() => p.deleteSelected()} /></Show>
      </Show>
    </div>
  );
}

function ResizeOptions(p: { s: Session; estimate: { size: number; exact: boolean } | null }) {
  const s = p.s;
  const [unit, setUnit] = createSignal<'px' | '%'>('px');
  const [lock, setLock] = createSignal(true);
  const d = s.doc;
  const out = () => outSize(d());
  const sc = () => d().scale ?? { x: 1, y: 1 };
  const val = (axis: 'w' | 'h') => (unit() === 'px' ? out()[axis] : Math.round((axis === 'w' ? sc().x : sc().y) * 1000) / 10);
  let from: Doc | null = null;
  const MAXS = 32767;
  function apply(axis: 'w' | 'h', raw: string, commit: boolean) {
    const v = Number(raw);
    const base = from ?? d();
    if (!Number.isFinite(v) || v <= 0) return;
    const c = base.crop;
    const cur = base.scale ?? { x: 1, y: 1 };
    let k = unit() === 'px' ? v / (axis === 'w' ? c.w : c.h) : v / 100;
    k = Math.min(k, MAXS / (axis === 'w' ? c.w : c.h));
    const next = lock() ? { x: k, y: k } : axis === 'w' ? { x: k, y: cur.y } : { x: cur.x, y: k };
    const nd: Doc = { ...base, scale: Math.abs(next.x - 1) < 1e-9 && Math.abs(next.y - 1) < 1e-9 ? null : next };
    if (commit) { s.commit(nd, base); from = null; } else { from ??= base; s.preview(nd); }
  }
  const field = (axis: 'w' | 'h', label: string) => (
    <label class="ie-field" data-tip={label}>
      <span>{axis === 'w' ? 'W' : 'H'}</span>
      <input type="number" class="num" min="1" step={unit() === 'px' ? 1 : 0.1} value={val(axis)} aria-label={label}
        onInput={(e) => apply(axis, e.currentTarget.value, false)}
        onChange={(e) => apply(axis, e.currentTarget.value, true)}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { if (from) { s.preview(from); from = null; } e.currentTarget.blur(); } }} />
    </label>
  );
  return (
    <>
      {field('w', 'Width')}
      <button class="btn btn-sm btn-icon" classList={{ on: lock() }} data-tip={lock() ? 'Keep proportions: on' : 'Keep proportions: off'} aria-pressed={lock()}
        onClick={() => { const l = !lock(); setLock(l); if (l && d().scale) { const x = d(); s.commit({ ...x, scale: { x: x.scale!.x, y: x.scale!.x } }, x); } }}>
        <EdIcon name={lock() ? 'lockOn' : 'lockOff'} size={16} />
      </button>
      {field('h', 'Height')}
      <div class="seg seg-sm">
        <button classList={{ on: unit() === 'px' }} onClick={() => setUnit('px')}>px</button>
        <button classList={{ on: unit() === '%' }} onClick={() => setUnit('%')}>%</button>
      </div>
      <Sep />
      <span class="ie-result num">
        {out().w.toLocaleString()} × {out().h.toLocaleString()} px
        <span class="ie-est">{p.estimate ? `${p.estimate.exact ? '' : '≈ '}${fmtSize(p.estimate.size)} as ${s.format() === 'jpg' ? 'JPEG' : s.format().toUpperCase()}` : '…'}</span>
      </span>
      <Show when={d().scale}>
        <button class="btn btn-sm btn-text" data-tip="Back to the original size" onClick={() => { const x = d(); s.commit({ ...x, scale: null }, x); }}>Original size</button>
      </Show>
    </>
  );
}

function SavePanel(p: { s: Session; name: string; out: { w: number; h: number }; estimate: { size: number; exact: boolean } | null; onClose: () => void; onSave: (m: 'copy' | 'replace') => void }) {
  const s = p.s;
  let el!: HTMLDivElement;
  onMount(() => {
    animate(el, [{ opacity: 0, transform: 'translateY(-4px) scale(0.98)' }, { opacity: 1, transform: 'none' }], 'menu');
    const away = (e: PointerEvent) => { if (!el.contains(e.target as Node) && !(e.target as HTMLElement).closest('.ie-save')) p.onClose(); };
    window.addEventListener('pointerdown', away, true);
    onCleanup(() => window.removeEventListener('pointerdown', away, true));
    el.querySelector<HTMLButtonElement>('.ie-save-copy')?.focus();
  });
  const stem = p.name.replace(/\.[^.]+$/, '');
  const orig = extOf(p.name);
  const ext = () => (s.format() === 'jpg' && (orig === 'jpeg' || orig === 'jpg') ? orig : s.format());
  const sameFmt = () => ext() === orig;
  const fmts: [Format, string][] = [['png', 'PNG'], ['jpg', 'JPEG'], ['webp', 'WebP']];
  const lossy = () => s.format() !== 'png';
  const note = createMemo(() => {
    if (orig === 'gif') return 'Animated GIFs keep their first frame.';
    if (s.format() === 'jpg' && s.img()?.hasAlpha) return 'JPEG has no transparency: it becomes white.';
    return 'Saved without location or camera details.';
  });
  return (
    <div class="ie-save-panel" ref={el} role="dialog" aria-label="Save" data-modal onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); p.onClose(); } }}>
      <div class="ie-sp-row">
        <span class="ie-sp-label">Format</span>
        <div class="seg seg-sm">
          <For each={fmts}>{([f, label]) => <button classList={{ on: s.format() === f }} onClick={() => s.setFormat(f)}>{label}</button>}</For>
        </div>
      </div>
      <Show when={lossy()}>
        <div class="ie-sp-row">
          <span class="ie-sp-label">Quality</span>
          <input type="range" class="ie-quality" min="0.4" max="1" step="0.01" value={s.quality()} aria-label="Quality" onInput={(e) => s.setQuality(Number(e.currentTarget.value))} />
          <span class="ie-sp-val num">{Math.round(s.quality() * 100)}</span>
        </div>
      </Show>
      <div class="ie-sp-meta num">
        {p.out.w.toLocaleString()} × {p.out.h.toLocaleString()} px · {p.estimate ? `${p.estimate.exact ? '' : '≈ '}${fmtSize(p.estimate.size)}` : 'Measuring…'}
      </div>
      <div class="ie-sp-note">{note()}</div>
      <button class="ie-sp-action ie-save-copy" onClick={() => p.onSave('copy')}>
        <span class="ie-sp-a-title">Save a copy</span>
        <span class="ie-sp-a-sub">{stem} (edited).{ext()}</span>
        <kbd>Ctrl+S</kbd>
      </button>
      <button class="ie-sp-action" onClick={() => p.onSave('replace')}>
        <span class="ie-sp-a-title">Replace original</span>
        <span class="ie-sp-a-sub">{sameFmt() ? 'The original goes to the Recycle Bin' : `Saves ${stem}.${ext()}. The original goes to the Recycle Bin.`}</span>
        <kbd>Ctrl+Shift+S</kbd>
      </button>
    </div>
  );
}

function LoadError(p: { tab: Tab; path: string; message: string }): JSX.Element {
  return (
    <div class="ie-error">
      <div class="empty-icon"><EdIcon name="alert" size={28} /></div>
      <div class="empty-title">Can't open this picture</div>
      <div class="empty-detail">{p.message}</div>
      <div class="ie-error-actions">
        <button class="btn btn-sm btn-text btn-outline" onClick={() => choose(p.tab)}>Choose another…</button>
        <button class="btn btn-sm btn-text btn-outline" onClick={() => invoke('open_with', { path: p.path }).catch((e) => toastError(e))}>Open with…</button>
      </div>
    </div>
  );
}
