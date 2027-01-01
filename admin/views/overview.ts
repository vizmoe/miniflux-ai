import { esc } from '../html.js';
import type { Dashboard, EntryList, Model, Status, Task } from '../types.js';
import { date, heading, label, num } from '../ui.js';
import { renderEntriesSection, type EntryFilter } from './entries.js';

export interface OverviewData {
  stats: Dashboard;
  model: Model;
  status: Status;
  entries: EntryList;
  failedTasks: Task[];
  filter: EntryFilter;
  cursor: number | null;
}

function healthStrip(status: Status): string {
  const minifluxTone = status.core.ready ? 'success' : 'waiting';
  const minifluxText = status.core.ready
    ? `Miniflux ${status.core.version ?? 'connected'}`
    : `Miniflux ${status.core.reason ?? 'unavailable'}`;
  const dbTone = status.core.database ? 'success' : 'danger';
  const binding =
    status.miniflux_account_binding.state !== 'verified'
      ? `<span class="health-pill"><span class="status-dot waiting" aria-hidden="true"></span><span>Binding ${esc(status.miniflux_account_binding.state)}</span></span>`
      : '';
  return `<div class="health-strip" aria-label="Service health"><span class="health-pill"><span class="status-dot ${minifluxTone}" aria-hidden="true"></span><span>${esc(minifluxText)}</span></span><span class="health-pill"><span class="status-dot ${dbTone}" aria-hidden="true"></span><span>SQLite ${status.core.database ? 'OK' : 'error'}</span></span>${binding}</div>`;
}

function failedTasksPanel(tasks: Task[], total: number): string {
  if (!tasks.length) return '';
  const rows = tasks
    .map((task) => {
      const entryMeta = task.entry_id ? ` · Entry #${task.entry_id}` : '';
      const errorCode = task.last_error
        ? `<span class="task-error mono">${esc(task.last_error.code)}${task.last_error.integrity_stage ? ` / ${esc(task.last_error.integrity_stage)}` : ''}</span>`
        : '';
      return `<li class="failed-task-row"><div class="failed-task-main"><div class="failed-task-title"><strong>${esc(label(task.type))}</strong><span class="small mono">#${task.id}${entryMeta}</span></div><div class="failed-task-meta">${errorCode}<span class="small">${esc(date(task.updated_at))}</span></div></div><button type="button" data-requeue="${task.id}" ${task.requeueable ? '' : 'disabled'}>Retry</button></li>`;
    })
    .join('');
  return `<section class="panel attention-panel" aria-label="Failed tasks"><div class="panel-heading"><div class="panel-heading-title"><h2>Failed tasks</h2><span class="badge danger">${num(total)}</span></div><button type="button" data-action="requeue-all" data-count="${total}">Retry all</button></div><ul class="failed-task-list">${rows}</ul></section>`;
}

export function renderOverview(data: OverviewData): string {
  const { stats, model, status, entries, failedTasks, filter, cursor } = data;
  const translation = stats.features.translation;
  const translated = translation.ready ?? 0;
  const summarized = stats.features.summary.ready ?? 0;
  const waiting = (translation.pending ?? 0) + (translation.processing ?? 0);
  const dead = stats.actionable_failed;
  const setupBanner = !model.configured
    ? '<div class="setup-banner"><strong>Add a provider to start processing entries.</strong><a class="button primary" href="/" data-route="model">Configure</a></div>'
    : '';
  const restartBanner = model.restart_required
    ? '<div class="restart-banner">Restart required to apply configuration changes.</div>'
    : '';
  const metrics = [
    ['Entries', stats.entries, `${num(stats.feeds.length)} feeds`, 'muted'],
    [
      'Translated',
      translated,
      `${num(translation.skipped ?? 0)} skipped`,
      'success',
    ],
    ['Summarized', summarized, `${num(stats.rendered)} written`, 'muted'],
    [
      'Failed',
      dead,
      waiting
        ? `${num(waiting)} in progress`
        : `${num(stats.render_pending)} pending write-back`,
      dead > 0 ? 'danger' : 'muted',
    ],
  ] as const;
  const statStrip = `<section class="stat-strip" aria-label="Summary">${metrics
    .map(
      ([title, value, sub, tone]) =>
        `<div class="stat-cell"><div class="stat-top"><span>${title}</span><span class="status-dot ${tone}" aria-hidden="true"></span></div><div class="stat-number">${num(value)}</div><div class="small">${sub}</div></div>`,
    )
    .join('')}</section>`;
  return `${heading('Overview', healthStrip(status))}${setupBanner}${restartBanner}${statStrip}${failedTasksPanel(failedTasks, dead)}${renderEntriesSection(entries, filter, cursor)}`;
}
