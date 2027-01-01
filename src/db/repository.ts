import {
  digestPayloadSchema,
  generatePayloadSchema,
  type Admission,
  type Artifact,
  type ArtifactInput,
  type BackfillProgress,
  type Binding,
  type CompactEntry,
  type DigestStats,
  type FeatureKind,
  type GeneratePayload,
  type RetryPolicy,
  type SummaryPayload,
  type TaskPayload,
  type TaskType,
} from '../shared/contracts/index.js';
import { ApiError, WorkError } from '../shared/errors.js';
import { ArtifactStore } from './artifacts.js';
import type { Database } from './database.js';
import { EntryStore, type RecoverySchedule } from './entries.js';
import { runMaintenance, type MaintenanceResult } from './maintenance.js';
import { MetricsQueries } from './metrics-queries.js';
import { noopObserver, type RepositoryObserver } from './observer.js';
import type { Entry, FeatureState } from './schema.js';
import { ServiceStateStore } from './state.js';
import {
  TaskOperations,
  type ActionableDeadFilter,
} from './task-operations.js';
import {
  backoff,
  narrowGeneratePayload,
  TaskStore,
  type Task,
} from './tasks.js';

export { compactEntrySchema } from '../shared/contracts/index.js';
export type {
  Admission,
  Artifact,
  ArtifactInput,
  CompactEntry,
  RequeueReason,
} from '../shared/contracts/index.js';
export { backoff, type Task } from './tasks.js';
export type { RecoverySchedule } from './entries.js';

export class Repository {
  observe: RepositoryObserver = noopObserver();
  private readonly entries: EntryStore;
  private readonly state: ServiceStateStore;
  private readonly artifactStore: ArtifactStore;
  private readonly tasks: TaskStore;
  private readonly taskOps: TaskOperations;
  private readonly metrics: MetricsQueries;

  constructor(
    readonly db: Database,
    readonly now: () => number = Date.now,
  ) {
    const getObserver = () => this.observe;
    this.entries = new EntryStore(db, now, getObserver);
    this.state = new ServiceStateStore(db, now);
    this.artifactStore = new ArtifactStore(db, now, getObserver);
    this.tasks = new TaskStore(db, now, getObserver, this.artifactStore);
    this.taskOps = new TaskOperations(db, now, this.tasks, this.artifactStore);
    this.metrics = new MetricsQueries(db);
  }

  entry(id: number): Entry | undefined {
    return this.entries.entry(id);
  }
  entriesInWindow(start: number, end: number): Entry[] {
    return this.entries.entriesInWindow(start, end);
  }
  insertEntry(input: CompactEntry, fingerprint: string | null = null): boolean {
    return this.entries.insertEntry(input, fingerprint);
  }
  recoveryCandidates(schedule: RecoverySchedule, limit: number): Entry[] {
    return this.entries.recoveryCandidates(schedule, limit);
  }
  checkedEntry(id: number, outcome: string): void {
    this.entries.checkedEntry(id, outcome);
  }
  checkedEntries(
    updates: ReadonlyArray<{ id: number; outcome: string }>,
  ): void {
    this.entries.checkedEntries(updates);
  }
  activeRender(entryId: number): boolean {
    return this.entries.activeRender(entryId);
  }
  terminalRenderError(entryId: number, renderGeneration: number) {
    return this.entries.terminalRenderError(entryId, renderGeneration);
  }
  establishSourceFingerprint(id: number, fingerprint: string): void {
    this.entries.establishSourceFingerprint(id, fingerprint);
  }
  acknowledgeSourceOnly(id: number, title: string): void {
    this.entries.acknowledgeSourceOnly(id, title);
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
    this.entries.refreshSource(id, facts, fingerprint);
  }
  dueSummaryEntryIds(scheduledOnly: boolean): number[] {
    return this.entries.dueSummaryEntryIds(scheduledOnly);
  }

  binding(): Binding | undefined {
    return this.state.binding();
  }
  bind(value: Binding, expected?: Binding): void {
    this.state.bind(value, expected);
  }
  cursor(): number | undefined {
    return this.state.cursor();
  }
  setCursor(value: number): void {
    this.state.setCursor(value);
  }
  outputFeedIds(): Set<number> {
    return this.state.outputFeedIds();
  }

