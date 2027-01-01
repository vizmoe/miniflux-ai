import type { ApiRequest } from './api.js';
import { findPresetById, matchPresetByUrl } from './model-presets.js';
import {
  clearProbeStatus,
  formatHttpClientError,
  formatProbeError,
  renderDiscoveryError,
  renderDiscoverySuccess,
  renderProbeStatus,
} from './model-probe-view.js';
import type { ModelDiscoveryResult, ModelTestResult } from './types.js';
import { icon, num } from './ui.js';

interface CardInputs {
  id: HTMLInputElement;
  baseUrl: HTMLInputElement;
  apiKey: HTMLInputElement;
  model: HTMLInputElement;
  timeout: HTMLInputElement;
  preset: HTMLSelectElement;
}

function cardInputs(card: HTMLElement): CardInputs {
  const key = card.dataset.provider!;
  const field = (name: string) =>
    card.querySelector<HTMLInputElement>(`[name="provider_${key}_${name}"]`)!;
  return {
    id: field('id'),
    baseUrl: field('base_url'),
    apiKey: field('api_key'),
    model: field('model'),
    timeout: field('timeout'),
    preset: card.querySelector<HTMLSelectElement>('[data-preset]')!,
  };
}

function syncCardTitle(card: HTMLElement, rawId: string): void {
  const title = rawId.trim() || 'New provider';
  const heading = card.querySelector<HTMLElement>('.provider-title');
  if (heading) heading.textContent = title;
  const legend = card.querySelector<HTMLElement>('legend');
  if (legend) legend.textContent = title;
  const remove = card.querySelector<HTMLButtonElement>(
    '[data-action="remove-provider"]',
  );
  if (remove) remove.setAttribute('aria-label', `Remove ${title}`);
}

function updateHttpWarning(
  card: HTMLElement,
  baseUrl: string,
  allowInsecureHttp: boolean,
): void {
  const warning = card.querySelector<HTMLElement>('[data-http-warning]');
  if (!warning) return;
  const isHttp = baseUrl.trim().toLowerCase().startsWith('http://');
  warning.hidden = allowInsecureHttp || !isHttp;
}

function parseTimeoutMs(raw: string): number | undefined {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  return Math.max(1, Math.min(Math.round(seconds * 1000), 600000));
}

function validateUrlInput(input: HTMLInputElement): string | null {
  const value = input.value.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return value;
  } catch {
    return null;
  }
}

function syncModelSelectionHighlight(card: HTMLElement, value: string): void {
  const current = value.trim();
  for (const option of card.querySelectorAll<HTMLButtonElement>(
    '[data-select-model]',
  )) {
    option.setAttribute(
      'aria-pressed',
      option.dataset.selectModel === current ? 'true' : 'false',
    );
  }
}

