import { HttpError } from './api.js';
import { esc } from './html.js';
import type { ModelDiscoveryResult } from './types.js';
import { num } from './ui.js';

export interface ProbeErrorLike {
  code: string;
  http_status: number | null;
  upstream_request_id: string | null;
  message: string | null;
}

export function clearProbeStatus(card: HTMLElement): void {
  const box = card.querySelector<HTMLElement>('[data-probe-status]');
  if (!box) return;
  box.hidden = true;
  box.className = 'probe-status';
  box.innerHTML = '';
}

export function renderProbeStatus(
  card: HTMLElement,
  tone: 'success' | 'danger' | 'waiting',
  title: string,
  detail?: string,
): void {
  const box = card.querySelector<HTMLElement>('[data-probe-status]');
  if (!box) return;
  box.hidden = false;
  box.className = `probe-status ${tone}`;
  box.innerHTML = `<div class="probe-status-title">${esc(title)}</div>${detail ? `<div class="probe-status-detail">${esc(detail)}</div>` : ''}`;
}

function probeErrorHeadline(
  code: string,
  httpStatus: number | null,
  context: 'discover' | 'test',
): string {
  const statusTag = httpStatus ? ` (HTTP ${httpStatus})` : '';
  switch (code) {
    case 'ai_auth':
      return `Authentication failed${statusTag}`;
    case 'ai_timeout':
      return 'Request timed out';
    case 'ai_network':
      return 'Unable to reach endpoint';
    case 'ai_rate_limited':
      return `Rate limited${statusTag}`;
    case 'ai_unavailable':
      return `Upstream service unavailable${statusTag}`;
    case 'ai_output_truncated':
      return 'Response truncated';
    case 'ai_invalid_response':
      return context === 'discover'
        ? 'Unrecognized model list response'
        : 'Connected, but response was not valid JSON';
    case 'ai_invalid_request':
      return httpStatus === 404 && context === 'discover'
        ? 'Model list endpoint not found (HTTP 404)'
        : `Request rejected${statusTag}`;
    default:
      return `Request failed${statusTag}`;
  }
}

export function formatProbeError(
  error: ProbeErrorLike,
  latencyMs: number,
  context: 'discover' | 'test',
): { title: string; detail: string } {
  const title = probeErrorHeadline(error.code, error.http_status, context);
  const parts: string[] = [];
  if (error.message) parts.push(error.message);
  else if (error.code === 'ai_auth') parts.push('Check your API key.');
  else if (error.http_status === 404 && context === 'discover')
    parts.push(
      'This service may not expose GET /models. Enter the model ID manually.',
    );
  parts.push(`${num(latencyMs)} ms`);
  if (error.upstream_request_id)
    parts.push(`Request ID: ${error.upstream_request_id}`);
  return { title, detail: parts.join(' · ') };
}

export function formatHttpClientError(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === 'https_required')
      return 'Use an HTTPS endpoint, or enable runtime.allow_insecure_http in config.yaml.';
    if (error.code === 'api_key_required')
      return 'Enter an API key for this changed endpoint URL.';
    return error.message;
  }
  return error instanceof Error ? error.message : 'Request failed. Try again.';
}

function endpointPathLabel(endpoint: string): string {
  try {
    return `GET ${new URL(endpoint).pathname}`;
  } catch {
    return 'GET /models';
  }
}

export function renderDiscoveryError(
  panel: HTMLElement,
  title: string,
  detail?: string,
): void {
  panel.hidden = false;
  panel.innerHTML = `<div class="model-discovery-head"><span class="model-discovery-meta">Model discovery</span><button type="button" class="model-discovery-close" data-model-action="close-discovery">Close</button></div><div class="probe-status danger"><div class="probe-status-title">${esc(title)}</div>${detail ? `<div class="probe-status-detail">${esc(detail)}</div>` : ''}</div>`;
}

export function renderDiscoverySuccess(
  panel: HTMLElement,
  result: ModelDiscoveryResult,
  currentModel: string,
): void {
  panel.hidden = false;
  const count = result.models.length;
  const meta = `${num(count)} ${count === 1 ? 'model' : 'models'} · ${num(result.latency_ms)} ms · ${endpointPathLabel(result.endpoint)}`;
  if (!count) {
    panel.innerHTML = `<div class="model-discovery-head"><span class="model-discovery-meta">${esc(meta)}</span><button type="button" class="model-discovery-close" data-model-action="close-discovery">Close</button></div><p class="model-discovery-empty">Endpoint reachable, but returned no models. Enter a model ID manually.</p>`;
    return;
  }
  const searchHtml =
    count > 1
      ? `<input type="search" class="model-discovery-search" data-model-filter aria-label="Filter discovered list" placeholder="Filter ${num(count)} discovered options…" />`
      : '';
  const selected = currentModel.trim();
  const rows = result.models
    .map((item) => {
      const active = item.id === selected;
      const metaTag = item.owned_by
        ? `<span class="model-option-meta">${esc(item.owned_by)}</span>`
        : '';
      return `<button type="button" class="model-option" data-select-model="${esc(item.id)}" data-search-text="${esc(`${item.id} ${item.owned_by ?? ''}`.toLowerCase())}" aria-pressed="${active ? 'true' : 'false'}"><span class="model-option-id mono">${esc(item.id)}</span>${metaTag}</button>`;
    })
    .join('');
  panel.innerHTML = `<div class="model-discovery-head"><span class="model-discovery-meta" data-discovery-meta>${esc(meta)}</span><button type="button" class="model-discovery-close" data-model-action="close-discovery">Close</button></div>${searchHtml}<div class="model-discovery-list" role="group" aria-label="Available options">${rows}</div><p class="model-discovery-empty" data-filter-empty hidden>No options match this filter.</p>`;
}
