// ─────────────────────────────────────────────────────────────────────────────
// MyExplorer IPC CONTRACT — single source of truth between Rust core and UI.
// READ-ONLY for both agents. If something is missing or wrong, do NOT edit:
// work around it and list the requested change in your final report.
//
// Conventions
//  - Commands are Tauri `invoke(name, args)`. Arg keys are camelCase in JS
//    (Tauri maps them to snake_case Rust params).
//  - All structs serialize camelCase (`#[serde(rename_all = "camelCase")]`).
//  - Paths are absolute Windows paths with backslashes, no trailing slash
//    except drive roots ("C:\\").
//  - Times are milliseconds since Unix epoch (0 = unknown). Sizes are bytes.
//  - Every command rejects with `AppError`.
// ─────────────────────────────────────────────────────────────────────────────

export type ErrorCode =
  | 'not_found' | 'access_denied' | 'exists' | 'invalid_name'
  | 'cancelled' | 'unsupported' | 'io';
export interface AppError { code: ErrorCode; message: string }

// ── Directory listing ────────────────────────────────────────────────────────
export const enum Flag {
  Dir = 1, Hidden = 2, System = 4, ReadOnly = 8,
  Link = 16,   // symlink / junction / other reparse point
  Cloud = 32,  // cloud placeholder, content NOT on disk (never read content / thumbnail)
}
export type SortKey = 'name' | 'modified' | 'created' | 'size' | 'type';
export interface Sort { key: SortKey; desc: boolean; foldersFirst: boolean }

/** Columnar, already filtered + sorted by the backend (natural, case-insensitive name order). */
/** Recursive folder total. `partial`: some subfolders were unreadable, so this is a lower bound. */
export interface DirSize { size: number; files: number; folders: number; partial: boolean }

export interface DirListing {
  path: string;
  names: string[];
  sizes: number[];     // 0 for directories
  modified: number[];
  created: number[];
  flags: number[];     // bitmask of Flag
}

export interface Drive {
  path: string;        // "C:\\"
  label: string;       // volume label, may be ""
  fs: string;          // "NTFS"
  kind: 'fixed' | 'removable' | 'network' | 'optical' | 'other';
  total: number;
  free: number;
}
export interface KnownFolders {
  home: string; desktop: string; documents: string; downloads: string;
  pictures: string; music: string; videos: string;
  onedrive: string | null;
}
export interface FileInfo {
  path: string; name: string; flags: number;
  size: number; modified: number; created: number; accessed: number;
  typeName: string;    // shell type name, e.g. "PNG File"
  /** Link target for .lnk / symlink / junction, else null. */
  target: string | null;
}

// ── Search ───────────────────────────────────────────────────────────────────
// Query syntax (parsed by backend): space-separated terms are AND-ed, matched
// case-insensitively against the file name (a term containing "\" or "/" matches
// against the full path). "quoted phrase" is literal. Filters:
//   ext:pdf,docx   kind:folder|file|image|video|audio|doc|code|archive
//   size:>10mb size:<1kb   modified:today|week|month|year
export interface SearchOptions {
  /** Restrict to this directory subtree. null = everywhere. */
  scope: string | null;
  limit: number;       // max hits returned
  offset: number;
  includeHidden: boolean;
}
export interface SearchHit {
  path: string; name: string; flags: number;
  size: number; modified: number;
  score: number;
}
export interface SearchResult {
  reqId: number;       // echoed back so the UI can drop stale responses
  hits: SearchHit[];
  total: number;       // total matches (may exceed hits.length)
  terms: string[];     // lowercase name terms, for highlighting
  tookMs: number;
  /** true if index not ready and result came from a live walk (may be partial). */
  partial: boolean;
}
export interface IndexStatus {
  state: 'idle' | 'building' | 'ready';
  entries: number;
  source: 'mft' | 'walk' | 'cache';
  roots: string[];
}

// ── Smart / prediction ───────────────────────────────────────────────────────
export interface Frecent { path: string; isDir: boolean; score: number; lastVisit: number }
export interface Suggestion { path: string; reason: 'history' | 'frecent' | 'sibling' }

