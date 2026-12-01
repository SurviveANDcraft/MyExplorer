// Transfers: MyExplorer's own copy/move queue (engine in src-tauri/src/transfer).
import { createSignal } from 'solid-js';
import { invoke, IS_TAURI, listen } from '../ipc/invoke';
import type { ConflictAnswer, TransferConflict, TransferJob, TransferMode } from '../ipc/types';
import { baseName, samePath } from '../lib/fs';
import { invalidateSizes } from './dirsize';
import { displayName, refreshDrives } from './system';
import { activeTab, currentDir, expectSelection, refresh, Tab, tabs } from './tabs';
import { toast, toastError } from './ui';

const plural = (n: number, w = 'item') => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
/** A job that finishes faster than this never shows in the panel: a toast says it's done. */
const QUIET_MS = 450;
/** Finished jobs without problems leave the panel after this long. */
const LINGER_MS = 6000;

export const [jobs, setJobs] = createSignal<TransferJob[]>([]);
/** Jobs that ran long enough to be shown (ids). */
export const [shown, setShown] = createSignal<ReadonlySet<number>>(new Set());
export const [panelOpen, setPanelOpen] = createSignal(false);
export const [conflictJob, setConflictJob] = createSignal<{ job: TransferJob; conflicts: TransferConflict[] } | null>(null);

const owners = new Map<number, Tab>();
const lastState = new Map<number, string>();
const lingerTimers = new Map<number, number>();
let hooked = false;

function reveal(id: number) {
  if (shown().has(id)) return;
  setShown((s) => new Set(s).add(id));
}
/** Show a running job only once it has run long enough to be worth showing (no flicker for instant ones). */
function revealIfSlow(id: number) {
  window.setTimeout(() => {
    const cur = jobs().find((x) => x.id === id);
    if (cur && (cur.state === 'running' || cur.state === 'paused' || cur.state === 'queued')) reveal(id);
  }, QUIET_MS);
}
function hide(id: number) {
  if (!shown().has(id)) return;
  setShown((s) => { const n = new Set(s); n.delete(id); return n; });
}

/** Listings, folder sizes and free space follow what the job changed. */
export function refreshAfter(dirs: (string | null | undefined)[]) {
  invalidateSizes(dirs);
  refreshDrives();
  for (const t of tabs()) {
    const d = currentDir(t);
    if (t.search() || (d && dirs.some((x) => samePath(x, d)))) refresh(t);
  }
}

function onUpdate(list: TransferJob[]) {
  setJobs(list);
  for (const j of list) {
    const prev = lastState.get(j.id);
    if (prev === j.state) continue;
    lastState.set(j.id, j.state);
    if (j.state === 'running' && !prev?.match(/running|paused/)) revealIfSlow(j.id);
    if (j.state === 'queued' || j.state === 'paused') reveal(j.id);
    if ((j.state === 'done' || j.state === 'cancelled') && prev !== 'done' && prev !== 'cancelled') finished(j);
  }
  const ids = new Set(list.map((j) => j.id));
  for (const id of [...lastState.keys()]) if (!ids.has(id)) { lastState.delete(id); hide(id); }
}

function finished(j: TransferJob) {
  const t = owners.get(j.id);
  owners.delete(j.id);
  if (j.origin === 'user' && t && !t.search() && samePath(currentDir(t), j.destDir) && j.destPaths.length) expectSelection(t, j.destPaths.map(baseName));
  refreshAfter([...j.dirs, j.destDir]);
  if (j.origin !== 'user') { dismiss(j.id); return; }
  const clean = j.state === 'done' && !j.errorCount && !j.aborted;
  if (clean && !shown().has(j.id)) {
    const moved = j.mode === 'move';
    toast({
      kind: 'success',
      text: `${moved ? 'Moved' : 'Copied'} ${j.count === 1 ? `"${j.name}"` : plural(j.count)} to ${displayName(j.destDir)}`,
      action: j.canUndo ? { label: 'Undo', run: () => undoJob(j.id) } : undefined,
    });
    // Hidden, not dismissed: the toast's Undo still needs the job (the backend keeps the last 32).
    hide(j.id);
    return;
  }
  reveal(j.id);
  if (clean || (j.state === 'cancelled' && !j.errorCount)) linger(j.id);
}