  featureStates(entryId: number): FeatureState[] {
    return this.artifactStore.featureStates(entryId);
  }
  artifacts(entryId: number): Artifact[] {
    return this.artifactStore.artifacts(entryId);
  }
  currentArtifacts(entryId: number): Artifact[] {
    return this.artifactStore.currentArtifacts(entryId);
  }
  readySummary(
    entryId: number,
    outputLanguage: string,
  ): SummaryPayload | undefined {
    return this.artifactStore.readySummary(entryId, outputLanguage);
  }

  activeGeneration(entryId: number): Task | undefined {
    return this.tasks.activeGeneration(entryId);
  }
  task(id: number): Task | undefined {
    return this.tasks.task(id);
  }
  listTasks(filter?: Parameters<TaskStore['listTasks']>[0]): Task[] {
    return this.tasks.listTasks(filter);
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
    return this.tasks.createTask(
      type,
      key,
      entryId,
      payload,
      progress,
      attempts,
      runAfter,
    );
  }
  narrowPayload(
    payload: GeneratePayload,
    kinds: FeatureKind[],
  ): GeneratePayload {
    return narrowGeneratePayload(payload, kinds);
  }
  requestRender(entryId: number, retry: RetryPolicy): Task {
    return this.tasks.requestRender(entryId, retry);
  }
  assertOwner(task: Task): void {
    this.tasks.assertOwner(task);
  }
  claim(concurrency: number, leaseMs: number): Task | undefined {
    return this.tasks.claim(concurrency, leaseMs);
  }
  nextDelayedRunAfter(): number | null {
    return this.tasks.nextDelayedRunAfter();
  }
  renew(task: Task, leaseMs: number): void {
    this.tasks.renew(task, leaseMs);
  }
  settle(
    task: Task,
    outcome: 'done' | WorkError,
    digestDelta?: DigestStats,
  ): void {
    this.db.transaction(() => {
      this.tasks.assertOwner(task);
      if (digestDelta)
        this.taskOps.addDigestStats(
          digestPayloadSchema.parse(task.payload).digest_run_id,
          digestDelta,
        );
      this.tasks.settle(task, outcome);
    });
  }
  reap(): number {
    return this.tasks.reap();
  }
  completeRender(task: Task, generation: number, title?: string): void {
    this.taskOps.completeRender(task, generation, title);
  }
  updateBackfill(
    task: Task,
    progress: BackfillProgress,
    admissions: () => void,
  ): void {
    this.taskOps.updateBackfill(task, progress, admissions);
  }
  addDigestStats(runId: number, delta: DigestStats): void {
    this.taskOps.addDigestStats(runId, delta);
  }
  requeueReason(task: Task) {
    return this.taskOps.requeueReason(task);
  }
  partitionBusy(job: string, partition: string): boolean {
    return this.taskOps.partitionBusy(job, partition);
  }
  requeue(id: number): Task {
    return this.taskOps.requeue(id);
  }
  listActionableDead(filter?: ActionableDeadFilter): Task[] {
    return this.taskOps.listActionableDead(filter);
  }
  requeueActionable(filter?: ActionableDeadFilter): Task[] {
    return this.taskOps.requeueActionable(filter);
  }
  safeTask(task: Task) {
    return this.taskOps.safeTask(task);
  }

  inflightTaskCount(type: TaskType): number {
    return this.metrics.inflightTasks(type);
  }
  renderPendingCount(): number {
    return this.metrics.renderPendingEntries();
  }
  runMaintenance(retentionMs?: number, batchLimit?: number): MaintenanceResult {
    return runMaintenance(this.db, this.now(), retentionMs, batchLimit);
  }

