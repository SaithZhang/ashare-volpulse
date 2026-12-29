import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppDatabase } from '../../src/main/storage/database';
import { buildIntradayBook, priceIntradayBook, type ManualChange } from '../../src/shared/intradayTrades';
import { buildEnergyChartDataset } from '../../src/shared/chartData';
import type { MarketDashboardState, ReplayFusionSignal, SymbolEnergySnapshot } from '../../src/shared/types';
import { recordedSignal } from '../replay/recordedSignal';

const buy = recordedSignal({ triggerPrice: 3, isEntry: true });
const date = buy.tradeDate;
const sell = { ...recordedSignal({ action: 'SELL', triggerPrice: 2.95, entryPrice: 3,
  isEntry: false, exitReason: 'STOP_LOSS' }), id: 2, createdAt: buy.createdAt + 60000 };
const item = { symbol: buy.symbol, name: buy.name, quote: null, prevSeries: [],
  todaySeries: [{ tradeDate: date, price: 3.1, minuteIndex: 121, cumVolume: 20, cumTurnover: 62 }],
} as unknown as SymbolEnergySnapshot;
const make = (...events: (ReplayFusionSignal | ManualChange)[]) => buildIntradayBook(date, Infinity, events);
const price = (book: ReturnType<typeof make>, w = item) => priceIntradayBook(book, date, null, [w]);

