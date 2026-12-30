import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { getShanghaiParts } from '../../core/tradingClock';
import {
  isPerformanceDate, isStrategyPerformanceQuery,
  type StrategyPerformanceQuery, type StrategyPerformanceReport,
} from '../../shared/strategyPerformance';
import type { MainRuntimeContainer } from '../shellController';

export interface PerformanceJob {
  path: string;
  asOf: string;
  query: StrategyPerformanceQuery;
}

function runWorker(job: PerformanceJob): Promise<StrategyPerformanceReport> {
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

export function createPerformanceHandler(runtime: MainRuntimeContainer, run = runWorker) {
  let pending = false;
  return async (_event: unknown, input: unknown) => {
    if (pending) throw new Error('已有成绩查询进行中，请稍后重试');
    const status = runtime.scheduler?.getLatestState()?.status;
    const asOf = status?.tradeDate;
    if (runtime.replayEngine || status?.replay || runtime.isCleanupInProgress ||
        !isPerformanceDate(asOf) || asOf > getShanghaiParts(Date.now()).dateStr) {
      throw new Error('回放或交易日期未就绪，暂不可查询成绩');
    }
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
