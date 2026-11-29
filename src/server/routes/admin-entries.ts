import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { dashboard, listEntries } from '../../admin/queries.js';
import type { Service } from '../../runtime/service.js';
import { ApiError } from '../../shared/errors.js';
import { featureSelection, httpDates, parsePathId } from '../http.js';

export function registerAdminEntryRoutes(
  admin: FastifyInstance,
  service: Service,
): void {
  admin.get('/stats', async () => dashboard(service.db));
  admin.get('/entries', async (request) =>
    httpDates(listEntries(service.db, request.query)),
  );
  admin.get<{ Params: { id: string } }>('/entries/:id', async (request) => {
    const id = parsePathId(request.params.id),
      entry = service.repository.entry(id);
    if (!entry) throw new ApiError(404, 'entry_not_found');
    const source = await service.source.load(id);
    let renderStatus = 'current';
    if (entry.render_generation === 0) renderStatus = 'never_requested';
    else if (entry.render_generation > entry.rendered_generation)
      renderStatus = 'pending';
    return httpDates({
      ...entry,
      feature_states: service.repository.featureStates(id),
      render_status: renderStatus,
      source,
      artifacts: service.repository.artifacts(id),
      tasks: service.repository
        .listTasks({ entry_id: id })
        .map((t) => service.repository.safeTask(t)),
    });
  });
  admin.post<{
    Params: { id: string };
    Querystring: { features?: string };
  }>('/entries/:id/reprocess', async (request, reply) => {
    const query = z
      .object({ features: z.string().optional() })
      .strict()
      .parse(request.query);
    const features = featureSelection.parse(
      (query.features ?? 'translation,summary').split(','),
    );
    const outcomes = await service.reprocess(
      parsePathId(request.params.id),
      features,
    );
    return reply.code(202).send({ outcomes });
  });
}
