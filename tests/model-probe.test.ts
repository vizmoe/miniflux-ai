import { afterEach, describe, expect, it } from 'vitest';
import { maskApiKey } from '../src/admin/model.js';
import {
  discoverModels,
  parseModelList,
  testProvider,
} from '../src/ai/probe.js';
import {
  auth,
  chat,
  fixtureValues,
  response,
  serviceFixture,
} from './helpers.js';

const fixtures: Awaited<ReturnType<typeof serviceFixture>>[] = [];

async function setup(yaml = '') {
  const f = await serviceFixture(yaml);
  fixtures.push(f);
  return f;
}

afterEach(async () => {
  for (const f of fixtures.splice(0)) await f.close();
});

function sseResponse(
  chunks: string[],
  headers?: HeadersInit,
  status = 200,
): Response {
  const body = chunks.map((chunk) => `data: ${chunk}\n\n`).join('');
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', ...headers },
  });
}

describe('maskApiKey', () => {
  it('masks configured keys while preserving leading and trailing characters safely', () => {
    expect(maskApiKey(undefined)).toBeNull();
    expect(maskApiKey('   ')).toBeNull();
    expect(maskApiKey('a')).toBe('••••');
    expect(maskApiKey('ab')).toBe('••••');
    expect(maskApiKey('key')).toBe('k••••y');
    expect(maskApiKey('12345')).toBe('1••••5');
    expect(maskApiKey('ollama')).toBe('ol••••ma');
    expect(maskApiKey('sk-123456')).toBe('sk••••56');
    expect(maskApiKey('sk-proj-abcdef1234')).toBe('sk-p••••1234');
    expect(maskApiKey('browser-test-only-secret')).toBe('brow••••cret');
  });
});

describe('parseModelList', () => {
  it('parses OpenAI data lists, Ollama models lists, bare arrays, deduplicates, and sorts', () => {
    expect(
      parseModelList({
        object: 'list',
        data: [
          { id: 'gpt-4o', owned_by: 'openai' },
          { id: 'claude-3.5', provider: 'anthropic' },
          { id: 'gpt-4o' },
          { id: '' },
          { id: 'x'.repeat(257) },
        ],
      }),
    ).toEqual([
      { id: 'claude-3.5', owned_by: 'anthropic' },
      { id: 'gpt-4o', owned_by: 'openai' },
    ]);

    expect(
      parseModelList({
        models: [
          { name: 'qwen2.5:14b', model: 'qwen2.5:14b' },
          { name: 'llama3.2:latest' },
        ],
      }),
    ).toEqual([
      { id: 'llama3.2:latest', owned_by: null },
      { id: 'qwen2.5:14b', owned_by: null },
    ]);

    expect(
      parseModelList(['beta-model', { id: 'alpha-model', owner: 'local' }]),
    ).toEqual([
      { id: 'alpha-model', owned_by: 'local' },
      { id: 'beta-model', owned_by: null },
    ]);

    expect(parseModelList({ unexpected: true })).toBeNull();
    expect(parseModelList('not-an-object')).toBeNull();
  });
});

describe('discoverModels', () => {
  it('queries GET /models, falls back to Ollama /api/tags on 404, and classifies errors', async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const ok = await discoverModels(
      { base_url: 'https://api.example.test/v1', api_key: 'sk-live-secret' },
      async (input, init) => {
        seen.push({
          url: String(input),
          auth: new Headers(init?.headers).get('authorization'),
        });
        return response({
          object: 'list',
          data: [
            { id: 'opencode-go/deepseek-v4.1-flash', owned_by: 'magpie' },
            { id: 'gpt-4o-mini', owned_by: 'openai' },
          ],
        });
      },
    );
    expect(ok).toMatchObject({
      ok: true,
      endpoint: 'https://api.example.test/v1/models',
      models: [
        { id: 'gpt-4o-mini', owned_by: 'openai' },
        { id: 'opencode-go/deepseek-v4.1-flash', owned_by: 'magpie' },
      ],
      error: null,
    });
    expect(seen).toEqual([
      {
        url: 'https://api.example.test/v1/models',
        auth: 'Bearer sk-live-secret',
      },
    ]);

    const ollama = await discoverModels(
      { base_url: 'http://localhost:11434/v1' },
      async (input, init) => {
        const url = String(input);
        expect(new Headers(init?.headers).get('authorization')).toBeNull();
        if (url.endsWith('/v1/models')) return response({}, 404);
        if (url.endsWith('/api/tags'))
          return response({
            models: [{ name: 'qwen2.5:14b', model: 'qwen2.5:14b' }],
          });
        return response({}, 404);
      },
    );
    expect(ollama).toMatchObject({
      ok: true,
      endpoint: 'http://localhost:11434/api/tags',
      models: [{ id: 'qwen2.5:14b', owned_by: null }],
    });

    const missingBoth = await discoverModels(
      { base_url: 'https://no-models.test/v1' },
      async () => response({ error: { message: 'Not found' } }, 404),
    );
    expect(missingBoth).toMatchObject({
      ok: false,
      endpoint: 'https://no-models.test/v1/models',
      error: {
        code: 'ai_invalid_request',
        http_status: 404,
        message: 'Not found',
      },
    });

    const badAuth = await discoverModels(
      { base_url: 'https://api.example.test/v1', api_key: 'super-secret-val' },
      async () =>
        response({ error: { message: 'Rejected key super-secret-val' } }, 401, {
          'x-request-id': 'req_123',
        }),
    );
    expect(badAuth).toMatchObject({
      ok: false,
      error: {
        code: 'ai_auth',
        http_status: 401,
        upstream_request_id: 'req_123',
        message: 'Rejected key [REDACTED]',
      },
    });
    expect(JSON.stringify(badAuth)).not.toContain('super-secret-val');

    const badPayload = await discoverModels(
      { base_url: 'https://api.example.test/v1' },
      async () => response({ hello: 'world' }, 200),
    );
    expect(badPayload).toMatchObject({
      ok: false,
      error: { code: 'ai_invalid_response', http_status: 200 },
    });

    const refused = await discoverModels(
      { base_url: 'http://127.0.0.1:11434/v1' },
      async () => {
        const err = new TypeError('fetch failed');
        (err as { cause?: unknown }).cause = { code: 'ECONNREFUSED' };
        throw err;
      },
    );
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'ai_network', message: 'Connection refused.' },
    });
  });
});

