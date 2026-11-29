import { isOverflow } from '../ai/client.js';
import type { Envelope } from '../ai/protocol.js';
import type { WorkError } from '../shared/errors.js';
import {
  assertSplitDepth,
  invalidArtifact,
  reducePartialsOnOverflow,
  splitSourceGroups,
  type GenerationAttempt,
} from './reduction.js';
import type {
  GenerationSource,
  SummaryMember,
  SummarySpecification,
} from './types.js';

export function summaryOutput(spec: SummarySpecification) {
  return {
    output_language: spec.outputLanguage,
    format: spec.format,
    max_units: spec.maxUnits,
  };
}

export function summaryText(value: SummaryMember): string {
  return value.format === 'paragraph' ? value.text : value.items.join('\n');
}

export async function generateSummary(
  source: GenerationSource,
  original: GenerationSource,
  spec: SummarySpecification,
  run: GenerationAttempt,
): Promise<SummaryMember> {
  const {
    execution,
    track,
    call,
    depth,
    degraded,
    seed,
    seedError,
    repairAllowed = true,
  } = run;
  assertSplitDepth(depth, degraded);
  let value = seed,
    error = seedError;
  if (value === undefined && !error) {
    try {
      value = (
        await call(
          {
            protocol_version: 1,
            operation: 'generate_artifacts',
            context: execution.context,
            source,
            requested_outputs: { summary: summaryOutput(spec) },
          },
          spec.instruction,
          ['summary'],
          track,
        )
      ).summary;
    } catch (e) {
      if (!isOverflow(e)) throw e;
      error = e;
    }
  }
  if (error) return splitSummary(source, original, spec, run, error);
  const checked = spec.inspect(value);
  if (checked.valid) return checked.value;
  if (checked.reason !== 'max_units_exceeded' || !repairAllowed)
    throw invalidArtifact('summary');
  const envelope: Envelope = {
    protocol_version: 1,
    operation: 'repair_summary',
    context: {
      entry_title: original.title,
      feed_title: execution.context.feed_title,
    },
    source,
    requested_output: summaryOutput(spec),
    repair: {
      reason: 'max_units_exceeded',
      observed_units: checked.observedUnits,
    },
  };
  try {
    const repaired = (
      await call(envelope, spec.instruction, ['summary'], track)
    ).summary;
    return generateSummary(source, original, spec, {
      execution,
      track,
      call,
      depth: 0,
      degraded,
      seed: repaired,
      seedError: undefined,
      repairAllowed: false,
    });
  } catch (e) {
    if (!isOverflow(e)) throw e;
    return generateSummary(source, original, spec, {
      execution,
      track,
      call,
      depth: 0,
      degraded,
      seed: undefined,
      seedError: e,
      repairAllowed: false,
    });
  }
}

async function splitSummary(
  source: GenerationSource,
  original: GenerationSource,
  spec: SummarySpecification,
  run: GenerationAttempt,
  error: WorkError,
): Promise<SummaryMember> {
  const { execution, track, call, depth, degraded } = run;
  const groups = splitSourceGroups(source, execution.sections);
  if (!groups) throw error;
  const results: SummaryMember[] = [];
  for (const group of groups)
    results.push(
      await generateSummary(group, original, spec, {
        execution,
        track,
        call,
        depth: depth + 1,
        degraded,
      }),
    );
  return reducePartialsOnOverflow(results.map(summaryText), depth + 1, {
    degraded,
    toPartial: summaryText,
    merge: async (partials, currentDepth) => {
      const envelope: Envelope = {
        protocol_version: 1,
        operation: 'merge_summary_partials',
        context: {
          entry_title: original.title,
          feed_title: execution.context.feed_title,
        },
        requested_output: summaryOutput(spec),
        partials: partials.map((text, position) => ({ position, text })),
      };
      const result = (
        await call(envelope, spec.instruction, ['summary'], track)
      ).summary;
      return generateSummary(original, original, spec, {
        execution,
        track,
        call,
        depth: currentDepth,
        degraded,
        seed: result,
      });
    },
  });
}
