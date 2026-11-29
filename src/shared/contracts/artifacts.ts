import { z } from 'zod';
import { PROVIDER_ID_PATTERN } from '../constants.js';
import {
  nonempty,
  nonnegative,
  positive,
  safeId,
  templateParts,
  timestamp,
} from '../primitives.js';

const version = z.literal(1);

export const featureKind = z.enum(['translation', 'summary']);
export type FeatureKind = z.infer<typeof featureKind>;

export const translationTemplateSchema = nonempty.refine((v) => {
  try {
    templateParts(v, ['translated', 'original'], ['translated', 'original']);
    return true;
  } catch {
    return false;
  }
});

const blockId = z.string().regex(/^[a-f0-9]{12}$/);
const outcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('translated'), text: nonempty }).strict(),
  z.object({ status: z.literal('unchanged') }).strict(),
]);

export const translationArtifactSchema = z
  .object({
    schema_version: z.union([version, z.literal(2)]),
    title: outcome.nullable(),
    blocks: z.array(
      z.discriminatedUnion('status', [
        z
          .object({
            id: blockId,
            status: z.literal('translated'),
            text: nonempty,
          })
          .strict(),
        z.object({ id: blockId, status: z.literal('unchanged') }).strict(),
      ]),
    ),
  })
  .strict()
  .refine((v) => new Set(v.blocks.map((b) => b.id)).size === v.blocks.length);
export type TranslationPayload = z.infer<typeof translationArtifactSchema>;

export const summaryArtifactSchema = z.discriminatedUnion('format', [
  z
    .object({
      schema_version: version,
      format: z.literal('paragraph'),
      text: nonempty,
    })
    .strict(),
  z
    .object({
      schema_version: version,
      format: z.literal('bullets'),
      items: z.array(nonempty).nonempty(),
    })
    .strict(),
]);
export type SummaryPayload = z.infer<typeof summaryArtifactSchema>;

export const translationRenderSchema = z
  .object({
    schema_version: version,
    title_template: translationTemplateSchema,
  })
  .strict();

export const summaryRenderSchema = z
  .object({ schema_version: version, heading: nonempty })
  .strict();

const usage = z
  .object({
    reported_request_count: nonnegative,
    prompt_tokens: nonnegative,
    completion_tokens: nonnegative,
    total_tokens: nonnegative,
  })
  .strict();

const finishReasons = z
  .object({
    stop: nonnegative,
    length: nonnegative,
    content_filter: nonnegative,
    other: nonnegative,
    missing: nonnegative,
  })
  .strict();

export const artifactOperations = [
  'generate_artifacts',
  'repair_translation',
  'repair_summary',
  'merge_summary_partials',
] as const;

export const digestOperations = [
  'generate_digest_item',
  'merge_digest_item_partials',
  'generate_digest_overview',
  'merge_digest_overview_partials',
] as const;

export type AiOperation =
  | (typeof artifactOperations)[number]
  | (typeof digestOperations)[number]
  | 'detect_language';

const sumsValid = (v: {
  request_count: number;
  usage: z.infer<typeof usage>;
  finish_reasons: z.infer<typeof finishReasons>;
}) =>
  v.usage.reported_request_count <= v.request_count &&
  Object.values(v.finish_reasons).reduce((a, b) => a + b, 0) ===
    v.request_count;

const legacyArtifactStatsSchema = z
  .object({
    schema_version: version,
    model: nonempty,
    ai_envelope_protocol_version: version,
    operations: z.array(z.enum(artifactOperations)).nonempty(),
    request_count: positive,
    total_duration_ms: nonnegative,
    usage,
    finish_reasons: finishReasons,
  })
  .strict()
  .refine((v) => v.request_count === v.operations.length && sumsValid(v));

const legacyDigestStatsSchema = z
  .object({
    schema_version: version,
    model: nonempty,
    ai_envelope_protocol_version: version,
    operation_counts: z
      .object({
        generate_digest_item: nonnegative,
        merge_digest_item_partials: nonnegative,
        generate_digest_overview: nonnegative,
        merge_digest_overview_partials: nonnegative,
      })
      .strict(),
    request_count: nonnegative,
    total_duration_ms: nonnegative,
    usage,
    finish_reasons: finishReasons,
    outcomes: z
      .object({ succeeded: nonnegative, failed: nonnegative })
      .strict(),
  })
  .strict()
  .refine(
    (v) =>
      sumsValid(v) &&
      Object.values(v.operation_counts).reduce((a, b) => a + b, 0) ===
        v.request_count &&
      v.outcomes.succeeded + v.outcomes.failed === v.request_count,
  );