describe('testProvider', () => {
  it('verifies JSON and SSE completion responses and detects invalid JSON or truncated output', async () => {
    const jsonOk = await testProvider(
      {
        base_url: 'https://api.example.test/v1',
        model: 'gpt-4o-mini',
        api_key: 'sk-test',
      },
      async (_input, init) => {
        expect(init?.redirect).toBe('error');
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: 'gpt-4o-mini',
          stream: true,
          response_format: { type: 'json_object' },
        });
        return chat({ ok: true });
      },
    );
    expect(jsonOk).toMatchObject({
      ok: true,
      model: 'gpt-4o-mini',
      transport: 'json',
      json_valid: true,
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      error: null,
    });

    const sseOk = await testProvider(
      { base_url: 'https://api.example.test/v1', model: 'deepseek-chat' },
      async () =>
        sseResponse([
          JSON.stringify({
            choices: [{ index: 0, delta: { content: '{"ok":' } }],
          }),
          JSON.stringify({
            choices: [
              { index: 0, delta: { content: 'true}' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
          }),
          '[DONE]',
        ]),
    );
    expect(sseOk).toMatchObject({
      ok: true,
      transport: 'sse',
      json_valid: true,
      usage: { total_tokens: 12 },
    });

    const plainText = await testProvider(
      { base_url: 'https://api.example.test/v1', model: 'bad-json' },
      async () => chat('hello world'),
    );
    expect(plainText).toMatchObject({
      ok: false,
      transport: 'json',
      json_valid: false,
      error: { code: 'ai_invalid_response', http_status: 200 },
    });

    const truncated = await testProvider(
      { base_url: 'https://api.example.test/v1', model: 'tiny-model' },
      async () => chat('{"ok":', 'length'),
    );
    expect(truncated).toMatchObject({
      ok: false,
      error: { code: 'ai_output_truncated', http_status: 200 },
    });

    const brokenSse = await testProvider(
      { base_url: 'https://api.example.test/v1', model: 'broken-sse' },
      async () => sseResponse(['{not-json}']),
    );
    expect(brokenSse).toMatchObject({
      ok: false,
      error: { code: 'ai_invalid_response', http_status: 200 },
    });

    const upstreamErr = await testProvider(
      {
        base_url: 'https://api.example.test/v1',
        model: 'missing',
        api_key: 'secret-token-xyz',
      },
      async () =>
        response(
          { error: { message: 'Model missing for secret-token-xyz' } },
          404,
          { 'x-request-id': 'req_404' },
        ),
    );
    expect(upstreamErr).toMatchObject({
      ok: false,
      error: {
        code: 'ai_invalid_request',
        http_status: 404,
        upstream_request_id: 'req_404',
        message: 'Model missing for [REDACTED]',
      },
    });
    expect(JSON.stringify(upstreamErr)).not.toContain('secret-token-xyz');
  });
});

describe('admin model probe routes', () => {
  it('enforces auth, CSRF, HTTPS policy, and strict saved-key isolation', async () => {
    const f = await setup();
    expect(
      (
        await f.app.inject({
          method: 'POST',
          url: '/admin/model/discover',
          payload: { base_url: fixtureValues.ai_url },
        })
      ).statusCode,
    ).toBe(401);

    const view = (
      await f.app.inject({ url: '/admin/model', headers: auth })
    ).json();
    expect(view.allow_insecure_http).toBe(false);
    expect(view.providers[0].api_key_preview).toBe('test••••tial');
    expect(JSON.stringify(view)).not.toContain(fixtureValues.ai_key);

    // HTTP endpoint rejected when allow_insecure_http is false.
    const httpRejected = await f.app.inject({
      method: 'POST',
      url: '/admin/model/discover',
      headers: auth,
      payload: { base_url: 'http://localhost:11434/v1' },
    });
    expect(httpRejected.statusCode).toBe(400);
    expect(httpRejected.json()).toEqual({ code: 'https_required' });

    // Reuses saved key only when both provider id and normalized base_url match.
    f.upstream.requests.length = 0;
    const savedDiscover = await f.app.inject({
      method: 'POST',
      url: '/admin/model/discover',
      headers: auth,
      payload: { id: 'primary', base_url: `${fixtureValues.ai_url}/` },
    });
    expect(savedDiscover.statusCode).toBe(200);
    expect(savedDiscover.json()).toMatchObject({
      ok: true,
      models: [
        { id: 'deepseek-chat', owned_by: 'deepseek' },
        { id: 'qwen2.5:14b', owned_by: 'ollama' },
        { id: 'test-model', owned_by: 'test-provider' },
      ],
    });
    expect(f.upstream.requests.at(-1)!.headers.get('authorization')).toBe(
      `Bearer ${fixtureValues.ai_key}`,
    );

    // Changed URL with saved provider ID and blank API key MUST NOT reuse saved key.
    f.upstream.requests.length = 0;
    const changedUrl = await f.app.inject({
      method: 'POST',
      url: '/admin/model/discover',
      headers: auth,
      payload: { id: 'primary', base_url: 'https://attacker.test/v1' },
    });
    expect(changedUrl.statusCode).toBe(400);
    expect(changedUrl.json()).toEqual({ code: 'api_key_required' });
    expect(f.upstream.requests).toHaveLength(0);

    // Same protection applies to /admin/model/test.
    const changedTestUrl = await f.app.inject({
      method: 'POST',
      url: '/admin/model/test',
      headers: auth,
      payload: {
        id: 'primary',
        base_url: 'https://attacker.test/v1',
        model: 'test-model',
      },
    });
    expect(changedTestUrl.statusCode).toBe(400);
    expect(changedTestUrl.json()).toEqual({ code: 'api_key_required' });
    expect(f.upstream.requests).toHaveLength(0);

    // Connectivity test succeeds with saved key and does not mutate ProviderPool health on failure.
    const testOk = await f.app.inject({
      method: 'POST',
      url: '/admin/model/test',
      headers: auth,
      payload: {
        id: 'primary',
        base_url: fixtureValues.ai_url,
        model: 'test-model',
      },
    });
    expect(testOk.statusCode).toBe(200);
    expect(testOk.json()).toMatchObject({
      ok: true,
      model: 'test-model',
      transport: 'json',
      json_valid: true,
    });

    f.upstream.intercept = (url) =>
      url.pathname === '/v1/chat/completions'
        ? response({ error: { message: 'Temporary failure' } }, 503)
        : undefined;
    const testFail = await f.app.inject({
      method: 'POST',
      url: '/admin/model/test',
      headers: auth,
      payload: {
        id: 'primary',
        base_url: fixtureValues.ai_url,
        model: 'test-model',
      },
    });
    expect(testFail.statusCode).toBe(200);
    expect(testFail.json()).toMatchObject({
      ok: false,
      error: { code: 'ai_unavailable', http_status: 503 },
    });
    expect(f.service.ai.health()[0]).toMatchObject({
      id: 'primary',
      state: 'healthy',
      consecutive_failures: 0,
    });
  });

  it('allows unauthenticated local HTTP discovery when allow_insecure_http is enabled', async () => {
    const f = await setup('runtime:\n  allow_insecure_http: true\n');
    const view = (
      await f.app.inject({ url: '/admin/model', headers: auth })
    ).json();
    expect(view.allow_insecure_http).toBe(true);

    f.upstream.requests.length = 0;
    const localDiscover = await f.app.inject({
      method: 'POST',
      url: '/admin/model/discover',
      headers: auth,
      payload: { id: 'ollama', base_url: 'http://localhost:11434/v1' },
    });
    expect(localDiscover.statusCode).toBe(200);
    expect(localDiscover.json()).toMatchObject({ ok: true });
    expect(f.upstream.requests.at(-1)!.headers.get('authorization')).toBeNull();
  });
});
