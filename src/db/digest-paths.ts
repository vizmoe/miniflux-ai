import {
  evaluateScope,
  type DigestSnapshot,
  type DigestStats,
} from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import { safeId } from '../shared/primitives.js';
import type { digestRuns, digestWindows, Entry } from './schema.js';

export type DigestWindow = Omit<
  typeof digestWindows.$inferSelect,
  'config_snapshot'
> & { config_snapshot: DigestSnapshot };
export type DigestRun = Omit<typeof digestRuns.$inferSelect, 'ai_stats'> & {
  ai_stats: DigestStats;
};
export type PartitionKey = 'all' | `category:${number}`;

export function feedPath(jobId: string, key: string): string {
  return key === 'all'
    ? `/digest/feeds/${jobId}.xml`
    : `/digest/feeds/${jobId}/categories/${key.slice(9)}.xml`;
}

export function permalinkPath(
  jobId: string,
  key: string,
  date: string,
): string {
  return key === 'all'
    ? `/digest/${jobId}/${date}`
    : `/digest/${jobId}/categories/${key.slice(9)}/${date}`;
}

export function templateValues(
  snapshot: DigestSnapshot,
  key: string,
  title: string | null,
  date?: string,
): Record<string, string> {
  return {
    job_id: snapshot.job_id,
    ...(date ? { date } : {}),
    ...(key !== 'all'
      ? { category_key: key.slice(9), category_title: title! }
      : {}),
  };
}

export function validateDigestTarget(
  snapshot: DigestSnapshot,
  target?: string,
): void {
  if (
    target !== undefined &&
    (snapshot.output.partition_by === 'all'
      ? target !== 'all'
      : !/^category:[1-9]\d*$/.test(target) ||
        !safeId.safeParse(Number(target.slice(9))).success)
  )
    throw new ApiError(400, 'invalid_partition_key');
}

export function digestExclusionReason(
  snapshot: DigestSnapshot,
  entry: Entry,
): string | null {
  if (evaluateScope(snapshot.scope, entry).action === 'deny')
    return 'scope_denied';
  if (entry.source_content_units < snapshot.selection.min_item_source_units)
    return 'content_too_short';
  if (!entry.source_title.trim()) return 'source_title_missing';
  try {
    if (!['http:', 'https:'].includes(new URL(entry.entry_url).protocol))
      return 'entry_url_invalid';
  } catch {
    return 'entry_url_invalid';
  }
  return null;
}
