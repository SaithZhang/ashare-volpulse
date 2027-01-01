import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';
import { readStrategyPerformance } from '../../src/main/storage/strategyPerformance';
import { shanghaiToTimestampMs } from '../../src/core/tradingClock';
import { isStrategyPerformanceQuery, type StrategyPerformanceQuery } from '../../src/shared/strategyPerformance';

const day = '2026-11-24', next = '2026-11-25', symbol = '588000.SH';
const D = { strategyId: 'D', version: '1' }, V = { strategyId: 'V3', version: 'd7508da-1' };
const query: StrategyPerformanceQuery = { symbol, versions: [D], period: 'today', mode: 'common',
  costs: { quantity: 100, commissionRate: 0, sellRate: 0, minimumCommission: 0 } };
let db: DatabaseSync;
afterEach(() => db?.close());

function fixture() {
  db = new DatabaseSync(':memory:');
  new LiveJournalStore(db);
  db.exec(`CREATE TABLE trading_days(date TEXT PRIMARY KEY, is_open INTEGER);
    INSERT INTO trading_days VALUES ('2026-11-18',1),('2026-11-19',1),('2026-11-20',1),
      ('2026-11-21',0),('2026-11-23',1),('${day}',1),('${next}',1)`);
  for (const v of [D,V]) db.prepare('INSERT INTO journal_runs VALUES(?,?,?,?,?)')
    .run(v.strategyId, symbol, v.strategyId, v.version, '不允许读取最新状态');
  const write = db.prepare(`INSERT INTO journal_events(run,trade_date,recorded_at,kind,input_id,details)
    VALUES (?,?,?,?,?,?)`);
  function frame(m: number, price: number, v = D, date = day, quote = price, seconds = 1, kind = 'DECISION') {
    const n = (m < 120 ? 570 : 660) + m + 1;
    const at = shanghaiToTimestampMs(date, Math.floor(n / 60), n % 60, [119,239].includes(m) ? 0 : seconds);
    const input = { liveBar: true, closed: { minuteIndex: m, price },
      quote: { timestampMs: at, tradeDate: date, price: quote, prevClose: date === next ? 90 : 100 } };
    const id = db.prepare('INSERT INTO journal_inputs(trade_date,observed_at,symbol,input) VALUES(?,?,?,?)')
      .run(date, at, symbol, JSON.stringify(input)).lastInsertRowid;
    const event = (name: string, data: object) => write.run(v.strategyId, date, at, name, id, JSON.stringify(data));
    event(kind, { minute: m + 1, missed: false });
    return { at, event, open(side = 'FWD') {
      const p = { runId: v.strategyId, symbol, strategy: v.strategyId, version: v.version, side,
        positionId: String(at), entryAt: at, entryPrice: quote, status: 'OPEN', endAt: null, endPrice: null };
      event('OPEN', { position: p });
      return p;
    }, close(position: object, status = 'CLOSED') {
      event(status, { position: { ...position, status, endAt: at, endPrice: status === 'RESET' ? null : quote } });
    } };
  }
  return { frame, gap(run: string, at: number) {
    write.run(run, day, at, 'SKIP', null, JSON.stringify({ start: at, end: at, lastSavedAt: at, resumedAt: at }));
  }, read(patch: Partial<StrategyPerformanceQuery> = {}, date = day) {
    db.exec('PRAGMA query_only=ON');
    return readStrategyPerformance(db, { ...query, ...patch }, date);
  } };
}

