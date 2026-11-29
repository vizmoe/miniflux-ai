import type { Config } from '../config/index.js';
import type { Repository } from '../db/repository.js';
import { extractSemanticBlocks } from '../html/blocks.js';
import { parseSource } from '../html/dom.js';
import type { EntryLock } from '../shared/concurrency.js';
import type { FeatureKind } from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import type { SourceReader } from '../source/index.js';
import type { AdmissionPolicy } from './admission.js';

export interface EntryActionDeps {
  config: Config;
  repository: Repository;
  source: SourceReader;
  admission: AdmissionPolicy;
  lock: EntryLock;
}

export async function reprocessEntry(
  { repository, source, admission, lock }: EntryActionDeps,
  id: number,
  features: FeatureKind[],
) {
  admission.requireEnabled(features);
  return lock.with(id, async () => {
    const entry = repository.entry(id);
    if (!entry) throw new ApiError(404, 'entry_not_found');
    if (repository.activeGeneration(id))
      throw new ApiError(409, 'generation_in_progress');
    const loaded = await source.load(id),
      count = extractSemanticBlocks(parseSource(loaded.content)).blocks.length;
    const plan = admission.plan(entry, count, features, { force: true });
    admission.apply(repository, id, plan);
    return plan.outcomes;
  });
}

export async function enqueueDueSummaries({
  config,
  repository,
  admission,
  lock,
}: EntryActionDeps): Promise<number> {
  admission.requireEnabled(['summary']);
  const entryIds = repository.dueSummaryEntryIds(
    Boolean(config.features.summary.schedule.cron),
  );
  let count = 0;
  for (const entryId of entryIds)
    await lock.with(entryId, () => {
      if (repository.activeGeneration(entryId)) return;
      const entry = repository.entry(entryId)!;
      const plan = admission.plan(entry, 0, ['summary'], {
        force: true,
        ignoreScope: true,
      });
      admission.apply(repository, entryId, plan);
      if (plan.payload) count++;
    });
  return count;
}
