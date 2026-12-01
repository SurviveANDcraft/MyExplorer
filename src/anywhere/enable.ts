// Turning "Search from anywhere" on: shared by the Settings switch and the on-by-default start.
import { commandsForChord } from '../commands/registry';
import { invoke, IS_TAURI } from '../ipc/invoke';
import type { AnywhereConfig, AnywhereStatus } from '../ipc/types';
import { setSettings, settings, settingsLoaded } from '../state/settings';

/**
 * Default shortcut, first one free on this PC. Ctrl+Alt+Space: no Windows or common-app
 * meaning (Alt+Space is the window menu, Ctrl+Space and Ctrl+Shift+Space belong to IMEs and
 * Office, Win+… combinations to Windows and PowerToys).
 */
const CANDIDATES = ['Ctrl+Alt+Space', 'Ctrl+Shift+Alt+Space', 'Ctrl+Shift+Alt+F'];
const MODS: Record<string, number> = { Alt: 1, Ctrl: 2, Shift: 4, Win: 8 };
const hk = (chord: string) => {
  const parts = chord.split('+');
  const key = parts.pop()!;
  const vk = key === 'Space' ? 0x20 : /^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) : 0;
  return { mods: parts.reduce((m, p) => m | (MODS[p] ?? 0), 0), vk };
};

export async function pickDefaultKey(): Promise<string> {
  for (const c of CANDIDATES) {
    if (commandsForChord(c).length) continue;
    if (await invoke('hotkey_free', hk(c)).catch(() => false)) return c;
  }
  return CANDIDATES[0];
}

export const anywhereConfig = (patch: Partial<AnywhereConfig> = {}): AnywhereConfig => ({
  enabled: settings.anywhere, hotkey: settings.anywhereKey, tray: settings.anywhereTray, startup: settings.anywhereStartup, ...patch,
});

/** Apply a configuration and record it as the user's choice. Throws if the backend fails. */
export async function applyAnywhere(c: AnywhereConfig): Promise<AnywhereStatus> {
  const s = await invoke('anywhere_apply', { config: c });
  // Windows refused a new shortcut: the previous one is still the one in use.
  setSettings({ anywhere: c.enabled, anywhereKey: s.hotkey, anywhereTray: c.tray, anywhereStartup: c.startup, anywhereSet: true });
  return s;
}

/**
 * On by default: a fresh install, or a user who never touched the switch, gets the feature as if
 * they had switched it on (shortcut, tray, start with Windows). A shortcut Windows refuses fails
 * quietly; Settings shows why. Runs once, after the window has painted.
 */
export function enableByDefault() {
  if (!IS_TAURI || settings.anywhereSet || !settingsLoaded()) return;
  setTimeout(async () => {
    if (settings.anywhereSet) return;
    try {
      const hotkey = settings.anywhereKey || (await pickDefaultKey());
      await applyAnywhere(anywhereConfig({ enabled: true, hotkey, tray: true, startup: true }));
    } catch { /* tried again at the next start */ }
  }, 2000);
}
