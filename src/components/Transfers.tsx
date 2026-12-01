// Transfers panel: a compact indicator while anything runs, a job list on click, and the
// one-time conflict view. Progress moves by transform only; numbers sit in fixed-width,
// layout-contained boxes so ~10 updates a second never relayout the app.
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show } from 'solid-js';
import type { ConflictAnswer, TransferConflict, TransferJob } from '../ipc/types';
import { baseName, fmtDate, fmtSize } from '../lib/fs';
import { Icon } from '../lib/icons';
import { popIn } from '../lib/motion';
import { displayName } from '../state/system';
import {
  abandonConflicts, conflictJob, control, dismiss, hookTransfers, jobs, moveQueued, panelOpen, resolveConflicts, retry,
  setConflictJob, setHovering, setPanelOpen, shown, undoJob,
} from '../state/transfers';
import { invoke } from '../ipc/invoke';
import { toastError } from '../state/ui';
import '../styles/transfers.css';

const n = (x: number) => x.toLocaleString();
const items = (c: number) => `${n(c)} item${c === 1 ? '' : 's'}`;
function fmtEta(ms: number | null) {
  if (ms == null || !isFinite(ms)) return '';
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s} s left`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min left`;
  return `${Math.floor(m / 60)} h ${m % 60} min left`;
}
const active = (j: TransferJob) => j.state === 'running' || j.state === 'paused' || j.state === 'queued' || j.state === 'conflicts';
const frac = (j: TransferJob) => {
  if (j.state === 'done') return 1;
  if (j.mode === 'delete' || j.mode === 'recycle') return j.totalFiles > 0 ? Math.min(1, j.doneFiles / j.totalFiles) : 0;
  if (j.totalBytes > 0) return Math.min(1, j.doneBytes / j.totalBytes);
  return j.totalFiles > 0 ? Math.min(1, j.doneFiles / j.totalFiles) : 0;
};
const subject = (j: TransferJob) => (j.count === 1 ? `"${j.name}"` : items(j.count));
const isDelete = (j: TransferJob) => j.mode === 'delete' || j.mode === 'recycle';
function deleteTitle(j: TransferJob) {
  const bin = j.mode === 'recycle';
  switch (j.state) {
    case 'done':
      if (j.errorCount) return `Finished ${bin ? 'moving' : 'deleting'} ${subject(j)}${bin ? ' to the Recycle Bin' : ''}`;
      return bin ? `Moved ${subject(j)} to the Recycle Bin` : `Deleted ${subject(j)}`;
    case 'cancelled': return `Cancelled ${bin ? 'moving' : 'deleting'} ${subject(j)}${bin ? ' to the Recycle Bin' : ''}`;
    default: return bin ? `Moving ${subject(j)} to the Recycle Bin` : `Deleting ${subject(j)}`;
  }
}
function deleteDetail(j: TransferJob) {
  switch (j.state) {
    case 'queued': return 'Waiting';
    case 'paused': return `Paused · ${items(j.doneFiles)} of ${items(j.totalFiles)}`;
    case 'running': {
      if (j.counting && !j.totalFiles) return 'Counting…';
      const of = `${n(j.doneFiles)} of ${items(j.totalFiles)}${j.counting ? '+' : ''}`;
      const speed = j.filesPerSec >= 1 ? ` · ${n(Math.round(j.filesPerSec))} items/s` : '';
      const eta = fmtEta(j.etaMs);
      return `${of}${speed}${eta ? ` · ${eta}` : ''}`;
    }
    case 'done':
      if (j.errorCount) return `${items(j.errorCount)} couldn't be deleted`;
      return j.mode === 'recycle' ? 'Restore from the Recycle Bin, or Undo' :`${items(j.doneFiles)}${j.doneBytes ? ` · ${fmtSize(j.doneBytes)} freed` : ''}`;
    case 'cancelled': return `${items(j.doneFiles)} deleted before cancelling; the rest is still there`;
    default: return '';
  }
}
function title(j: TransferJob) {
  if (isDelete(j)) return deleteTitle(j);
  const mv = j.mode === 'move';
  if (j.origin === 'undo') return `Undoing ${mv ? 'move' : 'copy'} of ${subject(j)}`;
  if (j.origin === 'redo') return `Redoing ${mv ? 'move' : 'copy'} of ${subject(j)}`;
  switch (j.state) {
    case 'done':
      if (j.aborted) return `Stopped ${mv ? 'moving' : 'copying'} ${subject(j)}`;
      if (j.errorCount) return `Finished ${mv ? 'moving' : 'copying'} ${subject(j)}`;
      return `${mv ? 'Moved' : 'Copied'} ${subject(j)}`;
    case 'cancelled': return `Cancelled ${mv ? 'moving' : 'copying'} ${subject(j)}`;
    case 'conflicts': return `${mv ? 'Move' : 'Copy'} ${subject(j)}`;
    default: return `${mv ? 'Moving' : 'Copying'} ${subject(j)}`;
  }
}
function detail(j: TransferJob) {
  if (isDelete(j)) return deleteDetail(j);
  switch (j.state) {
    case 'queued': return 'Waiting for the drive to be free';
    case 'conflicts': return `${items(j.conflictCount)} already exist — waiting for your choice`;
    case 'paused': return `Paused · ${fmtSize(j.doneBytes)} of ${fmtSize(j.totalBytes)}`;
    case 'running': {
      if (j.counting && !j.totalFiles) return 'Counting…';
      const of = j.counting ? `${fmtSize(j.doneBytes)} of ${fmtSize(j.totalBytes)}+` : `${fmtSize(j.doneBytes)} of ${fmtSize(j.totalBytes)}`;
      const speed = j.bytesPerSec > 0 ? ` · ${fmtSize(j.bytesPerSec)}/s` : '';
      const eta = fmtEta(j.etaMs);
      return `${of}${speed}${eta ? ` · ${eta}` : ''}`;
    }
    case 'done': {
      if (j.aborted) return `Stopped: ${j.aborted}`;
      if (j.errorCount) return `${items(j.errorCount)} couldn't be ${j.mode === 'move' ? 'moved' : 'copied'}`;
      return `${n(j.doneFiles)} file${j.doneFiles === 1 ? '' : 's'} · ${fmtSize(j.totalBytes)} to ${displayName(j.destDir)}`;
    }
    case 'cancelled': return `${n(j.doneFiles)} of ${n(j.totalFiles)} files were done before cancelling`;
  }
}

