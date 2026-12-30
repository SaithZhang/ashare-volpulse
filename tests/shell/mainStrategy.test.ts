import { afterEach, describe, expect, it, vi } from 'vitest';
import { getShanghaiParts } from '../../src/core/tradingClock';
import { registerFusionIpcHandlers, type MainIpcContext } from '../../src/main/ipc';
import { AppDatabase } from '../../src/main/storage/database';
import { MonitorSettingsStore } from '../../src/main/storage/monitorSettingsStore';
import { WatchlistService } from '../../src/main/storage/watchlistService';
import { IPC_CHANNELS } from '../../src/shared/ipc';

const symbol = '588000.SH';
const tradeDate = getShanghaiParts(Date.now()).dateStr;
const original = '{"fusionEnabled":false,"cooldownMinutes":9,"extra":12}';
function fixture() {
  const db = new AppDatabase(':memory:');
  const store = new MonitorSettingsStore(db);
  const watchlist = new WatchlistService(db);
  for (const code of [symbol, '603986.SH']) db.upsertWatchlistItem({
    symbol: code, name: code, alertEnabled: false, sortOrder: 1, customThresholdsJson: original,
  });
  const expectedFusion = store.update({ fusionStrategy: {
    preset: 'same_freq', etfW: 7, enabled: false, etfReverseEnabled: false,
  } }).fusionStrategy!;
  const status = { tradeDate, replay: false };
  const liveStrategyJournal = { readOnly: false };
  const scheduler = { getLatestState: () => ({ status, liveStrategyJournal }), updateFusionStrategy: vi.fn(), refreshNow: vi.fn() };
  const runtime = { monitorSettingsStore: store, watchlistService: watchlist, scheduler,
    isCleanupInProgress: false, replayEngine: false };
  const handlers = new Map<string, (e: unknown, value: unknown) => { ok: boolean }>();
  const ipcMain = { handle: handlers.set.bind(handlers) };
  const write = vi.spyOn(db, 'setSetting');
  const upsert = vi.spyOn(db, 'upsertWatchlistItem');
  registerFusionIpcHandlers({ runtime, ipcMain } as unknown as MainIpcContext);
  const apply = (input: object) => handlers.get(IPC_CHANNELS.APPLY_MAIN_STRATEGY)!({}, {
    tradeDate, expectedFusion: structuredClone(expectedFusion), ...input,
  }).ok;
  return { db, apply, expectedFusion, scheduler, runtime, status, store, watchlist, write, upsert };
}

afterEach(() => vi.restoreAllMocks());

