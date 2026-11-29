import { isOverflow, type AiClient, type CallStat } from '../ai/client.js';
import { parseTopLevel, type Envelope } from '../ai/protocol.js';
import type {
  ArtifactStats,
  FeatureKind,
  SummaryPayload,
  TranslationPayload,
} from '../shared/contracts/index.js';
import { WorkError } from '../shared/errors.js';
import { artifactStats } from '../shared/stats.js';
import type { GenerationAttempt, GenerationExecution } from './reduction.js';
import { generateSummary, summaryOutput, summaryText } from './summary.js';
import { generateTranslation } from './translation.js';
import type { GenerationSource, GenerationSpecifications } from './types.js';

export { summaryText };

export type GeneratedArtifact = { ai_stats: ArtifactStats } & (
  | { kind: 'translation'; payload: TranslationPayload }
  | { kind: 'summary'; payload: SummaryPayload }
);
export interface GenerationResult {
  artifacts: GeneratedArtifact[];
  failures: Partial<Record<FeatureKind, WorkError>>;
}

export class ArtifactGenerator {
  constructor(
    private readonly client: AiClient,
    private readonly degraded: (depth: number) => void = () => {},
  ) {}

  async generate(
    source: GenerationSource,
    specs: GenerationSpecifications,
    execution: GenerationExecution,
  ): Promise<GenerationResult> {
    if (!specs.translation && !specs.summary)
      throw new Error('no_requested_outputs');
    const tracks: Record<FeatureKind, CallStat[]> = {
      translation: [],
      summary: [],
    };
    const kinds = (['translation', 'summary'] as const).filter((k) => specs[k]);
    const call = async (
      envelope: Envelope,
      instruction: string,
      members: string[],
      track: CallStat[],
    ): Promise<Record<string, unknown>> => {
      const value = await this.client.call(
        execution.ai,
        instruction,
        envelope,
        execution.order,
        execution.signal,
        (stat) => track.push(stat),
      );
      try {
        return parseTopLevel(value, members);
      } catch {
        if (track.at(-1)) track.at(-1)!.outcome = 'failed';
        throw new WorkError('ai_invalid_response', 'invalid_response', true);
      }
    };
    const initial: Envelope = {
      protocol_version: 1,
      operation: 'generate_artifacts',
      context: execution.context,
      source,
      requested_outputs: {
        ...(specs.translation
          ? {
              translation: {
                target_language: specs.translation.targetLanguage,
                title_requested: specs.translation.titleRequested,
                block_ids: source.blocks.map((b) => b.id),
              },
            }
          : {}),
        ...(specs.summary ? { summary: summaryOutput(specs.summary) } : {}),
      },
    };
    let seed: Record<string, unknown> | undefined,
      overflow: WorkError | undefined;
    const shared: CallStat[] = [];
    try {
      seed = await call(
        initial,
        kinds.map((kind) => specs[kind]!.instruction).join('\n\n'),
        kinds,
        shared,
      );
    } catch (error) {
      if (!isOverflow(error)) throw error;
      overflow = error;
    }
    for (const kind of kinds) tracks[kind].push(...shared);
    const artifacts: GeneratedArtifact[] = [],
      failures: GenerationResult['failures'] = {};
    // One member's repair or aggregation cannot regenerate its valid sibling.
    for (const kind of kinds) {
      execution.signal.throwIfAborted();
      try {
        artifacts.push(
          await this.generateMember(kind, source, specs, {
            execution,
            track: tracks[kind],
            call,
            depth: 0,
            degraded: this.degraded,
            seed: seed?.[kind],
            seedError: overflow,
          }),
        );
      } catch (error) {
        if (!(error instanceof WorkError)) throw error;
        failures[kind] = error;
      }
    }
    return { artifacts, failures };
  }

  private async generateMember(
    kind: FeatureKind,
    source: GenerationSource,
    specs: GenerationSpecifications,
    run: GenerationAttempt,
  ): Promise<GeneratedArtifact> {
    if (kind === 'translation') {
      const spec = specs.translation!;
      const member = await generateTranslation(
        source,
        spec,
        spec.titleRequested,
        run,
      );
      return {
        kind,
        payload: spec.build(member, source, spec.titleRequested),
        ai_stats: artifactStats(run.track),
      };
    }
    const spec = specs.summary!;
    const member = await generateSummary(source, source, spec, run);
    return {
      kind,
      payload: spec.build(member),
      ai_stats: artifactStats(run.track),
    };
  }
}
