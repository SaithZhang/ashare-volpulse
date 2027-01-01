import type { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { synchronize } from '../../scripts/forward-d-baseline.mjs';
import { AppDatabase } from '../../src/main/storage/database';
import { LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';
import { readStrategyPerformance } from '../../src/main/storage/strategyPerformance';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';

const symbol = '588000.SH', date = '2026-12-31', monday = '2027-01-04';
const now = Date.parse('2027-01-01T12:00:00+08:00');
const config = { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true, etfStrategy: 'D' as const };
let db: DatabaseSync;
afterEach(() => db.close());

function fixture() {
  const app = new AppDatabase(':memory:');
  db = (app as unknown as { db: DatabaseSync }).db;
  const journal = app.journal;
  const stamp = Date.parse(date + 'T10:16:05.704+08:00');
  const entryAt = Date.parse(date + 'T13:56:04.348+08:00');
  const rule = 'FUSION:588000.SH:BUY:2026-12-31:E1';
  db.exec("INSERT INTO trading_days VALUES ('2026-12-31',1),('2027-01-01',0),('2027-01-04',1)");
  db.prepare(`INSERT INTO fusion_positions(symbol,name,status,frozen_shares,settlement_date,entry_date,
    entry_minute_index,entry_price,last_eval_date,last_eval_minute_index,updated_at,entry_config_json,tracking_json)
    VALUES(?,'test','OPEN',1,?,?,45,1.294,?,238,?,?,?)`).run(symbol,date,date,date,entryAt,
    JSON.stringify(config), JSON.stringify({ probes: [{ wait: 60 }, { wait: 45 }], peak: 1.315, peakAt: 180, retraces: 0 }));
  db.prepare(`INSERT INTO alert_events(symbol,name,trade_date,minute_index,rule_key,fusion_meta_json,message,created_at)
    VALUES(?,'test',?,46,?,?,'',?)`).run(symbol,date,rule,JSON.stringify({ isEntry: true, action: 'BUY',
      etfStrategy: 'D', tradeSide: 'FWD', triggerPrice: 1.294, stopLossPrice: 1.268 }),stamp);
  const main = app.getFusionPositions()[0];
  const summary = { runId: 'test', symbol, name: 'test', strategy: 'D', version: '1', joinedAt: stamp,
    observedAt: entryAt, status: 'ACTIVE', gaps: 0 };
  const open = { ...summary, positionId: 'old', entryAt, entryPrice: 1.309, status: 'OPEN', side: 'FWD',
    blocked: false, endAt: null, endPrice: null, stopLossPrice: 1.283 };
  const row = { ...main, entryPrice: 1.309, entryMinuteIndex: 175, tracking: {}, entryConfig: { ...config, popupWindowEnabled: false } };
  db.prepare("INSERT INTO journal_runs VALUES('test',?,'D','1',?)")
    .run(symbol,JSON.stringify({ date, summary, open, row, keys: [rule] }));
  db.prepare("INSERT INTO journal_events(run,trade_date,recorded_at,kind,rule,details) VALUES('test',?,?,'OPEN',?,?)")
    .run(date,entryAt,rule,JSON.stringify({ position: open }));
  const closeAt = Date.parse(date + 'T15:00:01+08:00');
  journal.recordCloseQuote(date,239,closeAt,closeAt,{ symbol, price: 1.311, timestampMs: closeAt } as Parameters<typeof journal.recordCloseQuote>[4]);
  return { main, journal };
}

const report = (asOf: string, period: 'all' | 'today' = 'today') => readStrategyPerformance(db, {
  symbol, versions: [{ strategyId: 'D', version: '1' }], mode: 'native', period,
}, asOf);
const state = () => JSON.parse(String(db.prepare("SELECT state FROM journal_runs WHERE symbol=? AND strategy='D'").get(symbol)?.state));

function tick(m: number, price: number, prevClose: number, journal = new LiveJournalStore(db)) {
  const timestampMs = Date.parse(monday + 'T09:31:02+08:00') + m * 60000;
  const quote = { symbol, name: 'test', price, prevClose, open: 1.315, high: 1.32, low: 1.25, changeAmt: 0,
    changePct: 0, volumeShares: 100, turnover: 131, tradeDate: monday, timestampMs, source: 'tencent' as const };
  const bar = { minuteIndex: m, price, cumVolume: 100, cumTurnover: 131, barTurnover: 131 };
  journal.record({ mode: 'LIVE', phase: 'MORNING_SESSION', tradeDate: monday, timestampMs, globalStale: false,
    marketContext: { source: 'prev_day_fallback', spreadPct: 0, rl2Blocked: false, revRl2BullBlocked: false,
      mktCumPctPrev: 0, mktProjJumpYi5: 10, mktCumSlope5d: 0 },
    symbols: [{ ...quote, snapshotValid: true, enabled: true, minuteIndex: m + 1, todayBars: [bar],
      cumVolume: 100, cumTurnover: 131 }] }, config, { observedAt: timestampMs, quotes: new Map([[symbol, quote]]),
      closed: new WeakSet([bar]), previousCloseBar: { tradeDate: date, price: 1.311 } });
  return journal.snapshot(monday, timestampMs, new Map([[symbol,price]]));
}

it('显式摘要、错误回滚、拒绝过期、不能覆盖变更后的源', () => {
  fixture();
  const before = state(), dry = synchronize(db, undefined, now);
  expect(dry.status).toBe('dry-run');
  expect(state()).toEqual(before);
  expect(() => synchronize(db, dry.digest, now + 3 * 86400000)).toThrow();
  db.exec("CREATE TRIGGER fail BEFORE UPDATE ON journal_runs BEGIN SELECT RAISE(ABORT,'拒绝'); END");
  expect(() => synchronize(db, dry.digest, now)).toThrow('拒绝');
  expect(db.prepare('SELECT count(*) n FROM journal_events').get()?.n).toBe(1);
  db.exec('DROP TRIGGER fail; UPDATE fusion_positions SET ref_high=1.321');
  expect(() => synchronize(db, dry.digest, now)).toThrow('快照已变化');
  db.exec('UPDATE fusion_positions SET entry_price=1.3');
  expect(() => synchronize(db, undefined, now)).toThrow();
  expect(state()).toEqual(before);
});

it.each([1.311,1.3])('跨年、重启、缺前收重试、交收一次、退出只扣一次费用 %s', prev => {
  const { main, journal } = fixture();
  const history = report(date), old = journal.snapshot(date,now), before = state();
  const dry = synchronize(db, undefined, now);
  expect(synchronize(db, dry.digest, now).status).toBe('synced');
  expect(synchronize(db, dry.digest, now).status).toBe('already-synced');
  expect(state().row).toEqual({ ...main, entryConfig: before.row.entryConfig });
  expect(state().summary).toEqual(before.summary);
  expect(state().open).toMatchObject({ entryPrice: 1.294, stopLossPrice: 1.268, syncBasis: 1.311 });
  expect(journal.snapshot(date,now)).toEqual(old);
  expect(report(date)).toEqual(history);
  for (const holiday of ['2027-01-01','2027-01-02','2027-01-03']) expect(report(holiday).dates).toEqual([]);
  expect(report('2027-01-03','all').dates).toEqual([date]);
  expect(journal.snapshot('2027-01-02',now).signals).toEqual([]);
  const first = tick(0,1.315,0);
  expect(first.positions.find(p => p.strategy === 'D')).toMatchObject({ basisUnknown: true, stopLossPrice: 1.268 });
  expect(state().row).toMatchObject({ holdTradingDays: 1, frozenShares: 0, availShares: 2 });
  const resumed = new LiveJournalStore(db);
  tick(1,1.315,prev,resumed);
  const next = tick(2,1.315,prev,resumed);
  expect(next.catalog!.find(c => c.strategyId === 'D')!.score.floating).toBe(Math.round((1.315-prev)*10000));
  expect(state().row.holdTradingDays).toBe(1);
  expect(report(monday).rows[0].floating).toBe(Math.round((1.315-prev)*10000));
  const end = tick(3,1.26,prev,resumed);
  expect(end.signals.filter(s => s.strategy === 'D')).toHaveLength(1);
  const gross = Math.round((1.26-prev)*10000);
  expect(end.catalog!.find(c => c.strategyId === 'D')!.score.realized).toBe(gross);
  for (const period of ['today','all'] as const) {
    const r = report(monday,period);
    expect(r.dates).toEqual(period === 'today' ? [monday] : [date,monday]);
    expect(r.rows[0]).toMatchObject({ openCount: 0, closedCount: 1, gross, cost: 5, net: gross-5, overnightCount: 1 });
    expect(r.rows[0].trades).toHaveLength(1);
  }
  expect(report(date)).toEqual(history);
  expect(db.prepare("SELECT count(*) n FROM journal_events WHERE kind='SYNC' AND input_id IS NULL").get()?.n).toBe(1);
});

it('同一报价补齐前收只写一次 BASIS，不重跑决策，首日共同窗口不借历史开仓', () => {
  fixture();
  synchronize(db, synchronize(db, undefined, now).digest, now);
  const journal = new LiveJournalStore(db);
  tick(0,1.315,0,journal);
  expect(report(monday).rows[0].floating).toBeNull();
  tick(0,1.315,1.311,journal);
  tick(0,1.315,1.311,journal);
  expect(state().open.syncBasis).toBe(1.311);
  expect(state().open.basisUnknown).toBeUndefined();
  expect(db.prepare("SELECT count(*) n FROM journal_events WHERE run='test' AND kind='BASIS'").get()?.n).toBe(1);
  expect(db.prepare("SELECT count(*) n FROM journal_events WHERE run='test' AND kind='DECISION'").get()?.n).toBe(1);
  tick(1,1.26,1.311,journal);
  const common = readStrategyPerformance(db, { symbol, versions: [{ strategyId: 'D', version: '1' }],
    mode: 'common', period: 'today' }, monday);
  expect(common.rows[0]).toMatchObject({ gross: -510, net: -515, cost: 5, minuteNet: null, incrementalNet: -515 });
});

it('首帧触发退出，先按前收折算，缺前收的平仓不推算收益', () => {
  fixture();
  synchronize(db, synchronize(db, undefined, now).digest, now);
  tick(0,1.26,0);
  expect(report(monday).rows[0]).toMatchObject({ openCount: 0, cost: null, net: null });
  expect(report(monday).rows[0].trades[0]).toMatchObject({ status: 'CLOSED', included: false });
});