export const providerStatsSchema = z
  .object({
    provider_id: z.string().regex(PROVIDER_ID_PATTERN).nullable(),
    model: nonempty,
    request_count: positive,
    total_duration_ms: nonnegative,
    usage,
  })
  .strict()
  .refine((v) => v.usage.reported_request_count <= v.request_count);

const breakdown = {
  schema_version: z.literal(2),
  providers: z.array(providerStatsSchema),
};

const currentArtifactStatsSchema = z
  .object(legacyArtifactStatsSchema.shape)
  .omit({ schema_version: true, model: true })
  .extend(breakdown)
  .strict();

const currentDigestStatsSchema = z
  .object(legacyDigestStatsSchema.shape)
  .omit({ schema_version: true, model: true })
  .extend(breakdown)
  .strict();

const providersValid = (v: {
  providers: z.infer<typeof providerStatsSchema>[];
  request_count: number;
  total_duration_ms: number;
  usage: z.infer<typeof usage>;
}) =>
  new Set(v.providers.map((p) => JSON.stringify([p.provider_id, p.model])))
    .size === v.providers.length &&
  v.providers.reduce((n, p) => n + p.request_count, 0) === v.request_count &&
  v.providers.reduce((n, p) => n + p.total_duration_ms, 0) ===
    v.total_duration_ms &&
  (Object.keys(v.usage) as Array<keyof typeof v.usage>).every(
    (k) => v.providers.reduce((n, p) => n + p.usage[k], 0) === v.usage[k],
  );

export const artifactStatsSchema = z.union([
  legacyArtifactStatsSchema,
  currentArtifactStatsSchema.refine(
    (v) =>
      sumsValid(v) &&
      v.request_count === v.operations.length &&
      providersValid(v),
  ),
]);

export const digestStatsSchema = z.union([
  legacyDigestStatsSchema,
  currentDigestStatsSchema.refine(
    (v) =>
      sumsValid(v) &&
      Object.values(v.operation_counts).reduce((a, b) => a + b, 0) ===
        v.request_count &&
      v.outcomes.succeeded + v.outcomes.failed === v.request_count &&
      providersValid(v),
  ),
]);

export type ArtifactStats = z.infer<typeof artifactStatsSchema>;
export type CurrentDigestStats = z.infer<typeof currentDigestStatsSchema>;
export type ProviderStats = z.infer<typeof providerStatsSchema>;
export type DigestStats = z.infer<typeof digestStatsSchema>;

export function zeroDigestStats(): CurrentDigestStats {
  return {
    schema_version: 2,
    providers: [],
    ai_envelope_protocol_version: 1,
    operation_counts: {
      generate_digest_item: 0,
      merge_digest_item_partials: 0,
      generate_digest_overview: 0,
      merge_digest_overview_partials: 0,
    },
    request_count: 0,
    total_duration_ms: 0,
    usage: {
      reported_request_count: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    },
    finish_reasons: {
      stop: 0,
      length: 0,
      content_filter: 0,
      other: 0,
      missing: 0,
    },
    outcomes: { succeeded: 0, failed: 0 },
  };
}

export interface ArtifactBase {
  id: number;
  entry_id: number;
  marker_token: string;
  output_language: string;
  ai_stats: ArtifactStats;
  created_at: number;
}
export type TranslationArtifact = ArtifactBase & {
  kind: 'translation';
  payload: TranslationPayload;
  render_spec: z.infer<typeof translationRenderSchema>;
};
export type SummaryArtifact = ArtifactBase & {
  kind: 'summary';
  payload: SummaryPayload;
  render_spec: z.infer<typeof summaryRenderSchema>;
};
export type Artifact = TranslationArtifact | SummaryArtifact;
export type ArtifactInput = Artifact extends infer T
  ? T extends Artifact
    ? Omit<T, 'id' | 'entry_id' | 'marker_token' | 'created_at'>
    : never
  : never;

export const compactEntrySchema = z
  .object({
    entry_id: safeId,
    feed_id: safeId,
    category_id: safeId,
    entry_url: z.string(),
    published_at: timestamp,
    source_author: z.string(),
    source_feed_title: nonempty,
    source_feed_url: nonempty,
    source_feed_site_url: z.string(),
    source_category_title: nonempty,
    source_title: z.string(),
    source_content_units: nonnegative,
    primary_language: z
      .string()
      .regex(/^[a-z]{2,8}$/)
      .nullable(),
    language_confidence: z.number().min(0).max(1).nullable(),
  })
  .strict()
  .refine(
    (v) => (v.primary_language === null) === (v.language_confidence === null),
  );
export type CompactEntry = z.infer<typeof compactEntrySchema>;

export type Admission = {
  kind: FeatureKind;
  state: 'pending' | 'scheduled' | 'skipped';
  skip_reason: string | null;
};

export type RequeueReason = {
  code: string;
  reason?: string;
  feature?: FeatureKind;
};
