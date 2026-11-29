import type { FastifyInstance } from 'fastify';
import { provisioningAtom } from '../../features/digest/render.js';
import type { Service } from '../../runtime/service.js';
import { DIGEST_JOB_ID_PATTERN } from '../../shared/constants.js';
import { ApiError } from '../../shared/errors.js';
import { validDate } from '../../shared/primitives.js';
import { parsePathId } from '../http.js';

function parsePartition(params: Record<string, string>): {
  job: string;
  key: string;
} {
  if (!DIGEST_JOB_ID_PATTERN.test(params.job_id!))
    throw new ApiError(404, 'not_found');
  let key = 'all';
  if (params.category_id) {
    try {
      key = `category:${parsePathId(params.category_id)}`;
    } catch {
      throw new ApiError(404, 'not_found');
    }
  }
  return { job: params.job_id!, key };
}

export function registerDigestPublicRoutes(
  app: FastifyInstance,
  service: Service,
): void {
  for (const path of [
    '/digest/feeds/:job_id.xml',
    '/digest/feeds/:job_id/categories/:category_id.xml',
  ])
    app.get<{ Params: Record<string, string> }>(
      path,
      async (request, reply) => {
        const p = parsePartition(request.params),
          feed = service.digestRepository.feed(p.job, p.key);
        if (!feed) return reply.code(404).send({ code: 'not_found' });
        return reply
          .type('application/atom+xml; charset=utf-8')
          .send(provisioningAtom(feed));
      },
    );
  for (const path of [
    '/digest/:job_id/:date',
    '/digest/:job_id/categories/:category_id/:date',
  ])
    app.get<{ Params: Record<string, string> }>(
      path,
      async (request, reply) => {
        const p = parsePartition(request.params);
        if (!validDate(request.params.date!))
          return reply.code(404).send({ code: 'not_found' });
        const target = service.digestRepository.resolveDigestPermalink(
          p.job,
          p.key,
          request.params.date!,
        );
        if (!target) return reply.code(404).send({ code: 'not_found' });
        return reply
          .code(302)
          .header('Cache-Control', 'no-store')
          .header(
            'Location',
            `${service.config.miniflux.web_url ?? service.config.miniflux.base_url}/feed/${target.outputFeedId}/entry/${target.minifluxEntryId}`,
          )
          .send();
      },
    );
}
