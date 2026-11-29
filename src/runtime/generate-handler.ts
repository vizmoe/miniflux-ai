import type { Repository, Task } from '../db/repository.js';
import { summarySpecification } from '../features/summary/index.js';
import { translationSpecification } from '../features/translation/index.js';
import type { ArtifactGenerator } from '../generation/index.js';
import {
  extractSemanticBlocks,
  extractTranslationBlocks,
} from '../html/blocks.js';
import { parseSource } from '../html/dom.js';
import type { TaskContext } from '../queue/index.js';
import type { EntryLock } from '../shared/concurrency.js';
import { generatePayloadSchema } from '../shared/contracts/index.js';
import {
  assertSourceCurrent,
  sourceFingerprint,
  type SourceReader,
} from '../source/index.js';

export interface GenerateHandlerDeps {
  repository: Repository;
  source: SourceReader;
  generator: ArtifactGenerator;
  lock: EntryLock;
}

export function createGenerateArtifactsHandler({
  repository,
  source,
  generator,
  lock,
}: GenerateHandlerDeps) {
  return async (task: Task, context: TaskContext): Promise<void> => {
    const payload = generatePayloadSchema.parse(task.payload),
      entry = repository.entry(task.entry_id!)!;
    const loaded = await source.load(entry.entry_id, context.signal),
      root = parseSource(loaded.content),
      plan = payload.translation
        ? extractTranslationBlocks(root)
        : extractSemanticBlocks(root),
      input = { title: loaded.title, blocks: plan.blocks };
    assertSourceCurrent(entry.source_fingerprint, loaded);
    const fingerprint = sourceFingerprint(loaded);
    const evidence = `${loaded.title}\n${root.textContent}\n${Array.from(
      root.querySelectorAll('*'),
    )
      .flatMap((el) => Array.from(el.attributes).map((a) => a.value))
      .join('\n')}`;
    const specs = {
      ...(payload.translation
        ? {
            translation: translationSpecification(payload.translation, input),
          }
        : {}),
      ...(payload.summary
        ? { summary: summarySpecification(payload.summary, evidence) }
        : {}),
    };
    const result = await generator.generate(input, specs, {
      ai: payload.ai,
      order: task,
      signal: context.signal,
      context: {
        feed_title: entry.source_feed_title,
        primary_language: entry.primary_language,
      },
      sections: plan.sections().map((section) => section.map((b) => b.id)),
    });
    await lock.with(
      entry.entry_id,
      async () => {
        context.assertOwned();
        const latest = await source.load(entry.entry_id, context.signal);
        assertSourceCurrent(fingerprint, latest);
        context.assertOwned();
        repository.establishSourceFingerprint(entry.entry_id, fingerprint);
        repository.completeGeneration(
          task,
          result.artifacts.map((artifact) =>
            artifact.kind === 'translation'
              ? {
                  ...artifact,
                  output_language: payload.translation!.target_language,
                  render_spec: {
                    schema_version: 1,
                    title_template: payload.translation!.title_template,
                  },
                }
              : {
                  ...artifact,
                  output_language: payload.summary!.output_language,
                  render_spec: {
                    schema_version: 1,
                    heading: payload.summary!.heading,
                  },
                },
          ),
          result.failures,
        );
      },
      context.signal,
    );
  };
}
