import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { readStrategyPerformance } from './storage/strategyPerformance';
import type { PerformanceJob } from './ipc/performanceQuery';

// 不构造 AppDatabase，避免建表、迁移与变更 WAL 配置。多条 SELECT 共享一次快照。
const { path, query, asOf }: PerformanceJob = workerData;
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec('PRAGMA query_only = ON; BEGIN');
  const report = readStrategyPerformance(db, query, asOf);
  db.exec('COMMIT');
  parentPort!.postMessage(report);
} finally {
  db.close();
}
