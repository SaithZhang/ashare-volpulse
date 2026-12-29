import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { minuteIndexToLabel } from '../../src/core/tradingClock';
import { InteractiveReplayController } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { pairStrategyTrades, priceReplayTrade } from '../../src/shared/replayTrades';
import { StrategyReplay } from '../../src/main/replay/strategyReplay';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { recordedSignal } from './recordedSignal';

const symbol = '510300.SH';
const dates = ['2026-11-24', '2026-11-25', '2026-11-26'];

function seed(db: AppDatabase, day: number, price: (t: number) => number, missingAux = false, target = symbol) {
  const tradeDate = dates[day];
  const symbols = ['000001.SH', '399106.SZ', '000016.SH', '000852.SH', target];
  for (const sym of symbols) {
    if (missingAux && sym === '000016.SH') continue;
    let cumTurnover = 0;
    db.upsertIntradayBars(Array.from({ length: 240 }, (_, t) => {
      const barTurnover = sym === target && day === 1
        ? t < 20 ? 100 : t < 25 ? 50 : t < 30 ? 160 : 100
        : 100000000;
      cumTurnover += barTurnover;
      return {
        symbol: sym, tradeDate, minuteIndex: t, minuteStr: minuteIndexToLabel(t),
        price: sym === target ? price(t) : 1, cumTurnover, cumVolume: cumTurnover,
        barTurnover, source: 'tencent',
      };
    }));
  }
}