describe('主策略预览后提交', () => {
  it('注册和同值确认零写入，变更只提交版本，旧快照不能覆盖新选择', () => {
    const { db, apply, store, scheduler, expectedFusion, write, upsert } = fixture();
    try {
      expect(apply({ scope: 'etf', expectedInheritedSymbols: [symbol], choice: 'A' })).toBe(true);
      expect(write).not.toHaveBeenCalled();
      const patch = vi.spyOn(store, 'update');
      expect(apply({ scope: 'stock', expectedInheritedSymbols: ['603986.SH'], choice: 'stock-trail' })).toBe(true);
      expect(patch).toHaveBeenCalledWith({ fusionStrategy: { stockStrategy: 'stock-trail' } });
      expect(apply({ scope: 'etf', expectedInheritedSymbols: [symbol], choice: 'D' })).toBe(false);
      const saved = store.load().fusionStrategy!;
      expect(saved).toEqual({ ...expectedFusion, stockStrategy: 'stock-trail', stockStrategySince: expect.any(Number) });
      expect(scheduler.updateFusionStrategy).toHaveBeenCalledWith({
        stockStrategy: 'stock-trail', stockStrategySince: saved.stockStrategySince,
      });
      expect(apply({ scope: 'etf', expectedInheritedSymbols: [symbol], choice: 'D', expectedFusion: saved })).toBe(true);
      expect(store.load().fusionStrategy).toEqual({ ...saved, etfStrategy: 'D', etfStrategySince: expect.any(Number) });
      expect(scheduler.refreshNow).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it.each(['新增', '删除', '同数量更换', '撤销覆盖', '未提交清单'])('拒绝全局预览后范围变化：%s', change => {
    const { db, apply, store, watchlist, scheduler, write, upsert } = fixture();
    try {
      const other = '510300.SH';
      const add = () => watchlist.add({ symbol: other, name: other });
      if (change === '撤销覆盖') {
        add();
        watchlist.update({ symbol: other, etfStrategy: 'A' });
      }
      const expectedInheritedSymbols = change === '未提交清单' ? undefined : [symbol];
      if (change === '新增' || change === '同数量更换') add();
      if (change === '删除' || change === '同数量更换') watchlist.remove(symbol);
      if (change === '撤销覆盖') watchlist.update({ symbol: other, etfStrategy: null });
      const before = { settings: store.load(), rows: watchlist.list() };
      upsert.mockClear();
      write.mockClear();
      expect(apply({ scope: 'etf', choice: 'D', expectedInheritedSymbols })).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
      expect(scheduler.updateFusionStrategy).not.toHaveBeenCalled();
      expect({ settings: store.load(), rows: watchlist.list() }).toEqual(before);
    } finally { db.close(); }
  });

  it('按同类实际继承标的核验，忽略排序、异类和已有覆盖，股票同样拒绝范围变化', () => {
    const { db, apply, watchlist } = fixture();
    try {
      watchlist.add({ symbol: '510300.SH', name: 'ETF' });
      watchlist.add({ symbol: '159915.SZ', name: '创业板' });
      watchlist.update({ symbol: '159915.SZ', etfStrategy: 'A' });
      watchlist.add({ symbol: '600519.SH', name: '股票' });
      expect(apply({ scope: 'stock', choice: 'stock-trail', expectedInheritedSymbols: ['603986.SH'] })).toBe(false);
      expect(apply({ scope: 'etf', choice: 'D', expectedInheritedSymbols: ['510300.SH', symbol] })).toBe(true);
    } finally { db.close(); }
  });

  it('单 ETF 只改顶层选择，保留阈值、关闭状态和其他标的，支持恢复继承', () => {
    const { db, apply, watchlist, write } = fixture();
    try {
      const request = { scope: 'symbol', choice: 'D', symbol, expectedThresholdsJson: original };
      const read = () => watchlist.list().find(row => row.symbol === symbol)!;
      expect(apply({ ...request, symbol: '603986.SH' })).toBe(false);
      expect(apply(request)).toBe(true);
      const saved = read();
      expect(saved.alertEnabled).toBe(false);
      expect(JSON.parse(saved.customThresholdsJson!)).toEqual({
        ...JSON.parse(original), etfStrategy: 'D', etfStrategySince: expect.any(Number),
      });
      expect(apply({ ...request, choice: null })).toBe(false);
      expect(apply({ ...request, choice: null, expectedThresholdsJson: saved.customThresholdsJson })).toBe(true);
      expect(JSON.parse(read().customThresholdsJson!)).toEqual({
        ...JSON.parse(original), etfStrategySince: expect.any(Number),
      });
      expect(watchlist.list().find(row => row.symbol !== symbol)?.customThresholdsJson).toBe(original);
      expect(write).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('拒绝越权选项、历史快照、清理及回放', () => {
    const { db, apply, write, upsert, runtime, status } = fixture();
    try {
      const request = { scope: 'etf', expectedInheritedSymbols: [symbol], choice: 'D' };
      expect(apply({ ...request, choice: 'plugin:test' })).toBe(false);
      expect(apply({ ...request, tradeDate: '2000-01-01' })).toBe(false);
      runtime.isCleanupInProgress = true;
      expect(apply(request)).toBe(false);
      runtime.isCleanupInProgress = false;
      runtime.replayEngine = true;
      expect(apply(request)).toBe(false);
      runtime.replayEngine = false;
      const journal = runtime.scheduler.getLatestState().liveStrategyJournal;
      journal.readOnly = true;
      expect(apply(request)).toBe(false);
      journal.readOnly = false;
      status.replay = true;
      expect(apply(request)).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(upsert).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
