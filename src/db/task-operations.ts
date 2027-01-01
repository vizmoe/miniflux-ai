import {
  backfillProgressSchema,
  digestPayloadSchema,
  digestStatsSchema,
  generatePayloadSchema,
  type BackfillProgress,
  type DigestStats,
  type RequeueReason,
} from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import { canonicalJson } from '../shared/primitives.js';
import { mergeDigestStats } from '../shared/stats.js';
import type { ArtifactStore } from './artifacts.js';
import type { Database } from './database.js';
import type { Task, TaskStore } from './tasks.js';

export const ACTIONABLE_DEAD_SQL = `t.state = 'dead' AND (
  (t.type = 'generate_artifacts'
    AND EXISTS (
      SELECT 1 FROM entry_feature_states f
      WHERE f.entry_id = t.entry_id
        AND f.last_generation_task_id = t.id
        AND f.state = 'failed'
    )
    AND NOT EXISTS (
      SELECT 1 FROM entry_feature_states f
      WHERE f.entry_id = t.entry_id
        AND f.last_generation_task_id = t.id
        AND f.state <> 'failed'
    )
    AND NOT EXISTS (
      SELECT 1 FROM tasks a
      WHERE a.type = 'generate_artifacts'
        AND a.entry_id = t.entry_id
        AND a.state IN ('pending', 'leased')
    )
  )
  OR (t.type = 'render'
    AND EXISTS (
      SELECT 1 FROM entries e
      WHERE e.entry_id = t.entry_id
        AND e.rendered_generation < e.render_generation
        AND t.dedup_key = 'render:' || e.entry_id || ':' || e.render_generation
    )
    AND NOT EXISTS (
      SELECT 1 FROM tasks a
      WHERE a.type = 'render'
        AND a.entry_id = t.entry_id
        AND a.state IN ('pending', 'leased')
    )
  )
  OR (t.type = 'digest'
    AND EXISTS (
      SELECT 1 FROM digest_runs r
      JOIN digest_windows w ON w.id = r.digest_window_id
      WHERE r.id = json_extract(t.payload, '$.digest_run_id')
        AND r.state = 'failed'
        AND NOT EXISTS (
          SELECT 1 FROM tasks a
          JOIN digest_runs ar ON ar.id = json_extract(a.payload, '$.digest_run_id')
          JOIN digest_windows aw ON aw.id = ar.digest_window_id
          WHERE a.type = 'digest'
            AND a.state IN ('pending', 'leased')
            AND aw.job_id = w.job_id
            AND ar.partition_key = r.partition_key
        )
    )
  )
  OR t.type = 'ingest_backfill'
)`;

export interface ActionableDeadFilter {
  type?: string;
  entry_id?: number;
  errorCodes?: readonly string[];
  sinceMs?: number;
  before_id?: number;
  limit?: number;
}

