// Settings → Windows → "Search from anywhere": one opt-in switch for the global shortcut,
// with staying in the tray and starting with Windows as its sub-options.
import { createSignal, JSX, onCleanup, onMount, Show } from 'solid-js';
import { commandsForChord, eventChord, getCommand, keyCapture, prettyChord } from '../commands/registry';
import { invoke, IS_TAURI } from '../ipc/invoke';
import type { AnywhereConfig, AnywhereStatus } from '../ipc/types';
import { Icon } from '../lib/icons';
import { setSettings, settings } from '../state/settings';
import './settings.css';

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

function Field(p: { label: string; hint?: JSX.Element; sub?: boolean; children: JSX.Element }) {
  return (
    <div class="field" classList={{ 'aw-sub': p.sub }}>
      <div class="field-text"><div class="field-label">{p.label}</div><Show when={p.hint}><div class="field-hint aw-hint">{p.hint}</div></Show></div>
      <div class="field-ctl">{p.children}</div>
    </div>
  );
}
function Toggle(p: { value: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return <button class="switch" role="switch" aria-checked={p.value} aria-label={p.label} disabled={p.disabled} classList={{ on: p.value }} onClick={() => p.onChange(!p.value)}><span /></button>;
}

export function AnywhereSettings() {
  const [st, setSt] = createSignal<AnywhereStatus | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [recording, setRecording] = createSignal(false);
  /** A shortcut refused before it reached Windows (used inside MyExplorer). */
  const [local, setLocal] = createSignal<string | null>(null);

  const config = (patch: Partial<AnywhereConfig> = {}): AnywhereConfig => ({
    enabled: settings.anywhere, hotkey: settings.anywhereKey, tray: settings.anywhereTray, startup: settings.anywhereStartup, ...patch,
  });
  async function apply(c: AnywhereConfig) {
    setBusy(true);
    try {
      const s = await invoke('anywhere_apply', { config: c });
      setSt(s);
      // Windows refused a new shortcut: the previous one is still the one in use.
      setSettings({ anywhere: c.enabled, anywhereKey: s.hotkey, anywhereTray: c.tray, anywhereStartup: c.startup });
    } catch (e) {
      setSt((s) => (s ? { ...s, error: String((e as { message?: string }).message ?? e) } : s));
    } finally { setBusy(false); }
  }

  async function pickDefault(): Promise<string> {
    for (const c of CANDIDATES) {
      if (commandsForChord(c).length) continue;
      if (await invoke('hotkey_free', hk(c)).catch(() => false)) return c;
    }
    return CANDIDATES[0];
  }

  async function setEnabled(on: boolean) {
    setLocal(null);
    if (!on) return apply(config({ enabled: false }));
    const hotkey = settings.anywhereKey || (await pickDefault());
    return apply(config({ enabled: true, hotkey }));
  }

  // ── recording a new shortcut ──
  const onKey = (e: KeyboardEvent) => {
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) { void stop(); return; }
    const chord = eventChord(e);
    if (!chord) return;
    void stop(chord);
  };
  function start() {
    setLocal(null);
    setRecording(true);
    keyCapture.active = true;
    window.addEventListener('keydown', onKey, true);
    // Our own shortcut must reach the recorder instead of opening the search box.
    void invoke('anywhere_pause', { paused: true }).catch(() => {});
  }
  async function stop(chord?: string) {
    if (!recording()) return;
    setRecording(false);
    keyCapture.active = false;
    window.removeEventListener('keydown', onKey, true);
    await invoke('anywhere_pause', { paused: false }).catch(() => {});
    if (!chord || chord === settings.anywhereKey) return;
    const inApp = commandsForChord(chord).map((id) => getCommand(id)?.label ?? id);
    if (inApp.length) { setLocal(`MyExplorer uses ${prettyChord(chord)} for ${inApp.join(', ')}. A global shortcut would take it over.`); return; }
    await apply(config({ hotkey: chord }));
  }
  onCleanup(() => { if (recording()) void stop(); });

  onMount(async () => {
    if (!IS_TAURI) return;
    try { setSt(await invoke('anywhere_status')); } catch { /* shown as off */ }
  });

  const error = () => local() ?? st()?.error ?? null;
  const on = () => settings.anywhere;

  return (
    <Show when={IS_TAURI}>
      <div class="st-group">Search from anywhere</div>
      <Field label="Search from anywhere" hint="Press a shortcut in any app to search every file on this PC">
        <Toggle label="Search from anywhere" value={on()} disabled={busy()} onChange={(v) => void setEnabled(v)} />
      </Field>
      <Show when={on()}>
        <Field sub label="Shortcut" hint={error() ? undefined : 'Press it again, or Esc, to close the search box'}>
          <div class="row-ctl">
            <Show when={recording()} fallback={
              <span class="kbd-chip aw-key" classList={{ off: !!st() && !st()!.registered }}>{settings.anywhereKey ? prettyChord(settings.anywhereKey) : 'None'}</span>
            }>
              <span class="kbd-chip recording">Press keys… <span class="dim">Esc to cancel</span></span>
            </Show>
            <button class="btn btn-text btn-outline" disabled={busy() || recording()} onClick={start}>Change</button>
          </div>
        </Field>
        <Show when={error()}>
          <div class="kb-conflict blocked aw-error" role="alert" ref={(el) => queueMicrotask(() => el.scrollIntoView({ block: 'nearest' }))}><Icon name="alert" size={14} /><span>{error()}</span></div>
        </Show>
        <Field sub label="Keep running in the notification area" hint="Closing the window leaves MyExplorer ready in the tray, so the shortcut keeps working">
          <Toggle label="Keep running in the notification area" value={settings.anywhereTray} disabled={busy()}
            onChange={(v) => void apply(config({ tray: v }))} />
        </Field>
        <Field sub label="Start with Windows" hint={
          !settings.anywhereTray ? 'Needs “Keep running in the notification area”'
            : st()?.startupBlocked ? 'Turned off in Windows Settings › Apps › Startup. Switch it off and on here to allow it again.'
              : 'Starts quietly in the tray when you sign in'}>
          <Toggle label="Start with Windows" value={settings.anywhereTray && settings.anywhereStartup} disabled={busy() || !settings.anywhereTray}
            onChange={(v) => void apply(config({ startup: v }))} />
        </Field>
      </Show>
    </Show>
  );
}
