import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Config } from '../config/index.js';
import {
  ENTRY_RECOVERY_BATCH_SIZE,
  ENTRY_RECOVERY_COLD_RECHECK_MS,
  ENTRY_RECOVERY_HOT_WINDOW_MS,
  ENTRY_RECOVERY_RECHECK_MS,
  ENTRY_RECOVERY_WARM_RECHECK_MS,
  LANGUAGE_REVIEW_BATCH_TIMEOUT_MS,
} from '../shared/constants.js';
import { aiSnapshot, retrySnapshot } from '../config/snapshots.js';
import { safeId } from '../shared/primitives.js';
import type { Repository } from '../db/repository.js';
import type { Entry } from '../db/schema.js';
import type { MinifluxClient, StoredEntry } from '../miniflux/client.js';
import type { MinifluxSourceReader } from '../source/index.js';
import { assertSourceCurrent } from '../source/index.js';
import type { LastError } from '../shared/contracts/index.js';
import { BlockPlanMismatch, compose } from '../html/composition.js';
import { extractSemanticBlocks } from '../html/blocks.js';
import { parseSource } from '../html/dom.js';
import { canonicalSanitizerTree } from '../html/minifluxSanitizer.js';
import type { LanguageAnalyzer } from '../lang/review.js';
import { ApiError, safeWorkError } from '../shared/errors.js';
import type { AdmissionPolicy } from './admission.js';
import type { EntryLock } from '../shared/concurrency.js';

const storedSchema = z.object({
  id: safeId,
  feed_id: safeId,
  title: z.string(),
  content: z.string(),
});
type Inspection = Awaited<ReturnType<MinifluxSourceReader['inspect']>>;
export type RecoveryOutcome =
  'unchanged' | 'restored' | 'regenerated' | 'busy' | 'missing' | 'failed';

const MAX_VERIFIED_SNAPSHOTS = 65_536;

interface VerifiedSnapshot {
  feedId: number;
  renderGeneration: number;
  renderedGeneration: number;
  sourceRevision: number;
  sourceFingerprint: string;
  sourceTitle: string;
  renderedTitle: string | null;
  storedHash: string;
}

function storedContentHash(stored: StoredEntry): string {
  return createHash('sha256')
    .update(stored.title)
    .update('\0')
    .update(stored.content)
    .digest('base64');
}

function clusterEntryIds(ids: number[], maxGap: number): number[][] {
  const sorted = [...ids].sort((a, b) => a - b);
  const clusters: number[][] = [];
  for (const id of sorted) {
    const current = clusters.at(-1);
    if (!current || id - current.at(-1)! - 1 > maxGap) clusters.push([id]);
    else current.push(id);
  }
  return clusters;
}

