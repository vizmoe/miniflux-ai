import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FOREGROUND_RESERVED_SLOTS, TASK_STATES } from '../shared/constants.js';
import {
  backfillProgressSchema,
  digestPayloadSchema,
  digestStatsSchema,
  generatePayloadSchema,
  lastErrorSchema,
  retryPolicyOf,
  taskSchemas,
  type BackfillProgress,
  type DigestStats,
  type FeatureKind,
  type GeneratePayload,
  type LastError,
  type RetryPolicy,
  type TaskPayload,
  type TaskType,
} from '../shared/contracts/index.js';
import { LeaseLost, WorkError } from '../shared/errors.js';
import { canonicalJson } from '../shared/primitives.js';
import { mergeDigestStats } from '../shared/stats.js';
import type { ArtifactStore } from './artifacts.js';
import type { Database } from './database.js';
import type { RepositoryObserver } from './observer.js';
import type { tasks } from './schema.js';

type TaskRow = typeof tasks.$inferSelect;
export type Task = Omit<
  TaskRow,
  'type' | 'payload' | 'progress' | 'last_error' | 'state'
> & {
  type: TaskType;
  payload: TaskPayload;
  progress: BackfillProgress | null;
  last_error: LastError | null;
  state: (typeof TASK_STATES)[number];
};

export function backoff(
  policy: RetryPolicy,
  attempts: number,
  random = Math.random(),
): number {
  return Math.min(
    policy.initial_delay_ms *
      policy.multiplier ** (attempts - 1) *
      (1 - policy.jitter_ratio + 2 * policy.jitter_ratio * random),
    policy.max_delay_ms,
  );
}

export function narrowGeneratePayload(
  payload: GeneratePayload,
  kinds: FeatureKind[],
): GeneratePayload {
  return generatePayloadSchema.parse({
    schema_version: 1,
    requested_features: ['translation', 'summary'].filter((k) =>
      kinds.includes(k as FeatureKind),
    ),
    ai: payload.ai,
    retry_policy: payload.retry_policy,
    ...(kinds.includes('translation')
      ? { translation: payload.translation }
      : {}),
    ...(kinds.includes('summary') ? { summary: payload.summary } : {}),
  });
}

