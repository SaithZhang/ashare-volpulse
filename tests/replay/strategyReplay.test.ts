import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { minuteIndexToLabel } from '../../src/core/tradingClock';
import { InteractiveReplayController } from '../../src/main/replay';
import { AppDatabase } from '../../src/main/storage/database';
import { DEFAULT_MONITOR_CONFIG } from '../../src/main/storage/monitorSettingsStore';
import { pairStrategyTrades, priceReplayTrade } from '../../src/shared/replayTrades';
import { recordedSignal } from './recordedSignal';

const symbol = '510300.SH';
const dates = ['2026-11-24', '2026-11-25', '2026-11-26'];

function seed(db: AppDatabase, day: number, price: (t: number) => number, missingAux = false) {
  const tradeDate = dates[day];
  const symbols = ['000001.SH', '399106.SZ', '000016.SH', '000852.SH', symbol];
  for (const sym of symbols) {
    if (missingAux && sym === '000016.SH') continue;
    let cumTurnover = 0;
    db.upsertIntradayBars(Array.from({ length: 240 }, (_, t) => {
      const barTurnover = sym === symbol && day === 1
        ? t < 20 ? 100 : t < 25 ? 50 : t < 30 ? 160 : 100
        : 100000000;
      cumTurnover += barTurnover;
      return {
        symbol: sym, tradeDate, minuteIndex: t, minuteStr: minuteIndexToLabel(t),
        price: sym === symbol ? price(t) : 1, cumTurnover, cumVolume: cumTurnover,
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
