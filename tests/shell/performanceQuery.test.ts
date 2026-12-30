import { describe, expect, it, vi } from 'vitest';
import { createPerformanceHandler, type PerformanceJob } from '../../src/main/ipc/performanceQuery';
import type { MainRuntimeContainer } from '../../src/main/shellController';
import type { StrategyPerformanceReport } from '../../src/shared/strategyPerformance';

const query = { symbol: '588000.SH', mode: 'common', period: 'today',
  versions: [{ strategyId: 'A', version: '1' }] };
function fixture() {
  const status = { tradeDate: '2026-01-05', replay: false };
  const runtime = {
    scheduler: { getLatestState: () => ({ status }) },
    database: { getDatabasePath: vi.fn(() => 'internal.db') },
    replayEngine: false, isCleanupInProgress: false,
  };
  const run = vi.fn(async (_job: PerformanceJob) => ({ rows: [] }) as unknown as StrategyPerformanceReport);
  const read = createPerformanceHandler(runtime as unknown as MainRuntimeContainer, run);
  return { runtime, status, run, read: (input: unknown) => read(null, input) };
}

describe('成绩查询边界', () => {
  it('按需单并发，实际截止日与库路径只由主进程提供', async () => {
    const { runtime, run, read } = fixture();
    expect(runtime.database.getDatabasePath).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    const first = read({ ...query, asOf: '2099-12-31', path: '/other', sql: 'ignored',
      versions: [{ ...query.versions[0], extra: 'ignored' }] });
    await expect(read(query)).rejects.toThrow('进行中');
    await expect(first).resolves.toEqual({ rows: [] });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ path: 'internal.db', asOf: '2026-01-05', query });
  });

  it('异常不泄漏库路径，失败后释放并发限制', async () => {
    const { run, read } = fixture();
    run.mockRejectedValueOnce(new Error('internal.db'));
    await expect(read(query)).rejects.toThrow(/^本地成绩查询失败或超时，请缩短区间后重试$/);
    await expect(read(query)).resolves.toEqual({ rows: [] });
  });

  it('非法参数、未来日期、回放、清理期间均不启动线程', async () => {
    const { status, runtime, run, read } = fixture();
    for (const input of [null, { ...query, symbol: 'x' }, { ...query, versions: [] },
      { ...query, costs: { minimumCommission: -1 } },
      { ...query, period: 'custom', startDate: '2026-01-01', endDate: '2026-01-06' }]) {
      await expect(read(input)).rejects.toThrow();
    }
    status.replay = true;
    await expect(read(query)).rejects.toThrow();
    status.replay = false;
    runtime.replayEngine = true;
    await expect(read(query)).rejects.toThrow();
    runtime.replayEngine = false;
    runtime.isCleanupInProgress = true;
    await expect(read(query)).rejects.toThrow();
    runtime.isCleanupInProgress = false;
    status.tradeDate = '2099-01-01';
    await expect(read(query)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
});
