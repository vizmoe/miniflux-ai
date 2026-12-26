import {
  compactEntrySchema,
  lastErrorSchema,
  type CompactEntry,
  type LastError,
} from '../shared/contracts/index.js';
import { WorkError } from '../shared/errors.js';
import { canonicalJson, safeId } from '../shared/primitives.js';
import type { Database } from './database.js';
import type { RepositoryObserver } from './observer.js';
import type { Entry } from './schema.js';

export interface RecoverySchedule {
  hotSince: number;
  hotBefore: number;
  warmBefore: number;
  coldBefore: number;
}

export class EntryStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
    private readonly observe: () => RepositoryObserver,
  ) {}

  entry(id: number): Entry | undefined {
    safeId.parse(id);
    return this.db.get<Entry>('SELECT * FROM entries WHERE entry_id = ?', id);
  }

  entriesInWindow(start: number, end: number): Entry[] {
    return this.db.all<Entry>(
      'SELECT * FROM entries WHERE published_at >= ? AND published_at < ? ORDER BY published_at DESC,entry_id DESC',
      start,
      end,
    );
  }

  insertEntry(input: CompactEntry, fingerprint: string | null = null): boolean {
    const data = compactEntrySchema.parse(input);
    const columns = Object.keys(data);
    const inserted =
      this.db.run(
        `INSERT INTO entries (${columns.join(',')},created_at,updated_at) VALUES (${columns.map(() => '?').join(',')},?,?) ON CONFLICT(entry_id) DO NOTHING`,
        ...Object.values(data),
        this.now(),
        this.now(),
      ).changes === 1;
    if (inserted) {
      this.db.run(
        'UPDATE entries SET source_fingerprint=? WHERE entry_id=?',
        fingerprint,
        data.entry_id,
      );
      this.db.afterCommit(() =>
        this.observe().entry(data.source_content_units),
      );
    }
    return inserted;
  }

  private recoveryTierBatch(
    where: string,
    params: unknown[],
    limit: number,
  ): Entry[] {
    const predicate = `(recovery_outcome IS NULL OR recovery_outcome<>'missing') AND ${where}`;
    const anchor = this.db.get<{ entry_id: number }>(
      `SELECT entry_id FROM entries WHERE ${predicate} ORDER BY recovery_checked_at,entry_id LIMIT 1`,
      ...params,
    );
    if (!anchor) return [];
    const tail = this.db.all<Entry>(
      `SELECT * FROM entries WHERE ${predicate} AND entry_id>=? ORDER BY entry_id LIMIT ?`,
      ...params,
      anchor.entry_id,
      limit,
    );
    if (tail.length >= limit) return tail;
    const head = this.db.all<Entry>(
      `SELECT * FROM entries WHERE ${predicate} AND entry_id<? ORDER BY entry_id LIMIT ?`,
      ...params,
      anchor.entry_id,
      limit - tail.length,
    );
    return [...tail, ...head];
  }

  recoveryCandidates(schedule: RecoverySchedule, limit: number): Entry[] {
    const tiers: Array<[string, unknown[]]> = [
      [
        'render_generation>0 AND created_at>=? AND recovery_checked_at<=?',
        [schedule.hotSince, schedule.hotBefore],
      ],
      [
        'render_generation>0 AND created_at<? AND recovery_checked_at<=?',
        [schedule.hotSince, schedule.warmBefore],
      ],
      ['render_generation=0 AND recovery_checked_at<=?', [schedule.coldBefore]],
    ];
    for (const [where, params] of tiers) {
      const batch = this.recoveryTierBatch(where, params, limit);
      if (batch.length) return batch;
    }
    return [];
  }

  checkedEntry(id: number, outcome: string): void {
    this.db.run(
      'UPDATE entries SET recovery_checked_at=?,recovery_outcome=? WHERE entry_id=?',
      this.now(),
      outcome,
      id,
    );
  }

  checkedEntries(
    updates: ReadonlyArray<{ id: number; outcome: string }>,
  ): void {
    if (!updates.length) return;
    this.db.transaction(() => {
      const checkedAt = this.now();
      for (const { id, outcome } of updates) {
        this.db.run(
          'UPDATE entries SET recovery_checked_at=?,recovery_outcome=? WHERE entry_id=?',
          checkedAt,
          outcome,
          id,
        );
      }
    });
  }

  activeRender(entryId: number): boolean {
    return Boolean(
      this.db.get(
        "SELECT id FROM tasks WHERE entry_id=? AND type='render' AND state IN ('pending','leased') LIMIT 1",
        entryId,
      ),
    );
  }

  terminalRenderError(
    entryId: number,
    renderGeneration: number,
  ): LastError | null {
    if (renderGeneration <= 0) return null;
    const row = this.db.get<{ state: string; last_error: string | null }>(
      "SELECT state, last_error FROM tasks WHERE entry_id=? AND dedup_key=? AND type='render' ORDER BY id DESC LIMIT 1",
      entryId,
      `render:${entryId}:${renderGeneration}`,
    );
    if (row?.state !== 'dead' || !row.last_error) return null;
    const parsed = lastErrorSchema.safeParse(JSON.parse(row.last_error));
    if (!parsed.success || parsed.data.retryable) return null;
    return parsed.data;
  }

  establishSourceFingerprint(id: number, fingerprint: string): void {
    this.db.run(
      'UPDATE entries SET source_fingerprint=? WHERE entry_id=? AND source_fingerprint IS NULL',
      fingerprint,
      id,
    );
  }

  acknowledgeSourceOnly(id: number, title: string): void {
    this.db.run(
      'UPDATE entries SET rendered_generation=render_generation,rendered_title=? WHERE entry_id=?',
      title,
      id,
    );
  }

  refreshSource(
    id: number,
    facts: Pick<
      CompactEntry,
      | 'source_title'
      | 'source_content_units'
      | 'primary_language'
      | 'language_confidence'
    >,
    fingerprint: string,
  ): void {
    this.db.transaction(() => {
      // Revoking ownership fences in-flight model responses and obsolete render
      // tasks. Old Artifact tokens remain available for Source projection.
      this.db.run(
        "UPDATE tasks SET state='dead',lease_owner=NULL,lease_expires_at=NULL,last_error=?,updated_at=? WHERE entry_id=? AND state IN ('pending','leased')",
        canonicalJson(
          new WorkError('source_changed', 'validation', false).detail,
        ),
        this.now(),
        id,
      );
      this.db.run(
        "UPDATE entry_feature_states SET state='failed',current_artifact_id=NULL,last_generation_task_id=NULL,skip_reason=NULL,updated_at=? WHERE entry_id=?",
        this.now(),
        id,
      );
      this.db.run(
        'UPDATE entries SET source_title=?,source_content_units=?,primary_language=?,language_confidence=?,source_fingerprint=?,source_revision=source_revision+1,updated_at=? WHERE entry_id=?',
        facts.source_title,
        facts.source_content_units,
        facts.primary_language,
        facts.language_confidence,
        fingerprint,
        this.now(),
        id,
      );
    });
  }

  dueSummaryEntryIds(scheduledOnly: boolean): number[] {
    return this.db
      .all<{ entry_id: number }>(
        scheduledOnly
          ? "SELECT entry_id FROM entry_feature_states WHERE kind='summary' AND state='scheduled' ORDER BY created_at,entry_id"
          : "SELECT entry_id FROM entry_feature_states WHERE kind='summary' AND current_artifact_id IS NULL ORDER BY created_at,entry_id",
      )
      .map((row) => row.entry_id);
  }
}