describe('本机盘中策略', () => {
  it('按上海触发分钟而非闭合 K 线定位，拒绝未来、回放、测试和重复事件', () => {
    const alert = { ...buy, minuteIndex: 119 };
    const book = buildIntradayBook(date, buy.createdAt, [
      { ...alert, id: 5, message: '[模拟测试] B' }, alert, sell, alert,
      { ...alert, id: 6, message: '[回放] B' },
    ]);
    expect(book.signals.map(s => s.minuteIndex)).toEqual([120]);
    const market = { intradayBook: book, indices: [], watchlist: [item],
      status: { mode: 'LIVE', tradeDate: date } } as unknown as MarketDashboardState;
    const chart = () => buildEnergyChartDataset({ market, symbol: buy.symbol, alerts: [], fusionSignals: [sell] });
    expect(chart().fusionSignals).toEqual(book.signals);
    market.status.mode = 'REPLAY';
    market.status.phase = 'LUNCH_BREAK';
    expect(chart().fusionSignals).toEqual(book.signals);
    market.status.phase = 'POST_MARKET';
    expect(chart().fusionSignals).toEqual(book.signals);
    market.status.replay = { active: true } as typeof market.status.replay;
    expect(chart().fusionSignals).toEqual([sell]);
  });

  it('正T止损锁定，随后同标的再开独立计价，封板不成交', () => {
    const blocked = { ...sell, fusionMeta: { ...sell.fusionMeta, limitBlocked: true } };
    expect(price(make(buy, blocked))).toMatchObject({ realized: 0, floating: 1000 });
    const next = { ...buy, id: 4, createdAt: sell.createdAt + 2000 };
    const book = make(next, { ...sell, id: 3, createdAt: sell.createdAt + 1000 }, buy, blocked);
    expect(price(book)).toMatchObject({ realized: -500, floating: 1000, total: 500, daily: 500 });
    expect(priceIntradayBook(book, date, null, [item], { stock: 100, etf: 200 })).toMatchObject({
      realized: -10, floating: 20, total: 10,
    });
  });

  it('反T卖开、封死顺延、买回及反向止损', () => {
    const rev = recordedSignal({ tradeSide: 'REV', isEntry: true, action: 'SELL', triggerPrice: 3 });
    const close = (p: number, limitBlocked = false) => ({ ...recordedSignal({
      action: 'BUY', tradeSide: 'REV', isEntry: false, triggerPrice: p, entryPrice: 3,
      limitBlocked, exitReason: 'REV_STOP_LOSS',
    }), id: 2, createdAt: sell.createdAt });
    expect(price(make(rev, close(3.1, true)))).toMatchObject({ realized: 0, floating: -1000 });
    expect(price(make(rev, close(2.9))).realized).toBe(1000);
    expect(price(make(rev, close(3.1))).realized).toBe(-1000);
  });

  it('跨日整笔与昨收增量分开，缺昨收不补零', () => {
    const prior = { ...buy, tradeDate: '2026-11-24', createdAt: buy.createdAt - 86400000 };
    const book = make(prior, sell);
    expect(book.signals).toEqual([{ ...sell, minuteIndex: 121 }]);
    expect(price(book)).toMatchObject({ realized: -500, daily: null });
    const prevSeries = [{ ...item.todaySeries[0], price: 2.9, minuteIndex: 239, tradeDate: prior.tradeDate }];
    expect(priceIntradayBook(book, date, prior.tradeDate, [{ ...item, prevSeries }])).toMatchObject({
      realized: -500, daily: 500,
    });
  });

  it('停牌、缺价和缺历史不得虚构成交或浮盈', () => {
    const book = make(buy);
    expect(price(book, { ...item, todaySeries: [] }).total).toBeNull();
    expect(price(book, { ...item, todaySeries: [{ ...item.todaySeries[0], cumVolume: 0 }] }).floating).toBeNull();
    expect(make(sell).gaps).toHaveLength(1);
    expect(make(sell).trades).toHaveLength(0);
    expect(price(make(buy, sell), { ...item, todaySeries: [] }).realized).toBe(-500);
  });

  it('忽略与手动补录不造开平，改价后原提示价保留', () => {
    const change = { symbol: buy.symbol, createdAt: buy.createdAt + 1 };
    expect(price(make(buy, { ...change, kind: 'CLEAR' }, sell))).toMatchObject({ realized: 0, floating: 0 });
    expect(make({ ...change, kind: 'MANUAL_ENTRY' }, sell).trades).toHaveLength(0);
    expect(price(make(buy, { ...change, kind: 'EDIT_PRICE' },
      { ...sell, fusionMeta: { ...sell.fusionMeta, entryPrice: 3.2 } })).realized).toBe(-500);
  });

  it('写入失效、时间回拨与重复刷新均从持久事件重建，不依赖最近 200 条', () => {
    const db = new AppDatabase(':memory:');
    try {
      expect(db.getIntradayBook(date, buy.createdAt).trades).toHaveLength(0);
      db.insertAlertEvent(buy);
      for (let n = 0; n < 201; n++) db.insertAlertEvent({ ...buy, eventType: 'VOLUME_SLOPE', fusionMeta: null });
      db.insertAlertEvent(sell);
      expect(db.getIntradayBook(date, buy.createdAt).signals).toHaveLength(1);
      expect(db.getIntradayBook(date, sell.createdAt).signals).toHaveLength(2);
      expect(db.getIntradayBook(date, sell.createdAt).trades).toHaveLength(1);
      expect(db.getIntradayBook(date, buy.createdAt).signals).toHaveLength(1);
    } finally { db.close(); }
  });

  it('重启后同一规则只保留一次，改价、清除记录也能水合', () => {
    const dir = mkdtempSync(join(tmpdir(), 'intraday-book-'));
    const path = join(dir, 'test.sqlite');
    let db = new AppDatabase(path);
    try {
      const event = { ...buy, ruleKey: 'FUSION:510300.SH:BUY:2026-11-25:E1' };
      db.insertAlertEvent(event);
      db.insertAlertEvent(event);
      const manual = { symbol: buy.symbol, recordedAt: buy.createdAt + 5, details: {} };
      db.recordFusionReview({ ...manual, kind: 'EDIT_PRICE' });
      expect(db.getIntradayBook(date, sell.createdAt).trades[0].edited).toBe(true);
      db.recordFusionReview({ ...manual, kind: 'CLEAR', recordedAt: manual.recordedAt + 1 });
      const before = db.getIntradayBook(date, sell.createdAt);
      expect(before.signals).toHaveLength(1);
      expect(before.trades[0].canceled).toBe(true);
      db.close();
      db = new AppDatabase(path);
      expect(db.getIntradayBook(date, sell.createdAt)).toEqual(before);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