function uniqueProviderId(
  form: HTMLFormElement,
  preferred: string,
  ignore: HTMLInputElement,
): string {
  const used = new Set(
    [...form.querySelectorAll<HTMLInputElement>('input[name$="_id"]')]
      .filter((input) => input !== ignore)
      .map((input) => input.value.trim())
      .filter(Boolean),
  );
  if (!used.has(preferred)) return preferred;
  for (let i = 2; i <= 32; i++) {
    const candidate = `${preferred}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return preferred;
}

function probePayload(inputs: CardInputs) {
  const timeoutMs = parseTimeoutMs(inputs.timeout.value);
  return {
    id: inputs.id.value.trim(),
    base_url: inputs.baseUrl.value.trim(),
    api_key: inputs.apiKey.value,
    ...(timeoutMs ? { request_timeout_ms: timeoutMs } : {}),
  };
}

function runDiscover(
  card: HTMLElement,
  button: HTMLButtonElement,
  api: ApiRequest,
): void {
  const inputs = cardInputs(card);
  const panel = card.querySelector<HTMLElement>('[data-discovery-panel]')!;
  if (!validateUrlInput(inputs.baseUrl)) {
    renderDiscoveryError(
      panel,
      'Valid API Base URL required',
      'Enter an http:// or https:// base URL before discovering models.',
    );
    inputs.baseUrl.focus();
    return;
  }
  button.disabled = true;
  button.innerHTML = `${icon('search')}Discovering…`;
  void api<ModelDiscoveryResult>(
    '/admin/model/discover',
    'POST',
    probePayload(inputs),
  )
    .then((result) => {
      if (!card.isConnected) return;
      if (result.ok) {
        renderDiscoverySuccess(panel, result, inputs.model.value);
      } else if (result.error) {
        const formatted = formatProbeError(
          result.error,
          result.latency_ms,
          'discover',
        );
        renderDiscoveryError(panel, formatted.title, formatted.detail);
      }
    })
    .catch((error: unknown) => {
      if (!card.isConnected) return;
      renderDiscoveryError(
        panel,
        'Discovery failed',
        formatHttpClientError(error),
      );
    })
    .finally(() => {
      if (!button.isConnected) return;
      button.disabled = false;
      button.innerHTML = `${icon('search')}Discover models`;
    });
}

function runTest(
  card: HTMLElement,
  button: HTMLButtonElement,
  api: ApiRequest,
): void {
  const inputs = cardInputs(card);
  if (!validateUrlInput(inputs.baseUrl)) {
    renderProbeStatus(
      card,
      'danger',
      'Valid API Base URL required',
      'Enter an http:// or https:// base URL before testing connectivity.',
    );
    inputs.baseUrl.focus();
    return;
  }
  const model = inputs.model.value.trim();
  if (!model) {
    renderProbeStatus(
      card,
      'danger',
      'Model ID required',
      'Enter or discover a model ID before testing connectivity.',
    );
    inputs.model.focus();
    return;
  }
  button.disabled = true;
  button.innerHTML = `${icon('plug')}Testing…`;
  renderProbeStatus(
    card,
    'waiting',
    'Testing connectivity…',
    `Sending Chat Completions JSON probe for ${model}.`,
  );
  void api<ModelTestResult>('/admin/model/test', 'POST', {
    ...probePayload(inputs),
    model,
  })
    .then((result) => {
      if (!card.isConnected) return;
      if (result.ok) {
        const transport =
          result.transport === 'sse' ? 'SSE stream' : 'JSON response';
        const details = [
          `${num(result.latency_ms)} ms`,
          transport,
          'JSON mode OK',
        ];
        if (result.usage)
          details.push(`${num(result.usage.total_tokens)} tokens`);
        renderProbeStatus(
          card,
          'success',
          `Connected · ${result.model}`,
          details.join(' · '),
        );
      } else if (result.error) {
        const formatted = formatProbeError(
          result.error,
          result.latency_ms,
          'test',
        );
        renderProbeStatus(card, 'danger', formatted.title, formatted.detail);
      }
    })
    .catch((error: unknown) => {
      if (!card.isConnected) return;
      renderProbeStatus(
        card,
        'danger',
        'Test failed',
        formatHttpClientError(error),
      );
    })
    .finally(() => {
      if (!button.isConnected) return;
      button.disabled = false;
      button.innerHTML = `${icon('plug')}Test connection`;
    });
}

export function bindModelForm(
  form: HTMLFormElement,
  api: ApiRequest,
  allowInsecureHttp: boolean,
): void {
  form.addEventListener('change', (event) => {
    const presetSelect = (event.target as Element).closest<HTMLSelectElement>(
      '[data-preset]',
    );
    if (!presetSelect) return;
    const card = presetSelect.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const preset = findPresetById(presetSelect.value);
    if (!preset) return;
    const inputs = cardInputs(card);
    inputs.baseUrl.value = preset.baseUrl;
    if (!inputs.id.value.trim()) {
      inputs.id.value = uniqueProviderId(
        form,
        preset.defaultProviderId,
        inputs.id,
      );
      syncCardTitle(card, inputs.id.value);
    }
    updateHttpWarning(card, preset.baseUrl, allowInsecureHttp);
    clearProbeStatus(card);
    const panel = card.querySelector<HTMLElement>('[data-discovery-panel]');
    if (panel) {
      panel.hidden = true;
      panel.innerHTML = '';
    }
  });

  form.addEventListener('input', (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    if (target.matches('[data-model-filter]')) {
      const query = (target as HTMLInputElement).value.trim().toLowerCase();
      let visible = 0;
      for (const option of card.querySelectorAll<HTMLButtonElement>(
        '[data-select-model]',
      )) {
        const match =
          !query || (option.dataset.searchText ?? '').includes(query);
        option.hidden = !match;
        if (match) visible++;
      }
      const empty = card.querySelector<HTMLElement>('[data-filter-empty]');
      if (empty) empty.hidden = visible > 0;
      return;
    }
    if (!(target instanceof HTMLInputElement)) return;
    if (target.name.endsWith('_id')) {
      syncCardTitle(card, target.value);
    } else if (target.name.endsWith('_base_url')) {
      const inputs = cardInputs(card);
      inputs.preset.value = matchPresetByUrl(target.value)?.id ?? '';
      updateHttpWarning(card, target.value, allowInsecureHttp);
      clearProbeStatus(card);
    } else if (target.name.endsWith('_api_key')) {
      clearProbeStatus(card);
    } else if (target.name.endsWith('_model')) {
      syncModelSelectionHighlight(card, target.value);
      clearProbeStatus(card);
    }
  });

  form.addEventListener('click', (event) => {
    const selectButton = (event.target as Element).closest<HTMLButtonElement>(
      '[data-select-model]',
    );
    if (selectButton) {
      const card = selectButton.closest<HTMLElement>('[data-provider]');
      if (!card) return;
      const chosen = selectButton.dataset.selectModel ?? '';
      cardInputs(card).model.value = chosen;
      syncModelSelectionHighlight(card, chosen);
      clearProbeStatus(card);
      return;
    }

    const actionButton = (event.target as Element).closest<HTMLButtonElement>(
      '[data-model-action]',
    );
    if (!actionButton || actionButton.disabled) return;
    const card = actionButton.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const action = actionButton.dataset.modelAction;
    if (action === 'close-discovery') {
      const panel = card.querySelector<HTMLElement>('[data-discovery-panel]');
      if (panel) {
        panel.hidden = true;
        panel.innerHTML = '';
      }
    } else if (action === 'discover') {
      runDiscover(card, actionButton, api);
    } else if (action === 'test') {
      runTest(card, actionButton, api);
    }
  });
}
