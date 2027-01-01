import { WorkError } from '../shared/errors.js';
import { retryAfter, upstreamRequestId, type Fetch } from '../shared/http.js';
import type { CallStat } from '../shared/stats.js';
import { classifyAiFailure } from './client.js';
import { readCompletion } from './response.js';

export interface DiscoveredModel {
  id: string;
  owned_by: string | null;
}

export interface ProbeError {
  code: string;
  failure_class: string;
  http_status: number | null;
  upstream_request_id: string | null;
  message: string | null;
}

export interface DiscoverModelsResult {
  ok: boolean;
  endpoint: string;
  latency_ms: number;
  models: DiscoveredModel[];
  error: ProbeError | null;
}

export interface TestProviderResult {
  ok: boolean;
  latency_ms: number;
  model: string;
  transport: 'sse' | 'json' | null;
  json_valid: boolean;
  usage: CallStat['usage'];
  error: ProbeError | null;
}

export interface ProbeTarget {
  base_url: string;
  api_key?: string;
  timeout_ms?: number;
}

const MAX_DISCOVERED_MODELS = 1000;
const NETWORK_CAUSE_MESSAGES: Record<string, string> = {
  ECONNREFUSED: 'Connection refused.',
  ENOTFOUND: 'Host not found.',
  EAI_AGAIN: 'DNS lookup failed.',
  ETIMEDOUT: 'Connection timed out.',
  UND_ERR_CONNECT_TIMEOUT: 'Connection timed out.',
  ECONNRESET: 'Connection reset by peer.',
  UND_ERR_SOCKET: 'Connection closed unexpectedly.',
  EHOSTUNREACH: 'Host unreachable.',
  ENETUNREACH: 'Network unreachable.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS certificate verification failed.',
  SELF_SIGNED_CERT_IN_CHAIN: 'TLS certificate verification failed.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate verification failed.',
  CERT_HAS_EXPIRED: 'TLS certificate has expired.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate hostname mismatch.',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function sanitizeMessage(
  value: string | null | undefined,
  secret?: string,
): string | null {
  if (!value) return null;
  let cleaned = value.replaceAll(/\s+/g, ' ').trim();
  if (secret) cleaned = cleaned.replaceAll(secret, '[REDACTED]');
  if (!cleaned) return null;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

function extractUpstreamMessage(body: unknown, secret?: string): string | null {
  const visit = (value: unknown, depth = 0): string | null => {
    if (depth > 4 || value === null || typeof value !== 'object') return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const obj = value as Record<string, unknown>;
    for (const key of ['message', 'error_message', 'detail', 'error']) {
      if (typeof obj[key] === 'string' && obj[key].trim()) return obj[key];
    }
    for (const child of Object.values(obj)) {
      if (typeof child === 'object' && child !== null) {
        const found = visit(child, depth + 1);
        if (found) return found;
      }
    }
    return null;
  };
  return sanitizeMessage(visit(body), secret);
}

function networkErrorMessage(error: unknown): string | null {
  const inspect = (value: unknown): string | null => {
    if (!isRecord(value)) return null;
    if (typeof value.code === 'string' && value.code in NETWORK_CAUSE_MESSAGES)
      return NETWORK_CAUSE_MESSAGES[value.code]!;
    if (typeof value.message === 'string' && /redirect/i.test(value.message))
      return 'Endpoint returned an unexpected redirect.';
    return null;
  };
  if (!(error instanceof Error)) return null;
  return (
    inspect(error.cause) ??
    inspect(error) ??
    (/redirect/i.test(error.message)
      ? 'Endpoint returned an unexpected redirect.'
      : null)
  );
}

function firstString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export function parseModelList(body: unknown): DiscoveredModel[] | null {
  const items = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.data)
      ? body.data
      : isRecord(body) && Array.isArray(body.models)
        ? body.models
        : null;
  if (!items) return null;

  const byId = new Map<string, DiscoveredModel>();
  for (const item of items) {
    const id =
      typeof item === 'string'
        ? item.trim()
        : isRecord(item)
          ? firstString(item, ['id', 'model', 'name'])
          : null;
    if (!id || id.length > 256) continue;
    const rawOwner = isRecord(item)
      ? firstString(item, ['owned_by', 'provider', 'owner'])
      : null;
    const ownedBy = rawOwner ? rawOwner.slice(0, 64) : null;
    const existing = byId.get(id);
    if (!existing) byId.set(id, { id, owned_by: ownedBy });
    else if (!existing.owned_by && ownedBy) existing.owned_by = ownedBy;
  }
  return [...byId.values()]
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { sensitivity: 'base' }))
    .slice(0, MAX_DISCOVERED_MODELS);
}

