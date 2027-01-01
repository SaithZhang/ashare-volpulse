import { DatabaseSync } from 'node:sqlite';
import { realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { AppDatabase } from '../../src/main/storage/database';
import { DashboardStateBuilder } from '../../src/main/scheduler/dashboardStateBuilder';
import { expect, it } from 'vitest';
import parameters from '../../src/main/storage/journalV3.parameters.json';
import { DEFAULT_FUSION_STRATEGY_CONFIG, FusionStrategyEngine, type FusionBarPoint, type FusionMarketContext } from '../../src/core/fusionStrategyEngine';
import { timestampToMinuteIndex as minute, getShanghaiParts, minuteIndexToLabel } from '../../src/core/tradingClock';
import { closedMinuteAt, LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';
import { readJournalBars } from '../../src/main/storage/journalBars';
import { evaluateV3, v3Experiments, type V3State } from '../../src/main/storage/journalV3';
import { MinuteBarAggregator } from '../../src/main/scheduler/minuteBarAggregator';
import { createSchedulerMarketStore } from '../../src/main/scheduler/schedulerHelpers';
import type { FusionStrategyConfig, QuoteSnapshot, SymbolEnergySnapshot, CollectorStatus, FusionAlertMeta } from '../../src/shared/types';

const date = '2026-12-31', symbol = '588000.SH';
const strategies = ['D', ...v3Experiments.map(e => e.id)];
const phase = (at: number) => getShanghaiParts(at).hour < 12 ? 'MORNING_SESSION' : 'AFTERNOON_SESSION';
const clock = (at: number) => new Date(at + 28800000).toISOString().slice(11, 23);
type Input = {
  quote?: QuoteSnapshot; closed?: FusionBarPoint; liveBar: boolean; tickAt: number;
  market: FusionMarketContext; stale: boolean; ready: boolean;
  v3: { ready: boolean; market: FusionMarketContext; previousCloseBar?: { tradeDate: string; price: number } };
};
type Frame = { id: number; at: number; input: Input; bars: FusionBarPoint[] | null };
type Trade = { at: string; side: string; action: string; entry: boolean; price: number;
  signalMinute: number; fillMinute: number; quoteAt?: string; blocked?: boolean };

function trade(meta: FusionAlertMeta, at: number, signalMinute: number, fillMinute: number, quoteAt?: number | null): Trade {
  return { at: clock(at), action: meta.action, side: meta.tradeSide ?? 'FWD', entry: !!meta.isEntry,
    price: meta.triggerPrice, signalMinute, fillMinute, quoteAt: quoteAt ? clock(quoteAt) : undefined, blocked: !!meta.limitBlocked };
}

// 独立按成交方向配对。不使用持仓表成本、score 或未实现收益率。
function settle(trades: Trade[], close: number | null) {
  let open: Trade | undefined, realized: number | null = null;
  const pnl = (t: Trade, price: number) => Math.round((price - t.price) * 10000 * (t.action === 'BUY' ? 1 : -1));
  const ledger = trades.map(t => {
    if (t.blocked) return { ...t, gross: null };
    expect(t.action).toBe(t.entry === (t.side === 'FWD') ? 'BUY' : 'SELL');
    if (t.entry) {
      expect(open).toBeUndefined();
      open = t;
      return { ...t, signalBar: minuteIndexToLabel(t.signalMinute), fillBar: minuteIndexToLabel(t.fillMinute), gross: null };
    }
    expect(open?.side).toBe(t.side);
    const gross = pnl(open!, t.price);
    realized = (realized ?? 0) + gross;
    open = undefined;
    return { ...t, gross };
  });
  return { ledger, exposure: open ? (open.action === 'BUY' ? 10000 : -10000) : 0, realized,
    floating: open && close ? pnl(open, close) : null };
}

function itemAt(tick: number, quote: QuoteSnapshot | undefined, bars: FusionBarPoint[]) {
  const minuteIndex = minute(tick);
  return { symbol, name: symbol, enabled: true, minuteIndex, todayBars: bars,
    snapshotValid: !!quote && quote.tradeDate === date && minuteIndex !== null && minute(quote.timestampMs) === minuteIndex,
    price: quote?.price ?? null, prevClose: quote?.prevClose ?? null, cumVolume: quote?.volumeShares ?? null,
    cumTurnover: quote?.turnover ?? null };
}

function recordedWindow({ input, bars }: Frame) {
  if (!input.liveBar || !bars?.length || !input.closed) return [];
  const tail = bars.at(-1)!;
  if (Object.keys(tail).some(k => tail[k as keyof FusionBarPoint] !== input.closed![k as keyof FusionBarPoint])) return [];
  return bars;
}

function decisions(db: DatabaseSync, id: string) {
  return db.prepare(`SELECT i.observed_at, json_extract(i.input,'$.closed.minuteIndex') AS m,
    json_extract(e.details,'$.v3.minute') AS v FROM journal_events e JOIN journal_runs r ON r.id=e.run
    JOIN journal_inputs i ON i.id=e.input_id WHERE e.trade_date=? AND r.symbol=? AND r.strategy=?
    AND e.kind='DECISION' ORDER BY e.id`).all(date, symbol, id).map(r => [r.observed_at, r.m, r.v]);
}

function replay(source: DatabaseSync, frames: Frame[], config: FusionStrategyConfig, close: FusionBarPoint, aggregate: boolean) {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = new LiveJournalStore(db);
    for (const row of source.prepare('SELECT * FROM journal_switches WHERE trade_date<? ORDER BY revision').all(date))
      db.prepare('INSERT INTO journal_switches VALUES(?,?,?,?,?,?)').run(row.revision,row.strategy,row.version,row.enabled,row.changed_at,row.trade_date);
    const store = createSchedulerMarketStore();
    const aggregator = new MinuteBarAggregator({ store, persistence: { upsertIntradayBars() {}, upsertAuctionSnapshot() {} } });
    const app = aggregate ? new AppDatabase(':memory:') : undefined;
    const builder = app && new DashboardStateBuilder({ database: app, store, getPredictionProfile: () => null,
      isStopped: () => false, fusionStrategy: config, alertConfig: { enabled: true } });
    const liveMinutes = new Set<number>(), lateMinutes = new Set<number>();
    const lunch = source.prepare('SELECT received_at FROM journal_close_quotes WHERE symbol=? AND trade_date=? AND minute=119 AND quote_at IS NULL').get(symbol,date);
    let flushed = false;
    const coverage = { observed: 0, liveFrames: 0, lateFrames: 0, stale: 0, missingMarketSignals: 0,
      atMainSignal: {} as object };
    if (app) for (const e of v3Experiments) {
      expect(app.journal.setEnabled({ strategyId: e.id, version: e.version, revision: 0,
        enabled: true, tradeDate: date }, frames[0].input.tickAt - 60000).ok).toBe(true);
    }
    try {
      for (const frame of frames) {
        const { at, input: x } = frame;
        const q = x.quote && { ...x.quote, symbol, name: symbol };
        const quotes = new Map<string, QuoteSnapshot>();
        if (q) quotes.set(symbol, q);
        const tick = x.tickAt;
        // 两条路径隔离。旧账只反序列化确有 liveBar 且窗口匹配的凭证，聚合路径完全由生产聚合器判定。
        let bars: FusionBarPoint[];
        let closed: WeakSet<object>;
        if (aggregate) {
          // 旧表没有网络回包单独时间。observed_at 是同轮入账上界，不能用请求时间提前。
          if (!flushed && lunch && at >= Number(lunch.received_at)) {
            aggregator.flushAllPendingBars(date);
            flushed = true;
          }
          const ingest = { snapshots: quotes, displayTradeDate: date, nowMs: tick, phase: phase(tick), receivedAt: at } as const;
          aggregator.ingestSnapshots(ingest);
          const evidence = 'evidence' in aggregator ? aggregator.evidence as WeakMap<object, { late?: unknown }> : undefined;
          const journalFrame = { quotes, observedAt: at, closed: aggregator.receivedBars, ...("evidence" in aggregator ? { evidence: aggregator.evidence } : {}) };
          // 指数只有时间和涨幅，没有原始量额。真实看板必须因缺大盘阻止开仓。
          const state = builder!.buildDashboardState({ mode: 'LIVE', phase: phase(tick), nowMs: tick,
            displayTradeDate: date, prevTradeDate: x.v3.previousCloseBar?.tradeDate ?? null,
            calendarSource: 'sqlite_cache', calendarDegraded: false, activeIntradayProvider: 'tencent',
            failoverStatus: { activeSnapshotProvider: 'tencent', configuredIntervalSec: 3, effectiveIntervalSec: 3,
              consecutiveFailures: 0, lastUpdatedAt: x.stale ? null : tick, lastLatencyMs: null },
            enabledCoreIndices: [], enabledOptionalIndices: [], journalFrame,
            watchlistItems: [{ symbol, name: symbol, alertEnabled: true, sortOrder: 0, customThresholdsJson: null }] });
          const j = state.liveStrategyJournal!;
          expect(j.warnings).toEqual([]);
          expect(j.summaries.some(s => s.strategy === 'D' && s.observedAt === at)).toBe(true);
          coverage.observed++;
          coverage.missingMarketSignals = j.signals.length;
          if (x.stale) coverage.stale++;
          const last = closedMinuteAt(tick);
          bars = (store.todayBars.get(symbol) ?? []).filter(b => last !== null && b.minuteIndex <= last);
          if (bars.at(-1)?.minuteIndex !== last) bars = [];
          closed = aggregator.receivedBars;
          const tail = bars.at(-1);
          if (tail && closed.has(tail)) {
            coverage.liveFrames++;
            liveMinutes.add(tail.minuteIndex);
            if (evidence?.get(tail)?.late) {
              coverage.lateFrames++;
              lateMinutes.add(tail.minuteIndex);
            }
          }
          if (clock(tick) === '10:16:05.704') coverage.atMainSignal = {
            tick: clock(tick), observed: clock(at), archivedReady: x.ready, archivedLive: x.liveBar,
            aggregatedLive: !!tail && closed.has(tail), price: tail?.price, proof: tail && evidence?.get(tail) };
        } else {
          bars = recordedWindow(frame);
          closed = new WeakSet(bars.length ? [bars.at(-1)!] : []);
        }
        journal.record({ mode: 'LIVE', phase: phase(tick), tradeDate: date, timestampMs: tick,
          globalStale: x.stale, marketContext: x.market, entryDataReady: x.ready, symbols: [itemAt(tick, q, bars)] },
        config, { quotes, observedAt: at, closed, v3Market: x.v3.market, v3Ready: x.v3.ready, previousCloseBar: x.v3.previousCloseBar });
      }
    } finally { app?.close(); }
    expect(coverage.missingMarketSignals).toBe(0);
    const dashboard = journal.dashboardSnapshot(date, Date.parse(date + 'T15:05:00+08:00'),
      { mode: 'IDLE', phase: 'POST_MARKET', stale: false } as CollectorStatus,
      [{ symbol, todaySeries: [{ ...close, tradeDate: date }] } as SymbolEnergySnapshot]);
    expect(dashboard.warnings).toEqual([]);
    const results = Object.fromEntries(strategies.map(id => {
      const rows = decisions(db, id);
      if (!aggregate) {
        const historical = decisions(source, id);
        expect([...new Set(rows.map(r => r[1]))]).toEqual([...new Set(historical.map(r => r[1]))]);
        if (rows.length === historical.length) expect(rows).toEqual(historical);
        else expect(rows).toEqual(historical.filter((r,i) => historical.findIndex(v => v[1] === r[1]) === i));
      }
      const valid = [...new Set(rows.map(r => id === 'D' ? r[1] : r[2]))];
      const trades = dashboard.signals.filter(s => s.strategy === id).map(s =>
        trade(s.fusionMeta, s.createdAt, s.execution?.signalMinuteIndex ?? closedMinuteAt(s.createdAt)!, s.minuteIndex, s.quoteAt));
      const totals = settle(trades, close.price);
      const score = dashboard.catalog!.find(c => c.strategyId === id)!;
      expect(score.score).toMatchObject({ realized: totals.realized, floating: totals.floating });
      expect(score.openCount).toBe(Number(!!totals.exposure));
      return [id, { decisions: rows.length, effective: valid.length, ...totals, dashboard: score.score }];
    }));
    return { results, coverage: { ...coverage, liveMinutes: liveMinutes.size, lateMinutes: lateMinutes.size } };
  } finally { db.close(); }
}

type Review = { at: number; closed: FusionBarPoint; signal?: FusionAlertMeta; config?: FusionStrategyConfig;
  quote: QuoteSnapshot; snapshotValid: boolean; stale: boolean; entryDataReady: boolean; market: FusionMarketContext };

// 条件参考只调用计算引擎，不写前向。固定分钟前缀，主提醒同批市场门槛，末根仍须过时间校验。
function reference(reviews: Review[], frames: Frame[], bars: FusionBarPoint[], config: FusionStrategyConfig) {
  const inputs = new Map(frames.map(f => [f.input.tickAt, f.input]));
  const engine = new FusionStrategyEngine(config);
  const states = new Map<string, V3State>();
  const trades = Object.fromEntries(strategies.map(id => [id, [] as Trade[]]));
  const skipped = Object.fromEntries(strategies.map(id => [id, [] as number[]]));
  for (const r of reviews) {
    const t = r.closed.minuteIndex;
    const x = inputs.get(r.at);
    const q = { ...r.quote, tradeDate: date };
    const item = itemAt(r.at, q, bars.slice(0, t + 1));
    if (!r.snapshotValid || r.stale || !item.snapshotValid || closedMinuteAt(r.at) !== t ||
        q.timestampMs > r.at || r.at - q.timestampMs > 60000) {
      for (const id of strategies) skipped[id].push(t);
      continue;
    }
    const result = engine.evaluate({ mode: 'LIVE', tradeDate: date, phase: phase(r.at), timestampMs: r.at,
      captureReview: true, globalStale: r.stale, marketContext: r.market, entryDataReady: r.entryDataReady, symbols: [item] });
    if (result.decisions[symbol]?.skipped) skipped.D.push(t);
    for (const e of result.triggeredEvents) trades.D.push(trade(e.fusionMeta!, r.at, t, e.minuteIndex, q.timestampMs));
    for (const { id } of v3Experiments) {
      const prior = states.get(id);
      if (!x?.quote || x.stale || x.quote.timestampMs !== q.timestampMs || x.quote.price !== q.price) {
        skipped[id].push(t);
        continue;
      }
      const raw = x.v3.market;
      const { state, fill } = evaluateV3({ id, state: prior, item, tradeDate: date, closedMinute: t,
        marketContext: raw, enabled: !!raw && r.entryDataReady && raw.spreadPct !== null &&
          raw.mktCumPctPrev !== null && !!x?.quote?.open, etfReverseEnabled: config.etfReverseEnabled,
        openPrice: x?.quote?.open, previousCloseBar: x?.v3.previousCloseBar });
      states.set(id, state);
      if (state.minute !== t) skipped[id].push(t);
      if (fill) trades[id].push({ at: clock(r.at), side: fill.side, entry: fill.kind === 'OPEN',
        action: (fill.kind === 'OPEN') === (fill.side === 'FWD') ? 'BUY' : 'SELL', price: fill.price,
        signalMinute: fill.signalMinuteIndex, fillMinute: fill.minuteIndex });
    }
  }
  // t239 只有盘后报价，固定序列完整，收盘仅估值。
  return Object.fromEntries(strategies.map(id => [id, { ...settle(trades[id], bars[239].price), skipped: [...skipped[id],239] }]));
}

const home = process.env.VP_AUDIT;
it.skipIf(!home)('隔离快照 588000.SH 逐输入重放、生产评分和离线参考', () => {
  const dir = realpathSync(home!);
  const isolatedHome = realpathSync(process.env.HOME!);
  expect(isolatedHome.startsWith(realpathSync(tmpdir()) + sep) || isolatedHome.startsWith('/private/tmp/')).toBe(true);
  expect(dir.startsWith(realpathSync(tmpdir()) + sep) || dir.startsWith('/private/tmp/')).toBe(true);
  const path = join(dir, 's.db');
  expect(realpathSync(path)).toBe(path);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    const rows = (sql: string) => db.prepare(sql).all(symbol, date);
    const frames: Frame[] = rows('SELECT * FROM journal_inputs WHERE symbol=? AND trade_date=? ORDER BY id')
      .map(r => ({ id: Number(r.id), at: Number(r.observed_at), input: JSON.parse(String(r.input)), bars: readJournalBars(db, Number(r.id)) }));
    expect(frames).toHaveLength(418);
    expect(frames.filter(f => f.input.liveBar)).toHaveLength(81);
    expect(frames.every(f => f.input.quote && f.input.quote.timestampMs <= f.at)).toBe(true);
    expect(frames.every((f,i) => (!i || frames[i-1].at < f.at) && f.bars && f.input.liveBar === !!recordedWindow(f).length)).toBe(true);
    const reviews: Review[] = rows(`SELECT * FROM fusion_review_events WHERE symbol=? AND trade_date=?
      AND kind IN ('DECISION','SIGNAL') ORDER BY id`).map(r => ({ ...JSON.parse(String(r.details_json)), at: Number(r.recorded_at) }));
    expect(reviews.map(r => r.closed.minuteIndex)).toEqual(Array.from({length:239}, (_,i) => i));
    const original = reviews.filter(r => r.signal);
    const main = original.map(r => trade(r.signal!,r.at,r.closed.minuteIndex,minute(r.at)!,r.quote.timestampMs));
    expect(main).toMatchObject([{ at:'10:16:05.704', action:'BUY', price:1.294 }]);
    const config = original[0].config!;
    for (const id of strategies) {
      const configs = db.prepare(`SELECT DISTINCT c.config FROM journal_configs c JOIN journal_events e ON c.id=e.config_id
        JOIN journal_runs r ON r.id=e.run WHERE r.symbol=? AND e.trade_date=? AND r.strategy=?`).all(symbol,date,id);
      expect(configs).toHaveLength(1);
      const saved = JSON.parse(String(configs[0].config));
      if (id === 'D') expect(saved).toEqual({ ...config, popupWindowEnabled:false });
      else expect(saved.parameters).toEqual(parameters[id as keyof typeof parameters]);
    }
    const bars = rows(`SELECT minute_index AS minuteIndex, price, cum_volume AS cumVolume, cum_turnover AS cumTurnover,
      bar_turnover AS barTurnover FROM intraday_bars WHERE symbol=? AND trade_date=? ORDER BY minute_index`) as unknown as FusionBarPoint[];
    expect(bars.map(b => b.minuteIndex)).toEqual(Array.from({length:240}, (_,i) => i));
    const close = bars[239];
    const [last] = rows('SELECT * FROM journal_close_quotes WHERE symbol=? AND trade_date=? AND minute=239 AND quote_at IS NOT NULL');
    expect(last.price).toBe(close.price);
    expect(minute(Number(last.received_at))).toBeNull();
    const recorded = replay(db,frames,config,close,false).results;
    for (const id of strategies) {
      const events = db.prepare(`SELECT details, i.input FROM journal_events e JOIN journal_runs r ON r.id=e.run
        JOIN journal_inputs i ON e.input_id=i.id WHERE r.symbol=? AND e.trade_date=? AND r.strategy=?
        AND e.kind IN ('OPEN','CLOSED','BLOCKED') ORDER BY e.id`).all(symbol,date,id);
      const originals = events.map(row => {
        const { signal:s } = JSON.parse(String(row.details));
        const input: Input = JSON.parse(String(row.input));
        expect(s.fusionMeta.triggerPrice).toBe(s.execution ? input.closed?.price : input.quote?.price);
        return trade(s.fusionMeta,s.createdAt,s.execution?.signalMinuteIndex ?? input.closed!.minuteIndex, s.minuteIndex,s.quoteAt);
      });
      expect(recorded[id].ledger).toEqual(settle(originals,close.price).ledger);
    }
    const report = { date, symbol, close: close.price, unit:10000, fees:null, net:null,
      barCount:bars.length, closeReceived:clock(Number(last.received_at)), closeQuote:clock(Number(last.quote_at)),
      inputs:frames.length, uniqueQuoteTimes:new Set(frames.map(f=>f.input.quote?.timestampMs)).size,
      liveWindows:frames.filter(f=>f.input.liveBar).length, mainMinutes:reviews.length,
      main:settle(main,close.price), recorded, sparseWithSavedMarketGate:replay(db,frames,config,close,true),
      offlineFixedPrefix:reference(reviews,frames,bars,config) };
    expect(recorded.D.ledger).toMatchObject([{at:'13:56:04.348',price:1.309,action:'BUY'}]);
    expect(recorded['V3-BULL'].ledger).toMatchObject([{at:'13:57:03.629',price:1.306,action:'BUY',signalMinute:175,fillMinute:176}]);
    expect(strategies.map(id => recorded[id].floating)).toEqual([20,null,50,null]);
    expect(strategies.map(id => report.offlineFixedPrefix[id].floating)).toEqual([170,140,170,140]);
    expect(report.offlineFixedPrefix.D.ledger).toEqual(report.main.ledger);
    const { coverage, results: sparse } = report.sparseWithSavedMarketGate;
    const sparseMinutes = strategies.map(id => sparse[id].effective);
    const sparseBuys = strategies.map(id => sparse[id].ledger.map((t: Trade) => [t.at, t.action, t.price]));
    expect(strategies.map(id => report.offlineFixedPrefix[id].skipped)).toEqual([
      [239], [15,54,60,239], [15,239], [15,54,60,239],
    ]);
    expect(coverage.observed).toBe(frames.length);
    expect(coverage.stale).toBe(3);
    expect(coverage.atMainSignal).toMatchObject({ archivedReady:false, archivedLive:false, price:1.294 });
    if (process.env.VP_REQUIRE_FIX === '1') {
      expect(coverage.atMainSignal).toMatchObject({ aggregatedLive:true,
        proof:{ first:{ price:1.292 }, late:{ price:1.294 } } });
      expect(sparseMinutes).toEqual([203,86,203,86]);
      expect(sparseBuys).toEqual([[['10:18:06.449','BUY',1.295]],[],[['10:19:02.859','BUY',1.295]],[]]);
      expect(strategies.map(id => sparse[id].floating)).toEqual([160,null,160,null]);
      expect(coverage.liveMinutes).toBe(239);
      expect(coverage.lateMinutes).toBe(121);
      expect(recorded.D.decisions).toBe(63);
    } else if (process.env.VP_REQUIRE_FIX === '0') {
      expect(sparseMinutes).toEqual([68,61,61,61]);
      expect(sparseBuys).toEqual([[['13:04:02.968','BUY',1.296]],[],[],[]]);
      expect(strategies.map(id => sparse[id].floating)).toEqual([150,null,null,null]);
      expect(coverage.liveMinutes).toBe(75);
      expect(coverage.atMainSignal).toMatchObject({ aggregatedLive:false });
      expect(recorded.D.decisions).toBe(64);
    }
    expect(strategies.map(id => recorded[id].effective)).toEqual([63,61,63,61]);
    const output = realpathSync(process.env.VP_AUDIT_OUTPUT ?? dir);
    expect(output.startsWith(realpathSync(tmpdir()) + sep) || output.startsWith('/private/tmp/')).toBe(true);
    writeFileSync(join(output,'report.json'), JSON.stringify(report,null,2), {mode:0o600,flag:'wx'});
  } finally { db.close(); }
});

