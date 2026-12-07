import { invoke, IS_TAURI } from '../ipc/invoke';
import type { Backdrop } from '../ipc/types';

/**
 * Marks <html class="backdrop"> only while Windows is really drawing the window's backdrop
 * (Mica / Acrylic). Without it the UI paints a solid background, so the window can never turn
 * see-through on Windows 10, with Transparency effects off, on energy saver or over Remote Desktop.
 * Re-checked when the system transparency preference changes and when the window regains focus.
 */
export async function initBackdrop(kind: keyof Backdrop): Promise<void> {
  if (!IS_TAURI) return;
  const check = () => invoke('backdrop').then(
    (b) => { document.documentElement.classList.toggle('backdrop', b[kind]); },
    () => { document.documentElement.classList.remove('backdrop'); },
  );
  matchMedia('(prefers-reduced-transparency: reduce)').addEventListener('change', check);
  window.addEventListener('focus', check);
  await check();
}
