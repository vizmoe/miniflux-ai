import type { Database } from './database.js';

export class AdminSessionStore {
  constructor(private readonly db: Database) {}

  findExpiry(tokenHash: string): number | undefined {
    return this.db.get<{ expires_at: number }>(
      'SELECT expires_at FROM admin_sessions WHERE token_hash=?',
      tokenHash,
    )?.expires_at;
  }

  replace(
    previousHash: string,
    nextHash: string,
    now: number,
    expiresAt: number,
  ): void {
    this.db.transaction(() => {
      this.db.run(
        'DELETE FROM admin_sessions WHERE expires_at<=? OR token_hash=?',
        now,
        previousHash,
      );
      // A bounded set of devices prevents unbounded durable session accumulation.
      this.db.run(
        'DELETE FROM admin_sessions WHERE token_hash IN (SELECT token_hash FROM admin_sessions ORDER BY expires_at DESC LIMIT -1 OFFSET 31)',
      );
      this.db.run(
        'INSERT INTO admin_sessions(token_hash,expires_at) VALUES(?,?)',
        nextHash,
        expiresAt,
      );
    });
  }

  delete(tokenHash: string): void {
    this.db.run('DELETE FROM admin_sessions WHERE token_hash=?', tokenHash);
  }
}
