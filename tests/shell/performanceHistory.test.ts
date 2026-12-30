import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  createPerformanceHandler, createPerformanceHistoryHandler, type HistoryJob,
} from '../../src/main/ipc/performanceQuery';
import type { MainRuntimeContainer } from '../../src/main/shellController';
import { LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';
import { readPerformanceHistory } from '../../src/main/storage/performanceHistory';
import type { StrategyPerformanceReport } from '../../src/shared/strategyPerformance';

const date = '2026-01-05';

describe('跨日成绩历史身份', () => {
  it('已删除标的和下线版本可查，同版去重，排除无事件及未来记录，不需要 state 列', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(readPerformanceHistory(db, date)).toEqual([]);
      db.exec(`CREATE TABLE journal_runs(id TEXT PRIMARY KEY, symbol TEXT, strategy TEXT, version TEXT);
        CREATE TABLE journal_events(run TEXT,trade_date TEXT,recorded_at INTEGER);
        INSERT INTO journal_runs VALUES ('old','510300.SH','retired','1'),
          ('same','510300.SH','retired','2'),('future','510300.SH','retired','3'),
          ('empty','600000.SH','stock','1'),('late','588000.SH','D','1');
        `);
      const add = db.prepare('INSERT INTO journal_events VALUES (?,?,?)');
      const tomorrow = Date.parse('2026-01-06T00:00:00+08:00');
      add.run('old', '2026-01-02', tomorrow - 3 * 86400000 - 1);
      add.run('old', date, tomorrow - 1);
      add.run('same', date, tomorrow - 1);
      add.run('future', '2026-01-06', tomorrow);
      add.run('late', date, tomorrow);
      db.exec('PRAGMA query_only = ON');
      const expected = ['1', '2'].map(version => ({ symbol: '510300.SH', strategyId: 'retired', version }));
      expect(readPerformanceHistory(db, date)).toEqual(expected);
      expect(readPerformanceHistory(db, '2026-01-02')).toEqual(expected.slice(0, 1));
      expect(() => readPerformanceHistory(db, '2026-02-30')).toThrow();
    } finally { db.close(); }
  });

  it('仅三个正式 V3 版本提供标的范围，不启用或创建运行记录', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const journal = new LiveJournalStore(db);
      const catalog = journal.snapshot(date).catalog!;
      const restricted = catalog.filter(item => item.symbols);
      expect(restricted.map(item => item.strategyId)).toEqual(['V3', 'V3-BULL', 'V3-Bear']);
      for (const item of restricted) expect(item).toMatchObject({ symbols: ['588000.SH'], enabled: false });
      expect(readPerformanceHistory(db, date)).toEqual([]);
    } finally { db.close(); }
  });

  it('只接受主进程日期与路径，拒绝回放、清理、缺库、未来及返回前交易日变化', async () => {
    const status = { tradeDate: date, replay: false };
    const state = { replayEngine: false, isCleanupInProgress: false, database: { getDatabasePath: () => 'temp.db' },
      scheduler: { getLatestState: () => ({ status }) } };
    const runtime = state as unknown as MainRuntimeContainer;
    const run = vi.fn(async (_job: HistoryJob) => []);
    const history = createPerformanceHistoryHandler(runtime, run);
    expect(run).not.toHaveBeenCalled();
    state.replayEngine = true;
    await expect(history()).rejects.toThrow();
    state.replayEngine = false;
    status.replay = true;
    await expect(history()).rejects.toThrow();
    status.replay = false;
    state.isCleanupInProgress = true;
    await expect(history()).rejects.toThrow();
    state.isCleanupInProgress = false;
    status.tradeDate = '2099-01-01';
    await expect(history()).rejects.toThrow();
    status.tradeDate = date;
    await expect(createPerformanceHistoryHandler({ ...runtime, database: null }, run)()).rejects.toThrow('未就绪');
    expect(run).not.toHaveBeenCalled();
    const waiting = history();
    const duplicate = history();
    status.tradeDate = '2026-01-06';
    await expect(waiting).rejects.toThrow('已变化');
    await expect(duplicate).rejects.toThrow('进行中');
    expect(run).toHaveBeenCalledWith({ path: 'temp.db', asOf: date, history: true });
    run.mockRejectedValueOnce(new Error('temp.db'));
    await expect(history()).rejects.toThrow(/^历史标的读取失败或交易日已变化，请重试$/);
    const report = createPerformanceHandler(runtime, async () => ({ rows: [] }) as unknown as StrategyPerformanceReport);
    await expect(report(null, { symbol: '588000.SH', period: 'all', mode: 'common',
      versions: [{ strategyId: 'D', version: '1' }] })).resolves.toEqual({ rows: [] });
    await expect(history()).resolves.toEqual([]);
  });
});