describe('isolated strategy replay', () => {
  let db: AppDatabase;
  let controller: InteractiveReplayController;
  beforeEach(() => {
    db = new AppDatabase(':memory:');
    db.upsertTradingDays(dates.map((date) => ({ date, isOpen: true })));
    db.upsertWatchlistItem({ symbol, name: '测试 ETF', sortOrder: 0, alertEnabled: true, customThresholdsJson: null });
    seed(db, 0, () => 1);
    controller = new InteractiveReplayController({
      database: db, getLiveMonitorConfig: () => ({ ...DEFAULT_MONITOR_CONFIG, alertsEnabled: false }),
    });
  });
  afterEach(() => { controller.dispose(); db.close(); });

  it('按自选跟随个股主提醒，显式 A 与 A+#4249 始终独立，切换不写实盘账本', () => {
    const stock = '603986.SH';
    db.upsertWatchlistItem({ symbol: stock, name: '测试股', sortOrder: 1, alertEnabled: true, customThresholdsJson: null });
    seed(db, 0, () => 1, false, stock);
    seed(db, 1, t => t < 29 ? 1 : t === 29 ? 1.005 : t === 30 ? 1.04 : 1.02, false, stock);
    const engine = new StrategyReplay(db);
    const exits = (main: 'stock' | 'stock-trail', choice: 'current' | 'stock' | 'stock-trail') => {
      engine.load(dates[1], { ...DEFAULT_FUSION_STRATEGY_CONFIG, stockStrategy: main, stockStrategySince: Date.now() }, choice);
      return engine.visible(52).signals.filter(s => s.symbol === stock).map(s => s.fusionMeta.exitReason);
    };
    expect(exits('stock-trail', 'stock')).toEqual([null]);
    expect(exits('stock-trail', 'current')).toEqual([null, 'TRAILING_DRAWDOWN']);
    expect(exits('stock', 'stock-trail')).toEqual([null, 'TRAILING_DRAWDOWN']);
    expect(exits('stock', 'current')).toEqual([null]);
    expect(db.getAlertEvents()).toEqual([]);
    expect(db.getFusionPositions()).toEqual([]);
  });

  it('静默只读已闭合分钟，午休不前进，同一分钟补数可刷新，重选不影响主账本', () => {
    seed(db, 1, t => t < 29 ? 1 : t < 45 ? 0.995 : 1.005);
    db.insertAlertEvent(recordedSignal());
    const original = db.getAlertEvents();
    const writes = vi.spyOn(db, 'recordFusionReview');
    const observer = new StrategyReplay(db);
    const view = (time: string) => observer.observe(dates[1], undefined, 'A', Date.parse(dates[1] + 'T' + time + '+08:00'));
    expect(view('09:25:00')).toMatchObject({ step: 0, signals: [] });
    expect(view('09:35:00').signals).toHaveLength(0);
    expect(view('09:59:59').signals).toHaveLength(0);
    const first = view('10:00:00');
    expect(first.signals.map(x => x.fusionMeta.action)).toEqual(['SELL']);
    const read = vi.spyOn(db, 'getIntradayBars');
    expect(view('10:00:03')).toEqual(first);
    expect(read).not.toHaveBeenCalled();
    seed(db, 1, () => 1);
    expect(view('10:00:05').signals).toHaveLength(0);
    seed(db, 1, t => t < 29 ? 1 : t < 45 ? 0.995 : 1.005);
    expect(view('10:00:08')).toEqual(first);
    expect(view('11:30:00')).toEqual(view('12:59:59'));
    expect(view('13:00:00').step).toBe(121);
    expect(view('15:00:00').signals.map(x => x.fusionMeta.action)).toEqual(['SELL', 'BUY']);
    expect(observer.observe(dates[1], undefined, 'stock-trail', Date.now()).signals).toHaveLength(0);
    expect(view('10:00:08')).toEqual(first);
    expect(db.getAlertEvents()).toEqual(original);
    expect(writes).not.toHaveBeenCalled();
    expect(db.getFusionPositions()).toEqual([]);
  });

  it('多策略对照独立于单策略时钟、主提醒和已读状态，回退不泄露未来', async () => {
    seed(db, 1, t => t < 29 ? 1 : t < 45 ? 0.995 : 1.005);
    db.insertAlertEvent(recordedSignal());
    const original = db.getAlertEvents();
    const loaded = await controller.loadDate(dates[1]);
    const snapshot = await controller.seek(30);
    const before = await controller.compareStrategies(['A', 'D']);
    expect(before?.native.A?.signals).toEqual([]);
    const live = await controller.compareStrategies(['A', 'D', 'stock', 'stock-trail'], {
      date: dates[1], until: Date.parse(dates[1] + 'T10:00:05+08:00'),
    });
    expect(live?.native.A?.signals.map(s => s.fusionMeta.action)).toEqual(['SELL']);
    expect(live?.native.stock?.signals).toEqual([]);
    expect(controller.getState().stepIndex).toBe(snapshot.stepIndex);
    expect((await controller.compareStrategies(['D', 'A']))?.native.A).toEqual(before?.native.A);
    await controller.seek(31);
    expect((await controller.compareStrategies(['A']))?.native.A).toEqual(live?.native.A);
    await controller.seek(0);
    expect((await controller.compareStrategies(['D', 'A']))?.native.A?.signals).toEqual([]);
    const end = await controller.seek(240);
    expect(end.strategyChoice).toBe(loaded.strategyChoice);
    expect(end.strategyReplay).toEqual(loaded.strategyReplay);
    expect(end.recordedFusionSignals).toEqual(loaded.recordedFusionSignals);
    expect(end.newlyTriggeredAlerts).toEqual([]);
    expect(db.getAlertEvents()).toEqual(original);
    expect(db.getFusionPositions()).toEqual([]);
  });

  it('switches replay rules before overnight carry, keeping the playhead and live overrides intact', async () => {
    db.upsertWatchlistItem({ ...db.getWatchlist()[0], customThresholdsJson: '{"etfStrategy":"A"}' });
    seed(db, 1, (t) => t < 29 ? 1 : 0.995);
    seed(db, 2, (t) => t <= 10 ? 1.095 : 1.01);
    db.insertAlertEvent(recordedSignal());
    const watch = db.getWatchlist();
    const before = db.getAlertEvents();
    await controller.loadDate(dates[2]);
    const original = await controller.seek(5);
    expect(original.strategyReplay.carried[0].fusionMeta.etfStrategy).toBe('A');
    await controller.play();
    const d = await controller.setStrategy('D');
    expect(d).toMatchObject({ strategyChoice: 'D', playing: false, tradeDate: dates[2], stepIndex: 5 });
    expect(d.strategyReplay.carried[0].fusionMeta.etfStrategy).toBe('D');
    expect(d.newlyTriggeredAlerts).toEqual([]);
    expect((await controller.setStrategy('stock')).strategyReplay).toMatchObject({ carried: [], signals: [] });
    const actual = await controller.setStrategy('recorded');
    expect(actual.recordedFusionSignals).toEqual(original.recordedFusionSignals);
    expect(actual.strategyReplay).toEqual({ carried: [], signals: [], warnings: [] });
    await expect(controller.setStrategy('plugin:unknown')).rejects.toThrow('策略不可用');
    expect(controller.getState().strategyChoice).toBe('recorded');
    expect((await controller.setStrategy('A')).strategyReplay).toEqual(original.strategyReplay);
    expect((await controller.setStrategy('current')).strategyReplay).toEqual(original.strategyReplay);
    expect(db.getAlertEvents()).toEqual(before);
    expect(db.getWatchlist()).toEqual(watch);
    expect(db.getFusionPositions()).toEqual([]);
  });

  it('recomputes from completed minutes regardless of recorded actions, with no future or live writes', async () => {
    seed(db, 1, (t) => t < 29 ? 1 : t < 45 ? 0.995 : 1.005);
    db.insertAlertEvent(recordedSignal());
    const review = vi.spyOn(db, 'recordFusionReview');
    const before = db.getAlertEvents();
    const day = await controller.loadDate(dates[1]);
    expect(day.recordedFusionSignals).toHaveLength(1);
    expect(day.strategyReplay.signals.map((s) => [s.minuteIndex, s.fusionMeta.action])).toEqual([
      [30, 'SELL'], [50, 'BUY'],
    ]);
    expect((await controller.seek(30)).strategyReplay.signals).toHaveLength(0);
    const opened = await controller.step(1);
    expect(opened.alerts).toEqual([]);
    expect(opened.newlyTriggeredAlerts).toEqual([]);
    expect(opened.strategyReplay.signals).toHaveLength(1);
    expect(pairStrategyTrades((await controller.seek(50)).strategyReplay)[0].exit).toBeUndefined();
    expect((await controller.step(1)).strategyReplay).toEqual(day.strategyReplay);
    expect((await controller.seek(31)).strategyReplay).toEqual(opened.strategyReplay);
    expect(db.getAlertEvents()).toEqual(before);
    expect(review).not.toHaveBeenCalled();
    expect(db.getFusionPositions()).toEqual([]);
  });

  it('carries an open reverse T across days, including direct date selection and a blocked buyback', async () => {
    seed(db, 1, (t) => t < 29 ? 1 : 0.995);
    seed(db, 2, (t) => t <= 10 ? 1.095 : 1.01);
    const day = await controller.loadDate(dates[2]);
    const open = (await controller.seek(0)).strategyReplay;
    expect(open.signals).toEqual([]);
    expect(open.carried).toMatchObject([{ tradeDate: dates[1], fusionMeta: { tradeSide: 'REV' } }]);
    const waiting = pairStrategyTrades((await controller.seek(5)).strategyReplay)[0];
    expect(waiting.blocked?.fusionMeta.limitBlocked).toBe(true);
    expect(waiting.exit).toBeUndefined();
    const round = pairStrategyTrades(day.strategyReplay)[0];
    expect(round.exit?.tradeDate).toBe(dates[2]);
    expect(round.exit?.fusionMeta.triggerPrice).toBe(1.01);
    expect(round.entry.fusionMeta.triggerPrice).toBe(0.995);
    expect((await controller.loadDate(dates[1])).strategyReplay.signals).toHaveLength(1);
    expect((await controller.loadDate(dates[2])).strategyReplay).toEqual(day.strategyReplay);
  });

  it('does not open on missing index data and recomputes when recorded data is backfilled', async () => {
    seed(db, 1, (t) => t < 29 ? 1 : 0.995, true);
    const day = await controller.loadDate(dates[1]);
    expect(day.strategyReplay.warnings.join()).toContain('辅助指数');
    expect(day.strategyReplay.signals).toEqual([]);
    seed(db, 1, (t) => t < 29 ? 1 : 0.995);
    controller.notifyRecordedDataUpdated([dates[1]]);
    expect(controller.getState().strategyReplay.signals).toHaveLength(1);
  });
});

