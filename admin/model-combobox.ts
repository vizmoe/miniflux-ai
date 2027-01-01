import type { ApiRequest } from './api.js';
import { esc } from './html.js';
import { formatDiscoveryHint } from './model-probe-view.js';
import type { ModelDiscoveryResult } from './types.js';
import { num } from './ui.js';

type DiscoveredModel = ModelDiscoveryResult['models'][number];

export interface ComboboxCardRef {
  id: HTMLInputElement;
  baseUrl: HTMLInputElement;
  apiKey: HTMLInputElement;
  model: HTMLInputElement;
  combobox: HTMLElement;
  popover: HTMLElement;
  meta: HTMLElement;
  list: HTMLElement;
  timeoutMs: number;
}

export interface ComboboxState {
  models: DiscoveredModel[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  latencyMs: number | null;
  open: boolean;
  filtering: boolean;
  activeIndex: number;
  requestSeq: number;
  lastKey: string | null;
  debounceTimer: number | null;
}

const states = new WeakMap<HTMLElement, ComboboxState>();

export function comboboxState(card: HTMLElement): ComboboxState {
  let state = states.get(card);
  if (!state) {
    state = {
      models: [],
      loading: false,
      loaded: false,
      error: null,
      latencyMs: null,
      open: false,
      filtering: false,
      activeIndex: -1,
      requestSeq: 0,
      lastKey: null,
      debounceTimer: null,
    };
    states.set(card, state);
  }
  return state;
}

export function validHttpUrl(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return ['http:', 'https:'].includes(parsed.protocol) ? value : null;
  } catch {
    return null;
  }
}

export function renderCombobox(card: HTMLElement, ref: ComboboxCardRef): void {
  const state = comboboxState(card);
  ref.combobox.classList.toggle('is-open', state.open);
  ref.combobox.classList.toggle('is-loading', state.loading);
  ref.model.setAttribute('aria-expanded', state.open ? 'true' : 'false');
  ref.popover.hidden = !state.open;
  if (!state.open) return;

  if (state.loading) {
    ref.meta.textContent = 'Discovering…';
  } else if (state.error) {
    ref.meta.textContent = state.error;
  } else if (state.loaded) {
    const count = state.models.length;
    ref.meta.textContent = `${num(count)} ${count === 1 ? 'model' : 'models'}${state.latencyMs !== null ? ` · ${num(state.latencyMs)} ms` : ''}`;
  } else {
    ref.meta.textContent = 'Enter endpoint URL to auto-discover';
  }

  const typed = ref.model.value.trim();
  const query = state.filtering ? typed.toLowerCase() : '';
  const matched = query
    ? state.models.filter(
        (m) =>
          m.id.toLowerCase().includes(query) ||
          (m.owned_by ?? '').toLowerCase().includes(query),
      )
    : state.models;
  const exactMatch =
    typed.length > 0 && state.models.some((m) => m.id === typed);

  const items: Array<{
    id: string;
    label: string;
    owner: string | null;
    selected: boolean;
  }> = [];
  if (state.filtering && typed && !exactMatch) {
    items.push({
      id: typed,
      label: `Use "${typed}"`,
      owner: 'custom',
      selected: false,
    });
  }
  for (const m of matched) {
    items.push({
      id: m.id,
      label: m.id,
      owner: m.owned_by,
      selected: m.id === typed,
    });
  }

  if (state.activeIndex >= items.length) state.activeIndex = items.length - 1;
  if (!items.length) {
    const message = state.loading
      ? 'Loading…'
      : 'No models found — type any custom ID.';
    ref.list.innerHTML = `<div class="combobox-empty">${esc(message)}</div>`;
    return;
  }
  ref.list.innerHTML = items
    .map((item, index) => {
      const active = index === state.activeIndex ? ' is-active' : '';
      const owner = item.owner
        ? `<span class="combobox-option-owner">${esc(item.owner)}</span>`
        : '';
      return `<button type="button" role="option" class="combobox-option${active}" data-select-model="${esc(item.id)}" aria-selected="${item.selected ? 'true' : 'false'}"><span class="combobox-option-id mono">${esc(item.label)}</span>${owner}</button>`;
    })
    .join('');
}

export function closeCombobox(card: HTMLElement, ref: ComboboxCardRef): void {
  const state = comboboxState(card);
  if (!state.open) return;
  state.open = false;
  state.filtering = false;
  state.activeIndex = -1;
  renderCombobox(card, ref);
}

export function runAutoDiscovery(
  card: HTMLElement,
  ref: ComboboxCardRef,
  api: ApiRequest,
  allowInsecureHttp: boolean,
  force = false,
): void {
  const state = comboboxState(card);
  if (state.debounceTimer !== null) {
    window.clearTimeout(state.debounceTimer);
    state.debounceTimer = null;
  }
  const baseUrl = validHttpUrl(ref.baseUrl.value);
  if (!baseUrl) {
    state.models = [];
    state.loading = false;
    state.loaded = false;
    state.error = null;
    state.lastKey = null;
    renderCombobox(card, ref);
    return;
  }
  if (!allowInsecureHttp && baseUrl.toLowerCase().startsWith('http://')) {
    state.models = [];
    state.loading = false;
    state.loaded = true;
    state.error = 'HTTPS required';
    state.lastKey = null;
    renderCombobox(card, ref);
    return;
  }
  const id = ref.id.value.trim();
  const apiKey = ref.apiKey.value;
  const key = `${id}\0${baseUrl}\0${apiKey}`;
  if (!force && state.lastKey === key && (state.loaded || state.loading))
    return;

  state.lastKey = key;
  state.loading = true;
  state.error = null;
  const seq = ++state.requestSeq;
  renderCombobox(card, ref);

  void api<ModelDiscoveryResult>('/admin/model/discover', 'POST', {
    id,
    base_url: baseUrl,
    api_key: apiKey,
    request_timeout_ms: ref.timeoutMs,
  })
    .then((result) => {
      if (seq !== state.requestSeq || !card.isConnected) return;
      state.loading = false;
      state.loaded = true;
      state.latencyMs = result.latency_ms;
      if (result.ok) {
        state.models = result.models;
        state.error = null;
      } else {
        state.models = [];
        state.error = formatDiscoveryHint(result.error);
      }
      renderCombobox(card, ref);
    })
    .catch((error: unknown) => {
      if (seq !== state.requestSeq || !card.isConnected) return;
      state.loading = false;
      state.loaded = true;
      state.models = [];
      state.error = formatDiscoveryHint(null, error);
      renderCombobox(card, ref);
    });
}

export function scheduleAutoDiscovery(
  card: HTMLElement,
  getRef: () => ComboboxCardRef,
  api: ApiRequest,
  allowInsecureHttp: boolean,
): void {
  const state = comboboxState(card);
  if (state.debounceTimer !== null) window.clearTimeout(state.debounceTimer);
  state.debounceTimer = window.setTimeout(() => {
    state.debounceTimer = null;
    if (card.isConnected)
      runAutoDiscovery(card, getRef(), api, allowInsecureHttp);
  }, 450);
}
