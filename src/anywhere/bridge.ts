// Main-window side of "Search from anywhere": parking in the tray (close = hide + fresh
// reload), opening again, and keeping the search box's look in step with the app.
import { createEffect, createRoot } from 'solid-js';
import { invoke, IS_TAURI, listen } from '../ipc/invoke';
import type { AnywherePrefs, LaunchReq } from '../ipc/types';
import { darkMode, motionScale, settings } from '../state/settings';

export interface BootMode {
  /** Boot hidden: the window was closed to the tray (or started with Windows). */
  parked: boolean;
  /** Open this at start (a request that arrived while the page reloaded). */
  launch: LaunchReq | null;
  /** Resolves when a parked window is opened again (null = just show it). */
  unparked: Promise<LaunchReq | null>;
}

/** Call first thing at boot (before anything shows the window). */
export async function bootMode(): Promise<BootMode> {
  if (!IS_TAURI) return { parked: false, launch: null, unparked: new Promise(() => {}) };
  let resolve!: (r: LaunchReq | null) => void;
  const unparked = new Promise<LaunchReq | null>((r) => (resolve = r));
  // Listen before asking: an open request may follow the answer immediately.
  const un = await listen('app:unpark', (r) => { un(); resolve(r); });
  try {
    const b = await invoke('main_boot');
    if (!b.parked) un();
    return { parked: b.parked, launch: b.launch, unparked };
  } catch {
    un();
    return { parked: false, launch: null, unparked };
  }
}

/** Closing to the tray: save now, then reload into a fresh, hidden start page. */
export function initParking() {
  if (!IS_TAURI) return;
  listen('app:park', async () => {
    try { await invoke('save_settings', { json: JSON.stringify(settings) }); } catch { /* the next save catches up */ }
    location.reload();
  });
  syncSearchPrefs();
}

/** Push theme, accent and the hidden-files choice to the search box as they change. */
function syncSearchPrefs() {
  const lum = (hex: string) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex);
    if (!m) return 0.2;
    const n = parseInt(m[1], 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  createRoot(() => createEffect(() => {
    const p: AnywherePrefs = {
      dark: darkMode(), accent: settings.accent, onAccent: lum(settings.accent) > 0.45 ? '#000' : '#fff',
      speed: motionScale(), showHidden: settings.showHidden,
    };
    if (!settings.anywhere) return;
    void import('@tauri-apps/api/event').then(({ emitTo }) => emitTo('search', 'anywhere:prefs', p)).catch(() => {});
  }));
}

/** Show the main window after the next paint (no stale or blank frame), and focus it. */
export function showWhenPainted() {
  if (!IS_TAURI) return;
  requestAnimationFrame(() => requestAnimationFrame(async () => {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const w = getCurrentWindow();
    await w.show().catch(() => {});
    await w.setFocus().catch(() => {});
  }));
}