export class TaskStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
    private readonly observe: () => RepositoryObserver,
    private readonly artifacts: ArtifactStore,
  ) {}

  private decodeTask(row: TaskRow | undefined): Task | undefined {
    if (!row) return undefined;
    const type = row.type as TaskType;
    if (!(type in taskSchemas)) throw new Error('invalid_task_type');
    return {
      ...row,
      type,
      state: z.enum(TASK_STATES).parse(row.state),
      payload: taskSchemas[type].parse(JSON.parse(row.payload)),
      progress:
        row.progress === null
          ? null
          : backfillProgressSchema.parse(JSON.parse(row.progress)),
      last_error:
        row.last_error === null
          ? null
          : lastErrorSchema.parse(JSON.parse(row.last_error)),
    };
  }

  activeGeneration(entryId: number): Task | undefined {
    return this.decodeTask(
      this.db.get<TaskRow>(
        "SELECT * FROM tasks WHERE type = 'generate_artifacts' AND entry_id = ? AND state IN ('pending','leased')",
        entryId,
      ),
    );
  }

  task(id: number): Task | undefined {
    return this.decodeTask(
      this.db.get<TaskRow>('SELECT * FROM tasks WHERE id = ?', id),
    );
  }

  listTasks(
    filter: {
      state?: string;
      type?: string;
      entry_id?: number;
      limit?: number;
      before_id?: number;
    } = {},
  ): Task[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    for (const key of ['state', 'type', 'entry_id'] as const)
      if (filter[key] !== undefined) {
        clauses.push(`${key} = ?`);
        params.push(filter[key]);
      }
    if (filter.before_id !== undefined) {
      clauses.push('id < ?');
      params.push(filter.before_id);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return this.db
      .all<TaskRow>(
        `SELECT * FROM tasks ${where} ORDER BY id DESC LIMIT ?`,
        ...params,
        filter.limit ?? 100,
      )
      .map((r) => this.decodeTask(r)!);
  }

  createTask(
    type: TaskType,
    key: string,
    entryId: number | null,
    payload: TaskPayload,
    progress: BackfillProgress | null = null,
    attempts = 0,
    runAfter = this.now(),
  ): Task {
    const parsed = taskSchemas[type].parse(payload);
    const result = this.db.run(
      'INSERT INTO tasks(type,dedup_key,entry_id,payload,progress,state,priority,attempts,run_after,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      type,
      key,
      entryId,
      canonicalJson(parsed),
      progress === null
        ? null
        : canonicalJson(backfillProgressSchema.parse(progress)),
      'pending',
      ['generate_artifacts', 'render'].includes(type) ? 100 : 0,
      attempts,
      Math.ceil(runAfter),
      this.now(),
      this.now(),
    );
    this.notifyQueued();
    return this.task(Number(result.lastInsertRowid))!;
  }

  notifyQueued(): void {
    this.db.afterCommit(() => this.observe().taskQueued?.());
  }

  nextDelayedRunAfter(now = this.now()): number | null {
    const row = this.db.get<{ next: number | null }>(
      "SELECT min(run_after) AS next FROM tasks WHERE state='pending' AND run_after > ?",
      now,
    );
    return row?.next ?? null;
  }

  private hasDuePending(now: number): boolean {
    return Boolean(
      this.db.get(
        "SELECT 1 FROM tasks WHERE state='pending' AND run_after <= ? LIMIT 1",
        now,
      ),
    );
  }

  requestRender(entryId: number, retry: RetryPolicy): Task {
    return this.db.transaction(() => {
      const row = this.db.get<{ render_generation: number }>(
        'UPDATE entries SET render_generation=render_generation+1,updated_at=? WHERE entry_id=? RETURNING render_generation',
        this.now(),
        entryId,
      );
      if (!row) throw new Error('entry_not_found');
      return this.createTask(
        'render',
        `render:${entryId}:${row.render_generation}`,
        entryId,
        {
          schema_version: 1,
          render_generation: row.render_generation,
          retry_policy: retry,
        },
      );
    });
  }

  assertOwner(task: Task): void {
    if (
      !task.lease_owner ||
      !this.db.get(
        "SELECT id FROM tasks WHERE id=? AND state='leased' AND lease_owner=?",
        task.id,
        task.lease_owner,
      )
    )
      throw new LeaseLost();
  }

  claim(concurrency: number, leaseMs: number): Task | undefined {
    // Fast read-only probe avoids acquiring a BEGIN IMMEDIATE write lock on an empty queue.
    if (!this.hasDuePending(this.now())) return undefined;
    return this.db.transaction(() => {
      const active = this.db.get<{ total: number; background: number }>(
        "SELECT count(*) AS total,coalesce(sum(priority=0),0) AS background FROM tasks WHERE state='leased'",
      )!;
      if (active.total >= concurrency) return undefined;
      const row = this.db.get<TaskRow>(
        "SELECT * FROM tasks WHERE state='pending' AND run_after<=? AND (priority=100 OR (priority=0 AND ? < ?)) ORDER BY priority DESC,(type='render') DESC,created_at ASC,id ASC LIMIT 1",
        this.now(),
        active.background,
        concurrency - FOREGROUND_RESERVED_SLOTS,
      );
      const task = this.decodeTask(row);
      if (!task) return undefined;
      if (task.attempts >= retryPolicyOf(task.payload).max_attempts) {
        this.deadPending(
          task,
          new WorkError('attempts_exhausted', 'validation', false).detail,
        );
        return undefined;
      }
      if (task.type === 'generate_artifacts') {
        const p = generatePayloadSchema.parse(task.payload);
        const states = this.artifacts.featureStates(task.entry_id!);
        if (
          p.requested_features.some(
            (k) =>
              !states.some(
                (s) =>
                  s.kind === k &&
                  s.state === 'pending' &&
                  s.last_generation_task_id === task.id,
              ),
          )
        ) {
          this.deadPending(
            task,
            new WorkError('task_superseded', 'validation', false).detail,
          );
          return undefined;
        }
      }
      const claimed = this.decodeTask(
        this.db.get<TaskRow>(
          "UPDATE tasks SET state='leased',attempts=attempts+1,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND state='pending' RETURNING *",
          randomUUID(),
          this.now() + leaseMs,
          this.now(),
          task.id,
        ),
      )!;
      if (task.type === 'generate_artifacts')
        this.artifacts.markTaskProcessing(
          task.id,
          generatePayloadSchema.parse(task.payload).requested_features,
        );
      if (task.type === 'digest') {
        const runId = digestPayloadSchema.parse(task.payload).digest_run_id;
        if (
          this.db.run(
            "UPDATE digest_runs SET state='running',updated_at=? WHERE id=? AND state='pending' AND output_feed_id IS NOT NULL",
            this.now(),
            runId,
          ).changes !== 1
        )
          throw new Error('invalid_digest_claim');
      }
      return claimed;
    });
  }

  renew(task: Task, leaseMs: number): void {
    if (
      this.db.run(
        "UPDATE tasks SET lease_expires_at=? WHERE id=? AND state='leased' AND lease_owner=?",
        this.now() + leaseMs,
        task.id,
        task.lease_owner,
      ).changes !== 1
    )
      throw new LeaseLost();
  }

  updateRelated(task: Task, terminal: boolean, tombstoned = false): void {
    if (task.type === 'generate_artifacts') {
      this.artifacts.updateGenerationRelated(
        task.entry_id!,
        task.id,
        terminal ? 'failed' : 'pending',
      );
      return;
    }
    if (task.type !== 'digest') return;
    let state = terminal ? 'failed' : 'pending';
    if (tombstoned) state = 'tombstoned';
    if (terminal) {
      const run = this.db.get<{ job_id: string; partition_key: string }>(
        'SELECT w.job_id,r.partition_key FROM digest_runs r JOIN digest_windows w ON w.id=r.digest_window_id WHERE r.id=?',
        digestPayloadSchema.parse(task.payload).digest_run_id,
      )!;
      this.db.afterCommit(() =>
        this.observe().digest(run.job_id, run.partition_key, state),
      );
    }
    this.db.run(
      'UPDATE digest_runs SET state=?,updated_at=? WHERE id=?',
      state,
      this.now(),
      digestPayloadSchema.parse(task.payload).digest_run_id,
    );
  }

  deadPending(task: Task, error: LastError): void {
    this.db.run(
      "UPDATE tasks SET state='dead',last_error=?,updated_at=? WHERE id=? AND state='pending'",
      canonicalJson(lastErrorSchema.parse(error)),
      this.now(),
      task.id,
    );
    this.updateRelated(task, true);
    this.db.afterCommit(() => this.observe().task(task.type, 'dead', 0));
  }

  settle(
    task: Task,
    outcome: 'done' | WorkError,
    digestDelta?: DigestStats,
  ): void {
    this.db.transaction(() => {
      this.assertOwner(task);
      if (digestDelta)
        this.addDigestStats(
          digestPayloadSchema.parse(task.payload).digest_run_id,
          digestDelta,
        );
      const terminal =
        outcome === 'done' ||
        !outcome.detail.retryable ||
        task.attempts >= retryPolicyOf(task.payload).max_attempts;
      let state = terminal ? 'dead' : 'pending';
      if (outcome === 'done') state = 'done';
      const after =
        outcome === 'done'
          ? this.now()
          : this.now() +
            Math.max(
              backoff(retryPolicyOf(task.payload), task.attempts),
              outcome.retryAfterMs,
            );
      this.db.run(
        'UPDATE tasks SET state=?,run_after=?,lease_owner=NULL,lease_expires_at=NULL,last_error=?,updated_at=? WHERE id=? AND lease_owner=?',
        state,
        Math.ceil(after),
        outcome === 'done' ? null : canonicalJson(outcome.detail),
        this.now(),
        task.id,
        task.lease_owner,
      );
      if (outcome !== 'done')
        this.updateRelated(
          task,
          terminal,
          outcome.detail.failure_class === 'tombstoned',
        );
      if (state === 'pending') this.notifyQueued();
      this.db.afterCommit(() =>
        this.observe().task(
          task.type,
          state,
          Math.max(0, this.now() - task.updated_at),
        ),
      );
    });
  }

  reap(): number {
    return this.db.transaction(() => {
      const expired = this.db.all<TaskRow>(
        "SELECT * FROM tasks WHERE state='leased' AND lease_expires_at<=?",
        this.now(),
      );
      for (const row of expired)
        this.settle(
          this.decodeTask(row)!,
          new WorkError('lease_expired', 'timeout', true),
        );
      return expired.length;
    });
  }

  recordLastError(taskId: number, detail: LastError): void {
    this.db.run(
      'UPDATE tasks SET last_error=? WHERE id=?',
      canonicalJson(detail),
      taskId,
    );
  }

  addDigestStats(runId: number, delta: DigestStats): void {
    digestStatsSchema.parse(delta);
    const row = this.db.get<{ ai_stats: string }>(
      'SELECT ai_stats FROM digest_runs WHERE id=?',
      runId,
    );
    if (!row) throw new Error('digest_run_not_found');
    const total = mergeDigestStats(
      digestStatsSchema.parse(JSON.parse(row.ai_stats)),
      delta,
    );
    this.db.run(
      'UPDATE digest_runs SET ai_stats=? WHERE id=?',
      canonicalJson(digestStatsSchema.parse(total)),
      runId,
    );
  }
}
