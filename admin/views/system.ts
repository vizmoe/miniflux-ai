import { esc } from '../html.js';
import type { Status } from '../types.js';
import { heading } from '../ui.js';

export function renderSystemView(s: Status, config: unknown): string {
  return `${heading('System')}<div class="stat-grid"><div class="stat-card"><div class="stat-top">Database</div><div class="stat-word">${s.core.database ? 'OK' : 'Error'}</div><span class="small">SQLite</span></div><div class="stat-card"><div class="stat-top">Miniflux</div><div class="stat-word">${s.core.ready ? 'Connected' : 'Unavailable'}</div><span class="small">${esc(s.core.version ?? s.core.reason ?? 'Awaiting check')}</span></div><div class="stat-card wide"><div class="stat-top">Account binding</div><div class="stat-word">${esc(s.miniflux_account_binding.state)}</div><span class="small">${esc(s.miniflux_account_binding.configured_base_url)}</span></div></div><section class="panel diagnostic"><h2>Diagnostics</h2><pre>${esc(JSON.stringify(s, null, 2))}</pre></section><section class="panel diagnostic"><h2>Configuration <span class="tag">Read-only · Keys hidden</span></h2><p class="subtle">Edit providers in <a href="#model">Models</a>. Other changes require a restart.</p><pre>${esc(JSON.stringify(config, null, 2))}</pre></section>`;
}
