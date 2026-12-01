// Tabs survive restarts: the open tabs are saved as you work, and on the next launch a
// notification offers them back. Ignoring it (it fades out) means "no thanks".
import { batch, createEffect, createRoot, on } from 'solid-js';
import { samePath } from '../lib/fs';
import { SavedLoc, SavedSession, setSettings, settings } from './settings';
import { activate, activeTab, discardTab, Loc, newTab, setSplit, split, Tab, tabs } from './tabs';
import { dismissToast, toast } from './ui';

const OFFER_MS = 12_000;
/** Saving waits until the offer is decided, so a quick launch can't overwrite what's on offer. */
let armed = false;

// Tool pages come back empty: a file is only read again when the user opens it.
const toSaved = (l: Loc): SavedLoc => (l.kind === 'dir' ? { kind: 'dir', path: l.path } : l.kind === 'tool' ? { kind: 'tool', id: l.id, path: null } : { kind: l.kind });
const sameLoc = (a: SavedLoc, b: SavedLoc) => a.kind === b.kind && (a.kind === 'dir' ? samePath(a.path, (b as { path: string }).path) : a.kind !== 'tool' || a.id === (b as typeof a).id);

function snapshot(): SavedSession {
  const list = tabs();
  const s = split();
  const ai = s ? list.findIndex((t) => t.id === s.a) : -1;
  const bi = s ? list.findIndex((t) => t.id === s.b) : -1;
  return {
    tabs: list.map((t) => toSaved(t.loc())),
    active: Math.max(0, list.indexOf(activeTab())),
    split: ai >= 0 && bi >= 0 ? [ai, bi] : null,
    at: Date.now(),
  };
}

function startSaving() {
  if (armed) return;
  armed = true;
  createRoot(() => {
    const key = () => {
      const s = snapshot();
      return JSON.stringify({ ...s, at: 0 });
    };
    createEffect(on(key, () => { setSettings('session', snapshot()); }));
  });
}

/** Only offer a session that has something worth getting back. */
function worthOffering(prev: SavedSession | null, current: Tab[]): prev is SavedSession {
  if (!prev?.tabs?.length) return false;
  if (!prev.tabs.some((l) => l.kind === 'dir')) return false;
  const now = current.map((t) => toSaved(t.loc()));
  return !(prev.tabs.length === now.length && prev.tabs.every((l, i) => sameLoc(l, now[i])));
}

function restore(prev: SavedSession, keepCurrent: boolean) {
  const existing = tabs();
  batch(() => {
    const restored = prev.tabs.map((l, i) => newTab(l as Loc, { at: i, activate: false, record: false }));
    // The untouched start tab is replaced; a folder opened from Windows stays (after the restored ones).
    const first = existing[0];
    const pristine = existing.length === 1 && !first.back.length && !first.search();
    if (!keepCurrent && pristine) discardTab(first);
    if (prev.split) {
      const [a, b] = prev.split.map((i) => restored[i]);
      if (a && b) setSplit(a, b, a);
    }
    const target = keepCurrent ? existing[existing.length - 1] : restored[prev.active] ?? restored[0];
    if (target) activate(target.id);
  });
}

/**
 * Call once after the first tab exists. `launchedWithPath`: the app was opened on a specific
 * folder (Win+E, a folder double-clicked in Windows), which stays the active tab on restore.
 */
export function initSession(launchedWithPath: boolean) {
  const prev = settings.session;
  if (!worthOffering(prev, tabs())) { startSaving(); return; }
  const n = prev.tabs.length;
  let decided = false;
  const id = toast({
    kind: 'info',
    text: n === 1 ? 'Reopen your tab from last time?' : `Reopen your ${n} tabs from last time?`,
    action: { label: 'Restore', run: () => { decided = true; restore(prev, launchedWithPath); startSaving(); } },
    timeout: OFFER_MS,
  }, OFFER_MS);
  window.setTimeout(() => { if (!decided) { dismissToast(id); startSaving(); } }, OFFER_MS + 50);
}
