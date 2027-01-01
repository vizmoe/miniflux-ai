import { z } from 'zod';
import {
  aiConfigSchema,
  ConfigurationError,
  providerSchema,
  redactConfig,
} from '../config/index.js';
import type { Config } from '../config/index.js';
import { canonicalJson } from '../shared/primitives.js';
import type { YamlConfiguration } from '../config/store.js';
import type { AiClient } from '../ai/client.js';
import {
  discoverModels,
  testProvider,
  type DiscoverModelsResult,
  type TestProviderResult,
} from '../ai/probe.js';
import { ApiError } from '../shared/errors.js';
import type { Fetch } from '../shared/http.js';

export type { DiscoverModelsResult, TestProviderResult };

const updateSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    providers: z
      .array(
        providerSchema
          .omit({ api_key: true })
          .extend({ api_key: z.string().max(4096).optional() }),
      )
      .max(32),
    failover: aiConfigSchema.shape.failover,
  })
  .strict();

const probeBaseSchema = z
  .object({
    id: z.union([z.literal(''), providerSchema.shape.id]).optional(),
    base_url: providerSchema.shape.base_url,
    api_key: z.string().max(4096).optional(),
    request_timeout_ms: z.int().min(1).max(600000).optional(),
  })
  .strict();

const discoverSchema = probeBaseSchema;

const testSchema = probeBaseSchema
  .extend({
    model: providerSchema.shape.model,
  })
  .strict();

export function maskApiKey(value: string | undefined): string | null {
  const key = value?.trim() ?? '';
  if (!key) return null;
  if (key.length <= 2) return '••••';
  if (key.length <= 5) return `${key.slice(0, 1)}••••${key.slice(-1)}`;
  if (key.length <= 9) return `${key.slice(0, 2)}••••${key.slice(-2)}`;
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

const restartSettings = (c: Config) =>
  canonicalJson({
    ...c,
    ai: { max_concurrent_requests: c.ai.max_concurrent_requests },
  });

/** The management API edits the same file consulted before each AI call. */
export class ModelSettings {
  constructor(
    private readonly configuration: YamlConfiguration,
    private readonly startup: Config,
    private readonly health: () => ReturnType<AiClient['health']>,
    private readonly changed: () => void = () => {},
    private readonly fetcher: Fetch = fetch,
  ) {}
  get configured(): boolean {
    try {
      return this.configuration
        .read()
        .config.ai.providers.some((p) => p.enabled);
    } catch {
      return false;
    }
  }
  requireConfigured(): void {
    if (!this.configured) throw new ApiError(503, 'model_not_configured');
  }
  private restartRequired(config: Config): boolean {
    return restartSettings(config) !== restartSettings(this.startup);
  }
  configView() {
    const { config, revision } = this.configuration.read();
    return {
      source: 'yaml' as const,
      revision,
      restart_required: this.restartRequired(config),
      config: redactConfig(config),
    };
  }
  view() {
    const { config, revision } = this.configuration.read();
    const health = this.health();
    return {
      revision,
      source: 'yaml' as const,
      restart_required: this.restartRequired(config),
      auth_required: Boolean(this.startup.server.admin_token),
      allow_insecure_http: config.runtime.allow_insecure_http,
      configured: config.ai.providers.some((p) => p.enabled),
      max_concurrent_requests: config.ai.max_concurrent_requests,
      failover: config.ai.failover,
      providers: config.ai.providers.map(({ api_key, ...p }) => ({
        ...p,
        api_key_configured: Boolean(api_key),
        api_key_preview: maskApiKey(api_key),
        health: health.find((h) => h.id === p.id) ?? {
          id: p.id,
          state: p.enabled ? ('healthy' as const) : ('disabled' as const),
          consecutive_failures: 0,
          retry_at: null,
          last_failure: null,
        },
      })),
    };
  }
  private resolveProbeTarget(data: z.infer<typeof probeBaseSchema>) {
    const { config } = this.configuration.read();
    if (
      !config.runtime.allow_insecure_http &&
      data.base_url.startsWith('http:')
    )
      throw new ApiError(400, 'https_required');
    const supplied = data.api_key?.trim() ?? '';
    let api_key: string | undefined;
    if (supplied) {
      if (/[\r\n]/.test(supplied) || /\$\{[^}]+\}/.test(supplied))
        throw new ApiError(400, 'invalid_request');
      api_key = supplied;
    } else if (data.id) {
      const existing = config.ai.providers.find((p) => p.id === data.id);
      if (existing) {
        if (existing.base_url !== data.base_url)
          throw new ApiError(400, 'api_key_required');
        api_key = existing.api_key;
      }
    }
    return {
      base_url: data.base_url,
      api_key,
      timeout_ms: data.request_timeout_ms,
    };
  }
  async discover(input: unknown): Promise<DiscoverModelsResult> {
    const data = discoverSchema.parse(input);
    return discoverModels(this.resolveProbeTarget(data), this.fetcher);
  }
  async test(input: unknown): Promise<TestProviderResult> {
    const data = testSchema.parse(input);
    return testProvider(
      { ...this.resolveProbeTarget(data), model: data.model },
      this.fetcher,
    );
  }
  update(input: unknown) {
    const data = updateSchema.parse(input);
    try {
      this.configuration.updateAi(data.revision, (current) => ({
        ...current,
        failover: data.failover,
        providers: data.providers.map((p) => {
          const previous = current.providers.find(
            (old) => old.id === p.id && old.base_url === p.base_url,
          );
          const api_key = p.api_key?.trim() || previous?.api_key;
          if (!api_key) throw new ApiError(400, 'api_key_required');
          return { ...p, api_key };
        }),
      }));
    } catch (error) {
      if (error instanceof ConfigurationError)
        throw new ApiError(400, 'invalid_configuration', {
          paths: error.paths,
        });
      throw error;
    }
    this.changed();
    return this.view();
  }
}
