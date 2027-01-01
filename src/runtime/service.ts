import { ModelSettings } from '../admin/model.js';
import { ScopeSettings } from '../admin/scopes.js';
import { AiClient } from '../ai/client.js';
import type { YamlConfiguration } from '../config/store.js';
import { Database } from '../db/database.js';
import { DigestRepository } from '../db/digest.js';
import { Repository } from '../db/repository.js';
import { DigestGenerator } from '../features/digest/generation.js';
import { DigestController } from '../features/digest/index.js';
import { ArtifactGenerator } from '../generation/index.js';
import { Ingest } from '../ingest/index.js';
import { LanguageDetector } from '../lang/index.js';
import { LanguageAnalyzer } from '../lang/review.js';
import { BindingController } from '../miniflux/binding.js';
import { MinifluxClient } from '../miniflux/client.js';
import { createLogger, Metrics, type SafeLogger } from '../obs/index.js';
import { Queue } from '../queue/index.js';
import { Renderer } from '../render/index.js';
import { Scheduler } from '../scheduler/index.js';
import { EntryLock } from '../shared/concurrency.js';
import {
  AI_AUTO_REQUEUE_BATCH_LIMIT,
  AI_AUTO_REQUEUE_WINDOW_MS,
  AI_CONFIG_RECOVERY_ERROR_CODES,
  AI_OUTAGE_ERROR_CODES,
} from '../shared/constants.js';
import type { FeatureKind } from '../shared/contracts/index.js';
import { safeWorkError } from '../shared/errors.js';
import type { Fetch } from '../shared/http.js';
import { durationMs } from '../shared/primitives.js';
import { MinifluxSourceReader } from '../source/index.js';
import { AdmissionPolicy } from './admission.js';
import { enqueueDueSummaries, reprocessEntry } from './entry-actions.js';
import { createGenerateArtifactsHandler } from './generate-handler.js';
import { EntryRecovery } from './recovery.js';

export interface ServiceOptions {
  root?: string;
  fetch?: Fetch;
  logger?: SafeLogger;
  now?: () => number;
}