describe('前向跨日成绩', () => {
  it('同帧决策和成交只计一次，快照隔离仓前仓后，含未平路径和按笔费用', () => {
    const { frame, read } = fixture();
    frame(0, 100, D, day, 200);
    const p = frame(0, 100, D, day, 101, 5).open();
    frame(1, 98);
    frame(2, 106);
    frame(3, 103).close(p);
    frame(3, 103, D, day, 1, 20);
    frame(4, 108);
    frame(5, 108).open();
    frame(6, 104);
    const r = read().rows[0];
    expect(r).toMatchObject({ minutes: 7, net: 200, minuteNet: 300, maxFloatingLoss: 400,
      giveback: 300, soldEarly: 500, floating: -400, incrementalNet: -200, maxDrawdown: 700,
      hold: 400, vsHold: -200, vsBaseline: 0, closedCount: 1, openCount: 1 });
    expect(r.trades[0]).toMatchObject({ maxDrawdown: 300, maxFloatingLoss: 300 });
    const paid = read({ costs: { quantity: 100, commissionRate: .0001, minimumCommission: 5,
      sellRate: .001, slippageTicks: 2 } }).rows[0];
    expect(paid.cost).toBeCloseTo(10 + 10.2998 + .4);
    expect(paid.net).toBeCloseTo(179.3002);
  });

  it('交集按闭合分钟且剔除修订冲突，勾选顺序无关，原口径保留整笔', () => {
    const { frame, read } = fixture();
    const p = frame(0, 100).open();
    frame(1, 99); frame(2, 98); frame(3, 104).close(p);
    frame(0, 100, V); frame(1, 100, V); frame(3, 104, V); frame(4, 105, V);
    for (const versions of [[D,V], [V,D]]) {
      const r = read({ versions });
      expect(r.commonMinutes).toBe(2);
      expect(r.rows.find(x => x.strategyId === 'D')?.net).toBeNull();
      expect(r.warnings.join()).toContain('冲突');
    }
    expect(read({ versions: [D,V], mode: 'native' }).rows[0]).toMatchObject({ net: 400, vsBaseline: null });
  });

  it.each(['storage','restart'])('全局 %s 间隔阻断整笔与最大回撤', run => {
    const { frame, gap, read } = fixture();
    const p = frame(0, 100).open();
    frame(1, 95, D, day, 95, 1, 'SKIP').event('SKIP', { missed: true });
    gap(run, frame(1, 95, D, day, 95, 3).at);
    frame(2, 104).close(p);
    expect(read().rows[0]).toMatchObject({ gaps: 1, closedCount: 0, net: null, maxDrawdown: null });
    expect(read({ mode: 'native' }).rows[0]).toMatchObject({ net: 400, maxDrawdown: null, giveback: null });
  });

  it('只恢复有真实决策的分钟，未恢复、计算异常和暂停仍断开', () => {
    const { frame, read } = fixture();
    for (const m of [0, 1, 2, 3]) {
      const skipped = frame(m, 100, D, day, 100, 1, 'SKIP');
      skipped.event('SKIP', { missed: true });
      if (m === 1) continue;
      if (m === 2) db.prepare("UPDATE journal_events SET rule='ERROR:1' WHERE id=last_insert_rowid()").run();
      if (m === 3) skipped.event('PAUSED', {});
      frame(m, 100, D, day, 100, 4);
    }
    const result = read();
    expect(result.commonMinutes).toBe(1);
    expect(result.rows[0]).toMatchObject({ minutes: 3, gaps: 3 });
  });

  it('午休折叠，无 missed 的同分钟 SKIP 不污染决策，未平反T按方向计算', () => {
    const { frame, read } = fixture();
    frame(119, 100).open('REV');
    frame(120, 105);
    frame(120, 105, D, day, 105, 3, 'SKIP');
    frame(121, 99);
    expect(read().rows[0]).toMatchObject({ minutes: 3, gaps: 0, floating: 100, maxFloatingLoss: 500,
      maxDrawdown: 500, net: null });
  });

  it.each([true, false])('跨日 BASIS %s，15点收盘、历史截止、今日增量与整笔分开', basis => {
    const { frame, read } = fixture();
    const p = frame(238, 95, V).open();
    frame(239, 100, V);
    const open = frame(0, 91, V, next);
    if (basis) open.event('BASIS', { position: { ...p, entryPrice: 85.5 }, prior: { tradeDate: day, price: 100 }, prev: 90 });
    frame(1, 92, V, next).close({ ...p, entryPrice: 85.5 });
    const patch = { versions: [V], baseline: V };
    expect(read(patch).rows[0]).toMatchObject({ floating: 500, closedCount: 0, overnightCount: 0 });
    const today = read(patch, next).rows[0];
    if (basis) {
      expect(today).toMatchObject({ net: 650, incrementalNet: 150, overnightCount: 1 });
      const all = read({ ...patch, period: 'all' }, next).rows[0];
      expect(all.days.map(d => d.incrementalNet)).toEqual([500,150]);
      expect(all.hold).toBe(650);
    } else {
      expect(today.net).toBeNull();
      expect(today.warnings.join()).toContain('跨日');
    }
  });

  it('日历近5日含空白日，跨空白日不报完整回撤，保留真实逐笔。RESET 不算平仓', () => {
    const { frame, read } = fixture();
    const p = frame(0, 100).open();
    frame(1, 95); frame(2, 105).close(p);
    const q = frame(3, 102).open();
    frame(4, 104).close(q, 'RESET');
    const r = read({ period: '5d' });
    expect(r.dates).toHaveLength(5);
    expect(r.rows[0]).toMatchObject({ net: 500, closedCount: 1, resets: 1, maxDrawdown: null, maxFloatingLoss: 500 });
    expect(r.rows[0].trades[1].included).toBe(false);
    expect(r.rows[0].days[0].incrementalNet).toBeNull();
  });

  it('只读且无交易不报零，参数限制和自定义上界', () => {
    const { frame, read } = fixture();
    frame(0, 100);
    frame(0, 90, D, next).open();
    expect(read({ period: 'custom', startDate: day, endDate: day, costs: {} }, next)).toMatchObject({
      dates: [day], costs: { quantity: 10000 }, rows: [{ net: null, incrementalNet: null, trades: [] }] });
    expect(read({ symbol: '600000.SH', costs: {} }).costs.quantity).toBe(100);
    for (const costs of [{ slippageTicks: 3 }, { quantity: 0 }, { commissionRate: NaN }, { sellRate: -1 }])
      expect(isStrategyPerformanceQuery({ ...query, costs })).toBe(false);
    expect(isStrategyPerformanceQuery({ ...query, period: 'custom', startDate: '2026-02-30', endDate: day })).toBe(false);
  });
});

