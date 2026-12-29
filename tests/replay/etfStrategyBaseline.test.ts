import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { minuteIndexToLabel } from '../../src/core/tradingClock';
import { StrategyReplay } from '../../src/main/replay/strategyReplay';
import { AppDatabase } from '../../src/main/storage/database';
import { pairStrategyTrades, priceReplayTrade } from '../../src/shared/replayTrades';
import type { EtfStrategy } from '../../src/shared/types';

const date = '2026-12-29';
const pool = ['588000.SH', '588170.SH'];
const size = { mode: 'quantity', value: 10_000 } as const;

// 腾讯真实分钟线，按交易日、代码、连续分钟索引排列。指数只用累计额或价格，ETF 另需单分钟额。
type Bar = [price: number, cumVolume: number, cumTurnover: number, barTurnover?: number];
const bars: Record<string, Record<string, Bar[]>> = JSON.parse(
  readFileSync(new URL('../fixtures/strategy/2026-12-29.json', import.meta.url), 'utf8'),
);

function replayDay(etfStrategy: EtfStrategy) {
  const db = new AppDatabase(':memory:');
  try {
    // 保留前 10 日两市量能基线。两 ETF 和两个辅助指数只提供昨收，避免生成昨天的模拟仓。
    const dates = Object.keys(bars).sort();
    expect(dates).toHaveLength(11);
    expect(dates.slice(-2)).toEqual(['2026-12-28', date]);
    db.upsertTradingDays(dates.map(date => ({ date, isOpen: true })));
    for (const tradeDate of dates) {
      const symbols = ['000001.SH', '399106.SZ'];
      if (tradeDate >= '2026-12-28') symbols.push('000016.SH', '000852.SH', ...pool);
      expect(Object.keys(bars[tradeDate]).sort()).toEqual(symbols.sort());
      for (const [symbol, rows] of Object.entries(bars[tradeDate])) {
        const closeOnly = tradeDate === '2026-12-28' && !['000001.SH', '399106.SZ'].includes(symbol);
        expect(rows).toHaveLength(closeOnly ? 1 : 240);
        db.upsertIntradayBars(rows.map(([price, cumVolume, cumTurnover, barTurnover], i) => {
          const minuteIndex = closeOnly ? 239 : i;
          return {
            symbol, tradeDate, minuteIndex, minuteStr: minuteIndexToLabel(minuteIndex),
            price, cumVolume, cumTurnover, barTurnover: barTurnover ?? null, source: 'tencent',
          };
        }));
      }
    }
    pool.forEach((symbol, sortOrder) => db.upsertWatchlistItem({
      symbol, name: symbol, sortOrder, alertEnabled: true, customThresholdsJson: null,
    }));
    const replay = new StrategyReplay(db);
    replay.load(date, { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true, etfStrategy });
    expect(replay.visible(0)).toEqual({ carried: [], signals: [], warnings: [] });
    const state = replay.visible(240);
    expect(state.warnings).toEqual([]);
    expect(state.carried).toEqual([]);
    expect(state.signals).toHaveLength(4);
    for (const signal of state.signals) {
      expect(signal.tradeDate).toBe(date);
      expect(signal.fusionMeta.limitBlocked).toBe(false);
      expect(replay.visible(signal.minuteIndex).signals).not.toContainEqual(signal);
      expect(replay.visible(signal.minuteIndex + 1).signals).toContainEqual(signal);
    }
    return state;
  } finally {
    db.close();
  }
}

// b9b89bb 同池独立回放，分钟为提示索引（用上一闭合价），价格为厘，金额为分，往返万四、无滑点。
const buy170 = '缩转放(0.35→1.80x) + 站上均价线 + 大盘预测斜率 +70亿';
const baseline = {
  A: {
    net: -5798,
    trades: [
      ['588000.SH', 'FWD', 60, 1289, '缩转放(0.39→1.98x) + 站上均价线 + 大盘预测斜率 +41亿',
        163, 1287, 'ACT15_T2_VWAP_BREAK', -2000, 516, -2516],
      ['588170.SH', 'FWD', 88, 705, buy170, 149, 702, 'ACT15_T2_VWAP_BREAK', -3000, 282, -3282],
    ],
  },
  D: {
    net: -17795,
    trades: [
      ['588000.SH', 'REV', 39, 1282, '放量砸盘(0.50→1.60x) + 跌破均价线 + 大盘预测斜率 -30亿',
        89, 1296, 'REV_RECLAIM_VWAP', -14000, 513, -14513],
      ['588170.SH', 'FWD', 88, 705, buy170, 138, 702, 'TRAILING_DRAWDOWN', -3000, 282, -3282],
    ],
  },
};

it.each(['A', 'D'] as const)('2026-12-29 同池 ETF %s 从空 T 仓回放，两笔均平', strategy => {
  const state = replayDay(strategy);
  const trades = pairStrategyTrades(state).reverse();
  let total = 0;
  const actual = trades.map(trade => {
    const { entry, exit, blocked } = trade;
    expect(blocked).toBeUndefined();
    const { quantity, pnl } = priceReplayTrade(trade, size);
    if (!exit || !pnl) throw new Error(entry.symbol + ' 未平仓或未结算');
    expect(quantity).toBe(10_000);
    const open = entry.fusionMeta;
    const close = exit.fusionMeta;
    expect([open.isEntry, close.isEntry]).toEqual([true, false]);
    expect([open.etfStrategy, close.etfStrategy]).toEqual([strategy, strategy]);
    expect([open.action, close.action]).toEqual(open.tradeSide === 'FWD' ? ['BUY', 'SELL'] : ['SELL', 'BUY']);
    total += pnl.net;
    return [
      entry.symbol, open.tradeSide, entry.minuteIndex, Math.round(open.triggerPrice * 1000), open.ruleSummary,
      exit.minuteIndex, Math.round(close.triggerPrice * 1000), close.exitReason, pnl.gross, pnl.fees, pnl.net,
    ];
  });
  expect(actual).toEqual(baseline[strategy].trades);
  expect(total).toBe(baseline[strategy].net);
});
