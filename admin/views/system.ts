import { esc } from '../html.js';
import type { Status } from '../types.js';
import { heading } from '../ui.js';

export function renderSystemView(s: Status, config: unknown): string {
  const bindingTone =
    s.miniflux_account_binding.state === 'verified' ? 'success' : 'waiting';
  return `${heading('System')}<div class="stat-grid"><div class="stat-card"><div class="stat-top"><span>Database</span><span class="status-dot ${s.core.database ? 'success' : 'danger'}" aria-hidden="true"></span></div><div class="stat-word">${s.core.database ? 'OK' : 'Error'}</div><span class="small">SQLite</span></div><div class="stat-card"><div class="stat-top"><span>Miniflux</span><span class="status-dot ${s.core.ready ? 'success' : 'waiting'}" aria-hidden="true"></span></div><div class="stat-word">${s.core.ready ? 'Connected' : 'Unavailable'}</div><span class="small">${esc(s.core.version ?? s.core.reason ?? 'Awaiting check')}</span></div><div class="stat-card wide"><div class="stat-top"><span>Account binding</span><span class="status-dot ${bindingTone}" aria-hidden="true"></span></div><div class="stat-word">${esc(s.miniflux_account_binding.state)}</div><span class="small mono">${esc(s.miniflux_account_binding.configured_base_url)}</span></div></div><section class="panel diagnostic"><div class="diagnostic-head"><h2>Diagnostics</h2></div><pre>${esc(JSON.stringify(s, null, 2))}</pre></section><section class="panel diagnostic"><div class="diagnostic-head"><h2>Configuration</h2><span class="tag">Read-only · Redacted</span></div><pre>${esc(JSON.stringify(config, null, 2))}</pre></section>`;
}
