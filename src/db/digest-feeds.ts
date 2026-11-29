import type { DigestSnapshot } from '../shared/contracts/index.js';
import { expandTemplate, safeId, validDate } from '../shared/primitives.js';
import type { Database } from './database.js';
import { feedPath, templateValues } from './digest-paths.js';
import type { FeedRecord } from './schema.js';

export class DigestFeedStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  feed(jobId: string, key: string): FeedRecord | undefined {
    return this.db.get<FeedRecord>(
      'SELECT * FROM digest_output_feeds WHERE job_id=? AND partition_key=?',
      jobId,
      key,
    );
  }

  feeds(): FeedRecord[] {
    return this.db.all<FeedRecord>(
      'SELECT * FROM digest_output_feeds ORDER BY job_id,partition_key',
    );
  }

  ensureFeed(
    snapshot: DigestSnapshot,
    key: string,
    categoryTitle: string | null,
  ): FeedRecord {
    const existing = this.feed(snapshot.job_id, key);
    if (existing) return existing;
    const categoryId =
      key === 'all' ? null : safeId.parse(Number(key.slice(9)));
    if (
      categoryId !== null &&
      (!categoryTitle?.trim() || key !== `category:${categoryId}`)
    )
      throw new Error('invalid_partition');
    const title = expandTemplate(
      snapshot.output.feed_title_template,
      templateValues(snapshot, key, categoryTitle),
    );
    if (!title.trim()) throw new Error('invalid_feed_title');
    this.db.run(
      'INSERT INTO digest_output_feeds(job_id,partition_key,source_category_id,source_category_title,destination_category_id,feed_title,feed_url,feed_id,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      snapshot.job_id,
      key,
      categoryId,
      categoryTitle,
      snapshot.output.destination_category_id ?? categoryId,
      title,
      `${snapshot.output.public_base_url}${feedPath(snapshot.job_id, key)}`,
      snapshot.output.existing_feed_id,
      'initializing',
      this.now(),
      this.now(),
    );
    return this.feed(snapshot.job_id, key)!;
  }

  markFeed(
    jobId: string,
    key: string,
    state: 'ready' | 'degraded',
    reason: string | null,
    next: number | null,
    feed?: { id: number; categoryId: number },
  ): void {
    this.db.transaction(() => {
      const previous = this.feed(jobId, key);
      if (!previous) throw new Error('feed_registry_missing');
      if (feed) {
        safeId.parse(feed.id);
        safeId.parse(feed.categoryId);
        if (previous.feed_id !== null && previous.feed_id !== feed.id)
          throw new Error('feed_identity_changed');
      }
      this.db.run(
        'UPDATE digest_output_feeds SET state=?,reason=?,last_attempt_at=?,next_attempt_at=?,feed_id=?,destination_category_id=?,updated_at=? WHERE job_id=? AND partition_key=?',
        state,
        reason,
        this.now(),
        next,
        feed?.id ?? previous.feed_id,
        feed?.categoryId ?? previous.destination_category_id,
        this.now(),
        jobId,
        key,
      );
    });
  }

  awaitingOutputFeedCreatedAt(jobId: string, key: string): number[] {
    return this.db
      .all<{ created_at: number }>(
        "SELECT r.created_at FROM digest_runs r JOIN digest_windows w ON w.id=r.digest_window_id WHERE w.job_id=? AND r.partition_key=? AND r.state='pending' AND r.output_feed_id IS NULL",
        jobId,
        key,
      )
      .map((r) => r.created_at);
  }

  resolveDigestPermalink(
    jobId: string,
    partition: string,
    date: string,
  ): { outputFeedId: number; minifluxEntryId: number } | null {
    if (!validDate(date)) return null;
    const row = this.db.get<{
      output_feed_id: number;
      miniflux_entry_id: number;
    }>(
      "SELECT r.output_feed_id,r.miniflux_entry_id FROM digest_runs r JOIN digest_windows w ON w.id=r.digest_window_id WHERE w.job_id=? AND r.partition_key=? AND w.digest_date=? AND r.state='imported'",
      jobId,
      partition,
      date,
    );
    return row
      ? {
          outputFeedId: safeId.parse(row.output_feed_id),
          minifluxEntryId: safeId.parse(row.miniflux_entry_id),
        }
      : null;
  }
}