const probeHeaders = (
  apiKey: string | undefined,
  extra: Record<string, string>,
): Record<string, string> =>
  apiKey ? { ...extra, Authorization: `Bearer ${apiKey}` } : { ...extra };

function buildHttpError(
  response: Response,
  body: unknown,
  secret?: string,
): ProbeError {
  const failure = classifyAiFailure(
    response.status,
    body,
    retryAfter(response.headers.get('retry-after')),
  );
  return {
    code: failure.detail.code,
    failure_class: failure.detail.failure_class,
    http_status: response.status,
    upstream_request_id: upstreamRequestId(response.headers),
    message: extractUpstreamMessage(body, secret),
  };
}

const transportError = (
  timedOut: boolean,
  timeoutMessage: string,
  error: unknown,
): ProbeError => ({
  code: timedOut ? 'ai_timeout' : 'ai_network',
  failure_class: timedOut ? 'timeout' : 'network',
  http_status: null,
  upstream_request_id: null,
  message: timedOut ? timeoutMessage : networkErrorMessage(error),
});

function extractUsage(outer: Record<string, unknown>): CallStat['usage'] {
  const u = outer.usage;
  if (
    !isRecord(u) ||
    !['prompt_tokens', 'completion_tokens', 'total_tokens'].every(
      (k) => Number.isSafeInteger(u[k]) && Number(u[k]) >= 0,
    )
  )
    return null;
  return {
    prompt_tokens: Number(u.prompt_tokens),
    completion_tokens: Number(u.completion_tokens),
    total_tokens: Number(u.total_tokens),
  };
}

async function readJsonResponse(response: Response): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    return null;
  }
}

export async function discoverModels(
  target: ProbeTarget,
  fetcher: Fetch = fetch,
): Promise<DiscoverModelsResult> {
  const primaryEndpoint = `${target.base_url}/models`;
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(Math.round(target.timeout_ms ?? 15_000), 30_000)),
  );
  const started = Date.now();
  const ok = (endpoint: string, models: DiscoveredModel[]) => ({
    ok: true,
    endpoint,
    latency_ms: Date.now() - started,
    models,
    error: null,
  });
  const fail = (error: ProbeError): DiscoverModelsResult => ({
    ok: false,
    endpoint: primaryEndpoint,
    latency_ms: Date.now() - started,
    models: [],
    error,
  });
  const get = (endpoint: string) =>
    fetcher(endpoint, {
      method: 'GET',
      headers: probeHeaders(target.api_key, { Accept: 'application/json' }),
      signal: timeout,
      redirect: 'error',
    });
  try {
    const response = await get(primaryEndpoint);
    const parsed = await readJsonResponse(response);
    if (response.status === 200) {
      const models = parseModelList(parsed);
      return models !== null
        ? ok(primaryEndpoint, models)
        : fail({
            code: 'ai_invalid_response',
            failure_class: 'invalid_response',
            http_status: 200,
            upstream_request_id: upstreamRequestId(response.headers),
            message: 'Endpoint did not return a recognized model list.',
          });
    }
    if (response.status === 404 && target.base_url.endsWith('/v1')) {
      const ollamaEndpoint = `${target.base_url.slice(0, -3)}/api/tags`;
      try {
        const fallback = await get(ollamaEndpoint);
        const fallbackModels =
          fallback.status === 200
            ? parseModelList(await readJsonResponse(fallback))
            : null;
        if (fallbackModels !== null) return ok(ollamaEndpoint, fallbackModels);
      } catch {
        // Keep primary /models 404 error when Ollama fallback is absent.
      }
    }
    return fail(buildHttpError(response, parsed, target.api_key));
  } catch (error) {
    return fail(
      transportError(
        timeout.aborted,
        'Timed out waiting for model list.',
        error,
      ),
    );
  }
}