export interface TransferResult { destPaths: string[] }   // best-effort, may be []
export interface ClipboardFiles { paths: string[]; cut: boolean }
export interface UndoResult { description: string }        // e.g. "Rename 'a.txt'"

// ── Content search ───────────────────────────────────────────────────────────
export interface GrepOptions { scope: string | null; caseSensitive: boolean; wholeWord: boolean; regex: boolean; includeHidden: boolean }
/** ranges: [start, end) in UTF-16 units of `text`. Leading indentation is trimmed; "…" marks a cut line start. */
export interface LineHit { line: number; text: string; ranges: [number, number][] }
export interface FileHit { path: string; name: string; size: number; modified: number; score: number; matches: number; lines: LineHit[] }
export interface GrepBatch { reqId: number; files: FileHit[]; scanned: number; matched: number; done: boolean; tookMs: number; source: 'folder' | 'index' }

// ── Shell context menu ───────────────────────────────────────────────────────
/** verb: lowercase canonical verb if any. icon: data: URL. id 0 = separator/submenu. */
export interface ShellItem { id: number; label: string; verb: string; icon: string | null; disabled: boolean; checked: boolean; separator: boolean; children: ShellItem[] }
export interface ShellMenu { session: number; items: ShellItem[] }

// ── Windows integration ──────────────────────────────────────────────────────
export interface Integration { folders: boolean; winE: boolean; contextEntry: boolean }
export interface IntegrationStatus extends Integration { exe: string; stale: boolean; devBuild: boolean }
// ── AI agents (mx CLI) ───────────────────────────────────────────────────────
export interface AgentState { id: string; name: string; detected: boolean; installed: boolean; current: boolean; skillPath: string }
export interface AgentsStatus { mxPath: string | null; onPath: boolean; agents: AgentState[]; devBuild: boolean }
export interface ArchiveProgress { id: number; done: number; total: number }

// ── Storage ──────────────────────────────────────────────────────────────────
/** Treemap block. t: 0 file · 1 folder · 2 smaller items grouped (n = how many). c: category (see state/storage.ts). */
export interface DiskNode { n: string; s: number; f: number; t: 0 | 1 | 2; c: number; m: number; k?: DiskNode[] }
export interface DiskTree {
  path: string; size: number; files: number;
  /** Bytes per category inside path. */
  cats: number[];
  /** Folders still being sized on disk (totals will grow). */
  pending: number;
  root: DiskNode; tookMs: number;
}
export type CleanupKind = 'rebuildable' | 'cache' | 'temp' | 'installer' | 'archive' | 'duplicate' | 'diskimage' | 'media' | 'stale' | 'download' | 'large';
export interface CleanupItem {
  path: string; name: string; dir: boolean; size: number; files: number;
  modified: number;
  /** Latest of modified / created / last opened. */
  lastUsed: number;
  kind: CleanupKind; cat: number; reasons: string[]; score: number;
  /** Inside another suggested folder. */
  nested: boolean;
}
export interface CleanupList { items: CleanupItem[]; total: number; pending: number; tookMs: number }
export interface RecycleBin { size: number; items: number }

