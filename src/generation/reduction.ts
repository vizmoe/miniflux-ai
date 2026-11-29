import { isOverflow } from '../ai/client.js';
import type { Envelope } from '../ai/protocol.js';
import { halves, joinTranslation, splitSentences } from '../ai/text.js';
import type { WorkOrder } from '../shared/concurrency.js';
import { MAX_SPLIT_DEPTH } from '../shared/constants.js';
import type { AiExecution } from '../shared/contracts/index.js';
import { WorkError } from '../shared/errors.js';
import type { CallStat } from '../shared/stats.js';
import type { GenerationSource } from './types.js';

export interface GenerationExecution {
  ai: AiExecution;
  order: WorkOrder;
  signal: AbortSignal;
  context: { feed_title: string; primary_language: string | null };
  sections?: string[][];
}

export type GenerationCall = (
  envelope: Envelope,
  instruction: string,
  members: string[],
  track: CallStat[],
) => Promise<Record<string, unknown>>;

export interface GenerationAttempt {
  execution: GenerationExecution;
  track: CallStat[];
  call: GenerationCall;
  depth: number;
  degraded: (depth: number) => void;
  seed?: unknown;
  seedError?: WorkError;
  repairAllowed?: boolean;
}

export const invalidArtifact = (kind: string) =>
  new WorkError(`${kind}_invalid`, 'validation', true);

export function assertSplitDepth(
  depth: number,
  degraded: (depth: number) => void,
): void {
  if (depth > MAX_SPLIT_DEPTH)
    throw new WorkError('split_depth_exceeded', 'validation', false);
  if (depth > 0) degraded(depth);
}

export function splitSourceGroups(
  source: GenerationSource,
  sections?: string[][],
): GenerationSource[] | null {
  if (source.blocks.length > 1) {
    const groups = sections
      ?.map((ids) => source.blocks.filter((b) => ids.includes(b.id)))
      .filter((v) => v.length);
    const split = groups && groups.length > 1 ? groups : halves(source.blocks)!;
    return split.map((blocks) => ({ title: source.title, blocks }));
  }
  if (source.blocks.length === 1) {
    const b = source.blocks[0]!,
      parts = halves(splitSentences(b.text));
    if (parts)
      return parts.map((p) => ({
        title: source.title,
        blocks: [{ id: b.id, text: joinTranslation(p, b.text) }],
      }));
  }
  return null;
}

/** Recursively halves partial outputs on overflow until bounded or non-shrinking. */
export async function reducePartialsOnOverflow<T, R>(
  parts: T[],
  depth: number,
  options: {
    degraded: (depth: number) => void;
    merge: (parts: T[], depth: number) => Promise<R>;
    toPartial: (result: R) => T;
  },
): Promise<R> {
  assertSplitDepth(depth, options.degraded);
  try {
    return await options.merge(parts, depth);
  } catch (error) {
    if (!isOverflow(error) || parts.length <= 2) throw error;
    const reduced: T[] = [];
    for (const group of halves(parts)!)
      reduced.push(
        group.length === 1
          ? group[0]!
          : options.toPartial(
              await reducePartialsOnOverflow(group, depth + 1, options),
            ),
      );
    if (
      Buffer.byteLength(JSON.stringify(reduced)) >=
      Buffer.byteLength(JSON.stringify(parts))
    )
      throw error;
    return reducePartialsOnOverflow(reduced, depth + 1, options);
  }
}
