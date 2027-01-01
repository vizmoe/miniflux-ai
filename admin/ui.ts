import { esc } from './html.js';

export const num = (n: number) => n.toLocaleString('en-US');

export const date = (v: string) =>
  new Date(v).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const icons: Record<string, string> = {
  overview:
    '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  entries: '<path d="M5 3h10l4 4v14H5zM14 3v5h5M8 12h8M8 16h6"/>',
  tasks: '<path d="m3 7 2 2 4-4M12 7h9M3 15l2 2 4-4M12 15h9"/>',
  model: '<path d="m12 3 9 5v8l-9 5-9-5V8zM3 8l9 5 9-5M12 13v8"/>',
  scopes:
    '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
  system: '<circle cx="12" cy="12" r="8"/><path d="M12 8v4l3 2"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
  refresh:
    '<path d="M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 12-2l2 3M4 16l2 3a7 7 0 0 0 12-2"/>',
  logout: '<path d="M10 4H4v16h6m4-13 5 5-5 5M9 12h11"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v4a6 6 0 0 1-12 0V8z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};

export const icon = (name: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] ?? icons.entries}</svg>`;

const labels: Record<string, string> = {
  ready: 'Ready',
  pending: 'Pending',
  processing: 'Processing',
  scheduled: 'Scheduled',
  skipped: 'Skipped',
  failed: 'Failed',
  leased: 'Running',
  done: 'Done',
  dead: 'Failed',
  current: 'Written',
  never_requested: 'Not requested',
  generate_artifacts: 'Generate artifacts',
  render: 'Write to Miniflux',
  digest: 'Generate digest',
  ingest_backfill: 'Backfill entries',
  no_translatable_content: 'No translatable content',
  language_not_required: 'Language skipped',
  content_too_short: 'Content too short',
};

export const label = (s: string | null) => (s ? (labels[s] ?? s) : 'Disabled');

function badgeStyle(s: string | null): string {
  if (['ready', 'current', 'done'].includes(s ?? '')) return 'success';
  if (['failed', 'dead'].includes(s ?? '')) return 'danger';
  if (['processing', 'leased', 'pending', 'scheduled'].includes(s ?? ''))
    return 'waiting';
  return 'muted';
}

export const badge = (s: string | null) =>
  `<span class="badge ${badgeStyle(s)}">${esc(label(s))}</span>`;

export function empty(message: string) {
  return `<div class="empty">${icon('entries')}<strong>${esc(message)}</strong></div>`;
}

export function heading(title: string, extra = '') {
  return `<div class="page-heading"><div class="page-heading-title"><h1>${title}</h1>${extra}</div><div class="page-heading-actions"><button data-action="refresh">${icon('refresh')}Refresh</button></div></div>`;
}

export function loadErrorView(error: unknown) {
  const message =
    error instanceof Error ? error.message : 'Connection failed. Try again.';
  return `${heading('Unable to load')}<div class="error-panel">${esc(message)}</div>`;
}

export const options = (items: string[], selected: string) =>
  items
    .map(
      (s) =>
        `<option value="${s}" ${s === selected ? 'selected' : ''}>${esc(label(s))}</option>`,
    )
    .join('');

export function formText(values: FormData, name: string): string {
  const value = values.get(name);
  return typeof value === 'string' ? value : '';
}
