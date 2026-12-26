import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Sqlite from 'better-sqlite3';
import { flockSync } from 'fs-ext';
import {
  INSTANCE_LOCK_FILE,
  SQLITE_DATABASE_FILE,
} from '../shared/constants.js';

interface MigrationJournal {
  entries: Array<{
    tag: string;
    when: number;
  }>;
}

/**
 * Applies Drizzle-generated SQL migrations natively via better-sqlite3,
 * maintaining byte-compatible `__drizzle_migrations` metadata without loading
 * `drizzle-orm` (~90-130 MiB RSS spike) into the production runtime.
 */
export function applyMigrations(
  sqlite: Sqlite.Database,
  migrationsFolder: string,
): void {
  const journalPath = join(migrationsFolder, 'meta', '_journal.json');
  const journal = JSON.parse(
    readFileSync(journalPath, 'utf8'),
  ) as MigrationJournal;
  const migrations = journal.entries.map((entry) => {
    const raw = readFileSync(
      join(migrationsFolder, `${entry.tag}.sql`),
      'utf8',
    );
    return {
      statements: raw.split('--> statement-breakpoint'),
      createdAt: entry.when,
      hash: createHash('sha256').update(raw).digest('hex'),
    };
  });
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS "__drizzle_migrations" (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at numeric
    )
  `);
  const last = sqlite
    .prepare(
      'SELECT id, hash, created_at FROM "__drizzle_migrations" ORDER BY created_at DESC LIMIT 1',
    )
    .get() as { created_at: number | string } | undefined;
  const lastCreatedAt =
    last === undefined ? -Infinity : Number(last.created_at);
  const record = sqlite.prepare(
    'INSERT INTO "__drizzle_migrations" ("hash", "created_at") VALUES (?, ?)',
  );
  let applied = 0;
  sqlite.transaction(() => {
    for (const migration of migrations) {
      if (lastCreatedAt < migration.createdAt) {
        for (const statement of migration.statements) {
          if (statement.trim()) sqlite.exec(statement);
        }
        record.run(migration.hash, migration.createdAt);
        applied++;
      }
    }
  })();
  if (applied > 0) sqlite.pragma('optimize');
}

/** Owns the kernel lock for its entire lifetime, including all migrations. */
export class Database {
  readonly sqlite!: Sqlite.Database;
  private readonly lockFd: number;
  private closed = false;
  private readonly commitCallbacks: Array<Array<() => void>> = [];
  private readonly statements = new Map<string, Sqlite.Statement>();
  constructor(root = process.cwd()) {
    mkdirSync(resolve(root, 'data'), { recursive: true, mode: 0o700 });
    this.lockFd = openSync(resolve(root, INSTANCE_LOCK_FILE), 'a+', 0o600);
    try {
      flockSync(this.lockFd, 'exnb');
    } catch {
      closeSync(this.lockFd);
      throw new Error('instance_lock_unavailable');
    }
    try {
      const databasePath = resolve(root, SQLITE_DATABASE_FILE);
      // A crash can leave WAL/SHM files from an older, more permissive release.
      // Restrict them before SQLite opens or recovers any existing journal.
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          chmodSync(databasePath + suffix, 0o600);
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !('code' in error) ||
            error.code !== 'ENOENT'
          )
            throw error;
        }
      }
      this.sqlite = new Sqlite(databasePath);
      chmodSync(databasePath, 0o600);
      this.sqlite.pragma('journal_mode = WAL');
      this.sqlite.pragma('busy_timeout = 5000');
      this.sqlite.pragma('foreign_keys = ON');
      this.sqlite.pragma('synchronous = NORMAL');
      this.sqlite.pragma('cache_size = -2000');
      const migrationsFolder = resolve(
        dirname(fileURLToPath(import.meta.url)),
        '../../drizzle',
      );
      applyMigrations(this.sqlite, migrationsFolder);
    } catch (error) {
      this.sqlite?.close();
      flockSync(this.lockFd, 'un');
      closeSync(this.lockFd);
      throw error;
    }
  }
  transaction<T>(work: () => T): T {
    const callbacks: Array<() => void> = [];
    this.commitCallbacks.push(callbacks);
    let result: T;
    try {
      result = this.sqlite.transaction(work).immediate();
    } catch (error) {
      this.commitCallbacks.pop();
      throw error;
    }
    this.commitCallbacks.pop();
    const parent = this.commitCallbacks.at(-1);
    if (parent) parent.push(...callbacks);
    else for (const callback of callbacks) this.afterCommit(callback);
    return result;
  }
  /** Observability cannot report a rolled-back mutation or undo a commit. */
  afterCommit(callback: () => void): void {
    const pending = this.commitCallbacks.at(-1);
    if (pending) pending.push(callback);
    else {
      try {
        callback();
      } catch {
        /* instrumentation is not durable work */
      }
    }
  }
  get<T>(sql: string, ...params: unknown[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }
  all<T>(sql: string, ...params: unknown[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }
  run(sql: string, ...params: unknown[]): Sqlite.RunResult {
    return this.statement(sql).run(...params);
  }
  private statement(sql: string): Sqlite.Statement {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = this.sqlite.prepare(sql);
    // SQL templates contain placeholders, never article bodies or credentials.
    // Bound the cache even when Admin filters create different query shapes.
    if (this.statements.size >= 128)
      this.statements.delete(this.statements.keys().next().value!);
    this.statements.set(sql, statement);
    return statement;
  }
  ping(): boolean {
    return this.get<{ ok: number }>('SELECT 1 AS ok')?.ok === 1;
  }
  close(): void {
    if (this.closed) return;
    this.sqlite.close();
    this.statements.clear();
    flockSync(this.lockFd, 'un');
    closeSync(this.lockFd);
    this.closed = true;
  }
}