// ── Transfers (MyExplorer's copy/move engine; live: `transfer:update`) ───────
export type TransferMode = 'copy' | 'move';
/** Jobs in the transfers panel: copy/move, permanent delete (engine) or Recycle Bin (Windows). */
export type JobMode = TransferMode | 'delete' | 'recycle';
export type TransferState = 'conflicts' | 'queued' | 'running' | 'paused' | 'done' | 'cancelled';
export type ConflictAnswer = 'replace' | 'skip' | 'keep';
export interface TransferError { path: string; dest: string; code: ErrorCode; message: string }
export interface TransferConflict {
  name: string; src: string; dest: string; srcDir: boolean; destDir: boolean;
  srcSize: number; srcModified: number; destSize: number; destModified: number;
  /** Same size and modified time. */
  same: boolean;
}
export interface TransferJob {
  id: number; mode: JobMode; origin: 'user' | 'undo' | 'redo'; state: TransferState;
  /** First item's name; count = top-level items. */
  name: string; count: number;
  srcDir: string; destDir: string;
  /** Folders whose listings this job changes. */
  dirs: string[];
  totalFiles: number; totalBytes: number; doneFiles: number; doneBytes: number;
  /** Totals still growing (counting while copying). */
  counting: boolean;
  bytesPerSec: number; filesPerSec: number; etaMs: number | null;
  current: string;
  errors: TransferError[]; errorCount: number; conflictCount: number;
  /** Stopped early (e.g. "D:\ is full"); Retry resumes. */
  aborted: string | null;
  /** e.g. "SSD → USB drive · one at a time". */
  strategy: string;
  destPaths: string[];
  canUndo: boolean; canRetry: boolean;
  runMs: number; endedAt: number;
}
export interface TransferStart { job: TransferJob | null; conflicts: TransferConflict[] }
/** job null: Windows' own delete handled it (drive roots, system, cloud, network) and has finished. */
export interface DeleteStart { job: TransferJob | null }
// ── Search from anywhere ─────────────────────────────────────────────────────
/** hotkey: chord as recorded in the UI ("Ctrl+Alt+Space"). startup needs tray. */
export interface AnywhereConfig { enabled: boolean; hotkey: string; tray: boolean; startup: boolean }
export interface AnywhereStatus extends AnywhereConfig {
  registered: boolean;
  /** Why the hotkey isn't working, for the user. */
  error: string | null;
  startupOn: boolean;
  /** Turned off in Windows' Startup apps page. */
  startupBlocked: boolean;
  devBuild: boolean;
}
export interface MainBoot { parked: boolean; launch: LaunchReq | null }
/** Look of the search box, pushed from the main window. */
export interface AnywherePrefs { dark: boolean; accent: string; onAccent: string; speed: number; showHidden: boolean }

export interface AudioPeaks {
  duration: number;        // seconds
  channels: number;        // channels returned (1 or 2; more than 2 are mixed down to 2)
  perSecond: number;       // buckets per second actually used (may be lower than asked for long files)
  peaks: number[][];       // peaks[channel][bucket], 0..1
}

/** One musical key: tonic pitch class (C = 0 … B = 11), major or minor, calibrated probability 0–1. */
export interface KeyGuess { tonic: number; minor: boolean; confidence: number }
/** key null: no clear key. alt: a close, musically related runner-up worth mentioning. */
export interface KeyResult { key: KeyGuess | null; alt: KeyGuess | null }
export interface KeySection extends KeyResult { start: number; end: number }
export interface KeyReport extends KeyResult {
  duration: number;
  /** Cents from A = 440 Hz. */
  tuning: number;
  /** Two or more when the key changes (several songs, a modulation); empty otherwise. */
  sections: KeySection[];
}

