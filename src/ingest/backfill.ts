import type { Repository, Task } from '../db/repository.js';
import { markerShapedIdCount } from '../html/ownership.js';
import type { LanguageAnalyzer } from '../lang/review.js';
import type { MinifluxClient } from '../miniflux/client.js';
import {
  backfillPayloadSchema,
  backfillProgressSchema,
  type AdmissionPlan,
  type BackfillPayload,
  type BackfillProgress,
  type CompactEntry,
  type FeatureKind,
} from '../shared/contracts/index.js';
import { WorkError } from '../shared/errors.js';
import { resolveLanguageBatch } from './language-batch.js';
import {
  MetadataError,
  normalizeEntry,
  recordOf,
  safeEntryIds,
  type PreparedEntry,
  type RejectionReason,
} from './normalizer.js';

export interface AdmissionPlanner {
  plan(
    entry: CompactEntry,
    blockCount: number,
    requested?: FeatureKind[],
    options?: {
      continuation?: BackfillPayload;
      force?: boolean;
      ignoreScope?: boolean;
    },
  ): AdmissionPlan;
  apply(
    repository: Repository,
    entryId: number,
    plan: AdmissionPlan,
    onlyMissing?: boolean,
  ): boolean;
}

export interface BackfillDeps {
  repository: Repository;
  client: MinifluxClient;
  detector: LanguageAnalyzer;
  admission: AdmissionPlanner;
  gate: () => boolean;
  reject: (reason: RejectionReason, id: number) => void;
  proxyBaseUrls?: ReadonlyArray<string | null | undefined>;
}

function backfillSelected(
  entry: CompactEntry,
  snapshot: BackfillPayload,
): boolean {
  if (snapshot.feed_ids.length && !snapshot.feed_ids.includes(entry.feed_id))
    return false;
  if (
    snapshot.category_ids.length &&
    !snapshot.category_ids.includes(entry.category_id)
  )
    return false;
  if (snapshot.since_ms !== null && entry.published_at < snapshot.since_ms)
    return false;
  return snapshot.until_ms === null || entry.published_at < snapshot.until_ms;
}

function collectBackfillCandidates(
  page: unknown[],
  snapshot: BackfillPayload,
  next: BackfillProgress,
  repository: Repository,
  detector: LanguageAnalyzer,
  proxyBaseUrls: ReadonlyArray<string | null | undefined> = [],
) {
  const outputs = repository.outputFeedIds();
  const candidates: PreparedEntry[] = [];
  const rejected: Array<{ id: number; reason: RejectionReason }> = [];
  for (const raw of page) {
    const object = recordOf(raw);
    const id = Number(object.id);
    next.after_entry_id = id;
    if (outputs.has(Number(object.feed_id))) continue;
    let prepared: PreparedEntry;
    try {
      prepared = normalizeEntry(raw, detector, undefined, proxyBaseUrls);
    } catch (error) {
      if (!(error instanceof MetadataError)) throw error;
      next.rejected_entries++;
      rejected.push({ id, reason: error.reason });
      continue;
    }
    const stored = repository.entry(id),
      entry = stored ?? prepared.entry;
    if (!backfillSelected(entry, snapshot)) continue;
    next.examined_entries++;
    if (markerShapedIdCount(String(object.content)) > 0)
      next.marker_shaped_id_count++;
    candidates.push(prepared);
    if (next.examined_entries >= snapshot.limit) break;
  }
  return { candidates, rejected };
}

function planBackfillOperations(
  candidates: PreparedEntry[],
  snapshot: BackfillPayload,
  next: BackfillProgress,
  repository: Repository,
  admission: AdmissionPlanner,
) {
  const operations: Array<{
    entry: CompactEntry;
    fingerprint: string;
    plan: AdmissionPlan;
  }> = [];
  for (const prepared of candidates) {
    const id = prepared.entry.entry_id;
    // Another intake may have inserted this Entry while the review awaited
    // the provider. First-ingest facts remain authoritative for admission.
    const stored = repository.entry(id),
      entry = stored ?? prepared.entry;
    const selected = snapshot.requested_features.filter(
      (kind) => !repository.featureStates(id).some((s) => s.kind === kind),
    );
    const plan = admission.plan(entry, prepared.blockCount, selected, {
      continuation: snapshot,
    });
    // Active Entry generation remains the admission mutex; an exact repeat can fill it later.
    if (
      !repository.activeGeneration(id) &&
      (!stored || plan.decisions.length)
    ) {
      next.admitted_entries++;
      operations.push({
        entry: prepared.entry,
        fingerprint: prepared.fingerprint,
        plan,
      });
    }
  }
  return operations;
}

export async function runBackfill(
  task: Task,
  signal: AbortSignal,
  deps: BackfillDeps,
): Promise<void> {
  const {
    repository,
    client,
    detector,
    admission,
    gate,
    reject,
    proxyBaseUrls = [],
  } = deps;
  const snapshot = backfillPayloadSchema.parse(task.payload);
  let progress = backfillProgressSchema.parse(task.progress);
  while (progress.examined_entries < snapshot.limit) {
    repository.assertOwner(task);
    signal.throwIfAborted();
    const page = await client.entries(
      {
        order: 'id',
        direction: 'asc',
        after_entry_id: progress.after_entry_id,
        limit: snapshot.page_size,
      },
      signal,
    );
    const ids = safeEntryIds(page);
    if (
      ids.some(
        (id, i) => id <= (i === 0 ? progress.after_entry_id : ids[i - 1]!),
      )
    )
      throw new WorkError(
        'miniflux_invalid_response',
        'invalid_response',
        true,
      );
    if (!page.length) break;
    const next = { ...progress };
    const { candidates, rejected } = collectBackfillCandidates(
      page,
      snapshot,
      next,
      repository,
      detector,
      proxyBaseUrls,
    );
    await resolveLanguageBatch(candidates, {
      repository,
      detector,
      gate,
      signal,
      snapshot: snapshot.ai,
    });
    repository.assertOwner(task);
    const operations = planBackfillOperations(
      candidates,
      snapshot,
      next,
      repository,
      admission,
    );
    repository.updateBackfill(task, next, () => {
      if (snapshot.dry_run) return;
      for (const operation of operations) {
        repository.insertEntry(operation.entry, operation.fingerprint);
        admission.apply(
          repository,
          operation.entry.entry_id,
          operation.plan,
          true,
        );
      }
    });
    for (const r of rejected) reject(r.reason, r.id);
    progress = next;
    if (page.length < snapshot.page_size) break;
  }
  signal.throwIfAborted();
  repository.settle(task, 'done');
}
