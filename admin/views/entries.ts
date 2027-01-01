import type { ApiRequest } from '../api.js';
import { esc } from '../html.js';
import type { EntryList, Task } from '../types.js';
import { badge, empty, icon, label, num, options } from '../ui.js';

export interface EntryFilter {
  q: string;
  state: string;
  feature: string;
}

export function renderEntriesSection(
  data: EntryList,
  filter: EntryFilter,
  cursor: number | null,
): string {
  const entryRows = data.entries
    .map(
      (e) =>
        `<tr><td class="entry-title"><button type="button" class="title-button" data-entry="${e.entry_id}">${esc(e.source_title || 'Untitled')}</button><div class="small">${esc(e.source_feed_title)} · <span class="mono">#${e.entry_id}</span></div></td><td title="${esc(label(e.translation_skip_reason))}">${badge(e.translation_state)}</td><td title="${esc(label(e.summary_skip_reason))}">${badge(e.summary_state)}</td><td>${badge(e.render_status)}</td><td class="cell-action"><button type="button" class="icon-button" data-entry="${e.entry_id}" aria-label="View entry ${e.entry_id}">${icon('arrow')}</button></td></tr>`,
    )
    .join('');
  const entriesTable = data.entries.length
    ? `<div class="table-wrap"><table><thead><tr><th>Entry</th><th>Translation</th><th>Summary</th><th>Write-back</th><th></th></tr></thead><tbody>${entryRows}</tbody></table></div>`
    : empty('No matching entries.');
  const hasFilter = Boolean(filter.q || filter.state);
  return `<section class="panel" aria-label="Entries"><div class="panel-heading"><h2>Entries</h2></div><form id="entry-filter" class="filters"><label class="search-label"><span class="sr-only">Search</span><input name="q" type="search" aria-label="Search entries" value="${esc(filter.q)}" placeholder="Search title or #ID" /></label><select name="feature" aria-label="Feature"><option value="translation" ${filter.feature === 'translation' ? 'selected' : ''}>Translation</option><option value="summary" ${filter.feature === 'summary' ? 'selected' : ''}>Summary</option></select><select name="state" aria-label="Status"><option value="">All statuses</option>${options(['ready', 'pending', 'processing', 'scheduled', 'skipped', 'failed'], filter.state)}</select><button type="submit">Filter</button>${hasFilter ? '<button type="button" class="button-ghost" data-action="clear-entry-filter">Clear</button>' : ''}</form>${entriesTable}<div class="pagination"><span>${num(data.entries.length)} entries</span><div>${cursor ? '<button type="button" data-action="entries-first">First</button>' : ''}<button type="button" data-entries-next="${data.next_cursor ?? ''}" ${data.next_cursor ? '' : 'disabled'}>Next →</button></div></div></section>`;
}

export async function showEntryDialog(
  api: ApiRequest,
  id: number,
  dialog: HTMLDialogElement,
  isCurrent: () => boolean,
): Promise<void> {
  const data = await api<{
    source_title: string;
    source: { title: string; content: string };
    feature_states: {
      kind: string;
      state: string;
      skip_reason: string | null;
    }[];
    render_status: string;
    primary_language: string | null;
    tasks: Task[];
  }>(`/admin/entries/${id}`);
  if (!isCurrent()) return;
  const featureStates = data.feature_states
    .map((f) => {
      const skipReason = f.skip_reason
        ? `<small>${esc(label(f.skip_reason))}</small>`
        : '';
      return `<div><span class="small">${f.kind === 'translation' ? 'Translation' : 'Summary'}</span>${badge(f.state)}${skipReason}</div>`;
    })
    .join('');
  const errorRows = data.tasks
    .filter((t) => t.last_error)
    .map(
      (t) =>
        `<p class="task-error mono">#${t.id} · ${esc(t.last_error!.code)}${t.last_error!.integrity_stage ? ` / ${esc(t.last_error!.integrity_stage)}` : ''}</p>`,
    )
    .join('');
  const taskErrors = errorRows
    ? `<div class="dialog-section"><h3>Errors</h3>${errorRows}</div>`
    : '';
  dialog.innerHTML = `<div class="dialog-head"><div><span class="eyebrow">Entry #${id}</span><h2 id="dialog-title">${esc(data.source_title)}</h2></div><button type="button" class="icon-button dialog-close" data-action="close-dialog" aria-label="Close details">×</button></div><div class="dialog-body"><div class="detail-states">${featureStates}<div><span class="small">Write-back</span>${badge(data.render_status)}</div><div><span class="small">Language</span><strong>${esc(data.primary_language ?? 'und')}</strong></div></div><div class="actions"><button type="button" data-reprocess="${id}" data-feature="translation">Retranslate</button><button type="button" data-reprocess="${id}" data-feature="summary">Regenerate summary</button></div>${taskErrors}<details class="source-details"><summary>Source HTML</summary><pre class="source">${esc(data.source.content)}</pre></details></div>`;
  dialog.showModal();
}