// ── Commands ─────────────────────────────────────────────────────────────────
export interface Commands {
  // filesystem — read
  list_dir(a: { path: string; sort: Sort; showHidden: boolean }): DirListing;
  get_drives(): Drive[];
  get_known_folders(): KnownFolders;
  stat(a: { paths: string[] }): FileInfo[];
  /** Shell type names for extensions (lowercase, no dot; "" = no extension). Same order. */
  type_names(a: { exts: string[] }): string[];
  /** Child directory names only (sidebar tree, path autocomplete). Sorted. */
  list_subdirs(a: { path: string; showHidden: boolean }): string[];
  /** UTF-8 (lossy) text preview, at most maxBytes. Rejects 'unsupported' if binary or Cloud. */
  read_text(a: { path: string; maxBytes: number }): string;
  pdf_info(a: { path: string }): PdfInfo;
  sheet_read(a: { path: string; sheet?: number }): SheetData;
  video_open(a: { path: string; volume: number; muted: boolean; paused: boolean }): { id: number; gen: number; hwnd: number };
  /** Physical px relative to the window's client area. */
  video_place(a: { id: number; x: number; y: number; w: number; h: number; visible: boolean }): void;
  video_control(a: { id: number; cmd: VideoCmd; value?: number }): void;
  video_close(a: { id: number }): void;
  video_info(a: { id: number }): Record<string, string>;
  /** Word / PowerPoint document → path of a cached PDF of it (Office converts it on first view). */
  office_pdf(a: { path: string }): string;
  /** Peak amplitude per time bucket, per channel. Cached; rejects 'unsupported' for cloud placeholders or files without audio. */
  audio_peaks(a: { path: string; perSecond: number }): AudioPeaks;
  /** This caller no longer needs that waveform: its decode stops when nobody else waits (the pending call rejects 'cancelled'). */
  audio_peaks_cancel(a: { path: string; perSecond: number }): void;
  /** Musical key of the file's sound (cached). duration: seconds, for progress events on long files. */
  music_key(a: { path: string; duration: number | null }): KeyReport;
  /** The key if this file was already analysed (never decodes). */
  music_key_cached(a: { path: string }): KeyReport | null;
  /** This caller no longer needs that analysis (the pending call rejects 'cancelled'). */
  music_key_cancel(a: { path: string }): void;
  /** Save a copy with the sound moved by `semitones` (±1–12), named "<name> (<label>).<ext>". Returns the new path. */
  music_shift(a: { job: number; path: string; semitones: number; label: string }): string;
  music_shift_cancel(a: { job: number }): void;
  /** Recursive total of everything inside a folder. null = superseded by a newer request. */
  dir_size(a: { path: string }): DirSize | null;
  /** Abort the in-flight dir_size, if any. */
  cancel_dir_size(): void;
  /** The launch request this process started with (once; null afterwards). */
  take_launch(): LaunchReq | null;
  backdrop(): Backdrop;
  /** Emit `fs:changed` (debounced ~100 ms) while watched. Ref-counted per path. */
  watch_dir(a: { path: string }): void;
  unwatch_dir(a: { path: string }): void;

  // filesystem — write (all go through the undo stack where reversible)
  /** Creates with a unique name if taken ("New folder (2)"). Returns final path. */
  create_folder(a: { parent: string; name: string }): string;
  create_file(a: { parent: string; name: string }): string;
  /** Returns new full path. */
  rename(a: { path: string; newName: string }): string;
  /** permanent=false → Recycle Bin. */
  delete(a: { paths: string[]; permanent: boolean }): void;
  /** Copy/move via the Windows shell (native progress + conflict UI). */
  transfer(a: { paths: string[]; destDir: string; mode: 'copy' | 'move' }): TransferResult;
  undo(): UndoResult | null;
  redo(): UndoResult | null;

  // shell
  open(a: { path: string }): void;                 // default app
  open_with(a: { path: string }): void;            // native "Open with" dialog
  show_properties(a: { paths: string[] }): void;   // native Properties dialog
  open_terminal(a: { dir: string }): void;         // Windows Terminal, fallback PowerShell
  clipboard_write_files(a: { paths: string[]; cut: boolean }): void; // Explorer-compatible (CF_HDROP)
  clipboard_read_files(): ClipboardFiles | null;
  /** Saves a clipboard image (PNG) or text (.txt / .json) as a new file in dir. Returns its path; null = nothing pasteable. Undoable. */
  clipboard_paste_data(a: { dir: string }): string | null;

  // search
  search(a: { reqId: number; query: string; options: SearchOptions }): SearchResult;
  index_status(): IndexStatus;
  /** Files modified since `since` (ms), newest first, system/app churn filtered out. null = index not ready. */
  recent_changes(a: { since: number; limit: number }): SearchHit[] | null;

  // smart
  record_visit(a: { path: string; isDir: boolean }): void;
  get_frecent(a: { kind: 'dir' | 'file' | 'any'; limit: number }): Frecent[];
  /** Likely destinations for moving/copying these paths. */
  suggest_destinations(a: { paths: string[]; limit: number }): Suggestion[];
  /** Folders the user usually goes to after `dir`. */
  suggest_next(a: { dir: string; limit: number }): Suggestion[];

