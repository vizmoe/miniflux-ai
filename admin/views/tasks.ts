import type { ApiRequest } from '../api.js';
import { esc } from '../html.js';
import type { Task } from '../types.js';
import { badge, date, empty, heading, label, num, options } from '../ui.js';

export interface TaskFilter {
  state: string;
  type: string;
}

function taskError(task: Task): string {
  if (!task.last_error) return '<span class="small">No errors</span>';
  const stage = task.last_error.integrity_stage
    ? ' / ' + esc(task.last_error.integrity_stage)
    : '';
  return `<div class="task-error mono">${esc(task.last_error.code)}${stage}</div>`;
}

export async function renderTasksView(
  api: ApiRequest,
  filter: TaskFilter,
  cursor: number | null,
): Promise<string> {
  const query = new URLSearchParams({ limit: '30' });
  for (const [key, value] of Object.entries(filter))
    if (value) query.set(key, value);
  if (cursor) query.set('before_id', String(cursor));
  const { tasks } = await api<{ tasks: Task[] }>(`/admin/tasks?${query}`);
  const taskRows = tasks
    .map((t) => {
      const entryLabel = t.entry_id ? ` · Entry ${t.entry_id}` : '';
      return `<tr><td><strong>${esc(label(t.type))}</strong><div class="small mono">#${t.id}${entryLabel}</div></td><td>${badge(t.state)}</td><td class="mono">${t.attempts}</td><td><div>${esc(date(t.updated_at))}</div>${taskError(t)}</td><td><button data-requeue="${t.id}" ${t.requeueable ? '' : 'disabled'} title="${esc(t.requeue_reason?.code ?? 'Retry task')}" >Retry</button></td></tr>`;
    })
    .join('');
  const tasksTable = tasks.length
    ? `<div class="table-wrap"><table><thead><tr><th>Task</th><th>Status</th><th>Attempts</th><th>Updated / Error</th><th>Action</th></tr></thead><tbody>${taskRows}</tbody></table></div>`
    : empty('No matching tasks.');
  return `${heading('Tasks')}<section class="panel"><form id="task-filter" class="filters"><label>Status<select name="state"><option value="">All statuses</option>${options(['pending', 'leased', 'done', 'dead'], filter.state)}</select></label><label>Type<select name="type"><option value="">All types</option>${options(['generate_artifacts', 'render', 'digest', 'ingest_backfill'], filter.type)}</select></label><button type="submit">Filter</button></form>${tasksTable}<div class="pagination"><span>Tasks: ${num(tasks.length)}</span><div>${cursor ? '<button data-action="tasks-first">First page</button>' : ''}<button data-tasks-next="${tasks.at(-1)?.id ?? ''}" ${tasks.length === 30 ? '' : 'disabled'}>Next →</button></div></div></section><p class="help">Check entry details for source mismatches before retrying.</p>`;
}
