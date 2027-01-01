import { randomBytes } from 'node:crypto';
import { ARTIFACT_MARKER_TOKEN_BYTES } from '../shared/constants.js';
import {
  artifactStatsSchema,
  summaryArtifactSchema,
  summaryRenderSchema,
  translationArtifactSchema,
  translationRenderSchema,
  type Admission,
  type Artifact,
  type ArtifactInput,
  type FeatureKind,
  type GeneratePayload,
  type SummaryPayload,
} from '../shared/contracts/index.js';
import { LeaseLost, type WorkError } from '../shared/errors.js';
import { canonicalJson } from '../shared/primitives.js';
import type { Database } from './database.js';
import type { RepositoryObserver } from './observer.js';
import type { artifacts, FeatureState } from './schema.js';

type ArtifactRow = typeof artifacts.$inferSelect;

export class ArtifactStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
    private readonly observe: () => RepositoryObserver,
  ) {}

  featureChanged(kind: string, state: string): void {
    this.db.afterCommit(() =>
      this.observe().feature(kind as FeatureKind, state),
    );
  }

  featureStates(entryId: number): FeatureState[] {
    return this.db.all<FeatureState>(
      'SELECT * FROM entry_feature_states WHERE entry_id = ? ORDER BY kind DESC',
      entryId,
    );
  }

  admitFeatures(
    entryId: number,
    allowed: Admission[],
    prior: FeatureState[],
  ): boolean {
    let removed = false;
    for (const d of allowed) {
      const old = prior.find((p) => p.kind === d.kind);
      if (old?.state !== d.state) this.featureChanged(d.kind, d.state);
      if (d.state === 'skipped' && old?.current_artifact_id) removed = true;
      this.db.run(
        `INSERT INTO entry_feature_states(entry_id,kind,state,current_artifact_id,last_generation_task_id,skip_reason,created_at,updated_at) VALUES(?,?,?,NULL,NULL,?,?,?) ON CONFLICT(entry_id,kind) DO UPDATE SET state=excluded.state,skip_reason=excluded.skip_reason,current_artifact_id=CASE WHEN excluded.state IN ('skipped','scheduled') THEN NULL ELSE entry_feature_states.current_artifact_id END,updated_at=excluded.updated_at`,
        entryId,
        d.kind,
        d.state,
        d.skip_reason,
        this.now(),
        this.now(),
      );
    }
    return removed;
  }

  linkGenerationTask(
    entryId: number,
    kinds: FeatureKind[],
    taskId: number,
  ): void {
    for (const kind of kinds)
      this.db.run(
        'UPDATE entry_feature_states SET last_generation_task_id=? WHERE entry_id=? AND kind=?',
        taskId,
        entryId,
        kind,
      );
  }

  markTaskProcessing(taskId: number, kinds: FeatureKind[]): void {
    for (const kind of kinds) this.featureChanged(kind, 'processing');
    this.db.run(
      "UPDATE entry_feature_states SET state='processing',updated_at=? WHERE last_generation_task_id=? AND state='pending'",
      this.now(),
      taskId,
    );
  }

  updateGenerationRelated(
    entryId: number,
    taskId: number,
    next: 'failed' | 'pending',
  ): void {
    for (const state of this.featureStates(entryId).filter(
      (s) =>
        s.last_generation_task_id === taskId &&
        ['processing', 'pending'].includes(s.state),
    ))
      if (state.state !== next) this.featureChanged(state.kind, next);
    this.db.run(
      "UPDATE entry_feature_states SET state=?,updated_at=? WHERE last_generation_task_id=? AND state IN ('processing','pending')",
      next,
      this.now(),
      taskId,
    );
  }

  requeueFailedFeatures(entryId: number, taskId: number): void {
    for (const state of this.featureStates(entryId).filter(
      (s) => s.last_generation_task_id === taskId && s.state === 'failed',
    ))
      this.featureChanged(state.kind, 'pending');
    this.db.run(
      "UPDATE entry_feature_states SET state='pending',updated_at=? WHERE last_generation_task_id=? AND state='failed'",
      this.now(),
      taskId,
    );
  }

  artifacts(entryId: number): Artifact[] {
    return this.db
      .all<ArtifactRow>(
        'SELECT * FROM artifacts WHERE entry_id = ? ORDER BY id',
        entryId,
      )
      .map((r) => {
        const common = {
          ...r,
          ai_stats: artifactStatsSchema.parse(JSON.parse(r.ai_stats)),
        };
        return r.kind === 'translation'
          ? {
              ...common,
              kind: 'translation',
              payload: translationArtifactSchema.parse(JSON.parse(r.payload)),
              render_spec: translationRenderSchema.parse(
                JSON.parse(r.render_spec),
              ),
            }
          : {
              ...common,
              kind: 'summary',
              payload: summaryArtifactSchema.parse(JSON.parse(r.payload)),
              render_spec: summaryRenderSchema.parse(JSON.parse(r.render_spec)),
            };
      });
  }

  currentArtifacts(entryId: number): Artifact[] {
    const pointers = this.featureStates(entryId).filter(
      (s) => s.current_artifact_id !== null,
    );
    const items = this.artifacts(entryId);
    return pointers.map((s) => {
      const result = items.find(
        (a) => a.id === s.current_artifact_id && a.kind === s.kind,
      );
      if (!result) throw new Error('invalid_artifact_pointer');
      return result;
    });
  }

  readySummary(
    entryId: number,
    outputLanguage: string,
  ): SummaryPayload | undefined {
    const state = this.featureStates(entryId).find((s) => s.kind === 'summary');
    if (state?.state !== 'ready') return undefined;
    const artifact = this.currentArtifacts(entryId).find(
      (a) => a.kind === 'summary' && a.output_language === outputLanguage,
    );
    return artifact?.kind === 'summary' ? artifact.payload : undefined;
  }

  private storeArtifact(entryId: number, input: ArtifactInput): void {
    const kind = input.kind;
    this.featureChanged(kind, 'ready');
    const body =
      kind === 'translation'
        ? translationArtifactSchema.parse(input.payload)
        : summaryArtifactSchema.parse(input.payload);
    const render =
      kind === 'translation'
        ? translationRenderSchema.parse(input.render_spec)
        : summaryRenderSchema.parse(input.render_spec);
    const id = this.db.run(
      'INSERT INTO artifacts(entry_id,kind,marker_token,output_language,payload,render_spec,ai_stats,created_at) VALUES(?,?,?,?,?,?,?,?)',
      entryId,
      kind,
      randomBytes(ARTIFACT_MARKER_TOKEN_BYTES).toString('hex'),
      input.output_language,
      canonicalJson(body),
      canonicalJson(render),
      canonicalJson(artifactStatsSchema.parse(input.ai_stats)),
      this.now(),
    ).lastInsertRowid;
    this.db.run(
      "UPDATE entry_feature_states SET state='ready',current_artifact_id=?,skip_reason=NULL,updated_at=? WHERE entry_id=? AND kind=?",
      id,
      this.now(),
      entryId,
      kind,
    );
  }

  saveGenerationMembers(
    entryId: number,
    taskId: number,
    attempts: number,
    payload: GeneratePayload,
    inputs: ArtifactInput[],
    failures: Partial<Record<FeatureKind, WorkError>>,
  ): { retryKinds: FeatureKind[]; terminalKinds: FeatureKind[] } {
    const retryKinds: FeatureKind[] = [];
    const terminalKinds: FeatureKind[] = [];
    for (const kind of payload.requested_features) {
      const state = this.featureStates(entryId).find((s) => s.kind === kind);
      if (
        state?.state !== 'processing' ||
        state.last_generation_task_id !== taskId
      )
        throw new LeaseLost();
      const input = inputs.find((a) => a.kind === kind);
      if (input) {
        this.storeArtifact(entryId, input);
        continue;
      }
      const error = failures[kind];
      if (!error) throw new Error('missing_generation_outcome');
      const deferred = error.detail.code === 'ai_providers_unavailable';
      if (
        deferred ||
        (error.detail.retryable && attempts < payload.retry_policy.max_attempts)
      )
        retryKinds.push(kind);
      else terminalKinds.push(kind);
      this.featureChanged(
        kind,
        retryKinds.includes(kind) ? 'pending' : 'failed',
      );
      this.db.run(
        'UPDATE entry_feature_states SET state=?,updated_at=? WHERE entry_id=? AND kind=?',
        retryKinds.includes(kind) ? 'pending' : 'failed',
        this.now(),
        entryId,
        kind,
      );
    }
    return { retryKinds, terminalKinds };
  }
}
