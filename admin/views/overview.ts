import { esc } from '../html.js';
import type { Dashboard, Model } from '../types.js';
import { date, empty, heading, icon, num } from '../ui.js';

export function renderOverview(s: Dashboard, m: Model): string {
  const t = s.features.translation,
    done = t.ready ?? 0,
    waiting = (t.pending ?? 0) + (t.processing ?? 0);
  const cards = [
    ['Entries', s.entries, 'Miniflux', 'muted'],
    ['Translations', done, `${num(t.skipped ?? 0)} skipped`, 'success'],
    [
      'In progress',
      waiting,
      `${num(s.render_pending)} pending write-back`,
      'waiting',
    ],
    ['Failed tasks', s.tasks.dead ?? 0, 'Tasks', 'danger'],
  ] as const;
  const max = Math.max(1, ...s.activity.map((d) => d.translation));
  const bars = s.activity
    .map((d, i) => {
      const h = (d.translation / max) * 116;
      return `<g><title>${d.date} · Translations: ${num(d.translation)}</title><rect class="bar-track" x="${i * 51 + 28}" y="22" width="20" height="116" rx="5"/><rect class="bar" x="${i * 51 + 28}" y="${138 - h}" width="20" height="${h}" rx="5"/><text x="${i * 51 + 38}" y="160" text-anchor="middle">${d.date.slice(5).replace('-', '/')}</text><text class="bar-value" x="${i * 51 + 38}" y="${130 - h}" text-anchor="middle">${d.translation || ''}</text></g>`;
    })
    .join('');
  const chart = `<svg class="chart" viewBox="0 0 760 176" role="img" aria-label="Daily translations over 14 days (UTC)"><path class="grid" d="M20 22H740M20 80H740M20 138H740"/>${bars}</svg>`;
  const metrics = cards
    .map(
      ([title, value, sub, tone]) =>
        `<a class="stat-card" href="/" data-route="${tone === 'danger' ? 'tasks' : 'entries'}"><div class="stat-top"><span>${title}</span><span class="status-dot ${tone}" aria-hidden="true"></span></div><div class="stat-number">${num(value)}</div><span class="small">${sub}</span></a>`,
    )
    .join('');
  const feedRows = s.feeds
    .map((f) => {
      const failureBadge = f.translation_failed
        ? `<span class="badge danger">${f.translation_failed}</span>`
        : '<span class="subtle">—</span>';
      return `<tr><td><span class="feed-mark" aria-hidden="true">${esc(f.title.slice(0, 1).toUpperCase())}</span>${esc(f.title)}</td><td>${num(f.entries)}</td><td>${num(f.translation_ready)}</td><td>${num(f.translation_skipped)}</td><td>${failureBadge}</td><td><button class="icon-button" data-feed="${f.feed_id}" aria-label="View entries from ${esc(f.title)}">${icon('arrow')}</button></td></tr>`;
    })
    .join('');
  const feeds = s.feeds.length
    ? `<div class="table-wrap"><table><thead><tr><th>Feed</th><th>Entries</th><th>Generated</th><th>Skipped</th><th>Failed</th><th></th></tr></thead><tbody>${feedRows}</tbody></table></div>`
    : empty('No entries yet.');
  return `${heading('Overview')}${!m.configured ? '<div class="setup-banner"><strong>Add a provider to start processing entries.</strong><a class="button primary" href="/" data-route="model">Configure</a></div>' : ''}<div class="stat-grid">${metrics}</div><div class="overview-grid"><section class="panel"><div class="panel-heading"><h2>Translation activity</h2><span class="tag">14d · UTC</span></div>${chart}<div class="chart-foot"><span>Updated ${esc(date(s.as_of))}</span></div></section><section class="panel"><div class="panel-heading"><h2>Output</h2></div><div class="pipeline-list"><div class="pipeline-item"><span>Translations ready</span><strong>${num(done)}</strong></div><div class="pipeline-item"><span>Summaries ready</span><strong>${num(s.features.summary.ready ?? 0)}</strong></div><div class="pipeline-item"><span>Written to Miniflux</span><strong>${num(s.rendered)}</strong></div><div class="pipeline-item"><span>Pending write-back</span><strong>${num(s.render_pending)}</strong></div></div><div class="pipeline-foot"><a class="text-link" href="/" data-route="tasks">View tasks ${icon('arrow')}</a></div></section></div><section class="panel"><div class="panel-heading"><h2>Feeds</h2><a class="text-link" href="/" data-route="entries">All entries ${icon('arrow')}</a></div>${feeds}</section>`;
}