export async function createService(
  configuration: YamlConfiguration,
  options: ServiceOptions = {},
) {
  const config = configuration.read().config;
  const db = new Database(options.root);
  const repository = new Repository(db, options.now);
  const lock = new EntryLock();
  const models = new Set(config.ai.providers.map((p) => p.model));
  const metrics = new Metrics(models);
  const logger = options.logger ?? createLogger(config.logging.level);
  repository.observe = {
    entry: (units) => metrics.sourceUnits(units),
    feature: (kind, state) => metrics.feature(kind, state),
    task: (type, state, duration) => metrics.task(type, state, duration),
    digest: (job, partition, state) => metrics.digest(job, partition, state),
  };

  let started = false,
    stopped = false;
  const notifyActivation = () => {
    if (scheduler)
      void scheduler
        .requestActivation()
        .catch(() =>
          logger.log('error', 'operation_failed', { operation: 'digest' }),
        );
  };

  const client = new MinifluxClient(
    config.miniflux,
    options.fetch,
    (endpoint, status) => metrics.miniflux(endpoint, status),
  );
  const binding = new BindingController(
    repository,
    client,
    config.miniflux.base_url,
    () => {
      if (started) {
        scheduler?.recovered();
        queue?.wake();
      }
    },
    options.now,
  );
  const recoverAiOutageTasks = (errorCodes: readonly string[]) => {
    if (stopped) return;
    try {
      const now = (options.now ?? Date.now)();
      const requeued = repository.requeueActionable({
        type: 'generate_artifacts',
        errorCodes,
        sinceMs: now - AI_AUTO_REQUEUE_WINDOW_MS,
        limit: AI_AUTO_REQUEUE_BATCH_LIMIT,
      });
      if (requeued.length) {
        logger.log('info', 'ai_recovery_requeued', {
          requeued_count: requeued.length,
        });
      }
    } catch {
      logger.log('error', 'operation_failed', { operation: 'recovery' });
    }
  };

  const proxyBaseUrls = [config.miniflux.web_url, config.miniflux.base_url];
  const source = new MinifluxSourceReader(repository, client, proxyBaseUrls);
  const ai = new AiClient(
    config.ai.max_concurrent_requests,
    () => {
      const currentAi = configuration.read().config.ai;
      for (const p of currentAi.providers) models.add(p.model);
      return currentAi;
    },
    options.fetch,
    (...args) => metrics.ai(...args),
    options.now,
    () => recoverAiOutageTasks(AI_OUTAGE_ERROR_CODES),
  );
  const modelSettings = new ModelSettings(
    configuration,
    config,
    () => ai.health(),
    () => {
      if (modelSettings.configured)
        recoverAiOutageTasks(AI_CONFIG_RECOVERY_ERROR_CODES);
      if (started) {
        scheduler.recovered();
        queue.wake();
      }
    },
    options.fetch,
  );
  const gate = () => binding.open && modelSettings.configured;
  const generator = new ArtifactGenerator(ai, (level) =>
    metrics.degradation(level),
  );
  const digestRepository = new DigestRepository(repository, (job, reason) =>
    metrics.exclusion(job, reason),
  );
  const digest = new DigestController(
    config,
    digestRepository,
    repository,
    client,
    binding,
    source,
    new DigestGenerator(ai, (level) => metrics.degradation(level)),
    notifyActivation,
  );
  const admission = new AdmissionPolicy(
    config,
    () => {
      binding.requireOpen();
      modelSettings.requireConfigured();
    },
    (kind, outcome) => metrics.admission(kind, outcome),
  );

  let detector: LanguageDetector;
  try {
    detector = await LanguageDetector.create();
  } catch (error) {
    db.close();
    throw error;
  }
  const language = new LanguageAnalyzer(detector, ai, (id, result) => {
    metrics.language(result);
    logger.log(
      result.outcome === 'failed' ? 'warn' : 'info',
      'language_detected',
      {
        entry_id: id,
        language_detection: result,
      },
    );
  });
  const recovery = new EntryRecovery(
    repository,
    client,
    source,
    language,
    admission,
    lock,
    config,
    gate,
    (id, outcome, error) => {
      metrics.recovery(outcome);
      if (outcome !== 'unchanged' && outcome !== 'busy')
        logger.log(outcome === 'failed' ? 'warn' : 'info', 'entry_reconciled', {
          entry_id: id,
          recovery_outcome: outcome,
          ...(error ? { error } : {}),
        });
    },
  );
  const ingest = new Ingest(
    repository,
    client,
    language,
    admission,
    config,
    gate,
    (ingestSource, reason, id) => {
      metrics.rejected(ingestSource, reason);
      logger.log('warn', 'entry_rejected', { entry_id: id, reason });
    },
  );
  const renderer = new Renderer(
    repository,
    source,
    client,
    lock,
    () => binding.lastStatus.version,
    () => metrics.rendered(),
    proxyBaseUrls,
  );

  const actionDeps = { config, repository, source, admission, lock };
  const reprocess = (id: number, features: FeatureKind[]) =>
    reprocessEntry(actionDeps, id, features);
  const summaries = () => enqueueDueSummaries(actionDeps);

  const queue = new Queue(
    repository,
    {
      generate_artifacts: createGenerateArtifactsHandler({
        repository,
        source,
        generator,
        lock,
      }),
      render: (task, context) => renderer.run(task, context.signal),
      ingest_backfill: (task, context) => ingest.backfill(task, context.signal),
      digest: (task, context) => digest.run(task, context),
    },
    {
      concurrency: config.queue.worker_concurrency,
      leaseMs: durationMs(config.queue.lease_duration),
      gate,
      terminal: notifyActivation,
      observe: (task) => {
        if (task.last_error)
          logger.log('warn', 'task_settled', {
            task_id: task.id,
            error: task.last_error,
          });
      },
    },
  );
  repository.observe.taskQueued = () => queue.wake();
  const scheduler: Scheduler = new Scheduler(
    {
      gate,
      verify: () => binding.check(),
      bootstrap: () => ingest.bootstrap(),
      poll: (signal) => ingest.poll(signal),
      recoverEntries: (signal) => recovery.scan(signal),
      resumeWindows: () => digest.resumeWindows(),
      reconcileFeeds: () => digest.reconcile(),
      activate: () => digest.activate(),
      summaries: async () => {
        await summaries();
      },
      digest: async (id, occurrence) => {
        await digest.select(id, occurrence.getTime(), 'scheduled');
      },
      maintain: () => {
        repository.runMaintenance();
      },
      failed: (operation) =>
        logger.log('error', 'operation_failed', {
          operation: operation as 'startup',
        }),
    },
    {
      pollIntervalMs: durationMs(config.ingestion.polling.interval),
      summaryCron: config.features.summary.enabled
        ? config.features.summary.schedule.cron
        : null,
      digestCrons: config.features.digest.enabled
        ? config.features.digest.jobs.map((j) => ({ id: j.id, cron: j.cron }))
        : [],
    },
  );

  return {
    config,
    configuration,
    ai,
    modelSettings,
    scopeSettings: new ScopeSettings(configuration, config),
    db,
    repository,
    client,
    binding,
    source,
    ingest,
    recovery,
    admission,
    digest,
    digestRepository,
    metrics,
    logger,
    queue,
    scheduler,
    reprocess,
    summaries,
    start() {
      if (started) return;
      started = true;
      scheduler.start();
      queue.start();
    },
    async ready(): Promise<boolean> {
      try {
        return (
          db.ping() &&
          modelSettings.configured &&
          (await binding.check()).ready &&
          repository.cursor() !== undefined
        );
      } catch {
        return false;
      }
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      scheduler.stop();
      binding.stop();
      ingest.stop();
      recovery.stop();
      digest.stop();
      try {
        await queue.stop(durationMs(config.runtime.shutdown_grace_period));
        await Promise.all([
          scheduler.drained(),
          digest.drained(),
          recovery.drained(),
        ]);
      } catch (error) {
        logger.log('error', 'operation_failed', {
          operation: 'shutdown',
          error: safeWorkError(error).detail,
        });
      } finally {
        db.close();
      }
    },
  };
}
export type Service = Awaited<ReturnType<typeof createService>>;
