import { esc } from '../html.js';
import { presetOptionsHtml } from '../model-presets.js';
import type { Model } from '../types.js';
import { date, formText, heading, icon } from '../ui.js';

const FIXED_PROVIDER_TIMEOUT_MS = 180_000;
let providerFieldId = 0;

export function providerCard(
  p?: Model['providers'][number],
  allowInsecureHttp = true,
): string {
  const id = ++providerFieldId;
  const field = (name: string) => `provider_${id}_${name}`;
  const title = p?.id ?? 'New provider';
  const status = p?.health.state ?? 'healthy';
  const healthLabels = {
    healthy: 'Standby',
    cooling: 'Cooling down',
    recovering: 'Awaiting retry',
    probing: 'Probing',
    disabled: 'Disabled',
  };
  const badgeTone =
    status === 'cooling' || status === 'recovering'
      ? 'waiting'
      : status === 'healthy'
        ? 'success'
        : 'muted';
  const showHttpWarning =
    !allowInsecureHttp &&
    Boolean(p?.base_url.trim().toLowerCase().startsWith('http://'));
  const timeoutMs = p?.request_timeout_ms ?? FIXED_PROVIDER_TIMEOUT_MS;
  const notes = [
    p?.health.retry_at
      ? `<span class="small">Retry after ${esc(date(new Date(p.health.retry_at).toISOString()))}</span>`
      : '',
    p?.health.last_failure
      ? `<span class="small">Last error: <span class="mono">${esc(p.health.last_failure)}</span></span>`
      : '',
  ].filter(Boolean);
  const metaNotes = notes.length
    ? `<div class="provider-meta-notes">${notes.join('')}</div>`
    : '';
  const keyBadge = p?.api_key_preview
    ? `<span class="tag mono" data-key-preview>${esc(p.api_key_preview)}</span>`
    : '<span class="optional">Required</span>';

  return `<fieldset class="provider-card" data-provider="${id}" data-timeout-ms="${timeoutMs}"><legend class="sr-only">${esc(title)}</legend><div class="provider-head"><div class="provider-head-left"><span class="provider-title">${esc(title)}</span><span class="badge ${badgeTone}">${healthLabels[status]}</span></div><div class="provider-head-actions"><label class="switch-control"><input name="${field('enabled')}" type="checkbox" ${p?.enabled !== false ? 'checked' : ''} /><span>Enabled</span></label><button type="button" data-model-action="test">${icon('plug')}Test connection</button><button type="button" class="button-ghost button-danger" data-action="remove-provider" aria-label="Remove ${esc(title)}">Remove</button></div></div><div class="provider-body"><div class="provider-row-id"><label>Provider ID<input name="${field('id')}" required pattern="[a-z0-9][a-z0-9_-]{0,63}" maxlength="64" value="${esc(p?.id ?? '')}" placeholder="primary" /></label><label>Priority<input name="${field('priority')}" type="number" required min="0" max="9007199254740991" step="1" value="${p?.priority ?? 100}" /></label></div><div class="provider-field"><div class="field-label-row"><label for="${field('base_url')}">API Base URL</label><select class="preset-select" data-preset aria-label="Service preset">${presetOptionsHtml(p?.base_url)}</select></div><input id="${field('base_url')}" name="${field('base_url')}" type="url" required maxlength="2048" value="${esc(p?.base_url ?? '')}" placeholder="https://api.example.com/v1" /><p class="field-hint" data-http-warning ${showHttpWarning ? '' : 'hidden'}>HTTP requires <span class="mono">allow_insecure_http: true</span></p></div><div class="provider-row-pair"><div class="provider-field"><div class="field-label-row"><label for="${field('api_key')}">API Key</label>${keyBadge}</div><input id="${field('api_key')}" name="${field('api_key')}" type="password" autocomplete="new-password" maxlength="4096" placeholder="${p?.api_key_configured ? 'Leave blank to keep current key' : 'Enter API key'}" /></div><div class="provider-field"><div class="field-label-row"><label for="${field('model')}">Model</label></div><div class="combobox" data-model-combobox><input id="${field('model')}" name="${field('model')}" required maxlength="256" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="${field('listbox')}" value="${esc(p?.model ?? '')}" placeholder="Select or enter model ID" /><button type="button" class="combobox-toggle" data-combobox-toggle aria-label="Toggle options" tabindex="-1">${icon('chevron')}</button><div id="${field('listbox')}" class="combobox-popover" data-combobox-popover hidden><div class="combobox-bar"><span class="combobox-meta" data-combobox-meta></span><button type="button" class="combobox-refresh" data-combobox-refresh aria-label="Refresh list" title="Refresh list">${icon('refresh')}</button></div><div class="combobox-list" role="listbox" aria-label="Available options" data-combobox-list></div></div></div></div></div></div>${metaNotes}<div class="probe-status" data-probe-status role="status" aria-live="polite" hidden></div></fieldset>`;
}

export function renderModelView(m: Model): string {
  providerFieldId = 0;
  const statusBadge = `<span class="badge ${m.configured ? 'success' : 'waiting'}">${m.configured ? 'Configured' : 'Not configured'}</span>`;
  const failureUnit =
    m.failover.failure_threshold === 1 ? 'failure' : 'failures';
  const cooldownRange =
    m.failover.max_cooldown === m.failover.cooldown
      ? esc(m.failover.cooldown)
      : `${esc(m.failover.cooldown)} → ${esc(m.failover.max_cooldown)}`;
  const failoverSummary = `${m.failover.failure_threshold} ${failureUnit} · ${cooldownRange} cooldown`;
  return `${heading('Models', statusBadge)}<form id="model-form"><div id="provider-list">${m.providers.length ? m.providers.map((p) => providerCard(p, m.allow_insecure_http)).join('') : providerCard(undefined, m.allow_insecure_http)}</div><details class="disclosure failover-disclosure"><summary><span>Failover</span><span class="disclosure-meta"><span class="small mono">${failoverSummary}</span>${icon('chevron')}</span></summary><div class="disclosure-body provider-row-triple"><label>Failure threshold<input name="failure_threshold" type="number" required min="1" max="100" step="1" value="${m.failover.failure_threshold}" /></label><label>Initial cooldown<input name="cooldown" required pattern="[1-9][0-9]*[smhd]" value="${esc(m.failover.cooldown)}" placeholder="5m" /></label><label>Max cooldown<input name="max_cooldown" required pattern="[1-9][0-9]*[smhd]" value="${esc(m.failover.max_cooldown)}" placeholder="1h" /></label></div></details>${m.restart_required ? '<div class="restart-banner">Restart required to apply non-model configuration changes.</div>' : ''}<div class="models-footer"><button type="button" data-action="add-provider">${icon('plus')}Add provider</button><button class="primary" type="submit">Save ${icon('arrow')}</button></div></form>`;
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
      max_cooldown: formText(values, 'max_cooldown'),
      failure_threshold: Number(values.get('failure_threshold')),
    },
    providers: [...form.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (card) => {
        const get = (name: string) =>
          formText(values, `provider_${card.dataset.provider}_${name}`);
        const timeout = Number(card.dataset.timeoutMs);
        return {
          id: get('id'),
          priority: Number(get('priority')),
          enabled: get('enabled') === 'on',
          base_url: get('base_url'),
          model: get('model'),
          api_key: get('api_key'),
          request_timeout_ms:
            Number.isInteger(timeout) && timeout >= 1 && timeout <= 600_000
              ? timeout
              : FIXED_PROVIDER_TIMEOUT_MS,
        };
      },
    ),
  };
}
