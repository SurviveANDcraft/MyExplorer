import { render } from 'solid-js/web';
import './styles/tokens.css';
import './styles/base.css';
import './styles/chrome.css';
import './styles/sidebar.css';
import './styles/view.css';
import './styles/overlays.css';
import './styles/storage.css';
import './styles/viewers.css';
import App from './App';
import { registerCommands } from './commands/defs';
import { invoke, IS_TAURI, listen } from './ipc/invoke';
import type { LaunchReq } from './ipc/types';
import { initSettings, settings } from './state/settings';
import { loadSystem } from './state/system';
import { discardTab, expectSelection, newTab } from './state/tabs';
import { bootMode, initParking, showWhenPainted } from './anywhere/bridge';
import { enableByDefault } from './anywhere/enable';
import { initUpdater } from './state/updater';
import { initSession } from './state/session';
import { initBackdrop } from './state/backdrop';

/** Open a launch request (folder double-clicked in Windows, Win+E, …) as a tab. */
function openRequest(r: LaunchReq) {
  if (!r.path) return newTab({ kind: 'home' });
  const t = newTab({ kind: 'dir', path: r.path });
  if (r.select) expectSelection(t, [r.select]);
  return t;
}

async function boot() {
  registerCommands();
  const backdrop = initBackdrop('mica');
  await initSettings();
  loadSystem();
  const mode = await bootMode();
  const launch = mode.launch ?? (IS_TAURI ? await invoke('take_launch').catch(() => null) : null);
  const start = settings.startup;
  const first = launch?.path ? openRequest(launch) : newTab(start && start !== 'home' ? { kind: 'dir', path: start } : { kind: 'home' });
  listen('app:open', (r) => openRequest(r));
  await backdrop;
  render(() => <App />, document.getElementById('root')!);
  initParking();
  if (mode.parked) {
    // Closed to the tray (or started with Windows): wait hidden until opened, then start as a launch would.
    const r = await mode.unparked;
    if (r?.path) { openRequest(r); discardTab(first); }
    initSession(!!r?.path);
    showWhenPainted();
    initUpdater();
    return;
  }
  initSession(!!launch?.path);
  if (IS_TAURI) {
    requestAnimationFrame(() => requestAnimationFrame(async () => {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      getCurrentWindow().show().catch(() => {});
    }));
    // Fire-and-forget: a failed or slow check must never delay startup.
    initUpdater();
    enableByDefault();
  }
}
boot();
