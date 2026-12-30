import type { DatabaseSync } from 'node:sqlite';
import type { StrategyPerformanceIdentity } from '../../shared/ipc';
import { isPerformanceDate } from '../../shared/strategyPerformance';

/** 不依赖自选、目录或恢复点。利用 (run, trade_date, rule) 索引，找到一条事件即停止。 */
export function readPerformanceHistory(db: DatabaseSync, asOf: string): StrategyPerformanceIdentity[] {
  if (!isPerformanceDate(asOf)) throw new Error('无效截止日期');
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('journal_runs','journal_events')`).all();
  if (tables.length !== 2) return [];
  const nextDay = Date.parse(asOf + 'T00:00:00+08:00') + 86_400_000;
  return db.prepare(`SELECT r.symbol, r.strategy AS strategyId, r.version
    FROM journal_runs r WHERE EXISTS (
      SELECT 1 FROM journal_events e WHERE e.run = r.id AND e.trade_date <= ?
        AND e.recorded_at < ?
    ) ORDER BY r.symbol, r.strategy, r.version`).all(asOf, nextDay).map(row => ({
    symbol: String(row.symbol), strategyId: String(row.strategyId), version: String(row.version),
  }));
}
