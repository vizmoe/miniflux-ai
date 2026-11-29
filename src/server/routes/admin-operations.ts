import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Service } from '../../runtime/service.js';
import { DIGEST_JOB_ID_PATTERN } from '../../shared/constants.js';
import { ApiError } from '../../shared/errors.js';
import { parseInstant, safeId } from '../../shared/primitives.js';
import { httpDates, parseJsonBody } from '../http.js';

export function registerAdminOperationRoutes(
  admin: FastifyInstance,
  service: Service,
): void {
  admin.get('/status', async () => {
    const core = await service.binding.check();
    return httpDates({
      core: {
        database: service.db.ping(),
        ...core,
        poll_cursor_committed: service.repository.cursor() !== undefined,
      },
      miniflux_account_binding: {
        state: service.binding.state,
        stored: service.repository.binding() ?? null,
        configured_base_url: service.config.miniflux.base_url,
      },
      ingestion: service.ingest.status,
      recovery: service.recovery.status,
      digest: service.digest.status(),
    });
  });
  admin.post('/recovery/run', async (request) => {
    service.binding.requireOpen();
    service.modelSettings.requireConfigured();
    const { entry_id } = z
      .object({ entry_id: safeId.optional() })
      .strict()
      .parse(request.body === undefined ? {} : parseJsonBody(request.body));
    if (entry_id === undefined) await service.recovery.scan();
    else {
      if (!service.repository.entry(entry_id))
        throw new ApiError(404, 'entry_not_found');
      await service.recovery.check(entry_id);
    }
    return httpDates(service.recovery.status);
  });
  admin.post('/miniflux/confirm-base-url', async (request) =>
    service.binding.confirm(
      z
        .object({ base_url: z.string() })
        .strict()
        .parse(parseJsonBody(request.body)).base_url,
    ),
  );
  admin.post('/digests/run', async (request) => {
    const received = service.repository.now();
    const input = z
      .object({
        job_id: z.string().regex(DIGEST_JOB_ID_PATTERN),
        window_end: z.string().optional(),
        partition_key: z.string().optional(),
      })
      .strict()
      .parse(parseJsonBody(request.body));
    let end = received;
    if (input.window_end !== undefined) {
      try {
        end = parseInstant(input.window_end);
      } catch {
        throw new ApiError(400, 'invalid_window_end');
      }
    }
    if (end > received) throw new ApiError(400, 'window_end_in_future');
    const result = await service.digest.select(
      input.job_id,
      end,
      'manual',
      input.partition_key,
    );
    return httpDates({
      job_id: result.window.job_id,
      digest_date: result.window.digest_date,
      window_start: result.window.window_start,
      window_end: result.window.window_end,
      partitions: result.partitions.map((p) => ({
        partition_key: p.partition_key,
        status: p.status,
        ...(p.run
          ? {
              run_id: p.run.id,
              run_state: p.run.state,
              ...service.digestRepository.waiting(
                p.run,
                service.digest.importReady,
              ),
            }
          : {}),
      })),
    });
  });
  admin.get('/digests', async () =>
    httpDates({
      windows: service.digestRepository.windows().map((w) => {
        const { config_snapshot: _snapshot, ...safe } = w;
        return {
          ...safe,
          runs: service.digestRepository.runs(w.id).map((r) => ({
            ...r,
            ...service.digestRepository.waiting(r, service.digest.importReady),
          })),
        };
      }),
    }),
  );
}
