import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { SafeLogger } from '../obs/index.js';
import { featureKind } from '../shared/contracts/index.js';
import { ApiError, WorkError } from '../shared/errors.js';
import { safeId } from '../shared/primitives.js';

export function validSignature(
  body: Buffer,
  supplied: unknown,
  secret: string,
): boolean {
  if (typeof supplied !== 'string' || !/^[a-fA-F0-9]{64}$/.test(supplied))
    return false;
  return timingSafeEqual(
    createHmac('sha256', secret).update(body).digest(),
    Buffer.from(supplied, 'hex'),
  );
}

export const featureSelection = z
  .array(featureKind)
  .nonempty()
  .refine((v) => new Set(v).size === v.length)
  .transform((v) =>
    (['translation', 'summary'] as const).filter((k) => v.includes(k)),
  );

const timestampKeys = new Set([
  'created_at',
  'updated_at',
  'published_at',
  'rendered_at',
  'window_start',
  'window_end',
  'last_evaluated_at',
  'last_attempt_at',
  'last_scan_at',
  'recovery_checked_at',
  'next_attempt_at',
  'waiting_since',
  'oldest_awaiting_output_feed_since',
  'last_poll_failure_at',
  'last_rejected_entry_at',
  'run_after',
  'lease_expires_at',
]);

export function httpDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(httpDates);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        timestampKeys.has(k) && typeof v === 'number'
          ? new Date(v).toISOString()
          : httpDates(v),
      ]),
    );
  return value;
}

export function parseJsonBody(body: unknown): unknown {
  if (!Buffer.isBuffer(body)) throw new ApiError(400, 'invalid_json');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new ApiError(400, 'invalid_json');
  }
}

export function parsePathId(value: unknown): number {
  if (
    typeof value !== 'string' ||
    !/^[1-9]\d*$/.test(value) ||
    !safeId.safeParse(Number(value)).success
  )
    throw new ApiError(400, 'invalid_id');
  return Number(value);
}

export function registerErrorHandlers(
  app: FastifyInstance,
  logger: SafeLogger,
): void {
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError)
      return reply
        .code(error.status)
        .send({ code: error.code, ...error.fields });
    if (error instanceof WorkError) {
      let status = 503;
      if (error.detail.failure_class === 'not_found') status = 404;
      else if (error.detail.code === 'source_projection_invalid') status = 409;
      return reply.code(status).send({ code: error.detail.code });
    }
    if (error instanceof z.ZodError)
      return reply.code(400).send({ code: 'invalid_request' });
    logger.log('error', 'operation_failed');
    return reply.code(503).send({ code: 'service_unavailable' });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ code: 'not_found' }),
  );
}