/** Remove a finished job after a while (kept while the pointer is over the panel). */
export function linger(id: number, ms = LINGER_MS) {
  clearTimeout(lingerTimers.get(id));
  lingerTimers.set(id, window.setTimeout(() => {
    lingerTimers.delete(id);
    if (hovering) { linger(id, 1500); return; }
    dismiss(id);
  }, ms));
}
let hovering = false;
export const setHovering = (v: boolean) => { hovering = v; };

export function dismiss(id: number) {
  clearTimeout(lingerTimers.get(id));
  lingerTimers.delete(id);
  hide(id);
  invoke('transfer_dismiss', { id }).catch(() => {});
}

export function hookTransfers() {
  if (hooked || !IS_TAURI) return;
  hooked = true;
  listen('transfer:update', onUpdate).catch(() => {});
  invoke('transfer_list').then(onUpdate, () => {});
}

const verb = (m: TransferMode) => (m === 'move' ? 'move' : 'copy');

/** Every copy/move in the app goes through here (paste, drag and drop, Move to / Copy to, split view, drops from other apps). */
export async function startTransfer(paths: string[], destDir: string, mode: TransferMode, t: Tab = activeTab()) {
  if (!IS_TAURI) return legacyTransfer(paths, destDir, mode, t);
  hookTransfers();
  let res;
  try { res = await invoke('transfer_start', { paths, destDir, mode }); }
  catch (e) { toastError(e, `Couldn't ${verb(mode)} ${plural(paths.length)}`); return; }
  if (!res.job) return;
  owners.set(res.job.id, t);
  lastState.set(res.job.id, res.job.state);
  setJobs((l) => (l.some((x) => x.id === res.job!.id) ? l : [...l, res.job!]));
  if (res.job.state === 'queued') reveal(res.job.id);
  if (res.job.state === 'running') revealIfSlow(res.job.id);
  if (res.job.state === 'conflicts') setConflictJob({ job: res.job, conflicts: res.conflicts });
}

export async function resolveConflicts(id: number, def: ConflictAnswer, answers: [number, ConflictAnswer][]) {
  setConflictJob(null);
  try { await invoke('transfer_resolve', { id, default: def, answers }); }
  catch (e) { toastError(e, "Couldn't start the transfer"); }
}
export function abandonConflicts(id: number) {
  setConflictJob(null);
  owners.delete(id);
  invoke('transfer_control', { id, action: 'cancel' }).then(() => dismiss(id), () => {});
}

export function control(id: number, action: 'pause' | 'resume' | 'cancel') {
  invoke('transfer_control', { id, action }).catch((e) => toastError(e, "Couldn't change the transfer"));
}
export function retry(id: number) {
  clearTimeout(lingerTimers.get(id));
  const t = owners.get(id) ?? activeTab();
  invoke('transfer_retry', { id }).then(() => {
    // The retry replaces the job under a new id: re-own it when it shows up.
    const fresh = jobs().filter((j) => !owners.has(j.id) && j.state !== 'done' && j.state !== 'cancelled');
    for (const j of fresh) owners.set(j.id, t);
  }, (e) => toastError(e, "Couldn't retry"));
}
export function moveQueued(id: number, delta: -1 | 1) {
  const q = jobs().filter((j) => j.state === 'queued').map((j) => j.id);
  const i = q.indexOf(id), k = i + delta;
  if (i < 0 || k < 0 || k >= q.length) return;
  [q[i], q[k]] = [q[k], q[i]];
  invoke('transfer_reorder', { order: q }).catch(() => {});
}
export async function undoJob(id: number) {
  let r;
  try { r = await invoke('transfer_undo', { id }); }
  catch (e) { toastError(e, "Couldn't undo"); return; }
  dismiss(id);
  if (r) {
    toast({ kind: 'info', text: `Undone: ${r.description}` });
    refreshAfter(tabs().map((t) => currentDir(t)));
  }
}

/** Browser preview (no Rust core): the old one-shot command. */
async function legacyTransfer(paths: string[], destDir: string, mode: TransferMode, t: Tab) {
  let res;
  try { res = await invoke('transfer', { paths, destDir, mode }); }
  catch (e) { toastError(e, `Couldn't ${verb(mode)} ${plural(paths.length)}`); return; }
  if (samePath(currentDir(t), destDir) && res.destPaths.length) expectSelection(t, res.destPaths.map(baseName));
  refreshAfter([destDir, ...paths.map((p) => p.slice(0, Math.max(2, p.lastIndexOf('\\'))))]);
  toast({ kind: 'success', text: `${mode === 'move' ? 'Moved' : 'Copied'} ${plural(paths.length)} to ${displayName(destDir)}` });
}
