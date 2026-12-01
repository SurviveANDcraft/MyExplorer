// Tools: pages that do something (Storage, Recent changes, Image editor, …), listed in the
// sidebar's Tools section and the command palette. Adding a tool is one entry in TOOLS.
//
// A tool either has its own Loc kind (Storage, Recent changes) or lives at the generic
// { kind: 'tool', id, path? } location and provides a lazily loaded `page` component that
// receives the tab and the optional file path. `accepts` lists the file extensions it can
// open: those files get "<verb>" in their context menu and a palette command.
import type { Component } from 'solid-js';
import type { IconName } from '../lib/icons';
import { extOf } from '../lib/fs';
import type { Loc, Tab } from '../state/tabs';
import { openVideoEditor } from '../components/tools/video';

export interface ToolPageProps { tab: Tab; path: string | null }

export interface ToolDef {
  id: string;
  label: string;
  icon: IconName;
  /** One line for the palette and the sidebar tooltip. */
  description: string;
  /** Where the tool lives when opened without a file. */
  loc: (path?: string) => Loc;
  /** The tab is showing this tool. */
  isAt: (loc: Loc) => boolean;
  /** Generic tool pages only: the page, loaded on first use (keeps startup lean). */
  page?: () => Promise<{ default: Component<ToolPageProps> }>;
  /** Lowercase extensions this tool can open. */
  accepts?: ReadonlySet<string>;
  /** Menu / palette verb for a file it accepts, e.g. "Edit image". */
  fileVerb?: string;
  /** Default shortcut for "<fileVerb>" on the selected file. */
  fileKeys?: string[];
  /** Existing command that opens it (otherwise `tool.<id>` is registered). */
  command?: string;
  /** Full-window tools (the video editor): opens over the app instead of in a tab. */
  open?: (path?: string) => void;
}

/** Generic location for a tool page. */
const toolLoc = (id: string) => (path?: string): Loc => ({ kind: 'tool', id, path: path ?? null });
const atTool = (id: string) => (l: Loc) => l.kind === 'tool' && l.id === id;

/** Formats the image editor decodes reliably (WebView2 decoders, first frame for GIF). */
export const IMAGE_EDIT_EXTS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'jfif', 'pjpeg', 'pjp', 'webp', 'gif', 'bmp', 'avif']);

export const TOOLS: ToolDef[] = [
  {
    id: 'storage', label: 'Storage', icon: 'storage',
    description: 'See what fills your drives and clean up',
    loc: () => ({ kind: 'storage' }), isAt: (l) => l.kind === 'storage', command: 'nav.storage',
  },
  {
    id: 'recent', label: 'Recent changes', icon: 'activity',
    description: 'Files changed on this PC lately',
    loc: () => ({ kind: 'recent' }), isAt: (l) => l.kind === 'recent', command: 'nav.recent',
  },
  {
    id: 'image', label: 'Image editor', icon: 'image',
    description: 'Crop, resize, redact and mark up pictures',
    loc: toolLoc('image'), isAt: atTool('image'),
    page: () => import('../components/tools/image/ImageEditor'),
    accepts: IMAGE_EDIT_EXTS, fileVerb: 'Edit image', fileKeys: ['Ctrl+Shift+E'],
  },
  {
    id: 'video', label: 'Video editor', icon: 'video',
    description: 'Trim, crop, annotate and export a video',
    loc: () => ({ kind: 'home' }), isAt: () => false, command: 'tools.videoEditor',
    open: openVideoEditor,
  },
];

export const toolById = (id: string) => TOOLS.find((t) => t.id === id);
export const toolAt = (l: Loc) => TOOLS.find((t) => t.isAt(l));
/** Tools that can open this file name. */
export const toolsFor = (name: string) => { const e = extOf(name); return e ? TOOLS.filter((t) => t.accepts?.has(e)) : []; };
