import type { Config } from '../config/index.js';
import type { Repository, Task } from '../db/repository.js';
import type { LanguageAnalyzer } from '../lang/review.js';
import type { MinifluxClient } from '../miniflux/client.js';
import { WEBHOOK_FEED_RESOLUTION_BUDGET } from '../shared/constants.js';
import { ApiError, WorkError } from '../shared/errors.js';
import { safeId } from '../shared/primitives.js';
import { runBackfill, type AdmissionPlanner } from './backfill.js';
import { resolveLanguageBatch } from './language-batch.js';
import {
  MetadataError,
  normalizeEntry,
  recordOf,
  safeEntryIds,
  type PreparedEntry,
  type RejectionReason,
} from './normalizer.js';

export type { AdmissionPlanner } from './backfill.js';
export type { RejectionReason } from './normalizer.js';

export class Ingest {
  readonly status = {
    rejected_entry_count: 0,
    last_rejected_entry_at: null as number | null,
    poller_state: 'initializing',
    poller_reason: null as string | null,
    last_poll_failure_at: null as number | null,
  };
  private bootstrapFlight?: Promise<void>;
  private pollFlight?: Promise<void>;
  private readonly controller = new AbortController();

  constructor(
    private readonly repository: Repository,
    private readonly client: MinifluxClient,
    private readonly detector: LanguageAnalyzer,
    private readonly admission: AdmissionPlanner,
    private readonly config: Config,
    private readonly gate: () => boolean,
    private readonly observe: (
      source: 'poll' | 'backfill',
      reason: RejectionReason,
      entryId: number,
    ) => void = () => {},
  ) {}

  stop(): void {
    this.controller.abort();
  }

  private reject(
    source: 'poll' | 'backfill',
    reason: RejectionReason,
    id: number,
  ): void {
    this.status.rejected_entry_count++;
    this.status.last_rejected_entry_at = this.repository.now();
    this.observe(source, reason, id);
  }

  bootstrap(): Promise<void> {
    if (this.repository.cursor() !== undefined) return Promise.resolve();
    if (this.bootstrapFlight) return this.bootstrapFlight;
    this.bootstrapFlight = (async () => {
      if (!this.gate()) throw new ApiError(503, 'miniflux_unavailable');
      const entries = await this.client.entries(
        {
          order: 'id',
          direction: 'desc',
          limit: 1,
        },
        this.controller.signal,
      );
      const ids = safeEntryIds(entries);
      if (ids.length > 1)
        throw new WorkError(
          'miniflux_invalid_response',
          'invalid_response',
          true,
        );
      this.repository.db.transaction(() => {
        if (this.repository.cursor() === undefined)
          this.repository.setCursor(ids[0] ?? 0);
      });
    })().finally(() => {
      this.bootstrapFlight = undefined;
    });
    return this.bootstrapFlight;
  }

  async webhook(body: unknown, signal?: AbortSignal): Promise<void> {
    signal = signal
      ? AbortSignal.any([signal, this.controller.signal])
      : this.controller.signal;
    if (!this.gate() || this.repository.cursor() === undefined)
      throw new ApiError(503, 'ingestion_not_ready');
    const payload = recordOf(body);
    if (!Array.isArray(payload.entries))
      throw new ApiError(503, 'webhook_batch_invalid');
    const entries: unknown[] = payload.entries;
    safeEntryIds(entries);
    const outputs = this.repository.outputFeedIds();
    const candidates = entries.filter(
      (e) =>
        !outputs.has(Number(recordOf(e).feed_id)) &&
        !this.repository.entry(Number(recordOf(e).id)),
    );
    const ids = [...new Set(candidates.map((e) => recordOf(e).feed_id))];
    if (ids.some((id) => !safeId.safeParse(id).success))
      throw new ApiError(503, 'feed_metadata_invalid');
    if (ids.length > WEBHOOK_FEED_RESOLUTION_BUDGET)
      throw new ApiError(503, 'webhook_feed_budget_exceeded');
    const feeds = new Map<number, unknown>();
    for (const id of ids as number[])
      feeds.set(id, await this.client.feed(id, signal));
    const proxyBaseUrls = [
      this.config.miniflux.web_url,
      this.config.miniflux.base_url,
    ];
    const normalized = candidates.map((raw) =>
      normalizeEntry(
        raw,
        this.detector,
        feeds.get(Number(recordOf(raw).feed_id)),
        proxyBaseUrls,
      ),
    );
    await resolveLanguageBatch(normalized, {
      repository: this.repository,
      detector: this.detector,
      gate: this.gate,
      signal,
    });
    const prepared = normalized.map((item) => ({
      ...item,
      plan: this.admission.plan(item.entry, item.blockCount),
    }));
    signal.throwIfAborted();
    this.repository.db.transaction(() => {
      for (const item of prepared)
        if (this.repository.insertEntry(item.entry, item.fingerprint))
          this.admission.apply(this.repository, item.entry.entry_id, item.plan);
    });
  }

