import { HttpError } from './api.js';
import { esc } from './html.js';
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
      return `Service unavailable${statusTag}`;
    case 'ai_output_truncated':
      return 'Response truncated';
    case 'ai_invalid_response':
      return context === 'discover'
        ? 'Unrecognized model list'
        : 'Response was not valid JSON';
    case 'ai_invalid_request':
      return httpStatus === 404 && context === 'discover'
        ? 'Model list unsupported (404)'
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
  else if (error.code === 'ai_auth') parts.push('Check API key.');
  parts.push(`${num(latencyMs)} ms`);
  if (error.upstream_request_id)
    parts.push(`Request ID: ${error.upstream_request_id}`);
  return { title, detail: parts.join(' · ') };
}

export function formatDiscoveryHint(
  error: ProbeErrorLike | null,
  fallback?: unknown,
): string {
  if (error) {
    const headline = probeErrorHeadline(
      error.code,
      error.http_status,
      'discover',
    );
    return error.message ? `${headline} · ${error.message}` : headline;
  }
  if (fallback instanceof HttpError) {
    if (fallback.code === 'https_required') return 'HTTPS required';
    if (fallback.code === 'api_key_required') return 'Enter API key';
    return fallback.message;
  }
  return 'Discovery unavailable';
}

export function formatHttpClientError(error: unknown): string {
  if (error instanceof HttpError) {
    if (error.code === 'https_required')
      return 'Use an HTTPS endpoint, or enable allow_insecure_http.';
    if (error.code === 'api_key_required')
      return 'Enter an API key for this changed URL.';
    return error.message;
  }
  return error instanceof Error ? error.message : 'Request failed.';
}
