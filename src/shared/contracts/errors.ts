import { z } from 'zod';
import { REQUEST_ID_PATTERN } from '../constants.js';

const version = z.literal(1);

export const failureClasses = [
  'network',
  'timeout',
  'rate_limited',
  'upstream_5xx',
  'overload',
  'context_overflow',
  'request_too_large',
  'output_truncated',
  'invalid_response',
  'auth',
  'invalid_request',
  'not_found',
  'tombstoned',
  'validation',
  'integrity',
  'unsupported_version',
  'repository',
] as const;

export const integrityStages = [
  'pre_put_block_plan_join',
  'pre_put_sanitizer',
  'put_response_markers',
  'put_response_source_signature',
  'put_response_title',
] as const;

export const lastErrorSchema = z
  .object({
    schema_version: version,
    code: z.string().regex(/^[a-z][a-z0-9_]*$/),
    failure_class: z.enum(failureClasses),
    http_status: z.number().int().min(100).max(599).nullable(),
    retryable: z.boolean(),
    upstream_request_id: z.string().regex(REQUEST_ID_PATTERN).nullable(),
    miniflux_version: z
      .string()
      .regex(/^\d+\.\d+\.\d+$/)
      .nullable(),
    integrity_stage: z.enum(integrityStages).nullable(),
  })
  .strict()
  .refine((v) =>
    v.code === 'render_integrity_failed'
      ? v.failure_class === 'integrity' &&
        !v.retryable &&
        v.miniflux_version !== null &&
        v.integrity_stage !== null &&
        (v.integrity_stage !== 'pre_put_block_plan_join' ||
          (v.http_status === null && v.upstream_request_id === null))
      : v.miniflux_version === null && v.integrity_stage === null,
  );
export type LastError = z.infer<typeof lastErrorSchema>;