  // settings — opaque JSON owned by the frontend; null if none saved yet
  load_settings(): string | null;
  save_settings(a: { json: string }): void;

  // native shell UI
  /** Reads Explorer's context menu for paths (or the dir background) without showing it. Keep the session until a pick or close. */
  shell_menu_open(a: { paths: string[]; dir: string | null; extended: boolean }): ShellMenu;
  /** Runs entry `id` at client point (physical px); ends the session. */
  shell_menu_invoke(a: { session: number; id: number; x: number; y: number }): void;
  shell_menu_close(a: { session: number }): void;
  /** Native OLE drag to other apps; call while the mouse button is down. */
  drag_out(a: { paths: string[] }): 'copy' | 'move' | 'link' | 'none';

  // archives (progress: `archive:progress`)
  compress(a: { id: number; paths: string[] }): string;   // path of the new .zip
  extract(a: { id: number; path: string }): string;       // path of the extracted item/folder
  cancel_archive(a: { id: number }): void;

  // content search (results: `grep:batch`)
  grep(a: { reqId: number; query: string; options: GrepOptions }): void;
  cancel_grep(): void;

  // Windows integration
  integration_status(): IntegrationStatus;
  set_integration(a: { state: Integration }): IntegrationStatus;
  // AI agents — id: agent id, or 'path' for the user PATH entry
  agents_status(): AgentsStatus;
  set_agent(a: { id: string; on: boolean }): AgentsStatus;
  /** Instructions to paste into any agent. */
  agents_prompt(): string;

  // Updates & about
  /** Save index/history and stop a headless mx daemon before the updater runs the installer. */
  prepare_update(): void;
  release_single_instance_lock(): void;
  /** Open the bundled THIRD-PARTY-NOTICES.txt. */
  open_notices(): void;
  /** false = another app owns this combination as a global hotkey. mods: Alt 1, Ctrl 2, Shift 4, Win 8. */
  hotkey_free(a: { mods: number; vk: number }): boolean;
  /** Drop cached folder totals affected by changes at these paths (self, ancestors, subtree). */
  invalidate_dir_sizes(a: { paths: string[] }): void;

  // storage page (live: `disk:changed`). null = index not ready yet / path not indexed.
  disk_tree(a: { path: string }): DiskTree | null;
  disk_suggest(a: { scope: string | null; minSize: number; limit: number }): CleanupList | null;
  /** After deleting: drop what's gone from the index immediately. */
  disk_forget(a: { paths: string[] }): void;
  /** Storage page closed: free its caches. */
  disk_release(): void;
  recycle_bin_info(): RecycleBin;
  /** Empties every drive's Recycle Bin (Windows asks for confirmation). */
  empty_recycle_bin(): void;

