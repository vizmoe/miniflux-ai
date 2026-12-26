import type { FeatureKind, TaskType } from '../shared/contracts/index.js';

export interface RepositoryObserver {
  entry(units: number): void;
  feature(kind: FeatureKind, state: string): void;
  task(type: TaskType, state: string, duration: number): void;
  digest(job: string, partition: string, state: string): void;
  taskQueued?(): void;
}

export function noopObserver(): RepositoryObserver {
  return {
    entry: () => {},
    feature: () => {},
    task: () => {},
    digest: () => {},
  };
}