it('真实写入器合成帧，V3 次根开平和 D 共用输入，决策同帧不重复计分', () => {
  db = new DatabaseSync(':memory:');
  const journal = new LiveJournalStore(db);
  const at = (t: number) => shanghaiToTimestampMs(day, 9, 31 + t, 1);
  expect(journal.setEnabled({ ...V, enabled: true, revision: 0, tradeDate: day }, at(21)).ok).toBe(true);
  for (const t of [23,24,25,26,27]) {
    const timestampMs = at(t);
    let cumVolume = 0;
    const todayBars = Array.from({ length: t + 1 }, (_, i) => {
      const n = i < 15 ? 100 : i < 20 ? 50 : 90;
      cumVolume += n;
      return { minuteIndex: i, price: i === 24 ? 100.6 : i > 25 ? 123 - i : 100,
        barTurnover: n * 100, cumVolume, cumTurnover: cumVolume * 100 };
    });
    const quote = { symbol, name: symbol, price: 107, prevClose: 100, open: 100,
      high: 107, low: 99, changeAmt: 7, changePct: 7, volumeShares: cumVolume, turnover: cumVolume * 100,
      tradeDate: day, timestampMs, source: 'tencent' as const };
    const market = { source: 'prev_day_fallback' as const, spreadPct: .254, rl2Blocked: false,
      revRl2BullBlocked: false, mktCumPctPrev: 0, mktProjJumpYi5: 15, mktCumSlope5d: 0 };
    journal.record({ mode: 'LIVE', phase: 'MORNING_SESSION', tradeDate: day, timestampMs, globalStale: false,
      marketContext: market, entryDataReady: true,
      symbols: [{ ...quote, snapshotValid: true, enabled: true, minuteIndex: t + 1, todayBars,
        cumVolume, cumTurnover: quote.turnover }] },
    { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true, etfW: 10, rl2: false },
    { observedAt: timestampMs, quotes: new Map([[symbol, quote]]), closed: new WeakSet(todayBars),
      v3Market: market, v3Ready: true });
  }
  db.exec('PRAGMA query_only=ON');
  const result = readStrategyPerformance(db, { ...query, versions: [V] }, day);
  expect(result.rows[0]).toMatchObject({ closedCount: 1, net: -400, minuteNet: -400, maxDrawdown: 400 });
  expect(result.rows[0].trades[0]).toMatchObject({ entryAt: at(25), endAt: at(27) });
});

it('D 开仓前闭合价不计未平路径，后续同分钟快照才可估值', () => {
  const { frame, read } = fixture();
  frame(1, 70, D, day, 100).open();
  frame(1, 70, D, day, 98, 10);
  expect(read().rows[0]).toMatchObject({ floating: -200, maxFloatingLoss: 200, maxDrawdown: 200 });
});

it('D 原价留痕，昨日实际收盘与今日引用前收折算，未平增量不重复扣入场费用', () => {
  const { frame, read } = fixture();
  frame(238, 95).open();
  frame(239, 100);
  frame(0, 91, D, next);
  const r = read({ costs: { ...query.costs, minimumCommission: 5 } }, next).rows[0];
  expect(r).toMatchObject({ overnightCount: 1, floating: 545, incrementalNet: 50 });
  expect(r.trades[0]).toMatchObject({ entryPrice: 95, adjustedEntry: 85.5, cost: 5 });
});

it('部分卖飞路径披露覆盖数，净胜率和盈亏比按有效平仓', () => {
  const { frame, read } = fixture();
  const p = frame(0, 100).open();
  frame(1, 102).close(p);
  const q = frame(2, 103).open('REV');
  frame(3, 104).close(q);
  const r = read().rows[0];
  expect(r).toMatchObject({ soldEarly: 200, winRate: .5, profitLossRatio: 2, net: 100 });
  expect(r.warnings.join()).toContain('1/2');
  expect(r.trades[1].soldEarly).toBeNull();
});

it('中间缺根可保留原口径整笔，不能估回吐、最大浮亏和回撤', () => {
  const { frame, read } = fixture();
  const p = frame(0, 100).open();
  frame(2, 101).close(p);
  const r = read({ mode: 'native', period: '20d' }).rows[0];
  expect(r).toMatchObject({ net: 100, maxFloatingLoss: null, maxDrawdown: null, giveback: null });
  expect(r.trades[0].maxDrawdown).toBeNull();
});
