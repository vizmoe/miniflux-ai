import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Service } from '../../runtime/service.js';
import { DIGEST_JOB_ID_PATTERN } from '../../shared/constants.js';
import {
  evaluateScope,
  type ScopeEntry,
} from '../../shared/contracts/index.js';
import { ApiError } from '../../shared/errors.js';
import { nonnegative, safeId } from '../../shared/primitives.js';
import { parseJsonBody } from '../http.js';

const sampleSchema = z
  .object({
    feed_id: safeId,
    category_id: safeId,
    source_feed_url: z.string(),
    source_feed_site_url: z.string(),
    entry_url: z.string(),
    source_title: z.string(),
    source_author: z.string(),
    primary_language: z.string().nullable(),
    source_content_units: nonnegative,
  })
  .strict();

export function registerAdminSettingsRoutes(
  admin: FastifyInstance,
  service: Service,
): void {
  admin.get('/model', async () => service.modelSettings.view());
  admin.put('/model', { bodyLimit: 262144 }, async (request) =>
    service.modelSettings.update(parseJsonBody(request.body)),
  );
  admin.post('/model/discover', { bodyLimit: 16384 }, async (request) =>
    service.modelSettings.discover(parseJsonBody(request.body)),
  );
  admin.post('/model/test', { bodyLimit: 16384 }, async (request) =>
    service.modelSettings.test(parseJsonBody(request.body)),
  );
  admin.get('/config', async () => service.modelSettings.configView());
  admin.get('/scopes', async () => service.scopeSettings.view());
  admin.put('/scopes', { bodyLimit: 262144 }, async (request) =>
    service.scopeSettings.update(parseJsonBody(request.body)),
  );
  admin.get('/subscriptions', async () => {
    const core = await service.binding.check();
    if (!core.ready)
      throw new ApiError(503, core.reason ?? 'miniflux_unavailable');
    service.binding.requireOpen();
    const [feeds, categories] = await Promise.all([
      service.client.feeds(),
      service.client.categories(),
    ]);
    service.binding.requireOpen();
    const byTitle = (
      a: { title: string; id: number },
      b: { title: string; id: number },
    ) => a.title.localeCompare(b.title, 'en') || a.id - b.id;
    return {
      feeds: feeds
        .map((feed) => ({
          id: feed.id,
          title: feed.title,
          category_id: feed.category.id,
        }))
        .sort(byTitle),
      categories: categories.toSorted(byTitle),
    };
  });
  admin.post('/rules/dry-run', async (request) => {
    const input = z
      .object({
        feature: z.enum(['translation', 'summary', 'digest']),
        job_id: z.string().regex(DIGEST_JOB_ID_PATTERN).optional(),
        entry_id: safeId.optional(),
        sample: sampleSchema.optional(),
      })
      .strict()
      .refine(
        (v) =>
          (v.entry_id !== undefined) !== (v.sample !== undefined) &&
          (v.feature === 'digest') === (v.job_id !== undefined),
      )
      .parse(parseJsonBody(request.body));
    const entry: ScopeEntry | undefined =
      input.sample ?? service.repository.entry(input.entry_id!);
    if (!entry) throw new ApiError(404, 'entry_not_found');
    const scope =
      input.feature === 'digest'
        ? service.config.features.digest.jobs.find((j) => j.id === input.job_id)
            ?.scope
        : service.config.features[input.feature].scope;
    if (!scope) throw new ApiError(404, 'digest_job_not_found');
    return evaluateScope(scope, entry);
  });
}
