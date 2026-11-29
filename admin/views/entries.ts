import type { ApiRequest } from '../api.js';
import { esc } from '../html.js';
import type { EntryList, Task } from '../types.js';
import { badge, empty, heading, icon, label, num, options } from '../ui.js';

export interface EntryFilter {
  q: string;
  state: string;
  feature: string;
  feed_id: string;
}

export async function renderEntriesView(
  api: ApiRequest,
  filter: EntryFilter,
  cursor: number | null,
): Promise<string> {
  const query = new URLSearchParams({
    limit: '30',
    feature: filter.feature,
  });
  for (const [key, value] of Object.entries(filter))
    if (value) query.set(key, value);
  if (cursor) query.set('before_id', String(cursor));
  const data = await api<EntryList>(`/admin/entries?${query}`);
  const entryRows = data.entries
    .map(
      (e) =>
        `<tr><td class="entry-title"><button class="title-button" data-entry="${e.entry_id}">${esc(e.source_title || 'Untitled')}</button><div class="small">${esc(e.source_feed_title)} <span class="mono">/ #${e.entry_id}</span></div></td><td class="mono">${esc(e.primary_language ?? 'und')}</td><td title="${esc(label(e.translation_skip_reason))}">${badge(e.translation_state)}</td><td title="${esc(label(e.summary_skip_reason))}">${badge(e.summary_state)}</td><td>${badge(e.render_status)}</td><td><button class="icon-button" data-entry="${e.entry_id}" aria-label="View entry ${e.entry_id}">${icon('arrow')}</button></td></tr>`,
    )
    .join('');
  const entriesTable = data.entries.length
    ? `<div class="table-wrap"><table><thead><tr><th>Entry</th><th>Language</th><th>Translation</th><th>Summary</th><th>Write-back</th><th></th></tr></thead><tbody>${entryRows}</tbody></table></div>`
    : empty('No matching entries.');
  return `${heading('Entries')}<section class="panel"><form id="entry-filter" class="filters"><label class="search-label">Search<input name="q" type="search" value="${esc(filter.q)}" placeholder="Title or entry ID" /></label><label>Feature<select name="feature"><option value="translation" ${filter.feature === 'translation' ? 'selected' : ''}>Translation</option><option value="summary" ${filter.feature === 'summary' ? 'selected' : ''}>Summary</option></select></label><label>Status<select name="state"><option value="">All statuses</option>${options(['ready', 'pending', 'processing', 'scheduled', 'skipped', 'failed'], filter.state)}</select></label><button type="submit">Filter</button>${filter.feed_id ? '<button type="button" data-action="clear-feed">Clear feed</button>' : ''}</form>${entriesTable}<div class="pagination"><span>Entries: ${num(data.entries.length)} · Newest ID first</span><div>${cursor ? '<button data-action="entries-first">First page</button>' : ''}<button data-entries-next="${data.next_cursor ?? ''}" ${data.next_cursor ? '' : 'disabled'}>Next →</button></div></div></section>`;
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
      return `<div><span>${f.kind === 'translation' ? 'Translation' : 'Summary'}</span>${badge(f.state)}${skipReason}</div>`;
    })
    .join('');
  const errorRows = data.tasks
    .filter((t) => t.last_error)
    .map(
      (t) =>
        `<p class="task-error mono">#${t.id} · ${esc(t.last_error!.code)} ${esc(t.last_error!.integrity_stage)}</p>`,
    )
    .join('');
  const taskErrors = data.tasks.some((t) => t.last_error)
    ? `<h3>Task errors</h3>${errorRows}`
    : '';
  dialog.innerHTML = `<div class="dialog-head"><div><span class="eyebrow">ENTRY / ${id}</span><h2 id="dialog-title">${esc(data.source_title)}</h2></div><button data-action="close-dialog" aria-label="Close details">×</button></div><div class="dialog-body"><div class="detail-states">${featureStates}<div><span>Write-back</span>${badge(data.render_status)}</div><div><span>Language</span><strong>${esc(data.primary_language ?? 'und')}</strong></div></div><h3>Regenerate</h3><p class="help">Replaces generated content in Miniflux. Source is preserved.</p><div class="actions"><button data-reprocess="${id}" data-feature="translation">Retranslate</button><button data-reprocess="${id}" data-feature="summary">Regenerate summary</button></div>${taskErrors}<details><summary>Source HTML</summary><pre class="source">${esc(data.source.content)}</pre></details></div>`;
  dialog.showModal();
}