describe('simulation quantity and net P&L', () => {
  it('sizes the entry once, charges round-trip fees once and never realizes a pending round', () => {
    const entry = recordedSignal({ tradeSide: 'REV', isEntry: true, action: 'SELL', triggerPrice: 1.4 });
    const exit = recordedSignal({ tradeSide: 'REV', isEntry: false, action: 'BUY', entryPrice: 1.4, triggerPrice: 1.402 });
    const size = { mode: 'amount', value: 14000 } as const;
    expect(priceReplayTrade({ entry }, size)).toEqual({ quantity: 10000, pnl: null });
    expect(priceReplayTrade({ entry, exit }, size)).toMatchObject({
      quantity: 10000, pnl: { gross: -2000, fees: 560, net: -2560 },
    });
    expect(priceReplayTrade({ entry, exit }, { ...size, value: 100 })).toEqual({ quantity: 0, pnl: null });
    const other = recordedSignal({ tradeSide: 'FWD', isEntry: false, action: 'SELL' });
    expect(pairStrategyTrades({ signals: [entry, other], carried: [], warnings: [] })[0].exit).toBeUndefined();
  });

  it('uses stock cost and positive sign for a profitable forward round', () => {
    const entry = { ...recordedSignal({ triggerPrice: 10 }), symbol: '300750.SZ' };
    const exit = { ...recordedSignal({ triggerPrice: 11, action: 'SELL' }), symbol: entry.symbol };
    expect(priceReplayTrade({ entry, exit }, { mode: 'quantity', value: 200 })).toEqual({
      quantity: 200, pnl: { gross: 20000, fees: 200, net: 19800, netPct: 9.9 },
    });
  });
});
