import {
  bindingSchema,
  cursorSchema,
  type Binding,
} from '../shared/contracts/index.js';
import { ApiError } from '../shared/errors.js';
import { canonicalJson } from '../shared/primitives.js';
import type { Database } from './database.js';

export class ServiceStateStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number,
  ) {}

  binding(): Binding | undefined {
    const row = this.db.get<{ value: string }>(
      "SELECT value FROM service_state WHERE key = 'miniflux_account_binding'",
    );
    return row ? bindingSchema.parse(JSON.parse(row.value)) : undefined;
  }

  bind(value: Binding, expected?: Binding): void {
    const encoded = canonicalJson(bindingSchema.parse(value));
    this.db.transaction(() => {
      const current = this.binding();
      if (canonicalJson(current ?? null) !== canonicalJson(expected ?? null))
        throw new ApiError(409, 'miniflux_binding_conflict');
      this.db.run(
        "INSERT INTO service_state(key,value,updated_at) VALUES('miniflux_account_binding',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        encoded,
        this.now(),
      );
    });
  }

  cursor(): number | undefined {
    const row = this.db.get<{ value: string }>(
      "SELECT value FROM service_state WHERE key = 'new_entry_poll_cursor'",
    );
    return row
      ? cursorSchema.parse(JSON.parse(row.value)).after_entry_id
      : undefined;
  }

  setCursor(value: number): void {
    const payload = cursorSchema.parse({
      schema_version: 1,
      after_entry_id: value,
    });
    if (value < (this.cursor() ?? 0)) throw new Error('cursor_regression');
    this.db.run(
      "INSERT INTO service_state(key,value,updated_at) VALUES('new_entry_poll_cursor',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      canonicalJson(payload),
      this.now(),
    );
  }

  outputFeedIds(): Set<number> {
    return new Set(
      this.db
        .all<{ feed_id: number }>(
          'SELECT feed_id FROM digest_output_feeds WHERE feed_id IS NOT NULL',
        )
        .map((f) => f.feed_id),
    );
  }
}
