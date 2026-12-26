import {
  backfillProgressSchema,
  digestPayloadSchema,
  generatePayloadSchema,
  type BackfillProgress,
  type RequeueReason,
} from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import { canonicalJson } from '../shared/primitives.js';
import type { ArtifactStore } from './artifacts.js';
import type { Database } from './database.js';
import type { Task, TaskStore } from './tasks.js';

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

  requeue(id: number): Task {
    return this.db.transaction(() => {
      const task = this.tasks.task(id);
      if (!task) throw new ApiError(404, 'task_not_found');
      const reason = this.requeueReason(task);
      if (reason) {
        const { code, ...rest } = reason;
        throw new ApiError(409, code, rest);
      }
      this.db.run(
        "UPDATE tasks SET state='pending',attempts=0,run_after=?,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=?",
        this.now(),
        this.now(),
        id,
      );
      this.tasks.updateRelated(task, false);
      if (task.type === 'generate_artifacts')
        this.artifacts.requeueFailedFeatures(task.entry_id!, id);
      this.tasks.notifyQueued();
      return this.tasks.task(id)!;
    });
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