/** Reconciles only Entries we already own; never changes a Feed or fetches a page. */
export class EntryRecovery {
  private flight?: Promise<void>;
  private readonly controller = new AbortController();
  private readonly verified = new Map<number, VerifiedSnapshot>();
  readonly status = {
    checked: 0,
    restored: 0,
    regenerated: 0,
    failed: 0,
    last_scan_at: null as number | null,
  };
  constructor(
    private readonly repository: Repository,
    private readonly client: MinifluxClient,
    private readonly source: MinifluxSourceReader,
    private readonly detector: LanguageAnalyzer,
    private readonly admission: AdmissionPolicy,
    private readonly lock: EntryLock,
    private readonly config: Config,
    private readonly gate: () => boolean,
    private readonly observe: (
      id: number,
      outcome: RecoveryOutcome,
      error?: LastError,
    ) => void = () => {},
  ) {}
  stop(): void {
    this.controller.abort();
  }
  async drained(): Promise<void> {
    await this.flight;
  }
  scan(signal?: AbortSignal): Promise<void> {
    if (this.flight) return this.flight;
    this.flight = this.scanBatch(signal).finally(() => {
      this.flight = undefined;
    });
    return this.flight;
  }
  private async scanBatch(signal?: AbortSignal): Promise<void> {
    if (!this.gate()) return;
    signal = AbortSignal.any([
      this.controller.signal,
      ...(signal ? [signal] : []),
    ]);
    signal.throwIfAborted();
    const now = this.repository.now();
    const entries = this.repository.recoveryCandidates(
      {
        hotSince: now - ENTRY_RECOVERY_HOT_WINDOW_MS,
        hotBefore: Math.max(0, now - ENTRY_RECOVERY_RECHECK_MS),
        warmBefore: Math.max(0, now - ENTRY_RECOVERY_WARM_RECHECK_MS),
        coldBefore: Math.max(0, now - ENTRY_RECOVERY_COLD_RECHECK_MS),
      },
      ENTRY_RECOVERY_BATCH_SIZE,
    );
    if (!entries.length) return;
    const snapshots = await this.fetchSnapshots(
      entries.map((e) => e.entry_id),
      signal,
    );
    const batchChecks: Array<{ id: number; outcome: RecoveryOutcome }> = [];
    try {
      for (const entry of entries) {
        signal.throwIfAborted();
        if (!this.gate()) break;
        await this.check(
          entry.entry_id,
          signal,
          snapshots.get(entry.entry_id),
          batchChecks,
        );
      }
    } finally {
      this.repository.checkedEntries(batchChecks);
    }
    this.status.last_scan_at = this.repository.now();
  }
  private async fetchSnapshots(
    ids: number[],
    signal: AbortSignal,
  ): Promise<Map<number, StoredEntry>> {
    const snapshots = new Map<number, StoredEntry>();
    // Partition into tight ID clusters so range reads never bridge large gaps,
    // and skip list queries for singletons where direct GET is at least as cheap.
    for (const cluster of clusterEntryIds(ids, ENTRY_RECOVERY_BATCH_SIZE)) {
      if (cluster.length <= 1) continue;
      const wanted = new Set(cluster);
      const max = cluster.at(-1)!;
      let cursor = cluster[0]! - 1;
      let remaining = cluster.length;
      let pages = 0;
      while (cursor < max && remaining > 0 && pages < cluster.length - 1) {
        signal.throwIfAborted();
        if (!this.gate()) return snapshots;
        pages++;
        const page = await this.client.entries(
          {
            order: 'id',
            direction: 'asc',
            after_entry_id: cursor,
            ...(max < Number.MAX_SAFE_INTEGER
              ? { before_entry_id: max + 1 }
              : {}),
            limit: ENTRY_RECOVERY_BATCH_SIZE,
          },
          signal,
        );
        let advanced = cursor;
        for (const raw of page) {
          const parsed = storedSchema.safeParse(raw);
          if (!parsed.success) continue;
          if (parsed.data.id > advanced) advanced = parsed.data.id;
          if (wanted.has(parsed.data.id) && !snapshots.has(parsed.data.id)) {
            snapshots.set(parsed.data.id, parsed.data);
            remaining--;
          }
        }
        if (page.length < ENTRY_RECOVERY_BATCH_SIZE || advanced <= cursor)
          break;
        cursor = advanced;
      }
    }
    return snapshots;
  }
  private decision(
    entry: Entry,
    inspection: Inspection,
  ): 'unchanged' | 'restored' | 'regenerated' {
    const artifacts = this.repository.currentArtifacts(entry.entry_id);
    if (
      entry.source_fingerprint &&
      entry.source_fingerprint !== inspection.fingerprint
    )
      return 'regenerated';
    if (
      !entry.source_fingerprint &&
      (inspection.source.title !== entry.source_title ||
        !artifacts.some((a) => a.kind === 'translation'))
    )
      return 'regenerated';
    if (
      !artifacts.length &&
      !inspection.markers.length &&
      inspection.stored.title === entry.source_title
    )
      return 'unchanged';
    try {
      const proposal = compose(inspection.source, artifacts);
      return proposal.title === inspection.stored.title &&
        isDeepStrictEqual(
          canonicalSanitizerTree(parseSource(proposal.content)),
          canonicalSanitizerTree(parseSource(inspection.stored.content)),
        )
        ? 'unchanged'
        : 'restored';
    } catch (error) {
      if (error instanceof BlockPlanMismatch) return 'regenerated';
      throw error;
    }
  }
  private rememberVerified(
    entry: Entry,
    fingerprint: string,
    storedHash: string,
  ): void {
    if (entry.render_generation !== entry.rendered_generation) return;
    this.verified.delete(entry.entry_id);
    if (this.verified.size >= MAX_VERIFIED_SNAPSHOTS)
      this.verified.delete(this.verified.keys().next().value!);
    this.verified.set(entry.entry_id, {
      feedId: entry.feed_id,
      renderGeneration: entry.render_generation,
      renderedGeneration: entry.rendered_generation,
      sourceRevision: entry.source_revision,
      sourceFingerprint: fingerprint,
      sourceTitle: entry.source_title,
      renderedTitle: entry.rendered_title,
      storedHash,
    });
  }
  private matchesVerified(entry: Entry, stored: StoredEntry): boolean {
    if (
      entry.source_fingerprint === null ||
      entry.render_generation !== entry.rendered_generation ||
      stored.id !== entry.entry_id ||
      stored.feed_id !== entry.feed_id
    )
      return false;
    const cached = this.verified.get(entry.entry_id);
    if (
      !cached ||
      cached.feedId !== entry.feed_id ||
      cached.renderGeneration !== entry.render_generation ||
      cached.renderedGeneration !== entry.rendered_generation ||
      cached.sourceRevision !== entry.source_revision ||
      cached.sourceFingerprint !== entry.source_fingerprint ||
      cached.sourceTitle !== entry.source_title ||
      cached.renderedTitle !== entry.rendered_title ||
      cached.storedHash !== storedContentHash(stored)
    )
      return false;
    this.verified.delete(entry.entry_id);
    this.verified.set(entry.entry_id, cached);
    return true;
  }
  async check(
    id: number,
    signal?: AbortSignal,
    snapshot?: StoredEntry,
    batchChecks?: Array<{ id: number; outcome: RecoveryOutcome }>,
  ): Promise<RecoveryOutcome> {
    signal = AbortSignal.any([
      this.controller.signal,
      ...(signal ? [signal] : []),
    ]);
    if (!this.gate()) throw new ApiError(503, 'ingestion_not_ready');
    return this.lock.with(
      id,
      async () => {
        let outcome: RecoveryOutcome;
        let failure: LastError | undefined;
        try {
          const entry = this.repository.entry(id);
          if (!entry) throw new ApiError(404, 'entry_not_found');
          const stored = snapshot ?? (await this.client.getEntry(id, signal));
          if (this.matchesVerified(entry, stored)) {
            outcome = 'unchanged';
          } else {
            let inspected = await this.source.inspect(id, stored, signal);
            let decision = this.decision(entry, inspected);
            // A batch response can predate a concurrent Write-back. Re-read under
            // the shared Entry lock before scheduling any correction.
            if (decision !== 'unchanged' && snapshot) {
              inspected = await this.source.inspect(id, undefined, signal);
              decision = this.decision(entry, inspected);
            }
            signal.throwIfAborted();
            if (!this.gate()) throw new ApiError(503, 'ingestion_not_ready');
            const applied = await this.applyDecision(
              entry,
              inspected,
              decision,
              signal,
            );
            outcome = applied.outcome;
            failure = applied.error;
            if (outcome === 'unchanged')
              this.rememberVerified(
                entry,
                entry.source_fingerprint ?? inspected.fingerprint,
                storedContentHash(inspected.rawStored),
              );
            else this.verified.delete(id);
          }
        } catch (error) {
          if (signal.aborted || !this.gate()) throw error;
          this.verified.delete(id);
          failure = safeWorkError(error).detail;
          outcome =
            failure.failure_class === 'not_found' ? 'missing' : 'failed';
        }
        if (batchChecks) batchChecks.push({ id, outcome });
        else this.repository.checkedEntry(id, outcome);
        this.status.checked++;
        if (
          outcome === 'restored' ||
          outcome === 'regenerated' ||
          outcome === 'failed'
        )
          this.status[outcome]++;
        this.observe(id, outcome, failure);
        return outcome;
      },
      signal,
    );
  }
  private async applyDecision(
    entry: Entry,
    inspected: Inspection,
    decision: 'unchanged' | 'restored' | 'regenerated',
    signal: AbortSignal,
  ): Promise<{ outcome: RecoveryOutcome; error?: LastError }> {
    if (decision === 'regenerated') {
      await this.regenerate(entry, inspected, signal);
      return { outcome: decision };
    }
    if (entry.source_fingerprint === null) {
      this.repository.establishSourceFingerprint(
        entry.entry_id,
        inspected.fingerprint,
      );
    }
    if (decision === 'restored') {
      if (this.repository.activeRender(entry.entry_id))
        return { outcome: 'busy' };
      if (entry.rendered_generation < entry.render_generation) {
        const terminal = this.repository.terminalRenderError(
          entry.entry_id,
          entry.render_generation,
        );
        if (terminal) return { outcome: 'failed', error: terminal };
      }
      this.repository.requestRender(entry.entry_id, retrySnapshot(this.config));
    }
    return { outcome: decision };
  }
  private async regenerate(
    entry: Entry,
    inspected: Inspection,
    signal: AbortSignal,
  ): Promise<void> {
    const plan = extractSemanticBlocks(parseSource(inspected.source.content));
    const evidence = this.detector.prepare(inspected.source.title, plan.blocks);
    const language = await this.detector.resolve(
      evidence,
      aiSnapshot(),
      entry.entry_id,
      signal,
      AbortSignal.timeout(LANGUAGE_REVIEW_BATCH_TIMEOUT_MS),
    );
    signal.throwIfAborted();
    if (!this.gate()) throw new ApiError(503, 'ingestion_not_ready');
    const current = await this.source.inspect(
      entry.entry_id,
      undefined,
      signal,
    );
    assertSourceCurrent(inspected.fingerprint, current.source);
    const facts = {
      source_title: inspected.source.title,
      source_content_units: plan.sourceContentUnits,
      primary_language: language.primaryLanguage,
      language_confidence: language.languageConfidence,
    };
    const admission = this.admission.plan(
      { ...entry, ...facts },
      plan.blocks.length,
      undefined,
      { force: true },
    );
    this.repository.db.transaction(() => {
      this.repository.refreshSource(
        entry.entry_id,
        facts,
        inspected.fingerprint,
      );
      this.admission.apply(this.repository, entry.entry_id, admission);
      if (
        !current.markers.length &&
        current.stored.title === current.source.title
      )
        // The latest GET already confirms the empty composition. Old Render
        // ownership was revoked above; this acknowledges it without a PUT.
        this.repository.acknowledgeSourceOnly(
          entry.entry_id,
          current.stored.title,
        );
      else
        // Also remove obsolete output when all Features now skip or deny.
        this.repository.requestRender(
          entry.entry_id,
          retrySnapshot(this.config),
        );
    });
  }
}
