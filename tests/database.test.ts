import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { applyMigrations, Database } from '../src/db/database.js';
import { Repository } from '../src/db/repository.js';
import {
  backfillSpecs,
  generationSnapshot,
  retrySnapshot,
} from '../src/config/snapshots.js';
import { parseConfig } from '../src/config/index.js';
import { emptyBackfillProgress } from '../src/shared/contracts/index.js';
import { LeaseLost, WorkError } from '../src/shared/errors.js';
import { AdminSessionStore } from '../src/db/sessions.js';
import { Queue } from '../src/queue/index.js';
import type { CompactEntry } from '../src/shared/contracts/index.js';

const config = parseConfig(
  'miniflux:\n  base_url: https://example.test\n  api_key: test-miniflux\nserver:\n  admin_token: test-admin\ningestion:\n  webhook:\n    enabled: false\n',
);
const roots: { root: string; db: Database }[] = [];
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'miniflux-ai-db-'));
  const db = new Database(root);
  roots.push({ root, db });
  let now = 1_800_000_000_000;
  const repository = new Repository(db, () => now);
  const entry: CompactEntry = {
    entry_id: 1,
    feed_id: 1,
    category_id: 1,
    entry_url: 'https://example.test/1',
    published_at: now,
    source_author: '',
    source_feed_title: 'Feed',
    source_feed_url: 'https://example.test/feed',
    source_feed_site_url: 'https://example.test',
    source_category_title: 'Category',
    source_title: 'Article',
    source_content_units: 100,
    primary_language: 'en',
    language_confidence: 1,
  };
  repository.insertEntry(entry);
  return {
    root,
    db,
    repository,
    entry,
    advance(ms: number) {
      now += ms;
    },
  };
}
afterEach(() => {
  for (const { root, db } of roots.splice(0)) {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('keeps drizzle-orm out of runtime dependencies', () => {
  const pkg = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  expect(pkg.dependencies?.['drizzle-orm']).toBeUndefined();
  expect(pkg.devDependencies?.['drizzle-orm']).toBeDefined();
});

it('keeps all recovered migration files byte-for-byte compatible', () => {
  const expected = JSON.parse(
    readFileSync(
      new URL('./fixtures/migrations.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, string>;
  for (const [path, hash] of Object.entries(expected))
    expect(
      createHash('sha256')
        .update(readFileSync(new URL('../' + path, import.meta.url)))
        .digest('hex'),
    ).toBe(hash);
});

it('migrates a fresh database, persists data, tunes cache_size, and enforces one writer', () => {
  const { root, db, repository } = setup();
  expect(db.ping()).toBe(true);
  expect(db.sqlite.pragma('cache_size', { simple: true })).toBe(-2000);
  const applied = db.all<{ hash: string; created_at: number }>(
    'SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at',
  );
  expect(applied).toHaveLength(6);
  const journal = JSON.parse(
    readFileSync(
      new URL('../drizzle/meta/_journal.json', import.meta.url),
      'utf8',
    ),
  ) as { entries: Array<{ tag: string; when: number }> };
  expect(applied).toEqual(
    journal.entries.map((entry) => ({
      hash: createHash('sha256')
        .update(
          readFileSync(
            new URL(`../drizzle/${entry.tag}.sql`, import.meta.url),
            'utf8',
          ),
        )
        .digest('hex'),
      created_at: entry.when,
    })),
  );
  expect(() => new Database(root)).toThrow('instance_lock_unavailable');
  expect(repository.entry(1)?.source_title).toBe('Article');
  db.close();
  const reopened = new Database(root);
  expect(
    reopened.get<{ n: number }>(
      'SELECT count(*) AS n FROM __drizzle_migrations',
    )!.n,
  ).toBe(6);
  expect(new Repository(reopened).entry(1)?.source_title).toBe('Article');
  reopened.close();
});

it('applies incremental migrations atomically and rolls back failed SQL migrations', () => {
  const { root, db } = setup();
  const folder = join(root, 'custom-migrations');
  mkdirSync(join(folder, 'meta'), { recursive: true });
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({
      entries: [
        { tag: '0000_init', when: 100 },
        { tag: '0001_add_table', when: 9_999_999_999_999 },
      ],
    }),
  );
  writeFileSync(join(folder, '0000_init.sql'), 'SELECT 1;');
  writeFileSync(
    join(folder, '0001_add_table.sql'),
    'CREATE TABLE temp_migration_probe (id INTEGER PRIMARY KEY);\n--> statement-breakpoint\nINSERT INTO temp_migration_probe (id) VALUES (42);',
  );
  applyMigrations(db.sqlite, folder);
  expect(
    db.get<{ id: number }>('SELECT id FROM temp_migration_probe')?.id,
  ).toBe(42);
  // Re-running is idempotent and skips already-applied timestamps.
  applyMigrations(db.sqlite, folder);
  expect(
    db.get<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations')!.n,
  ).toBe(7);

  // Failing migration rolls back partial DDL/DML and leaves __drizzle_migrations unchanged.
  writeFileSync(
    join(folder, 'meta', '_journal.json'),
    JSON.stringify({
      entries: [
        { tag: '0000_init', when: 100 },
        { tag: '0001_add_table', when: 9_999_999_999_999 },
        { tag: '0002_bad', when: 10_000_000_000_000 },
      ],
    }),
  );
  writeFileSync(
    join(folder, '0002_bad.sql'),
    'INSERT INTO temp_migration_probe (id) VALUES (99);\n--> statement-breakpoint\nTHIS IS INVALID SQL;',
  );
  expect(() => applyMigrations(db.sqlite, folder)).toThrow();
  expect(db.all<{ id: number }>('SELECT id FROM temp_migration_probe')).toEqual(
    [{ id: 42 }],
  );
  expect(
    db.get<{ n: number }>('SELECT count(*) AS n FROM __drizzle_migrations')!.n,
  ).toBe(7);
});

it('uses dedicated partial indexes for recovery tier anchors and task entry lookups', () => {
  const { db } = setup();
  const plan = (sql: string) =>
    db
      .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
      .map((row) => row.detail)
      .join(' | ');
  expect(
    plan(
      "SELECT entry_id FROM entries WHERE (recovery_outcome IS NULL OR recovery_outcome<>'missing') AND render_generation>0 AND created_at>=1 AND recovery_checked_at<=2 ORDER BY recovery_checked_at,entry_id LIMIT 1",
    ),
  ).toContain('entries_recovery_rendered_due');
  expect(
    plan(
      "SELECT entry_id FROM entries WHERE (recovery_outcome IS NULL OR recovery_outcome<>'missing') AND render_generation=0 AND recovery_checked_at<=2 ORDER BY recovery_checked_at,entry_id LIMIT 1",
    ),
  ).toContain('entries_recovery_cold_due');
  expect(
    plan(
      "SELECT state, last_error FROM tasks WHERE entry_id=1 AND dedup_key='render:1:1' AND type='render' ORDER BY id DESC LIMIT 1",
    ),
  ).toContain('tasks_entry_type_id');
});

it('rolls back writes and emits observations only after commit', () => {
  const { db, repository, entry } = setup();
  let observed = 0;
  repository.observe.entry = () => {
    observed++;
  };
  expect(() =>
    db.transaction(() => {
      repository.insertEntry({ ...entry, entry_id: 2 });
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  expect(repository.entry(2)).toBeUndefined();
  expect(observed).toBe(0);
  db.transaction(() => {
    repository.insertEntry({ ...entry, entry_id: 2 });
    expect(observed).toBe(0);
  });
  expect(observed).toBe(1);
});

describe('durable queue contracts', () => {
  it('deduplicates active generation and fences stale leases', () => {
    const { repository, advance } = setup();
    const payload = generationSnapshot(config, ['translation'], 100);
    const decisions = [
      { kind: 'translation', state: 'pending', skip_reason: null },
    ] as const;
    repository.admit(1, [...decisions], payload);
    expect(() => repository.admit(1, [...decisions], payload)).toThrow(
      'generation_in_progress',
    );
    const task = repository.claim(2, 100)!;
    expect(task.type).toBe('generate_artifacts');
    expect(task.attempts).toBe(1);
    expect(() =>
      repository.assertOwner({ ...task, lease_owner: 'stale' }),
    ).toThrow(LeaseLost);
    advance(101);
    expect(repository.reap()).toBe(1);
    expect(() => repository.assertOwner(task)).toThrow(LeaseLost);
    expect(repository.task(task.id)?.state).toBe('pending');
    expect(repository.featureStates(1)[0].state).toBe('pending');
  });

  it('reserves a worker for foreground work and allows retrying terminal tasks', () => {
    const { repository } = setup();
    const payload = {
      schema_version: 1 as const,
      since_ms: null,
      until_ms: null,
      feed_ids: [],
      category_ids: [],
      limit: 5,
      dry_run: true,
      page_size: 10,
      ...backfillSpecs(config, ['translation']),
    };
    repository.createTask(
      'ingest_backfill',
      'background-a',
      null,
      payload,
      emptyBackfillProgress(),
    );
    repository.createTask(
      'ingest_backfill',
      'background-b',
      null,
      payload,
      emptyBackfillProgress(),
    );
    const background = repository.claim(2, 1000)!;
    expect(background.type).toBe('ingest_backfill');
    expect(repository.claim(2, 1000)).toBeUndefined();
    repository.requestRender(1, retrySnapshot(config));
    const foreground = repository.claim(2, 1000)!;
    expect(foreground.type).toBe('render');
    repository.settle(
      background,
      new WorkError('invalid_fixture', 'validation', false),
    );
    expect(repository.task(background.id)?.state).toBe('dead');
    expect(repository.requeue(background.id).attempts).toBe(0);
    expect(repository.task(background.id)?.state).toBe('pending');
  });

  it('skips BEGIN IMMEDIATE transactions when claiming from an empty queue and wakes immediately on enqueue', async () => {
    const { db, repository } = setup();
    const txSpy = vi.spyOn(db, 'transaction');

    // Empty queue claim must not enter db.transaction() (BEGIN IMMEDIATE).
    expect(repository.claim(2, 1000)).toBeUndefined();
    expect(txSpy).toHaveBeenCalledTimes(0);

    // Event-driven Queue wakes immediately when a task is enqueued and schedules delayed run_after tasks.
    const realRepo = new Repository(db);
    const executed: number[] = [];
    const queue = new Queue(
      realRepo,
      {
        generate_artifacts: async () => {},
        render: async (task) => {
          executed.push(task.id);
          realRepo.settle(task, 'done');
        },
        digest: async () => {},
        ingest_backfill: async () => {},
      },
      {
        concurrency: 2,
        leaseMs: 1000,
        gate: () => true,
        terminal: () => {},
      },
    );
    realRepo.observe.taskQueued = () => queue.wake();
    queue.start();
    try {
      const immediate = realRepo.requestRender(1, retrySnapshot(config));
      await vi.waitFor(() => expect(executed).toEqual([immediate.id]), {
        timeout: 500,
      });

      const delayed = realRepo.createTask(
        'render',
        'render:1:delayed',
        1,
        {
          schema_version: 1,
          render_generation: 2,
          retry_policy: retrySnapshot(config),
        },
        null,
        0,
        Date.now() + 50,
      );
      expect(realRepo.nextDelayedRunAfter()).toBe(delayed.run_after);
      await vi.waitFor(
        () => expect(executed).toEqual([immediate.id, delayed.id]),
        { timeout: 1000 },
      );
    } finally {
      await queue.stop(500);
    }
  });

  it('prunes aged unreferenced terminal tasks and expired sessions while preserving FK, active, recent, and terminal-render invariants', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const { db, repository, advance } = setup();
    const sessions = new AdminSessionStore(db);

    // 1. Aged done render task (eligible for pruning)
    const oldDoneRender = repository.requestRender(1, retrySnapshot(config));
    const claimedDone = repository.claim(2, 1000)!;
    repository.completeRender(claimedDone, 1, 'Article');

    // 2. Aged generation task referenced by entry_feature_states.last_generation_task_id (MUST preserve for FK)
    const payload = generationSnapshot(config, ['translation'], 100);
    const { task: linkedGen } = repository.admit(
      1,
      [{ kind: 'translation', state: 'pending', skip_reason: null }],
      payload,
    );
    const claimedGen = repository.claim(2, 1000)!;
    repository.settle(
      claimedGen,
      new WorkError('invalid_fixture', 'validation', false),
    );

    // 3. Aged superseded dead render task (gen 2, eligible) + latest dead render task for unrendered gen 3 (MUST preserve)
    const oldDeadRender = repository.requestRender(1, retrySnapshot(config));
    const claimedOldDead = repository.claim(2, 1000)!;
    repository.settle(
      claimedOldDead,
      new WorkError('render_integrity_failed', 'integrity', false, 0, {
        integrity_stage: 'pre_put_sanitizer',
      }),
    );
    const latestDeadRender = repository.requestRender(1, retrySnapshot(config));
    const claimedLatestDead = repository.claim(2, 1000)!;
    repository.settle(
      claimedLatestDead,
      new WorkError('render_integrity_failed', 'integrity', false, 0, {
        integrity_stage: 'pre_put_sanitizer',
      }),
    );

    // Expired & active admin sessions
    sessions.replace(
      'none',
      'expired-session',
      repository.now(),
      repository.now() + 1000,
    );
    sessions.replace(
      'none',
      'active-session',
      repository.now(),
      repository.now() + 60 * DAY,
    );

    // Advance 35 days so above tasks are >30d old
    advance(35 * DAY);

    // 4. Recent done render task (<30d, MUST preserve)
    const recentRender = repository.createTask('render', 'render:1:recent', 1, {
      schema_version: 1,
      render_generation: 3,
      retry_policy: retrySnapshot(config),
    });
    const claimedRecent = repository.claim(2, 1000)!;
    repository.settle(claimedRecent, 'done');

    // 5. Pending task (active, MUST preserve even if created earlier)
    const pendingTask = repository.createTask(
      'render',
      'render:1:pending',
      1,
      {
        schema_version: 1,
        render_generation: 3,
        retry_policy: retrySnapshot(config),
      },
      null,
      0,
      repository.now() + 60_000,
    );

    // Batch limit respected (delete 1 first, then remaining 1)
    const pass1 = repository.runMaintenance(30 * DAY, 1);
    expect(pass1).toEqual({ prunedTasks: 1, prunedSessions: 1 });
    const pass2 = repository.runMaintenance(30 * DAY, 100);
    expect(pass2).toEqual({ prunedTasks: 1, prunedSessions: 0 });

    // Eligible aged tasks pruned
    expect(repository.task(oldDoneRender.id)).toBeUndefined();
    expect(repository.task(oldDeadRender.id)).toBeUndefined();

    // Protected tasks preserved
    expect(repository.task(linkedGen!.id)).toBeDefined();
    expect(repository.task(latestDeadRender.id)).toBeDefined();
    expect(repository.task(recentRender.id)).toBeDefined();
    expect(repository.task(pendingTask.id)).toBeDefined();

    // Sessions: expired gone, active kept
    expect(sessions.findExpiry('expired-session')).toBeUndefined();
    expect(sessions.findExpiry('active-session')).toBeDefined();
  });
});