  // transfers — MyExplorer's own copy/move queue
  /** Plans a job; if conflicts come back the job waits for transfer_resolve. job null = nothing to do. */
  transfer_start(a: { paths: string[]; destDir: string; mode: TransferMode }): TransferStart;
  /** answers: [index into the conflicts, answer]; the rest get `default`. */
  transfer_resolve(a: { id: number; default: ConflictAnswer; answers: [number, ConflictAnswer][] }): void;
  transfer_control(a: { id: number; action: 'pause' | 'resume' | 'cancel' }): void;
  /** New order for queued jobs (ids). */
  transfer_reorder(a: { order: number[] }): void;
  transfer_retry(a: { id: number }): void;
  transfer_dismiss(a: { id: number }): void;
  transfer_list(): TransferJob[];
  /** Recycle Bin (Windows, as a job) or permanent (confirmation, then the engine). Rejects with 'cancelled' when not confirmed. */
  delete_start(a: { paths: string[]; permanent: boolean }): DeleteStart;
  transfer_conflicts(a: { id: number }): TransferConflict[];
  /** Undo this job if it is still the latest change. */
  transfer_undo(a: { id: number }): UndoResult | null;
  // Search from anywhere (global hotkey, tray, start with Windows)
  anywhere_status(): AnywhereStatus;
  /** Applies everything live (registers the hotkey, tray icon, Run entry). A refused hotkey: `error` set, previous one kept. */
  anywhere_apply(a: { config: AnywhereConfig }): AnywhereStatus;
  /** Release the hotkey while recording a new one. */
  anywhere_pause(a: { paused: boolean }): void;
  /** Hide the search box. */
  anywhere_hide(): void;
  /** Open path in the main window (select = item to highlight in it) and hide the search box. */
  anywhere_reveal(a: { path: string; select: string | null }): void;
  /** Main page, at every boot: parked = boot hidden and wait for `app:unpark`. */
  main_boot(): MainBoot;
  // image editor. Saving is `image_save` with a raw body (see components/tools/image/io.ts).
  /** Native picker for one image; start = folder to open in. null = cancelled. */
  image_pick(a: { start: string | null }): string | null;
  /** Undo "Replace original": the edited file goes to the Recycle Bin, the original comes back. Returns its path. */
  image_undo_replace(a: { token: number }): string;
  // video editor (state: `vedit:state`; thumbnails: `vedit:thumb`; export: `vedit:progress`)
  vedit_open(a: { path: string }): { id: number; gen: number };
  /** Physical px relative to the window's client area. The surface sits under the page: leave that rect transparent. */
  vedit_place(a: { id: number; x: number; y: number; w: number; h: number; visible: boolean }): void;
  vedit_control(a: { id: number; cmd: VideoEditCmd; value?: number }): void;
  vedit_set(a: { id: number; name: 'video-crop' | 'video-rotate' | 'vf' | 'background-color'; value: string }): void;
  /** The timeline: clips as source ranges [a, b) in play order, and the clip the playhead is in. */
  vedit_ranges(a: { id: number; ranges: [number, number][]; clip: number }): void;
  /** Seek to source time t within timeline clip `clip` (exact, or the nearest keyframe). */
  vedit_goto(a: { id: number; clip: number; t: number; exact: boolean }): void;
  vedit_close(a: { id: number }): void;
  /** Thumbnails first..=last of count equal slots over [0, dur]; newer requests supersede older ones. */
  vedit_thumbs(a: { req: number; path: string; count: number; height: number; dur: number; first: number; last: number; only?: number[] }): void;
  vedit_thumbs_cancel(a: { req: number }): void;
  vedit_engine(): VideoEngine;
  /** Keyframe at or before each time (source seconds). */
  vedit_keyframes(a: { path: string; times: number[] }): number[];
  vedit_output_name(a: { path: string; lossless: boolean; ext?: string }): string;
  /** Returns the new file's path. Rejects 'cancelled' after vedit_cancel (no file is left behind). */
  vedit_export(a: { spec: VideoExportSpec }): string;
  vedit_cancel(a: { job: number }): void;
  /** Encode the spec (a short sample of the timeline) to a temporary file and return its size in bytes. */
  vedit_sample_size(a: { spec: VideoExportSpec }): number;
  /** Windows' open dialog for a video; null = dismissed. */
  vedit_pick(): string | null;
  /** Editing chrome as ASS events in video-window px ('' clears). */
  vedit_osd(a: { id: number; ass: string; w: number; h: number }): void;
  vedit_cursor(a: { id: number; cursor: string }): void;
  /** Holes [x, y, w, h] (video-window px) where page popups show through the video. */
  vedit_clip(a: { id: number; holes: [number, number, number, number][] }): void;
  /** Colour, vignette, sharpen and redaction boxes of the preview (mpv shader). */
  vedit_fx(a: { id: number; spec: VideoFxSpec; pos: number }): void;
  /** Place/show the editing layer window over the stage (client physical px). */
  vedit_ovl(a: { id: number; x: number; y: number; w: number; h: number; show: boolean }): void;
  vedit_ovl_clip(a: { holes: [number, number, number, number][] }): void;
  vedit_ovl_activate(): void;
  vedit_ovl_close(): void;
  vedit_get(a: { id: number; name: 'video-params/colormatrix' | 'video-params/colorlevels' }): string | null;
  /** Saves the edited frame at source time t as <name>.png next to the video; returns its path. */
  vedit_frame(a: { spec: VideoExportSpec; t: number; name: string }): string;
  /** The editor's sound: linked (clips null) or detached clips (source [a, b) at timeline second o, gain vol), channels, balance. */
  vedit_audio(a: { id: number; src: string; clips: { a: number; b: number; o: number; vol: number }[] | null; total: number; channels: string; balance: number }): void;
}
/** Result of `image_save`. undo: token for image_undo_replace (replace only). */
export interface ImageSaved { path: string; undo: number | null }

