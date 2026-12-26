import {
  MAINTENANCE_TASK_BATCH_LIMIT,
  TASK_RETENTION_MS,
} from '../shared/constants.js';
import type { Database } from './database.js';

export interface MaintenanceResult {
  prunedTasks: number;
  prunedSessions: number;
}

/**
 * Prunes bounded batches of aged unreferenced terminal tasks and expired admin
 * sessions, then updates SQLite planner statistics and performs a passive WAL
 * checkpoint. Never modifies or deletes immutable `artifacts` rows.
 */
export function runMaintenance(
  db: Database,
  now: number,
  retentionMs = TASK_RETENTION_MS,
  batchLimit = MAINTENANCE_TASK_BATCH_LIMIT,
): MaintenanceResult {
  const cutoff = now - retentionMs;
  const result = db.transaction(() => {
    const prunedTasks = db.run(
      `DELETE FROM tasks
       WHERE id IN (
         SELECT t.id
         FROM tasks t
         WHERE t.state IN ('done', 'dead')
           AND t.updated_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM entry_feature_states f
             WHERE f.last_generation_task_id = t.id
           )
           AND NOT (
             t.type = 'render'
             AND t.state = 'dead'
             AND EXISTS (
               SELECT 1 FROM entries e
               WHERE e.entry_id = t.entry_id
                 AND e.rendered_generation < e.render_generation
                 AND t.dedup_key = 'render:' || e.entry_id || ':' || e.render_generation
             )
           )
         ORDER BY t.id ASC
         LIMIT ?
       )`,
      cutoff,
      batchLimit,
    ).changes;
    const prunedSessions = db.run(
      'DELETE FROM admin_sessions WHERE expires_at <= ?',
      now,
    ).changes;
    return { prunedTasks, prunedSessions };
  });
  db.sqlite.pragma('optimize');
  db.sqlite.pragma('wal_checkpoint(PASSIVE)');
  return result;
}
