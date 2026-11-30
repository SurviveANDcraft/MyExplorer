import { createResource, Show } from 'solid-js';
import { invoke } from '../../ipc/invoke';
import { PdfView } from './PdfView';

/** Word and PowerPoint formats: Office prints them to PDF once (cached), then they open instantly. */
export const OFFICE_EXT = new Set([
  'doc', 'docx', 'docm', 'dot', 'dotx', 'dotm', 'odt', 'rtf',
  'ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'potm', 'odp',
]);

const SLIDES = new Set(['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'pot', 'potx', 'potm', 'odp']);

export function OfficeView(p: { path: string; modified: number; mode: 'pane' | 'look'; placeholder: () => unknown; onFail: () => void }) {
  const [pdf] = createResource(() => `${p.path}\n${p.modified}`, () =>
    invoke('office_pdf', { path: p.path }).catch(() => { p.onFail(); return null; }));
  const label = () => {
    const ext = p.path.slice(p.path.lastIndexOf('.') + 1).toLowerCase();
    return SLIDES.has(ext) ? (ext === 'odp' ? 'Presentation' : 'PowerPoint') : ext === 'odt' ? 'Document' : ext === 'rtf' ? 'Rich Text' : 'Word';
  };
  return (
    <Show when={pdf()} fallback={
      <div class="office-wait">
        {p.placeholder() as Element}
        <div class="office-note"><div class="office-spin" />Preparing preview…</div>
      </div>
    }>
      {(file) => <PdfView path={file()} modified={p.modified} mode={p.mode} onFail={p.onFail} label={label()} />}
    </Show>
  );
}