it('缺窗口、空窗、已撤销凭证、错版末点均不消费，实录重复帧按报价去重，内存库隔离', () => {
  const tickAt = Date.parse(date + 'T09:31:02+08:00');
  const bar = { minuteIndex: 0, price: 1, cumVolume: 100, cumTurnover: 100, barTurnover: 100 };
  const quote = { symbol, timestampMs: tickAt, tradeDate: date, price: 1, volumeShares: 110,
    turnover: 110, open: 1, prevClose: 1, source: 'tencent' } as QuoteSnapshot;
  const market: FusionMarketContext = { source: 'unavailable', spreadPct: null, rl2Blocked: false,
    revRl2BullBlocked: false, mktCumPctPrev: null, mktProjJumpYi5: null, mktCumSlope5d: null };
  const input = { tickAt, quote, market, ready: false, stale: false, liveBar: true, closed: bar, v3: { ready: false, market } };
  const f = { id: 1, at: tickAt, bars: [bar], input };
  for (const bars of [null, [], [{ ...bar, price: 2 }]]) expect(recordedWindow({ ...f, bars })).toEqual([]);
  expect(recordedWindow({ ...f, input: { ...input, liveBar: false } })).toEqual([]);
  const db = new DatabaseSync(':memory:'), other = new DatabaseSync(':memory:');
  try {
    const store = new LiveJournalStore(db);
    new LiveJournalStore(other);
    for (let i = 0; i < 2; i++) {
      store.record({ mode: 'LIVE', tradeDate: date, phase: phase(tickAt), timestampMs: tickAt,
        globalStale: false, entryDataReady: false, marketContext: market, symbols: [itemAt(tickAt, quote, recordedWindow(f))] },
      { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true },
      { quotes: new Map([[symbol, quote]]), observedAt: tickAt, closed: new WeakSet([bar]) });
    }
    expect(db.prepare('SELECT count(*) n FROM journal_inputs').get()?.n).toBe(1);
    expect(other.prepare('SELECT count(*) n FROM journal_inputs').get()?.n).toBe(0);
    expect(store.snapshot(date,tickAt).signals).toEqual([]);
  } finally { db.close(); other.close(); }
});

it('逐笔区分反 T、阻塞退出、平仓、未平仓和缺收盘标记', () => {
  const sell = { at:'10:00', side:'REV', action:'SELL', entry:true, price:1.31, signalMinute:29, fillMinute:30 };
  const buy = { ...sell, action:'BUY', entry:false, price:1.30 };
  expect(settle([sell,{...buy,blocked:true}],1.32)).toMatchObject({ exposure:-10000, realized:null, floating:-100 });
  expect(settle([sell,buy],1.32)).toMatchObject({ exposure:0, realized:100, floating:null });
  expect(settle([sell],null).floating).toBeNull();
});