const PauseIcon = () => <svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5" width="3.6" height="14" rx="1.2" /><rect x="13.9" y="5" width="3.6" height="14" rx="1.2" /></svg>;
const PlayIcon = () => <svg class="ic" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.6v12.8a1 1 0 0 0 1.5.86l10.4-6.4a1 1 0 0 0 0-1.72L9.5 4.74A1 1 0 0 0 8 5.6z" /></svg>;

function Bar(p: { f: number; indeterminate?: boolean; tone?: 'ok' | 'warn' | 'paused' }) {
  return (
    <div class="tr-bar" classList={{ indeterminate: !!p.indeterminate, [`tone-${p.tone}`]: !!p.tone }}>
      <span style={{ transform: p.indeterminate ? undefined : `scaleX(${p.f})` }} />
    </div>
  );
}

function JobCard(p: { id: number }) {
  const j = () => jobs().find((x) => x.id === p.id);
  const [showErrors, setShowErrors] = createSignal(false);
  const reviewConflicts = async (job: TransferJob) => {
    try { setConflictJob({ job, conflicts: await invoke('transfer_conflicts', { id: job.id }) }); }
    catch (e) { toastError(e); }
  };
  return (
    <Show when={j()}>{(job) => {
      const q = () => jobs().filter((x) => x.state === 'queued').map((x) => x.id);
      const tone = () => (job().state === 'paused' ? 'paused' : job().state === 'done' ? (job().errorCount || job().aborted ? 'warn' : 'ok') : undefined);
      return (
        <div class="tr-job" classList={{ finished: job().state === 'done' || job().state === 'cancelled' }}>
          <div class="tr-row">
            <span class="tr-icon" classList={{ ok: tone() === 'ok', warn: tone() === 'warn' }}>
              <Show when={tone() === 'ok'} fallback={<Show when={tone() === 'warn'} fallback={<Icon name={isDelete(job()) ? 'trash' : job().mode === 'move' ? 'folderMove' : 'folderCopy'} size={16} />}><Icon name="alert" size={16} /></Show>}>
                <Icon name="check" size={16} />
              </Show>
            </span>
            <div class="tr-main">
              <div class="tr-title" title={title(job())}>{title(job())}</div>
              <Show when={!isDelete(job())} fallback={<div class="tr-path" title={job().srcDir}><span>{displayName(job().srcDir) || job().srcDir}</span></div>}>
                <div class="tr-path" title={`${job().srcDir} → ${job().destDir}`}>
                  <span>{displayName(job().srcDir) || job().srcDir}</span><Icon name="forward" size={11} /><span>{displayName(job().destDir) || job().destDir}</span>
                </div>
              </Show>
            </div>
            <div class="tr-actions">
              <Show when={job().state === 'queued' && q().length > 1}>
                <button class="btn btn-icon btn-sm" data-tip="Earlier" disabled={q()[0] === job().id} onClick={() => moveQueued(job().id, -1)}><Icon name="chevronUp" size={14} /></button>
                <button class="btn btn-icon btn-sm" data-tip="Later" disabled={q()[q().length - 1] === job().id} onClick={() => moveQueued(job().id, 1)}><Icon name="chevronDown" size={14} /></button>
              </Show>
              <Show when={job().state === 'running'}>
                <button class="btn btn-icon btn-sm" data-tip="Pause" aria-label="Pause" onClick={() => control(job().id, 'pause')}><PauseIcon /></button>
              </Show>
              <Show when={job().state === 'paused'}>
                <button class="btn btn-icon btn-sm" data-tip="Resume" aria-label="Resume" onClick={() => control(job().id, 'resume')}><PlayIcon /></button>
              </Show>
              <Show when={job().state === 'conflicts'}>
                <button class="btn btn-text btn-sm btn-accent" onClick={() => reviewConflicts(job())}>Choose…</button>
              </Show>
              <Show when={job().state === 'done' && job().canUndo && job().origin === 'user'}>
                <button class="btn btn-text btn-sm btn-accent" onClick={() => undoJob(job().id)}><Icon name="undo" size={13} />Undo</button>
              </Show>
              <Show when={active(job())} fallback={<button class="btn btn-icon btn-sm" data-tip="Dismiss" aria-label="Dismiss" onClick={() => dismiss(job().id)}><Icon name="close" size={12} /></button>}>
                <button class="btn btn-icon btn-sm" data-tip="Cancel" aria-label="Cancel" onClick={() => (job().state === 'conflicts' ? abandonConflicts(job().id) : control(job().id, 'cancel'))}><Icon name="close" size={12} /></button>
              </Show>
            </div>
          </div>
          <Show when={job().state !== 'conflicts' && job().state !== 'cancelled'}>
            <Bar f={frac(job())} indeterminate={job().state === 'running' && job().counting && !job().totalFiles} tone={tone()} />
          </Show>
          <div class="tr-detail num">
            <span class="tr-detail-text">{detail(job())}</span>
            <Show when={job().state === 'running' && job().current}><span class="tr-current" title={job().current}>{job().current}</span></Show>
          </div>
          <Show when={job().state === 'running' || job().state === 'queued'}><div class="tr-strategy">{job().strategy}</div></Show>
          <Show when={(job().state === 'done' || job().state === 'cancelled') && (job().errorCount > 0 || job().aborted)}>
            <div class="tr-errs">
              <Show when={job().errorCount > 0}>
                <button class="tr-errs-toggle" onClick={() => setShowErrors((v) => !v)}>
                  <Icon name={showErrors() ? 'chevronDown' : 'chevronRight'} size={12} />{showErrors() ? 'Hide details' : 'Show details'}
                </button>
              </Show>
              <Show when={showErrors()}>
                <div class="tr-errlist">
                  <For each={job().errors}>{(e) => (
                    <div class="tr-err" title={e.path}><span class="tr-err-name">{baseName(e.path)}</span><span class="tr-err-msg">{e.message.replace(/: .*$/, (m) => (m.includes('\\') ? '' : m))}</span></div>
                  )}</For>
                  <Show when={job().errorCount > job().errors.length}><div class="tr-err more">and {n(job().errorCount - job().errors.length)} more</div></Show>
                </div>
              </Show>
              <div class="tr-err-actions">
                <Show when={job().canRetry}><button class="btn btn-outline btn-sm btn-text" onClick={() => retry(job().id)}><Icon name="refresh" size={13} />{job().aborted ? 'Resume' : 'Retry'}</button></Show>
                <button class="btn btn-sm btn-text" onClick={() => dismiss(job().id)}>{job().aborted ? 'Dismiss' : 'Skip'}</button>
              </div>
            </div>
          </Show>
        </div>
      );
    }}</Show>
  );
}

