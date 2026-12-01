// Opening tools, and the commands / menu items every tool gets from its registry entry.
import type { Command } from '../commands/registry';
import { baseName, isDir } from '../lib/fs';
import { activeTab, navigate, newTab, pathAt, selectedIndices, Tab } from '../state/tabs';
import type { MenuItem } from '../state/ui';
import { toolById, TOOLS, toolsFor, ToolDef } from './registry';

/** Command that opens a tool (for shortcuts in tooltips). */
export const toolCommandId = (tool: ToolDef) => tool.command ?? `tool.${tool.id}`;

/** Open a tool in the active tab (or a new one), optionally on a file. */
export function openTool(id: string, opts: { path?: string; tab?: Tab; newTab?: boolean } = {}) {
  const tool = toolById(id);
  if (!tool) return;
  if (tool.open) { tool.open(opts.path); return; }
  const loc = tool.loc(opts.path);
  if (opts.newTab) newTab(loc, { after: opts.tab ?? activeTab() });
  else navigate(opts.tab ?? activeTab(), loc);
}

/** The single selected file, if `tool` can open it. */
function selectedFileFor(tool: ToolDef): string | null {
  const t = activeTab();
  const idx = selectedIndices(t);
  const i = idx.length === 1 ? idx[0] : idx.length === 0 && t.focus() >= 0 ? t.focus() : -1;
  const m = t.model();
  if (i < 0 || i >= m.count || isDir(m.flags[i])) return null;
  const path = pathAt(m, i);
  return toolsFor(baseName(path)).includes(tool) ? path : null;
}

/** Palette entries: open each tool; "<verb>" for the selected file where a tool accepts it. */
export function toolCommands(): Command[] {
  const out: Command[] = [];
  for (const tool of TOOLS) {
    if (!tool.command) out.push({
      id: `tool.${tool.id}`, label: `${tool.label}: ${tool.description}`, category: 'Tools', icon: tool.icon,
      // Opening a tool while a file it accepts is selected opens that file in it.
      run: () => openTool(tool.id, { path: selectedFileFor(tool) ?? undefined }),
    });
    if (tool.fileVerb) out.push({
      id: `tool.${tool.id}.file`, label: tool.fileVerb, category: 'File', icon: tool.icon, keys: tool.fileKeys,
      run: () => { const p = selectedFileFor(tool); if (p) openTool(tool.id, { path: p }); },
      enabled: () => !!selectedFileFor(tool),
    });
  }
  return out;
}

/** Context-menu rows for a single file: "Edit image", … */
export function toolMenuItems(t: Tab): MenuItem[] {
  const idx = selectedIndices(t);
  if (idx.length !== 1) return [];
  const m = t.model();
  if (isDir(m.flags[idx[0]])) return [];
  const path = pathAt(m, idx[0]);
  return toolsFor(baseName(path)).filter((x) => x.fileVerb).map((x) => ({ label: x.fileVerb, icon: x.icon, cmd: `tool.${x.id}.file`, run: () => openTool(x.id, { path, tab: t }) }));
}
