// "Edit image" (and future tool verbs) for a previewed file: preview pane and Quick Look.
import { For } from 'solid-js';
import { isDir } from '../../lib/fs';
import { Icon } from '../../lib/icons';
import { tip } from '../../commands/registry';
import { openTool } from '../../tools/actions';
import { toolsFor } from '../../tools/registry';

export function ToolButtons(p: { path: string; name: string; flags: number; onOpen?: () => void; compact?: boolean }) {
  const tools = () => (isDir(p.flags) ? [] : toolsFor(p.name).filter((t) => t.fileVerb && t.page));
  return (
    <For each={tools()}>{(t) => (
      <button class="btn btn-sm btn-text tool-btn" classList={{ 'btn-outline': !p.compact }} data-tip={tip(`tool.${t.id}.file`, t.fileVerb)}
        onClick={() => { p.onOpen?.(); openTool(t.id, { path: p.path }); }}>
        <Icon name={t.icon} size={14} />{t.fileVerb}
      </button>
    )}</For>
  );
}