export async function testProvider(
  target: ProbeTarget & { model: string },
  fetcher: Fetch = fetch,
): Promise<TestProviderResult> {
  const timeout = AbortSignal.timeout(
    Math.max(1, Math.min(Math.round(target.timeout_ms ?? 30_000), 45_000)),
  );
  const started = Date.now();
  const fail = (
    error: ProbeError,
    transport: 'sse' | 'json' | null = null,
    usage: CallStat['usage'] = null,
  ): TestProviderResult => ({
    ok: false,
    latency_ms: Date.now() - started,
    model: target.model,
    transport,
    json_valid: false,
    usage,
    error,
  });
  const body = JSON.stringify({
    model: target.model,
    messages: [
      {
        role: 'system',
        content:
          'Connectivity check. Return only a minimal JSON object: {"ok":true}',
      },
      {
        role: 'user',
        content: JSON.stringify({ operation: 'connectivity_check' }),
      },
    ],
    stream: true,
    response_format: { type: 'json_object' },
  });
  let response: Response | undefined;
  try {
    response = await fetcher(`${target.base_url}/chat/completions`, {
      method: 'POST',
      headers: probeHeaders(target.api_key, {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
      }),
      body,
      signal: timeout,
      redirect: 'error',
    });
    const contentType = response.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase();
    const transport: 'sse' | 'json' =
      contentType === 'text/event-stream' ? 'sse' : 'json';
    const outer = await readCompletion(response, timeout);
    if (response.status !== 200)
      return fail(buildHttpError(response, outer, target.api_key));

    const parsed = isRecord(outer) ? outer : {};
    const usage = extractUsage(parsed);
    const choice =
      Array.isArray(parsed.choices) && isRecord(parsed.choices[0])
        ? parsed.choices[0]
        : null;
    const message = choice && isRecord(choice.message) ? choice.message : null;
    const requestId = upstreamRequestId(response.headers);
    if (choice?.finish_reason === 'length') {
      return fail(
        {
          code: 'ai_output_truncated',
          failure_class: 'output_truncated',
          http_status: 200,
          upstream_request_id: requestId,
          message: 'Response was truncated before completing JSON output.',
        },
        transport,
        usage,
      );
    }
    let jsonValid = false;
    if (typeof message?.content === 'string') {
      try {
        jsonValid = isRecord(JSON.parse(message.content));
      } catch {
        jsonValid = false;
      }
    }
    if (!jsonValid) {
      return fail(
        {
          code: 'ai_invalid_response',
          failure_class: 'invalid_response',
          http_status: 200,
          upstream_request_id: requestId,
          message:
            'Endpoint responded, but output was not a valid JSON object.',
        },
        transport,
        usage,
      );
    }
    return {
      ok: true,
      latency_ms: Date.now() - started,
      model: target.model,
      transport,
      json_valid: true,
      usage,
      error: null,
    };
  } catch (error) {
    if (error instanceof WorkError) {
      return fail({
        code: error.detail.code,
        failure_class: error.detail.failure_class,
        http_status: response?.status ?? null,
        upstream_request_id: response
          ? upstreamRequestId(response.headers)
          : null,
        message: 'Stream or completion response could not be parsed.',
      });
    }
    return fail(
      transportError(
        timeout.aborted,
        'Timed out waiting for model response.',
        error,
      ),
    );
  }
}