export class TaskOperations {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
    private readonly tasks: TaskStore,
    private readonly artifacts: ArtifactStore,
  ) {}

  completeRender(task: Task, generation: number, title?: string): void {
    this.db.transaction(() => {
      this.tasks.assertOwner(task);
      if (
        this.db.run(
          'UPDATE entries SET rendered_generation=?,rendered_at=?,updated_at=? WHERE entry_id=? AND render_generation=? AND rendered_generation<?',
          generation,
          this.now(),
          this.now(),
          task.entry_id,
          generation,
          generation,
        ).changes !== 1
      )
        throw new Error('render_generation_changed');
      if (title !== undefined)
        this.db.run(
          'UPDATE entries SET rendered_title=? WHERE entry_id=?',
          title,
          task.entry_id,
        );
      this.tasks.settle(task, 'done');
    });
  }

  updateBackfill(
    task: Task,
    progress: BackfillProgress,
    admissions: () => void,
  ): void {
    this.db.transaction(() => {
      this.tasks.assertOwner(task);
      admissions();
      this.db.run(
        'UPDATE tasks SET progress=?,updated_at=? WHERE id=? AND lease_owner=?',
        canonicalJson(backfillProgressSchema.parse(progress)),
        this.now(),
        task.id,
        task.lease_owner,
      );
    });
  }

  partitionBusy(job: string, partition: string): boolean {
    return Boolean(
      this.db.get(
        "SELECT t.id FROM tasks t JOIN digest_runs r ON r.id=json_extract(t.payload,'$.digest_run_id') JOIN digest_windows w ON w.id=r.digest_window_id WHERE t.type='digest' AND t.state IN ('pending','leased') AND w.job_id=? AND r.partition_key=? LIMIT 1",
        job,
        partition,
      ),
    );
  }

  requeueReason(task: Task): RequeueReason | null {
    if (task.state !== 'dead') return { code: 'task_not_dead' };
    if (task.type === 'generate_artifacts') {
      if (this.tasks.activeGeneration(task.entry_id!))
        return { code: 'generation_in_progress' };
      const states = this.artifacts.featureStates(task.entry_id!);
      for (const kind of generatePayloadSchema.parse(task.payload)
        .requested_features)
        if (
          !states.some(
            (s) =>
              s.kind === kind &&
              s.state === 'failed' &&
              s.last_generation_task_id === task.id,
          )
        )
          return {
            code: 'task_superseded',
            reason: 'feature_superseded',
            feature: kind,
          };
    }
    if (task.type === 'render') {
      const entry = this.db.get<{
        render_generation: number;
        rendered_generation: number;
      }>(
        'SELECT render_generation,rendered_generation FROM entries WHERE entry_id=?',
        task.entry_id,
      );
      if (
        !entry ||
        entry.rendered_generation >= entry.render_generation ||
        task.dedup_key !== `render:${task.entry_id}:${entry.render_generation}`
      )
        return { code: 'task_superseded', reason: 'render_superseded' };
      if (
        this.db.get(
          "SELECT id FROM tasks WHERE type='render' AND entry_id=? AND state IN ('pending','leased') LIMIT 1",
          task.entry_id,
        )
      )
        return { code: 'render_in_progress' };
    }
    if (task.type === 'digest') {
      const runId = digestPayloadSchema.parse(task.payload).digest_run_id;
      const run = this.db.get<{
        state: string;
        partition_key: string;
        job_id: string;
      }>(
        'SELECT r.state,r.partition_key,w.job_id FROM digest_runs r JOIN digest_windows w ON w.id=r.digest_window_id WHERE r.id=?',
        runId,
      );
      if (run?.state !== 'failed')
        return { code: 'task_superseded', reason: 'run_tombstoned' };
      if (this.partitionBusy(run.job_id, run.partition_key))
        return { code: 'digest_partition_busy' };
    }
    return null;
  }

  private requeueInTx(task: Task): Task {
    this.db.run(
      "UPDATE tasks SET state='pending',attempts=0,run_after=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?",
      this.now(),
      this.now(),
      task.id,
    );
    this.tasks.updateRelated(task, false);
    if (task.type === 'generate_artifacts')
      this.artifacts.requeueFailedFeatures(task.entry_id!, task.id);
    this.tasks.notifyQueued();
    return this.tasks.task(task.id)!;
  }

  requeue(id: number): Task {
    return this.db.transaction(() => {
      const task = this.tasks.task(id);
      if (!task) throw new ApiError(404, 'task_not_found');
      const reason = this.requeueReason(task);
      if (reason) {
        const { code, ...rest } = reason;
        throw new ApiError(409, code, rest);
      }
      return this.requeueInTx(task);
    });
  }

  listActionableDead(filter: ActionableDeadFilter = {}): Task[] {
    const clauses: string[] = [ACTIONABLE_DEAD_SQL];
    const params: unknown[] = [];
    if (filter.type !== undefined) {
      clauses.push('t.type = ?');
      params.push(filter.type);
    }
    if (filter.entry_id !== undefined) {
      clauses.push('t.entry_id = ?');
      params.push(filter.entry_id);
    }
    if (filter.errorCodes !== undefined) {
      if (!filter.errorCodes.length) return [];
      clauses.push(
        `json_extract(t.last_error, '$.code') IN (${filter.errorCodes.map(() => '?').join(',')})`,
      );
      params.push(...filter.errorCodes);
    }
    if (filter.sinceMs !== undefined) {
      clauses.push('t.updated_at >= ?');
      params.push(filter.sinceMs);
    }
    if (filter.before_id !== undefined) {
      clauses.push('t.id < ?');
      params.push(filter.before_id);
    }
    const limit = filter.limit ?? 100;
    const rows = this.db.all<{ id: number }>(
      `SELECT t.id FROM tasks t WHERE ${clauses.join(' AND ')} ORDER BY t.id DESC LIMIT ?`,
      ...params,
      limit,
    );
    const result: Task[] = [];
    for (const row of rows) {
      const task = this.tasks.task(row.id);
      if (task && this.requeueReason(task) === null) result.push(task);
    }
    return result;
  }

  requeueActionable(filter: ActionableDeadFilter = {}): Task[] {
    return this.db.transaction(() => {
      const candidates = this.listActionableDead(filter);
      const requeued: Task[] = [];
      for (const task of candidates) {
        const fresh = this.tasks.task(task.id);
        if (!fresh || this.requeueReason(fresh) !== null) continue;
        requeued.push(this.requeueInTx(fresh));
      }
      return requeued;
    });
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

  safeTask(task: Task) {
    const { payload: _payload, progress: _progress, ...safe } = task;
    return {
      ...safe,
      requeueable: this.requeueReason(task) === null,
      requeue_reason: this.requeueReason(task),
    };
  }
}
