import type { TaskType } from '../shared/contracts/index.js';
import type { Database } from './database.js';

export class MetricsQueries {
  constructor(private readonly db: Database) {}

  inflightTasks(type: TaskType): number {
    return this.db.get<{ n: number }>(
      "SELECT count(*) AS n FROM tasks WHERE type=? AND state='leased'",
      type,
    )!.n;
  }

  renderPendingEntries(): number {
    return this.db.get<{ n: number }>(
      'SELECT count(*) AS n FROM entries WHERE render_generation>rendered_generation',
    )!.n;
  }
}
