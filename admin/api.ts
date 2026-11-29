const errors: Record<string, string> = {
  unauthorized: 'Session expired. Sign in again.',
  origin_rejected: 'This address is not allowed.',
  login_rate_limited: 'Too many attempts. Try again in 15 minutes.',
  invalid_request: 'Check the fields and allowed ranges.',
  api_key_required: 'Enter an API key for the new endpoint.',
  https_required: 'Use an HTTPS endpoint.',
  configuration_conflict: 'Configuration changed. Refresh before saving.',
  invalid_configuration: 'Check the configuration fields.',
  configuration_write_unavailable:
    'Unable to save. Check configuration directory permissions.',
  configuration_unavailable: 'Unable to read the configuration file.',
  configuration_alias_conflict:
    'Shared YAML values would change other settings. Separate them before saving.',
  scope_not_found: 'This scope is unavailable. Refresh the configuration.',
  feature_disabled: 'Enable this feature in the configuration first.',
  generation_in_progress: 'This entry is still processing. Try again later.',
  model_not_configured: 'Configure a model first.',
  source_projection_invalid:
    'Source structure changed. Check the entry in Miniflux.',
  entry_not_found: 'Entry not found.',
  service_unavailable: 'Service unavailable. Try again later.',
};

const loginErrors: Record<string, string> = {
  unauthorized: 'Invalid admin token.',
  origin_rejected: 'This address is not allowed.',
  login_rate_limited: 'Too many attempts. Try again in 15 minutes.',
  invalid_request: 'Enter your admin token.',
  service_unavailable: 'Service unavailable. Try again later.',
};

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(errors[code] ?? `Request failed: ${code}`);
  }
}

export function loginError(error: unknown): string {
  return (
    (error instanceof HttpError ? loginErrors[error.code] : undefined) ??
    'Unable to sign in. Try again.'
  );
}

export type ApiRequest = <T>(
  path: string,
  method?: string,
  body?: unknown,
) => Promise<T>;

export function createApiClient(onUnauthorized: () => void): ApiRequest {
  return async function api<T>(
    path: string,
    method = 'GET',
    body?: unknown,
  ): Promise<T> {
    const response = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(60000),
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
    if (!response.ok) {
      const problem = (await response
        .json()
        .catch(() => ({ code: 'service_unavailable' }))) as { code: string };
      if (response.status === 401 && path.startsWith('/admin/'))
        onUnauthorized();
      throw new HttpError(response.status, problem.code);
    }
    return response.status === 204
      ? (undefined as T)
      : ((await response.json()) as T);
  };
}