  poll(signal?: AbortSignal): Promise<void> {
    if (this.pollFlight) return this.pollFlight;
    this.pollFlight = this.pollCycle(signal).finally(() => {
      this.pollFlight = undefined;
    });
    return this.pollFlight;
  }

  private async pollCycle(signal?: AbortSignal): Promise<void> {
    signal = signal
      ? AbortSignal.any([signal, this.controller.signal])
      : this.controller.signal;
    try {
      if (!this.gate()) return;
      await this.bootstrap();
      while (this.gate()) {
        const cursor = this.repository.cursor()!;
        const page = await this.client.entries(
          {
            order: 'id',
            direction: 'asc',
            after_entry_id: cursor,
            limit: this.config.ingestion.polling.page_size,
          },
          signal,
        );
        const ids = safeEntryIds(page);
        if (ids.some((id) => id <= cursor))
          throw new WorkError(
            'miniflux_invalid_response',
            'invalid_response',
            true,
          );
        if (!page.length) break;
        await this.pollPage(page, ids, signal);
        if (page.length < this.config.ingestion.polling.page_size) break;
      }
      this.status.poller_state = 'healthy';
      this.status.poller_reason = null;
    } catch (error) {
      this.status.poller_state = 'degraded';
      this.status.poller_reason =
        error instanceof WorkError
          ? error.detail.code
          : 'repository_unavailable';
      this.status.last_poll_failure_at = this.repository.now();
      throw error;
    }
  }

  private async pollPage(
    page: unknown[],
    ids: number[],
    signal: AbortSignal,
  ): Promise<void> {
    const outputs = this.repository.outputFeedIds();
    const normalized: PreparedEntry[] = [],
      rejected: Array<{ id: number; reason: RejectionReason }> = [];
    for (const raw of page) {
      const id = Number(recordOf(raw).id);
      if (
        outputs.has(Number(recordOf(raw).feed_id)) ||
        this.repository.entry(id)
      )
        continue;
      try {
        normalized.push(
          normalizeEntry(raw, this.detector, undefined, [
            this.config.miniflux.web_url,
            this.config.miniflux.base_url,
          ]),
        );
      } catch (error) {
        if (!(error instanceof MetadataError)) throw error;
        rejected.push({ id, reason: error.reason });
      }
    }
    await resolveLanguageBatch(normalized, {
      repository: this.repository,
      detector: this.detector,
      gate: this.gate,
      signal,
    });
    const prepared = normalized.map((item) => ({
      ...item,
      plan: this.admission.plan(item.entry, item.blockCount),
    }));
    signal.throwIfAborted();
    this.repository.db.transaction(() => {
      for (const item of prepared)
        if (this.repository.insertEntry(item.entry, item.fingerprint))
          this.admission.apply(this.repository, item.entry.entry_id, item.plan);
      this.repository.setCursor(Math.max(...ids));
    });
    for (const r of rejected) this.reject('poll', r.reason, r.id);
  }

  backfill(task: Task, signal: AbortSignal): Promise<void> {
    return runBackfill(
      task,
      AbortSignal.any([signal, this.controller.signal]),
      {
        repository: this.repository,
        client: this.client,
        detector: this.detector,
        admission: this.admission,
        gate: this.gate,
        reject: (reason, id) => this.reject('backfill', reason, id),
        proxyBaseUrls: [
          this.config.miniflux.web_url,
          this.config.miniflux.base_url,
        ],
      },
    );
  }
}
