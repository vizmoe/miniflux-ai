import { z } from 'zod';
import {
  queryDashboard,
  queryEntries,
  type EntryListItem,
} from '../db/admin-queries.js';
import type { Database } from '../db/database.js';
import { FEATURE_STATES } from '../shared/constants.js';

export type { EntryListItem };

const entryListQuerySchema = z
  .object({
    q: z.string().trim().max(200).optional(),
    state: z.enum(FEATURE_STATES).optional(),
    feature: z.enum(['translation', 'summary']).default('translation'),
    before_id: z.coerce.number().pipe(z.int().positive()).optional(),
    limit: z.coerce.number().pipe(z.int().min(1).max(100)).default(30),
    feed_id: z.coerce.number().pipe(z.int().positive()).optional(),
  })
  .strict();

export function dashboard(db: Database, now = Date.now()) {
  return queryDashboard(db, now);
}

export function listEntries(db: Database, input: unknown) {
  return queryEntries(db, entryListQuerySchema.parse(input));
}
