import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { readStrategyPerformance } from './storage/strategyPerformance';
import { readPerformanceHistory } from './storage/performanceHistory';
import type { HistoryJob, PerformanceJob } from './ipc/performanceQuery';

// 不构造 AppDatabase，避免建表、迁移与变更 WAL 配置。多条 SELECT 共享一次快照。
const job: PerformanceJob | HistoryJob = workerData;
const { path, asOf } = job;
const db = new DatabaseSync(path, { readOnly: true });
try {
  db.exec('PRAGMA query_only = ON; BEGIN');
  const report = 'history' in job
    ? readPerformanceHistory(db, asOf)
    : readStrategyPerformance(db, job.query, asOf);
  db.exec('COMMIT');
  parentPort!.postMessage(report);
} finally {
  db.close();
}
