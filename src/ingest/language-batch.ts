import { aiSnapshot } from '../config/snapshots.js';
import type { Repository } from '../db/repository.js';
import type { ArticleLanguageFacts } from '../lang/index.js';
import type { LanguageAnalyzer } from '../lang/review.js';
import { LANGUAGE_REVIEW_BATCH_TIMEOUT_MS } from '../shared/constants.js';
import type { AiExecution } from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import type { PreparedEntry } from './normalizer.js';

export async function resolveLanguageBatch(
  prepared: PreparedEntry[],
  options: {
    repository: Repository;
    detector: LanguageAnalyzer;
    gate: () => boolean;
    signal: AbortSignal;
    snapshot?: AiExecution;
  },
): Promise<void> {
  const {
    repository,
    detector,
    gate,
    signal,
    snapshot = aiSnapshot(),
  } = options;
  signal.throwIfAborted();
  if (!gate()) throw new ApiError(503, 'ingestion_not_ready');
  const budget = AbortSignal.timeout(LANGUAGE_REVIEW_BATCH_TIMEOUT_MS);
  const unique = new Map<number, Promise<ArticleLanguageFacts>>();
  // Validate metadata for the entire batch before any model request. Share one
  // wall-clock budget including time waiting for the common AI semaphore.
  await Promise.all(
    prepared.map(async (item) => {
      if (repository.entry(item.entry.entry_id)) return;
      const id = item.entry.entry_id;
      let flight = unique.get(id);
      if (!flight) {
        flight = detector.resolve(item.language, snapshot, id, signal, budget);
        unique.set(id, flight);
      }
      const facts = await flight;
      item.entry.primary_language = facts.primaryLanguage;
      item.entry.language_confidence = facts.languageConfidence;
    }),
  );
  signal.throwIfAborted();
  if (!gate()) throw new ApiError(503, 'ingestion_not_ready');
}