// ── Events (backend → frontend, via Tauri `listen`) ──────────────────────────
export interface Events {
  'fs:changed': { path: string };   // a watched directory's contents changed
  'index:status': IndexStatus;
  'app:open': LaunchReq;
  'grep:batch': GrepBatch;
  'archive:progress': ArchiveProgress;
  'video-state': VideoState;
  'surface-click': { hwnd: number; double: boolean };
  'disk:changed': number;                         // index contents or folder sizes changed            // another launch (e.g. a folder double-clicked on the desktop) was forwarded here
  'transfer:update': TransferJob[];               // every listed job, ≤ ~10 per second while any runs
  'anywhere:show': null;                          // search box shown (hotkey / tray)
  'anywhere:hidden': null;
  'anywhere:prefs': AnywherePrefs;
  'app:park': null;                               // main window closed to the tray: save and reload hidden
  'app:unpark': LaunchReq | null;                 // open the parked main window (optionally at a request)
  'vedit:state': VideoEditState;
  'vedit:thumb': { req: number; i: number; path: string };
  'vedit:thumbs-done': { req: number; ms: number };
  'vedit:progress': { job: number; frac: number; eta: number; phase: 'encoding' | 'finishing' };
  'music-key:progress': { path: string; frac: number };
  'music-shift:progress': { job: number; frac: number };
  /** Detached sound being prepared (ready false) or playing; error if it can't be. */
  'vedit:audio': { id: number; ready: boolean; error: string | null };
  /** Mouse over the editor's video window, physical px relative to it. */
  'vedit:pointer': { id: number; k: 'down' | 'up' | 'move' | 'leave' | 'wheel'; x: number; y: number; b: number; n: number; shift: boolean; ctrl: boolean; alt: boolean; d: number };
}

/** What the app was asked to open at launch. path null = Home; select = item to highlight in path. */
export interface LaunchReq { path: string | null; select: string | null }

// ── Image protocols (plain <img src>) — served by the backend ────────────────
//   Icon by extension : http://icon.localhost/?ext=pdf&size=32      ("" ext → generic file)
//   Icon folder       : http://icon.localhost/?ext=:dir&size=32
//   Icon by path      : http://icon.localhost/?path=<encodeURIComponent>&size=32
//                       (use for .exe .lnk .ico .url, drive roots, known folders)
//   Thumbnail         : http://thumb.localhost/?path=<enc>&size=256&m=<modified>
//                       (falls back to the icon; never hydrates Cloud files)
//   Sizes: 16 | 32 | 48 | 96 | 256. Responses are PNG, cache-control immutable.
// Media/PDF preview uses Tauri's asset protocol: convertFileSrc(path).

/** Page sizes in CSS px at 100% (rotation applied). */
export interface PdfInfo { pages: [number, number][]; protected: boolean }

export interface CellStyle { b?: boolean; i?: boolean; u?: boolean; s?: boolean; color?: string; bg?: string; align?: 'l' | 'c' | 'r'; valign?: 't' | 'c'; wrap?: boolean; /** pt × 10 */ size?: number; font?: string }
export interface SheetData {
  /** Workbook sheet names (empty for csv/tsv). */
  sheets: string[];
  active: number;
  rows: string[][];
  cellStyles: number[][];
  styles: CellStyle[];
  /** Excel character units. */
  colWidths: number[];
  defaultWidth: number;
  /** px per sheet row (missing → defaultHeight). */
  rowHeights: number[];
  defaultHeight: number;
  /** Workbook default font and size (pt). */
  font: string | null;
  fontSize: number;
  /** [row0, col0, row1, col1], inclusive. */
  merges: [number, number, number, number][];
  cols: number;
  totalRows: number;
  truncated: boolean;
  header: boolean;
}

