import { isOverflow } from '../ai/client.js';
import type { Envelope } from '../ai/protocol.js';
import { halves, joinTranslation, splitSentences } from '../ai/text.js';
import type { WorkError } from '../shared/errors.js';
import {
  assertSplitDepth,
  invalidArtifact,
  splitSourceGroups,
  type GenerationAttempt,
  type GenerationExecution,
} from './reduction.js';
import type {
  GenerationSource,
  TranslationInspection,
  TranslationMember,
  TranslationSpecification,
} from './types.js';

function translationEnvelope(
  source: GenerationSource,
  spec: TranslationSpecification,
  titleRequested: boolean,
  context: GenerationExecution['context'],
): Envelope {
  return {
    protocol_version: 1,
    operation: 'generate_artifacts',
    source,
    context,
    requested_outputs: {
      translation: {
        target_language: spec.targetLanguage,
        title_requested: titleRequested,
        block_ids: source.blocks.map((b) => b.id),
      },
    },
  };
}

export async function generateTranslation(
  source: GenerationSource,
  spec: TranslationSpecification,
  titleRequested: boolean,
  run: GenerationAttempt,
): Promise<TranslationMember> {
  const { execution, track, call, depth, degraded, seed, seedError } = run;
  assertSplitDepth(depth, degraded);
  let value = seed,
    splitError = seedError;
  if (value === undefined && !splitError) {
    try {
      value = (
        await call(
          translationEnvelope(source, spec, titleRequested, execution.context),
          spec.instruction,
          ['translation'],
          track,
        )
      ).translation;
    } catch (error) {
      if (!isOverflow(error)) throw error;
      splitError = error;
    }
  }
  if (!splitError) {
    const checked = spec.inspect(value, source, titleRequested);
    if (checked.valid) return checked.value;
    return repairTranslation(source, spec, checked, run);
  }
  return splitTranslation(
    source,
    spec,
    titleRequested,
    { execution, track, call, depth, degraded },
    splitError,
  );
}

async function repairTranslation(
  source: GenerationSource,
  spec: TranslationSpecification,
  checked: TranslationInspection,
  run: GenerationAttempt,
): Promise<TranslationMember> {
  const { execution, track, call, depth, degraded, repairAllowed = true } = run;
  const target = {
    title: checked.missingTitle ? source.title : '',
    blocks: source.blocks.filter((b) => checked.missingIds.includes(b.id)),
  };
  let replacement: TranslationMember | undefined;
  if (repairAllowed) {
    try {
      const envelope: Envelope = {
        protocol_version: 1,
        operation: 'repair_translation',
        context: execution.context,
        source: {
          title: checked.missingTitle ? target.title : null,
          blocks: target.blocks,
        },
        requested_output: { target_language: spec.targetLanguage },
        repair_targets: {
          title_requested: checked.missingTitle,
          block_ids: checked.missingIds,
        },
      };
      const repaired = await call(
        envelope,
        spec.instruction,
        ['translation'],
        track,
      );
      // A repair has an independent depth tree; its output is still transient.
      replacement = await generateTranslation(
        target,
        spec,
        checked.missingTitle,
        {
          execution,
          track,
          call,
          depth: 0,
          degraded,
          seed: repaired.translation,
          seedError: undefined,
          repairAllowed: false,
        },
      );
    } catch (error) {
      if (!isOverflow(error)) throw error;
      replacement = await generateTranslation(
        target,
        spec,
        checked.missingTitle,
        {
          execution,
          track,
          call,
          depth: 0,
          degraded,
          seed: undefined,
          seedError: error,
          repairAllowed: false,
        },
      );
    }
  } else {
    replacement = await splitTranslation(
      target,
      spec,
      checked.missingTitle,
      { execution, track, call, depth, degraded },
      invalidArtifact('translation'),
    );
  }
  const title = checked.value.title ?? replacement.title;
  return {
    ...(title === undefined ? {} : { title }),
    blocks: source.blocks.map(
      (b) =>
        checked.value.blocks.find((v) => v.id === b.id) ??
        replacement.blocks.find((v) => v.id === b.id)!,
    ),
  };
}

async function splitTranslation(
  source: GenerationSource,
  spec: TranslationSpecification,
  titleRequested: boolean,
  run: GenerationAttempt,
  error: WorkError,
): Promise<TranslationMember> {
  const { execution, track, call, depth, degraded } = run;
  let inputs: Array<{ source: GenerationSource; title: boolean }>;
  if (titleRequested && source.blocks.length === 1)
    inputs = [
      { source: { title: source.title, blocks: [] }, title: true },
      { source: { title: '', blocks: source.blocks }, title: false },
    ];
  else if (!source.blocks.length && titleRequested) {
    const parts = halves(splitSentences(source.title));
    if (!parts) throw error;
    inputs = parts.map((p) => ({
      source: { title: joinTranslation(p, source.title), blocks: [] },
      title: true,
    }));
  } else {
    const groups = splitSourceGroups(source, execution.sections);
    if (!groups) throw error;
    inputs = groups.map((part, i) => ({
      source: {
        ...part,
        title: i === 0 && titleRequested ? source.title : '',
      },
      title: i === 0 && titleRequested,
    }));
  }
  const originalBytes = Buffer.byteLength(
    JSON.stringify(
      translationEnvelope(source, spec, titleRequested, execution.context),
    ),
  );
  if (
    inputs.some(
      (i) =>
        Buffer.byteLength(
          JSON.stringify(
            translationEnvelope(i.source, spec, i.title, execution.context),
          ),
        ) >= originalBytes,
    )
  )
    throw error;
  const results: TranslationMember[] = [];
  for (const input of inputs)
    results.push(
      await generateTranslation(input.source, spec, input.title, {
        execution,
        track,
        call,
        depth: depth + 1,
        degraded,
      }),
    );
  const titles = results.flatMap((r) =>
    r.title === undefined ? [] : [r.title],
  );
  const value: TranslationMember = {
    ...(titleRequested ? { title: joinTranslation(titles, source.title) } : {}),
    blocks: source.blocks.map((b) => ({
      id: b.id,
      text: joinTranslation(
        results.flatMap((r) =>
          r.blocks.filter((v) => v.id === b.id).map((v) => v.text),
        ),
        b.text,
      ),
    })),
  };
  if (!spec.inspect(value, source, titleRequested).valid)
    throw invalidArtifact('translation');
  return value;
}
