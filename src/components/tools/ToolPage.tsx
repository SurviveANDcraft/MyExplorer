// Host for { kind: 'tool' } pages: loads the tool's page on first use and hands it the tab and file.
import { Component, createResource, Show } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import '../../styles/tools.css';
import type { Tab } from '../../state/tabs';
import { toolById, ToolPageProps } from '../../tools/registry';
import { EmptyState } from '../EmptyState';

const loaded = new Map<string, Component<ToolPageProps>>();

export function ToolPage(p: { tab: Tab }) {
  const loc = () => { const l = p.tab.loc(); return l.kind === 'tool' ? l : null; };
  const id = () => loc()?.id ?? '';
  const [page] = createResource(id, async (id) => {
    const cached = loaded.get(id);
    if (cached) return cached;
    const tool = toolById(id);
    if (!tool?.page) return null;
    const c = (await tool.page()).default;
    loaded.set(id, c);
    return c;
  });
  // A cached page renders synchronously (no flash when switching back to the tab).
  const comp = () => loaded.get(id()) ?? page();
  return (
    <Show when={comp()} fallback={
      <Show when={page.state === 'ready' || page.state === 'errored'}>
        <div class="tool-missing"><EmptyState icon="alert" title="This tool isn't available" detail={page.error ? String(page.error) : 'It may have been removed in this version.'} /></div>
      </Show>
    }>
      {(c) => <Dynamic component={c()} tab={p.tab} path={loc()?.path ?? null} />}
    </Show>
  );
}
