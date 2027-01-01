import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { backfillSpecs } from '../../config/snapshots.js';
import type { Service } from '../../runtime/service.js';
import { TASK_STATES, TASK_TYPES } from '../../shared/constants.js';
import {
  backfillPayloadSchema,
  emptyBackfillProgress,
} from '../../shared/contracts/index.js';
import { ApiError } from '../../shared/errors.js';
import {
  nonemptyUniqueIds,
  parseInstant,
  positive,
  safeId,
} from '../../shared/primitives.js';
import {
  featureSelection,
  httpDates,
  parseJsonBody,
  parsePathId,
} from '../http.js';

const backfillRequest = z
  .object({
    since: z.string().optional(),
    until: z.string().optional(),
    feed_ids: nonemptyUniqueIds.optional(),
    category_ids: nonemptyUniqueIds.optional(),
    limit: positive,
    features: featureSelection,
    dry_run: z.boolean(),
  })
  .strict();

export function registerAdminTaskRoutes(
  admin: FastifyInstance,
  service: Service,
): void {
  admin.get('/tasks', async (request) => {
    const filter = z
      .object({
        state: z.enum(TASK_STATES).optional(),
        type: z.enum(TASK_TYPES).optional(),
        entry_id: z.coerce.number().pipe(safeId).optional(),
        actionable: z.enum(['true', 'false']).optional(),
        limit: z.coerce.number().int().min(1).max(1000).optional(),
        before_id: z.coerce.number().pipe(safeId).optional(),
      })
      .strict()
      .parse(request.query);
    const list =
      filter.actionable === 'true'
        ? service.repository.listActionableDead(filter)
        : service.repository.listTasks(filter);
    return httpDates({
      tasks: list.map((t) => service.repository.safeTask(t)),
    });
  });
  admin.post('/tasks/requeue-failed', async () => {
    const tasks = service.repository.requeueActionable({ limit: 500 });
    return { requeued: tasks.length };
  });
  admin.post<{ Params: { id: string } }>(
    '/tasks/:id/requeue',
    async (request) =>
      httpDates(
        service.repository.safeTask(
          service.repository.requeue(parsePathId(request.params.id)),
        ),
      ),
  );
  admin.post('/backfill', async (request, reply) => {
    const input = backfillRequest.parse(parseJsonBody(request.body));
    service.binding.requireOpen();
    if (!input.dry_run) service.admission.requireEnabled(input.features);
    let since: number | null, until: number | null;
    try {
      since = input.since === undefined ? null : parseInstant(input.since);
      until = input.until === undefined ? null : parseInstant(input.until);
    } catch {
      throw new ApiError(400, 'invalid_time_bounds');
    }
    if (since !== null && until !== null && since >= until)
      throw new ApiError(400, 'invalid_time_bounds');
    const payload = backfillPayloadSchema.parse({
      schema_version: 1,
      since_ms: since,
      until_ms: until,
      feed_ids: input.feed_ids ?? [],
      category_ids: input.category_ids ?? [],
      limit: input.limit,
      dry_run: input.dry_run,
      page_size: service.config.ingestion.polling.page_size,
      ...backfillSpecs(service.config, input.features),
    });
    const task = service.repository.createTask(
      'ingest_backfill',
      `backfill:${randomUUID()}`,
      null,
      payload,
      emptyBackfillProgress(),
    );
    return reply.code(202).send({ id: task.id });
  });
  admin.get<{ Params: { id: string } }>('/backfill/:id', async (request) => {
    const task = service.repository.task(parsePathId(request.params.id));
    if (task?.type !== 'ingest_backfill')
      throw new ApiError(404, 'task_not_found');
    const payload = backfillPayloadSchema.parse(task.payload);
    return httpDates({
      id: task.id,
      state: task.state,
      attempts: task.attempts,
      dry_run: payload.dry_run,
      requested_features: payload.requested_features,
      progress: task.progress,
      last_error: task.last_error,
    });
  });
  admin.post('/summaries/run', async (_request, reply) =>
    reply.code(202).send({ enqueued: await service.summaries() }),
  );
}