function ConflictDialog(p: { job: TransferJob; conflicts: TransferConflict[] }) {
  const list = p.conflicts;
  // Answers live in a plain array; `tick` makes the visible rows re-read them.
  const answers: (ConflictAnswer | null)[] = list.map(() => null);
  const [def, setDef] = createSignal<ConflictAnswer>(list.every((c) => c.same) ? 'skip' : 'keep');
  const [tick, setTick] = createSignal(0);
  const ROW = 58;
  const [scroll, setScroll] = createSignal(0);
  const [viewH, setViewH] = createSignal(400);
  let panel!: HTMLDivElement, body!: HTMLDivElement;
  const answerOf = (i: number) => { tick(); const a = answers[i]; const c = list[i]; const v = a ?? def(); return v === 'replace' && c.srcDir !== c.destDir ? 'keep' : v; };
  const setAll = (a: ConflictAnswer) => { answers.fill(null); setDef(a); setTick((x) => x + 1); };
  const setOne = (i: number, a: ConflictAnswer) => { answers[i] = a; setTick((x) => x + 1); };
  const counts = createMemo(() => {
    tick(); def();
    const c = { replace: 0, skip: 0, keep: 0 };
    for (let i = 0; i < list.length; i++) c[answerOf(i)]++;
    c[def()] += Math.max(0, p.job.conflictCount - list.length);
    return c;
  });
  const visible = createMemo(() => {
    const first = Math.max(0, Math.floor(scroll() / ROW) - 4);
    const last = Math.min(list.length, Math.ceil((scroll() + viewH()) / ROW) + 4);
    const out: number[] = [];
    for (let i = first; i < last; i++) out.push(i);
    return out;
  });
  const go = () => {
    const ans: [number, ConflictAnswer][] = [];
    answers.forEach((a, i) => { if (a && a !== def()) ans.push([i, a]); });
    resolveConflicts(p.job.id, def(), ans);
  };
  const cancel = () => abandonConflicts(p.job.id);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === 'Enter' && !(e.target as HTMLElement).closest('button')) { e.preventDefault(); e.stopPropagation(); go(); }
  };
  onMount(() => {
    popIn(panel, 'center');
    panel.focus();
    const ro = new ResizeObserver(() => setViewH(body.clientHeight));
    ro.observe(body);
    onCleanup(() => ro.disconnect());
  });
  const mv = p.job.mode === 'move';
  const one = p.job.conflictCount === 1;
  const Side = (s: { label: string; size: number; date: number; dir: boolean; newer: boolean; bigger: boolean }) => (
    <span class="cf-side num">
      <span class="cf-side-label">{s.label}</span>
      <span classList={{ em: s.bigger }}>{s.dir ? 'Folder' : fmtSize(s.size)}</span>
      <span class="cf-dot" />
      <span classList={{ em: s.newer }}>{fmtDate(s.date) || '—'}</span>
    </span>
  );
  return (
    <div class="scrim" onPointerDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div class="pop cf" ref={panel} role="dialog" aria-label="Items already exist" tabindex="-1" onKeyDown={onKey} data-modal>
        <div class="cf-head">
          <div class="cf-title">{one ? `"${list[0]?.name}" already exists` : `${n(p.job.conflictCount)} items already exist`} in {displayName(p.job.destDir)}</div>
          <div class="cf-sub">Choose once — the {mv ? 'move' : 'copy'} won't stop to ask again.</div>
          <div class="cf-all">
            <span class="cf-all-label">{one ? 'Choose' : 'For all'}</span>
            <div class="seg">
              <button classList={{ on: def() === 'replace' && answers.every((a) => !a) }} onClick={() => setAll('replace')}>Replace</button>
              <button classList={{ on: def() === 'skip' && answers.every((a) => !a) }} onClick={() => setAll('skip')}>Skip</button>
              <button classList={{ on: def() === 'keep' && answers.every((a) => !a) }} onClick={() => setAll('keep')}>Keep both</button>
            </div>
          </div>
        </div>
        <div class="cf-list" ref={body} onScroll={(e) => setScroll(e.currentTarget.scrollTop)}>
          <div class="cf-space" style={{ height: `${list.length * ROW}px` }}>
            <For each={visible()}>{(i) => {
              const c = list[i];
              const mismatch = c.srcDir !== c.destDir;
              return (
                <div class="cf-row" style={{ transform: `translateY(${i * ROW}px)` }}>
                  <div class="cf-info">
                    <div class="cf-name" title={c.dest}>
                      <Icon name={c.srcDir ? 'folder' : 'file'} size={14} />
                      <span>{c.name}</span>
                      <Show when={c.same}><span class="pal-tag">Same size and date</span></Show>
                    </div>
                    <div class="cf-sides">
                      <Side label={mv ? 'Moving' : 'Copying'} size={c.srcSize} date={c.srcModified} dir={c.srcDir} newer={c.srcModified > c.destModified + 2000} bigger={c.srcSize > c.destSize} />
                      <Side label="Existing" size={c.destSize} date={c.destModified} dir={c.destDir} newer={c.destModified > c.srcModified + 2000} bigger={c.destSize > c.srcSize} />
                    </div>
                  </div>
                  <div class="seg seg-sm cf-choice">
                    <button classList={{ on: answerOf(i) === 'replace' }} disabled={mismatch} data-tip={mismatch ? "A file and a folder can't replace each other" : undefined} onClick={() => setOne(i, 'replace')}>Replace</button>
                    <button classList={{ on: answerOf(i) === 'skip' }} onClick={() => setOne(i, 'skip')}>Skip</button>
                    <button classList={{ on: answerOf(i) === 'keep' }} onClick={() => setOne(i, 'keep')}>Keep both</button>
                  </div>
                </div>
              );
            }}</For>
          </div>
        </div>
        <Show when={p.job.conflictCount > list.length}>
          <div class="cf-more">{n(p.job.conflictCount - list.length)} more follow the choice for all.</div>
        </Show>
        <div class="cf-foot">
          <span class="cf-sum num">
            <Show when={counts().replace}><span>Replace {n(counts().replace)}</span></Show>
            <Show when={counts().skip}><span>Skip {n(counts().skip)}</span></Show>
            <Show when={counts().keep}><span>Keep both {n(counts().keep)}</span></Show>
          </span>
          <button class="btn btn-outline btn-text" onClick={cancel}>Cancel</button>
          <button class="btn btn-text btn-go" onClick={go}>{mv ? 'Move' : 'Copy'}</button>
        </div>
      </div>
    </div>
  );
}