  admit(
    entryId: number,
    decisions: Admission[],
    payload: GeneratePayload | null,
    onlyMissing = false,
    retryPolicy?: RetryPolicy,
  ): { admitted: boolean; task: Task | null } {
    return this.db.transaction(() => {
      const prior = this.artifactStore.featureStates(entryId);
      const allowed = decisions.filter(
        (d) => !onlyMissing || !prior.some((p) => p.kind === d.kind),
      );
      const due = allowed
        .filter((d) => d.state === 'pending')
        .map((d) => d.kind);
      if (allowed.length && this.tasks.activeGeneration(entryId))
        throw new ApiError(409, 'generation_in_progress');
      const removed = this.artifactStore.admitFeatures(entryId, allowed, prior);
      let task: Task | null = null;
      if (due.length) {
        if (!payload) throw new Error('generation_snapshot_required');
        task = this.tasks.createTask(
          'generate_artifacts',
          `generate:${entryId}`,
          entryId,
          narrowGeneratePayload(payload, due),
        );
        this.artifactStore.linkGenerationTask(entryId, due, task.id);
      }
      if (removed) {
        const retry = retryPolicy ?? payload?.retry_policy;
        if (!retry) throw new Error('render_retry_policy_required');
        this.tasks.requestRender(entryId, retry);
      }
      return { admitted: allowed.length > 0, task };
    });
  }

  completeGeneration(
    task: Task,
    inputs: ArtifactInput[],
    failures: Partial<Record<FeatureKind, WorkError>>,
  ): void {
    this.db.transaction(() => {
      this.tasks.assertOwner(task);
      const payload = generatePayloadSchema.parse(task.payload);
      const requested = new Set(payload.requested_features);
      if (
        new Set(inputs.map((a) => a.kind)).size !== inputs.length ||
        inputs.some((a) => !requested.has(a.kind))
      )
        throw new Error('invalid_generation_result');
      if (
        !inputs.length &&
        payload.requested_features.every((kind) => failures[kind]) &&
        new Set(
          payload.requested_features.map(
            (kind) => failures[kind]!.detail.retryable,
          ),
        ).size === 1
      ) {
        const first = failures[payload.requested_features[0]!]!;
        this.tasks.settle(
          task,
          new WorkError(
            first.detail.code,
            first.detail.failure_class,
            first.detail.retryable,
            Math.max(
              ...payload.requested_features.map(
                (kind) => failures[kind]!.retryAfterMs,
              ),
            ),
            first.detail,
          ),
        );
        return;
      }
      const { retryKinds, terminalKinds } =
        this.artifactStore.saveGenerationMembers(
          task.entry_id!,
          task.id,
          task.attempts,
          payload,
          inputs,
          failures,
        );
      this.tasks.settle(task, 'done');
      if (inputs.length)
        this.tasks.requestRender(task.entry_id!, payload.retry_policy);
      // Every failed member retains its own resumable lineage, even when the
      // joint task is done because its sibling installed an Artifact.
      for (const kind of terminalKinds) {
        const terminal = this.tasks.createTask(
          'generate_artifacts',
          task.dedup_key,
          task.entry_id,
          narrowGeneratePayload(payload, [kind]),
          null,
          task.attempts,
        );
        this.tasks.deadPending(terminal, failures[kind]!.detail);
        this.artifactStore.linkGenerationTask(
          task.entry_id!,
          [kind],
          terminal.id,
        );
      }
      if (retryKinds.length) {
        const allDeferred = retryKinds.every(
          (k) => failures[k]!.detail.code === 'ai_providers_unavailable',
        );
        const nextAttempts = allDeferred
          ? Math.max(0, task.attempts - 1)
          : task.attempts;
        const next = this.tasks.createTask(
          'generate_artifacts',
          task.dedup_key,
          task.entry_id,
          narrowGeneratePayload(payload, retryKinds),
          null,
          nextAttempts,
          this.now() +
            Math.max(
              allDeferred ? 1000 : backoff(payload.retry_policy, nextAttempts),
              ...retryKinds.map((k) => failures[k]!.retryAfterMs),
            ),
        );
        this.artifactStore.linkGenerationTask(
          task.entry_id!,
          retryKinds,
          next.id,
        );
      }
      // Terminal member diagnostics belong to the completed lineage when its sibling succeeded.
      const failed = payload.requested_features
        .map((k) => failures[k])
        .find(Boolean);
      if (failed) this.tasks.recordLastError(task.id, failed.detail);
    });
  }
}
