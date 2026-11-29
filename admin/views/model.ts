import { esc } from '../html.js';
import type { Model } from '../types.js';
import { date, formText, heading, icon } from '../ui.js';

let providerFieldId = 0;

export function providerCard(p?: Model['providers'][number]): string {
  const id = ++providerFieldId;
  const field = (name: string) => `provider_${id}_${name}`;
  const status = p?.health.state ?? 'healthy';
  const healthLabels = {
    healthy: 'Standby',
    cooling: 'Cooling down',
    recovering: 'Awaiting retry',
    probing: 'Probing',
    disabled: 'Disabled',
  };
  const recovery = p?.health.retry_at
    ? `<p class="help">Retry after: ${esc(date(new Date(p.health.retry_at).toISOString()))}</p>`
    : '';
  const lastFailure = p?.health.last_failure
    ? `<p class="help">Last error: <span class="mono">${esc(p.health.last_failure)}</span></p>`
    : '';
  return `<fieldset class="provider-card" data-provider="${id}"><legend>${esc(p?.id ?? 'New provider')}</legend><div class="provider-heading"><span class="badge ${status === 'cooling' ? 'waiting' : 'muted'}">${healthLabels[status]}</span><button type="button" data-action="remove-provider" aria-label="Remove ${esc(p?.id ?? 'New provider')}">Remove</button></div><div class="provider-pair"><label>Provider ID<input name="${field('id')}" required pattern="[a-z0-9][a-z0-9_-]{0,63}" maxlength="64" value="${esc(p?.id ?? '')}" placeholder="primary" /></label><label>Priority<input name="${field('priority')}" type="number" required min="0" max="9007199254740991" step="1" value="${p?.priority ?? 100}" /></label></div><label>API Base URL<input name="${field('base_url')}" type="url" required maxlength="2048" value="${esc(p?.base_url ?? '')}" placeholder="https://api.example.com/v1" /></label><label>Model<input name="${field('model')}" required maxlength="256" value="${esc(p?.model ?? '')}" placeholder="Model ID" /></label><label>API Key <span class="optional">${p?.api_key_configured ? 'Saved' : 'Required'}</span><input name="${field('api_key')}" type="password" autocomplete="new-password" maxlength="4096" placeholder="${p?.api_key_configured ? 'Leave blank to keep current key' : 'Enter API key'}" /></label><p class="help">New provider IDs or URLs require a key.</p><div class="provider-pair"><label>Timeout (s)<input name="${field('timeout')}" type="number" min="0.001" max="600" step="0.001" required value="${(p?.request_timeout_ms ?? 180000) / 1000}" /></label><label class="provider-enabled"><input name="${field('enabled')}" type="checkbox" ${p?.enabled !== false ? 'checked' : ''} />Enabled</label></div>${recovery}${lastFailure}</fieldset>`;
}

export function renderModelView(m: Model): string {
  providerFieldId = 0;
  return `${heading('Models')}<div class="settings-grid"><section class="panel settings-panel"><div class="panel-heading"><div><h2>Providers</h2><p>Higher priority first; list order breaks ties.</p></div><span class="badge ${m.configured ? 'success' : 'waiting'}">${m.configured ? 'Configured' : 'Not configured'}</span></div><form id="model-form"><div id="provider-list">${m.providers.length ? m.providers.map((p) => providerCard(p)).join('') : providerCard()}</div><button type="button" data-action="add-provider">＋ Add provider</button><div class="failover-settings"><h3>Failover</h3><div class="provider-pair"><label>Failure threshold<input name="failure_threshold" type="number" required min="1" max="100" step="1" value="${m.failover.failure_threshold}" /></label><label>Cooldown<input name="cooldown" required pattern="[1-9][0-9]*[smhd]" value="${esc(m.failover.cooldown)}" placeholder="5m" /></label></div><p class="help">Consecutive failures before cooldown. Use s, m, h or d; upstream retry delays may extend it.</p></div>${m.restart_required ? '<p class="form-error">Restart to apply other configuration changes.</p>' : ''}<div class="form-actions"><span class="small">Applies to new calls</span><button class="primary" type="submit">Save ${icon('arrow')}</button></div></form></section><aside class="settings-aside"><h2>Compatibility</h2><p>Chat Completions with JSON output. Supports JSON and SSE responses.</p><div class="aside-note"><strong>Provider health</strong><p>Based on model calls. Saving does not test connectivity; refresh to update status.</p></div></aside></div>`;
}

export function readModelForm(
  form: HTMLFormElement,
  values: FormData,
  revision: string,
) {
  return {
    revision,
    failover: {
      cooldown: formText(values, 'cooldown'),
      failure_threshold: Number(values.get('failure_threshold')),
    },
    providers: [...form.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (card) => {
        const get = (name: string) =>
          formText(values, `provider_${card.dataset.provider}_${name}`);
        return {
          id: get('id'),
          priority: Number(get('priority')),
          enabled: get('enabled') === 'on',
          base_url: get('base_url'),
          model: get('model'),
          api_key: get('api_key'),
          request_timeout_ms: Math.round(Number(get('timeout')) * 1000),
        };
      },
    ),
  };
}