export type VideoCmd = 'toggle' | 'play' | 'pause' | 'scrub' | 'seek' | 'skip' | 'volume' | 'mute' | 'frame' | 'speed' | 'pitch';
export interface VideoState {
  id: number; gen: number; pos: number; dur: number; paused: boolean; volume: number; muted: boolean;
  ended: boolean; loaded: boolean; buffering: boolean; width: number; height: number; fps: number; codec: string; error: string | null;
  /** The file has an audio track. */
  audio: boolean;
}

// ── Video editor ─────────────────────────────────────────────────────────────
export type VideoEditCmd = 'play' | 'pause' | 'scrub' | 'seek' | 'frame' | 'speed' | 'mute' | 'volume';
export interface VideoEditState {
  id: number; gen: number; pos: number; dur: number; paused: boolean; ended: boolean; loaded: boolean;
  /** Decoded frame size, before the container's rotation (rotate). */
  width: number; height: number; rotate: number; fps: number; codec: string; audio: boolean; speed: number;
  error: string | null;
  /** Backend clock (ms) when pos was sampled. */
  at: number;
  /** Timeline clip being shown, and the position in the edited video (timeline seconds, before speed). */
  clip: number; opos: number;
}
export interface VideoEngine { available: boolean; encoder: string; label: string; hardware: boolean }
export interface VideoExportSpec {
  job: number; src: string;
  /** Clips [a, b) in source seconds, in timeline order (any order; footage may repeat). */
  segments: [number, number][];
  lossless: boolean;
  /** Extra clockwise rotation. */
  rotate: number;
  /** x, y, w, h in the rotated picture's pixels. */
  crop: [number, number, number, number] | null;
  width: number; height: number;
  mute: boolean; audio: boolean; speed: number; fps: number;
  /** Video bits per second (re-encode). */
  bitrate: number;
  /** PNG (base64) at output scale, placed at x/y, shown for source time [start, end). */
  overlays: { png: string; x: number; y: number; start: number; end: number; fadeIn?: number; fadeOut?: number }[];
  /** Output-pixel boxes hidden for source time [start, end): kind 0 blur (amount = sigma), 1 pixelate
   *  (amount = block), 2 solid (color); feather in px; ellipse shape. */
  blurs: { x: number; y: number; w: number; h: number; start: number; end: number; kind?: number; amount?: number; feather?: number; ellipse?: boolean; color?: [number, number, number] }[];
  /** 'gif': an animated GIF (width/height, gifFps) instead of an MP4. */
  format?: 'mp4' | 'gif';
  gifFps?: number;
  /** Re-encode so the file stays under this many bytes (bitrate is then a cap the backend may lower). */
  maxBytes?: number;
  /** Audio bits per second (default 192k). */
  audioBitrate?: number;
  fx?: { grade: VideoGrade; vignette: number; sharpen: number; colormatrix?: string | null; colorlevels?: string | null };
  volume?: number | null; afadeIn?: number; afadeOut?: number;
  /** Detached sound (timeline seconds, before speed); missing = the picture's own sound. */
  audioClips?: { a: number; b: number; o: number; vol: number }[] | null;
  channels?: string; balance?: number;
}
export interface VideoGrade { exposure: number; contrast: number; saturation: number; vibrance: number; temperature: number; tint: number; highlights: number; shadows: number }
export interface VideoFxSpec {
  grade: VideoGrade; vignette: number; sharpen: number;
  view: [number, number, number, number]; rot: number; sw: number; sh: number; cx: number; cy: number;
  boxes: { start: number; end: number; v: number[] }[];
}
/** Whether Windows is drawing the window backdrop (Mica on the main window, Acrylic on the search popup). */
export interface Backdrop { mica: boolean; acrylic: boolean }