export function Transfers() {
  onMount(hookTransfers);
  const visible = createMemo(() => jobs().filter((j) => shown().has(j.id)));
  const running = createMemo(() => visible().filter(active));
  const agg = createMemo(() => {
    const r = running();
    let db = 0, tb = 0, df = 0, tf = 0, eta = 0, paused = r.length > 0, counting = false;
    for (const j of r) {
      db += j.doneBytes; tb += j.totalBytes; df += j.doneFiles; tf += j.totalFiles;
      if (j.state !== 'paused' && j.state !== 'queued') paused = false;
      if (j.state === 'running') { eta = Math.max(eta, j.etaMs ?? 0); counting ||= j.counting && !j.totalFiles; }
    }
    return { f: tb > 0 ? Math.min(1, db / tb) : tf > 0 ? df / tf : 0, eta, paused, counting };
  });
  const last = createMemo(() => visible()[visible().length - 1]);
  const problems = createMemo(() => visible().filter((j) => !active(j) && (j.errorCount > 0 || j.aborted)).length);
  let pill: HTMLButtonElement | undefined, pop: HTMLDivElement | undefined;
  createEffect(on(panelOpen, (o) => { if (o) queueMicrotask(() => popIn(pop, 'bottom right')); }));
  createEffect(on(() => visible().length, (len) => { if (!len) setPanelOpen(false); }));
  // Close the panel on an outside click.
  const outside = (e: PointerEvent) => {
    if (!panelOpen()) return;
    const t = e.target as Node;
    if (pop?.contains(t) || pill?.contains(t)) return;
    if ((t as HTMLElement).closest?.('.scrim, .tooltip')) return;
    setPanelOpen(false);
  };
  onMount(() => window.addEventListener('pointerdown', outside, true));
  onCleanup(() => window.removeEventListener('pointerdown', outside, true));
  const pillText = () => {
    const r = running();
    if (r.length) {
      if (r.length === 1) {
        const j = r[0];
        if (j.state === 'conflicts') return `${title(j)} · waiting for you`;
        if (j.state === 'queued') return `${title(j)} · queued`;
        return title(j);
      }
      return `${r.length} transfers`;
    }
    if (problems()) return `${items(problems())} ${problems() === 1 ? 'needs' : 'need'} attention`;
    const j = last();
    return j ? title(j) : '';
  };
  const pillSub = () => {
    const a = agg();
    if (!running().length) return '';
    if (a.paused) return 'Paused';
    if (a.counting) return 'Counting…';
    const pct = `${Math.floor(a.f * 100)}%`;
    const eta = fmtEta(a.eta || null);
    return eta ? `${pct} · ${eta}` : pct;
  };
  return (
    <>
      <Show when={visible().length}>
        <div class="tr-dock" onPointerEnter={() => setHovering(true)} onPointerLeave={() => setHovering(false)}>
          <Show when={panelOpen()}>
            <div class="pop tr-panel" ref={pop} role="dialog" aria-label="Transfers">
              <div class="tr-panel-head">
                <span>Transfers</span>
                <Show when={visible().some((j) => !active(j))}>
                  <button class="btn btn-text btn-sm" onClick={() => visible().filter((j) => !active(j)).forEach((j) => dismiss(j.id))}>Clear finished</button>
                </Show>
              </div>
              <div class="tr-list"><For each={visible().map((j) => j.id).reverse()}>{(id) => <JobCard id={id} />}</For></div>
            </div>
          </Show>
          <button ref={pill} class="pop tr-pill" classList={{ open: panelOpen(), idle: !running().length, warn: !running().length && problems() > 0 }}
            aria-expanded={panelOpen()} onClick={() => setPanelOpen((o) => !o)}>
            <span class="tr-pill-icon">
              <Show when={running().length} fallback={<Icon name={problems() ? 'alert' : 'check'} size={14} />}>
                <Show when={agg().paused} fallback={<span class="spinner" />}><PauseIcon /></Show>
              </Show>
            </span>
            <span class="tr-pill-text">{pillText()}</span>
            <Show when={pillSub()}><span class="tr-pill-sub num">{pillSub()}</span></Show>
            <Show when={!running().length && !problems() && last()?.canUndo && last()?.origin === 'user'}>
              <span class="tr-pill-undo" role="button" tabindex="0" onClick={(e) => { e.stopPropagation(); undoJob(last()!.id); }}>Undo</span>
            </Show>
            <Show when={running().length}><span class="tr-pill-bar"><span style={{ transform: `scaleX(${agg().f})` }} /></span></Show>
          </button>
        </div>
      </Show>
      <Show when={conflictJob()} keyed>{(c) => <ConflictDialog job={c.job} conflicts={c.conflicts} />}</Show>
    </>
  );
}
