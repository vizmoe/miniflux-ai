import { z } from 'zod';
import { extractSemanticBlocks } from '../html/blocks.js';
import { parseSource } from '../html/dom.js';
import { unwrapMediaProxyTree } from '../html/mediaProxy.js';
import type { LanguageAnalyzer, LanguageEvidence } from '../lang/review.js';
import type { CompactEntry } from '../shared/contracts/index.js';
import { WorkError } from '../shared/errors.js';
import { nonempty, parseInstant, safeId } from '../shared/primitives.js';
import { sourceFingerprintFromRoot } from '../source/index.js';

export type RejectionReason =
  | 'entry_metadata_invalid'
  | 'feed_metadata_invalid'
  | 'category_metadata_invalid';

export class MetadataError extends Error {
  constructor(readonly reason: RejectionReason) {
    super(reason);
  }
}

export interface PreparedEntry {
  entry: CompactEntry;
  fingerprint: string;
  blockCount: number;
  language: LanguageEvidence;
}

const entryFields = z.object({
  title: z.string(),
  content: z.string(),
  url: z.string(),
  author: z.string().default(''),
  published_at: z.string(),
});
const feedFields = z.object({
  id: safeId,
  title: nonempty,
  feed_url: nonempty,
  site_url: z.string().default(''),
});
const categoryFields = z.object({ id: safeId, title: nonempty });

export const recordOf = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

export function safeEntryIds(page: unknown[]): number[] {
  const values = page.map((v) => recordOf(v).id);
  if (values.some((v) => !safeId.safeParse(v).success))
    throw new WorkError(
      'miniflux_entry_id_out_of_range',
      'invalid_response',
      true,
    );
  return values as number[];
}

export function normalizeEntry(
  raw: unknown,
  detector: LanguageAnalyzer,
  resolvedFeed?: unknown,
  proxyBaseUrls: ReadonlyArray<string | null | undefined> = [],
): PreparedEntry {
  const object = recordOf(raw),
    id = safeId.parse(object.id);
  const entry = entryFields.safeParse(raw);
  if (!entry.success) throw new MetadataError('entry_metadata_invalid');
  let published: number;
  try {
    published = parseInstant(entry.data.published_at);
  } catch {
    throw new MetadataError('entry_metadata_invalid');
  }
  const rawFeed = resolvedFeed ?? object.feed;
  const feed = feedFields.safeParse(rawFeed);
  if (!feed.success || object.feed_id !== feed.data.id)
    throw new MetadataError('feed_metadata_invalid');
  const category = categoryFields.safeParse(recordOf(rawFeed).category);
  if (!category.success) throw new MetadataError('category_metadata_invalid');
  const root = parseSource(entry.data.content);
  unwrapMediaProxyTree(root, proxyBaseUrls);
  const plan = extractSemanticBlocks(root),
    blocks = plan.blocks;
  const language = detector.prepare(entry.data.title, blocks);
  return {
    fingerprint: sourceFingerprintFromRoot(entry.data.title, root),
    entry: {
      entry_id: id,
      feed_id: feed.data.id,
      category_id: category.data.id,
      entry_url: entry.data.url,
      published_at: published,
      source_author: entry.data.author,
      source_feed_title: feed.data.title,
      source_feed_url: feed.data.feed_url,
      source_feed_site_url: feed.data.site_url,
      source_category_title: category.data.title,
      source_title: entry.data.title,
      source_content_units: plan.sourceContentUnits,
      primary_language: language.facts.primaryLanguage,
      language_confidence: language.facts.languageConfidence,
    },
    blockCount: blocks.length,
    language,
  };
}
