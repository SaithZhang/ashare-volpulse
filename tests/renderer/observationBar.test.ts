import { describe, expect, it } from 'vitest';
import { observationMarket, observationTarget } from '../../src/renderer/src/detail/ObservationBar';
import type { MarketDashboardState } from '../../src/shared/types';
import { recordedSignal } from '../replay/recordedSignal';

describe('盘中 B/S 观察', () => {
  const original = recordedSignal();
  const stock = '002463.SZ';
  const market = {
    status: { tradeDate: original.tradeDate, mode: 'LIVE' },
    watchlist: [{ symbol: stock }, { symbol: original.symbol }],
    intradayBook: { signals: [original], trades: [], gaps: [] },
  } as unknown as MarketDashboardState;
  const buy = { ...recordedSignal({ isEntry: true }), id: -1, symbol: stock };
  const view = {
    tradeDate: original.tradeDate, choice: 'stock-trail' as const, carried: [], signals: [buy], warnings: [],
  };

  it('切换、加载和换日均不混入主提醒，回到实际提醒保留原始对象', () => {
    const silent = observationMarket(market, 'stock-trail', view);
    expect(silent.intradayBook).toEqual({ signals: [buy], trades: [{ entry: buy }], gaps: [] });
    expect(observationMarket(market, 'stock-trail').intradayBook?.signals).toEqual([]);
    expect(observationMarket(market, 'D', view).intradayBook?.signals).toEqual([]);
    expect(observationMarket(market, 'stock-trail', { ...view, tradeDate: '2026-11-24' })
      .intradayBook?.signals).toEqual([]);
    expect(observationMarket(market, 'recorded', view)).toBe(market);
    expect(market.intradayBook?.signals).toEqual([original]);
  });

  it('在个股间对照时保留标的，切换类型时定位到适用标的', () => {
    expect(observationTarget('stock-trail', stock, market)).toBe(stock);
    expect(observationTarget('D', stock, market)).toBe(original.symbol);
    expect(observationTarget('stock', original.symbol, market)).toBe(stock);
  });
});
