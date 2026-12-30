import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getShanghaiParts } from '../../core/tradingClock';
import {
  isPerformanceDate, isStrategyPerformanceQuery,
  type StrategyPerformanceQuery, type StrategyPerformanceReport,
} from '../../shared/strategyPerformance';
import type { StrategyPerformanceIdentity } from '../../shared/ipc';
import type { MainRuntimeContainer } from '../shellController';

export interface PerformanceJob {
  path: string;
  asOf: string;
  query: StrategyPerformanceQuery;
}

export type HistoryJob = Pick<PerformanceJob, 'path' | 'asOf'> & { history: true };

function runWorker<T>(job: PerformanceJob | HistoryJob): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'performanceWorker.js'), {
      workerData: job, resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.unref();
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error('成绩查询超时'));
    }, 30_000);
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('成绩查询线程已退出'));
    });
  });
}

function performanceDate(runtime: MainRuntimeContainer) {
  const status = runtime.scheduler?.getLatestState()?.status;
  const asOf = status?.tradeDate;
  if (runtime.replayEngine || status?.replay || runtime.isCleanupInProgress ||
      !isPerformanceDate(asOf) || asOf > getShanghaiParts(Date.now()).dateStr) {
    throw new Error('回放或交易日期未就绪，暂不可查询成绩');
  }
  return asOf;
}

export function createPerformanceHistoryHandler(runtime: MainRuntimeContainer,
  run: (job: HistoryJob) => Promise<StrategyPerformanceIdentity[]> = runWorker) {
  let pending = false;
  return async () => {
    if (pending) throw new Error('历史标的查询进行中');
    const asOf = performanceDate(runtime);
    const path = runtime.database?.getDatabasePath();
    if (!path) throw new Error('本地成绩库未就绪');
    pending = true;
    try {
      const rows = await run({ path, asOf, history: true });
      if (performanceDate(runtime) !== asOf || runtime.database?.getDatabasePath() !== path)
        throw new Error('历史查询已过期');
      return rows;
    } catch {
      throw new Error('历史标的读取失败或交易日已变化，请重试');
    } finally {
      pending = false;
    }
  };
}

export function createPerformanceHandler(runtime: MainRuntimeContainer,
  run: (job: PerformanceJob) => Promise<StrategyPerformanceReport> = runWorker) {
  let pending = false;
  return async (_event: unknown, input: unknown) => {
    if (pending) throw new Error('已有成绩查询进行中，请稍后重试');
    const asOf = performanceDate(runtime);
    if (!isStrategyPerformanceQuery(input) ||
        (input.period === 'custom' && input.endDate! > asOf)) {
      throw new Error('查询条件无效或超出当前交易日');
    }
    const path = runtime.database?.getDatabasePath();
    if (!path) throw new Error('本地成绩库未就绪');
    // 只复制已校验字段，不将任意渲染进程载荷、路径或查询语句转交线程。
    const { symbol, mode, period, versions, baseline, costs, startDate, endDate } = input;
    const query: StrategyPerformanceQuery = {
      symbol, mode, period, costs,
      versions: versions.map(({ strategyId, version }) => ({ strategyId, version })),
      baseline: baseline && { strategyId: baseline.strategyId, version: baseline.version },
      ...(period === 'custom' ? { startDate, endDate } : {}),
    };
    pending = true;
    try {
      return await run({ path, asOf, query });
    } catch {
      throw new Error('本地成绩查询失败或超时，请缩短区间后重试');
    } finally {
      pending = false;
    }
  };
}
