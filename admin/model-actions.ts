import type { ApiRequest } from './api.js';
import {
  closeCombobox,
  comboboxState,
  renderCombobox,
  runAutoDiscovery,
  scheduleAutoDiscovery,
  validHttpUrl,
  type ComboboxCardRef,
} from './model-combobox.js';
import { findPresetById, matchPresetByUrl } from './model-presets.js';
import {
  clearProbeStatus,
  formatHttpClientError,
  formatProbeError,
  renderProbeStatus,
} from './model-probe-view.js';
import type { ModelTestResult } from './types.js';
import { icon, num } from './ui.js';

interface CardInputs extends ComboboxCardRef {
  preset: HTMLSelectElement;
}

const FIXED_TIMEOUT_MS = 180_000;

function cardInputs(card: HTMLElement): CardInputs {
  const key = card.dataset.provider!;
  const field = (name: string) =>
    card.querySelector<HTMLInputElement>(`[name="provider_${key}_${name}"]`)!;
  const parsed = Number(card.dataset.timeoutMs);
  return {
    id: field('id'),
    baseUrl: field('base_url'),
    apiKey: field('api_key'),
    model: field('model'),
    preset: card.querySelector<HTMLSelectElement>('[data-preset]')!,
    combobox: card.querySelector<HTMLElement>('[data-model-combobox]')!,
    popover: card.querySelector<HTMLElement>('[data-combobox-popover]')!,
    meta: card.querySelector<HTMLElement>('[data-combobox-meta]')!,
    list: card.querySelector<HTMLElement>('[data-combobox-list]')!,
    timeoutMs:
      Number.isInteger(parsed) && parsed >= 1 && parsed <= 600_000
        ? parsed
        : FIXED_TIMEOUT_MS,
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

function runTest(
  card: HTMLElement,
  button: HTMLButtonElement,
  api: ApiRequest,
): void {
  const inputs = cardInputs(card);
  const baseUrl = validHttpUrl(inputs.baseUrl.value);
  if (!baseUrl) {
    renderProbeStatus(card, 'danger', 'Enter a valid API Base URL.');
    inputs.baseUrl.focus();
    return;
  }
  const model = inputs.model.value.trim();
  if (!model) {
    renderProbeStatus(card, 'danger', 'Select or enter a model ID.');
    inputs.model.focus();
    return;
  }
  button.disabled = true;
  button.innerHTML = `${icon('plug')}Testing…`;
  renderProbeStatus(card, 'waiting', `Testing ${model}…`);
  void api<ModelTestResult>('/admin/model/test', 'POST', {
    id: inputs.id.value.trim(),
    base_url: baseUrl,
    api_key: inputs.apiKey.value,
    model,
    request_timeout_ms: inputs.timeoutMs,
  })
    .then((result) => {
      if (!card.isConnected) return;
      if (result.ok) {
        const transport = result.transport === 'sse' ? 'SSE' : 'JSON';
        const parts = [`${num(result.latency_ms)} ms`, transport, 'JSON OK'];
        if (result.usage) parts.push(`${num(result.usage.total_tokens)} tok`);
        renderProbeStatus(
          card,
          'success',
          `Connected · ${result.model}`,
          parts.join(' · '),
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
      renderProbeStatus(card, 'danger', formatHttpClientError(error));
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
  for (const card of form.querySelectorAll<HTMLElement>('[data-provider]')) {
    runAutoDiscovery(card, cardInputs(card), api, allowInsecureHttp);
  }

  const onOutsidePointer = (event: Event) => {
    if (!form.isConnected) {
      document.removeEventListener('pointerdown', onOutsidePointer);
      return;
    }
    for (const card of form.querySelectorAll<HTMLElement>('[data-provider]')) {
      const box = card.querySelector<HTMLElement>('[data-model-combobox]');
      if (box && !box.contains(event.target as Node))
        closeCombobox(card, cardInputs(card));
    }
  };
  document.addEventListener('pointerdown', onOutsidePointer);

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
    runAutoDiscovery(card, inputs, api, allowInsecureHttp, true);
  });

  form.addEventListener('input', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    const card = target.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const inputs = cardInputs(card);
    if (target.name.endsWith('_id')) {
      syncCardTitle(card, target.value);
    } else if (target.name.endsWith('_base_url')) {
      inputs.preset.value = matchPresetByUrl(target.value)?.id ?? '';
      updateHttpWarning(card, target.value, allowInsecureHttp);
      clearProbeStatus(card);
      scheduleAutoDiscovery(
        card,
        () => cardInputs(card),
        api,
        allowInsecureHttp,
      );
    } else if (target.name.endsWith('_api_key')) {
      clearProbeStatus(card);
      scheduleAutoDiscovery(
        card,
        () => cardInputs(card),
        api,
        allowInsecureHttp,
      );
    } else if (target.name.endsWith('_model')) {
      const state = comboboxState(card);
      state.open = true;
      state.filtering = true;
      state.activeIndex = -1;
      clearProbeStatus(card);
      renderCombobox(card, inputs);
    }
  });

  form.addEventListener('focusin', (event) => {
    const target = event.target;
    if (
      !(target instanceof HTMLInputElement) ||
      !target.name.endsWith('_model')
    )
      return;
    const card = target.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const inputs = cardInputs(card);
    const state = comboboxState(card);
    state.open = true;
    state.filtering = false;
    state.activeIndex = -1;
    renderCombobox(card, inputs);
    if (!state.loaded && !state.loading)
      runAutoDiscovery(card, inputs, api, allowInsecureHttp);
  });

  form.addEventListener('focusout', (event) => {
    const target = event.target as HTMLElement;
    const card = target.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const inputs = cardInputs(card);
    if (
      target instanceof HTMLInputElement &&
      (target.name.endsWith('_base_url') || target.name.endsWith('_api_key'))
    ) {
      if (comboboxState(card).debounceTimer !== null)
        runAutoDiscovery(card, inputs, api, allowInsecureHttp);
      return;
    }
    if (!inputs.combobox.contains(event.relatedTarget as Node | null)) {
      closeCombobox(card, inputs);
    }
  });

  form.addEventListener('keydown', (event) => {
    const target = event.target;
    if (
      !(target instanceof HTMLInputElement) ||
      !target.name.endsWith('_model')
    )
      return;
    const card = target.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const inputs = cardInputs(card);
    const state = comboboxState(card);
    if (event.key === 'Escape' && state.open) {
      event.preventDefault();
      closeCombobox(card, inputs);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!state.open) {
        state.open = true;
        renderCombobox(card, inputs);
      }
      const options = card.querySelectorAll<HTMLButtonElement>(
        '[data-select-model]',
      );
      if (!options.length) return;
      state.activeIndex =
        event.key === 'ArrowDown'
          ? (state.activeIndex + 1) % options.length
          : (state.activeIndex - 1 + options.length) % options.length;
      renderCombobox(card, inputs);
      card
        .querySelector<HTMLElement>('.combobox-option.is-active')
        ?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (event.key === 'Enter' && state.open && state.activeIndex >= 0) {
      const active = card.querySelector<HTMLButtonElement>(
        '.combobox-option.is-active',
      );
      if (active) {
        event.preventDefault();
        target.value = active.dataset.selectModel ?? '';
        clearProbeStatus(card);
        closeCombobox(card, inputs);
      }
    }
  });

  form.addEventListener('mousedown', (event) => {
    const el = event.target as Element;
    if (
      el.closest(
        '[data-combobox-popover], [data-combobox-toggle], [data-combobox-refresh]',
      )
    ) {
      event.preventDefault();
    }
  });

  form.addEventListener('click', (event) => {
    const el = event.target as Element;
    const card = el.closest<HTMLElement>('[data-provider]');
    if (!card) return;
    const inputs = cardInputs(card);

    const option = el.closest<HTMLButtonElement>('[data-select-model]');
    if (option) {
      inputs.model.value = option.dataset.selectModel ?? '';
      clearProbeStatus(card);
      closeCombobox(card, inputs);
      return;
    }

    if (el.closest('[data-combobox-toggle]')) {
      const state = comboboxState(card);
      if (state.open) {
        closeCombobox(card, inputs);
      } else {
        state.open = true;
        state.filtering = false;
        state.activeIndex = -1;
        renderCombobox(card, inputs);
        inputs.model.focus();
        if (!state.loaded && !state.loading)
          runAutoDiscovery(card, inputs, api, allowInsecureHttp);
      }
      return;
    }

    if (el.closest('[data-combobox-refresh]')) {
      runAutoDiscovery(card, inputs, api, allowInsecureHttp, true);
      return;
    }

    const testBtn = el.closest<HTMLButtonElement>('[data-model-action="test"]');
    if (testBtn && !testBtn.disabled) runTest(card, testBtn, api);
  });
}
