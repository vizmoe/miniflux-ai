import { z } from 'zod';
import { DIGEST_JOB_ID_PATTERN } from '../constants.js';
import {
  canonicalLanguage,
  nonempty,
  nonnegative,
  normalizeBaseUrl,
  positive,
  safeId,
  timestamp,
} from '../primitives.js';
import {
  featureKind,
  translationTemplateSchema,
  type Admission,
  type FeatureKind,
} from './artifacts.js';
import { durableScopeSchema, primarySubtag } from './scope.js';

const version = z.literal(1);

const language = nonempty.refine((v) => {
  try {
    return canonicalLanguage(v) === v;
  } catch {
    return false;
  }
});

const baseUrl = z.string().refine((v) => {
  try {
    return normalizeBaseUrl(v) === v;
  } catch {
    return false;
  }
});

const orderedIds = z
  .array(safeId)
  .refine((v) => v.every((id, i) => i === 0 || id > v[i - 1]!));

export const requestedFeatures = z
  .array(featureKind)
  .nonempty()
  .refine(
    (v) =>
      JSON.stringify(v) ===
      JSON.stringify(
        ['translation', 'summary'].filter((k) => v.includes(k as FeatureKind)),
      ),
  );

export const retryPolicySchema = z
  .object({
    initial_delay_ms: positive,
    multiplier: z.number().min(1),
    max_delay_ms: positive,
    jitter_ratio: z.number().min(0).max(1),
    max_attempts: positive,
  })
  .strict()
  .refine((v) => v.max_delay_ms >= v.initial_delay_ms);
export type RetryPolicy = z.infer<typeof retryPolicySchema>;

export const aiExecutionSchema = z
  .object({
    schema_version: z.literal(2),
    ai_envelope_protocol_version: version,
  })
  .strict();
export type AiExecution = z.infer<typeof aiExecutionSchema>;

export const translationWorkSchema = z
  .object({
    instruction: nonempty,
    target_language: language,
    title_template: translationTemplateSchema,
  })
  .strict();

export const summaryWorkSchema = z
  .object({
    instruction: nonempty,
    output_language: language,
    format: z.enum(['paragraph', 'bullets']),
    max_output_units: positive,
    heading: nonempty,
  })
  .strict();

export type TranslationWork = z.infer<typeof translationWorkSchema>;
export type SummaryWork = z.infer<typeof summaryWorkSchema>;

const matchingFeatures = (v: {
  requested_features: FeatureKind[];
  translation?: unknown;
  summary?: unknown;
}) =>
  ['translation', 'summary'].every(
    (kind) =>
      (v[kind as FeatureKind] !== undefined) ===
      v.requested_features.includes(kind as FeatureKind),
  );

export const generatePayloadSchema = z
  .object({
    schema_version: version,
    requested_features: requestedFeatures,
    ai: aiExecutionSchema,
    retry_policy: retryPolicySchema,
    translation: translationWorkSchema.optional(),
    summary: summaryWorkSchema.optional(),
  })
  .strict()
  .refine(matchingFeatures);
export type GeneratePayload = z.infer<typeof generatePayloadSchema>;

export const renderPayloadSchema = z
  .object({
    schema_version: version,
    render_generation: positive,
    retry_policy: retryPolicySchema,
  })
  .strict();
export type RenderPayload = z.infer<typeof renderPayloadSchema>;

export const digestSnapshotSchema = z
  .object({
    schema_version: version,
    job_id: z.string().regex(DIGEST_JOB_ID_PATTERN),
    output_language: language,
    summary_reuse_enabled: z.boolean(),
    ai: aiExecutionSchema,
    retry_policy: retryPolicySchema,
    prompts: z.object({ item_summary: nonempty, overview: nonempty }).strict(),
    scope: durableScopeSchema,
    selection: z
      .object({
        max_entries: positive,
        max_entries_per_feed: positive,
        min_item_source_units: nonnegative,
      })
      .strict(),
    generation: z.object({ max_item_summary_units: positive }).strict(),
    output: z
      .object({
        partition_by: z.enum(['all', 'category']),
        public_base_url: baseUrl,
        feed_title_template: nonempty,
        destination_category_id: safeId.nullable(),
        existing_feed_id: safeId.nullable(),
        include_feed_site_url: z.boolean(),
        entry_title_template: nonempty,
      })
      .strict(),
  })
  .strict()
  .refine(
    (v) =>
      v.output.partition_by === 'all' || v.output.existing_feed_id === null,
  );
export type DigestSnapshot = z.infer<typeof digestSnapshotSchema>;

export const digestPayloadSchema = z
  .object({
    schema_version: version,
    digest_run_id: safeId,
    config_snapshot: digestSnapshotSchema,
  })
  .strict();
export type DigestPayload = z.infer<typeof digestPayloadSchema>;

export const backfillPayloadSchema = z
  .object({
    schema_version: version,
    since_ms: timestamp.nullable(),
    until_ms: timestamp.nullable(),
    feed_ids: orderedIds,
    category_ids: orderedIds,
    limit: positive,
    dry_run: z.boolean(),
    page_size: positive.max(1000),
    requested_features: requestedFeatures,
    ai: aiExecutionSchema,
    retry_policy: retryPolicySchema,
    translation: translationWorkSchema
      .extend({
        skip_languages: z.array(primarySubtag),
        scope: durableScopeSchema,
      })
      .strict()
      .optional(),
    summary: summaryWorkSchema
      .extend({
        min_source_units: positive,
        schedule_cron: nonempty.nullable(),
        scope: durableScopeSchema,
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(matchingFeatures)
  .refine(
    (v) =>
      v.since_ms === null || v.until_ms === null || v.since_ms < v.until_ms,
  );
export type BackfillPayload = z.infer<typeof backfillPayloadSchema>;

export const backfillProgressSchema = z
  .object({
    schema_version: version,
    after_entry_id: nonnegative,
    examined_entries: nonnegative,
    admitted_entries: nonnegative,
    rejected_entries: nonnegative,
    marker_shaped_id_count: nonnegative,
  })
  .strict();
export type BackfillProgress = z.infer<typeof backfillProgressSchema>;

export const emptyBackfillProgress = (): BackfillProgress => ({
  schema_version: 1,
  after_entry_id: 0,
  examined_entries: 0,
  admitted_entries: 0,
  rejected_entries: 0,
  marker_shaped_id_count: 0,
});

export const taskSchemas = {
  generate_artifacts: generatePayloadSchema,
  render: renderPayloadSchema,
  digest: digestPayloadSchema,
  ingest_backfill: backfillPayloadSchema,
};
export type TaskType = keyof typeof taskSchemas;
export type TaskPayload =
  GeneratePayload | RenderPayload | DigestPayload | BackfillPayload;

export function retryPolicyOf(payload: TaskPayload): RetryPolicy {
  return 'config_snapshot' in payload
    ? payload.config_snapshot.retry_policy
    : payload.retry_policy;
}

export interface AdmissionPlan {
  decisions: Admission[];
  payload: GeneratePayload | null;
  retry: RetryPolicy;
  outcomes: Partial<Record<FeatureKind, string>>;
}
