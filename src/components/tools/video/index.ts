// Video editor tool: entry points. The editor itself (VideoEditor.tsx) is loaded on first use.
import { createSignal } from 'solid-js';
import { extOf } from '../../../lib/fs';

/** null = closed; '' = open on the start screen (no video yet). */
const [editorPath, setEditorPath] = createSignal<string | null>(null);
export { editorPath };

/** Extensions the editor offers "Edit video" for (everything libmpv plays; export always works through FFmpeg). */
export const EDITABLE_VIDEO = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'wmv', 'mts', 'm2ts', 'ts', '3gp', 'mpg', 'mpeg', 'flv', 'ogv', 'mxf']);
/** `size` (when known) tells a .ts video stream (MBs) from a TypeScript file (KBs). */
export const isEditableVideo = (name: string, size?: number) => {
  const e = extOf(name);
  return EDITABLE_VIDEO.has(e) && (e !== 'ts' || size === undefined || size >= 1 << 20);
};

/** Open the video editor, on `path` or on its start screen. */
export function openVideoEditor(path?: string) {
  setEditorPath(path ?? '');
}
export function closeVideoEditor() {
  setEditorPath(null);
}
