import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { FusionStrategyEngine } from '../../src/core/fusionStrategyEngine';
import { minuteIndexToLabel, shanghaiToTimestampMs } from '../../src/core/tradingClock';
import {
  HithinkProvider,
  ProviderRequestError,
  type MarketDataProvider,
} from '../../src/main/providers';
import { PollingScheduler } from '../../src/main/scheduler';
import { ForwardDParity } from '../../src/main/scheduler/forwardDParity';
import { DashboardStateBuilder } from '../../src/main/scheduler/dashboardStateBuilder';
import { createSchedulerMarketStore } from '../../src/main/scheduler/schedulerHelpers';
import { journalExperiments, LiveJournalStore, type JournalExperiment } from '../../src/main/storage/liveStrategyJournal';
import { AppDatabase } from '../../src/main/storage/database';
import type {
  AlertEventInput,
  IntradayBarRow,
  IntradayDayData,
  MarketDashboardState,
  ProviderId,
  QuoteSnapshot,
} from '../../src/shared/types';

function makeIntradayDay(params: {
  symbol: string;
  tradeDate: string;
  barCount: number;
  baseTurnoverPerMin: number;
  auctionTurnover?: number;
  skipMinutes?: ReadonlySet<number>;
  source?: ProviderId;
}): IntradayDayData {
  const auctionTurnover = params.auctionTurnover ?? params.baseTurnoverPerMin;
  const bars: IntradayBarRow[] = [];
  let cumTurnover = auctionTurnover;
  let cumVolume = 100_000;

  for (let idx = 0; idx < params.barCount; idx++) {
    cumTurnover += params.baseTurnoverPerMin;
    cumVolume += 50_000;
    if (params.skipMinutes?.has(idx)) {
      continue;
    }
    bars.push({
      symbol: params.symbol,
      tradeDate: params.tradeDate,
      minuteIndex: idx,
      minuteStr: minuteIndexToLabel(idx),
      price: 3500 + idx * 0.1,
      cumVolume,
      cumTurnover,
      barTurnover: params.baseTurnoverPerMin,
      source: params.source ?? 'tencent',
    });
  }

  return {
    symbol: params.symbol,
    tradeDate: params.tradeDate,
    prevClose: 3500,
    auction: { openPrice: 3500, auctionTurnover },
    bars,
    source: params.source ?? 'tencent',
  };
}

function makeSnapshot(params: {
  symbol: string;
  name?: string;
  tradeDate: string;
  timestampMs: number;
  turnover: number;
  price?: number;
  prevClose?: number;
  changePct?: number;
  source?: ProviderId;
}): QuoteSnapshot {
  return {
    symbol: params.symbol,
    name: params.name ?? params.symbol,
    price: params.price ?? 3550,
    prevClose: params.prevClose ?? 3500,
    open: 3510,
    high: 3560,
    low: 3505,
    changeAmt: 50,
    changePct: params.changePct ?? 1.43,
    volumeShares: 10_000_000,
    turnover: params.turnover,
    tradeDate: params.tradeDate,
    timestampMs: params.timestampMs,
    source: params.source ?? 'tencent',
  };
}

function createFakeProvider(
  id: ProviderId,
  overrides: Partial<MarketDataProvider> = {}
): MarketDataProvider {
  return {
    id,
    fetchBatchSnapshots: vi.fn(async () => new Map<string, QuoteSnapshot>()),
    fetchIntradayMinutes: vi.fn(async () => []),
    searchTickers: vi.fn(async () => []),
    healthCheck: vi.fn(async () => ({ provider: id, ok: true, latencyMs: 12, error: null })),
    ...overrides,
  };
}

function createFakeHithink(params: {
  configured: boolean;
  tradingDays?: string[];
  snapshots?: (symbols: readonly string[]) => Promise<Map<string, QuoteSnapshot>>;
}): HithinkProvider {
  const secretStore = {
    getApiKey: () => (params.configured ? 'fake-key' : null),
  };
  const provider = new HithinkProvider({
    secretStore,
    sleepImpl: async () => {},
  });

  vi.spyOn(provider, 'fetchTradingDays').mockImplementation(async () => {
    if (!params.configured) {
      throw new ProviderRequestError({ provider: 'hithink', message: 'not configured' });
    }
    return (params.tradingDays ?? ['2026-11-20', '2026-11-23', '2026-11-24']).map((date) => ({
      date,
      isOpen: true,
    }));
  });

  if (params.snapshots) {
    vi.spyOn(provider, 'fetchBatchSnapshots').mockImplementation(async (syms) =>
      params.snapshots!(syms)
    );
  }

  return provider;
}

describe('PollingScheduler', () => {
  it.each(['588000.SH', '603986.SH'])('%s 做 T 只用对齐的闭合分钟，切换策略或行情恢复后仅提醒一次', symbol => {
    const db = new AppDatabase(':memory:');
    const review = vi.spyOn(db, 'recordFusionReview');
    const store = createSchedulerMarketStore();
    const builder = new DashboardStateBuilder({
      database: db,
      store,
      getPredictionProfile: () => null,
      isStopped: () => false,
      onAlertTriggered: (event) => db.insertAlertEvent(event),
    });
    const etf = symbol === '588000.SH';
    const original = etf ? 'A' : 'stock';
    const switched = etf ? 'D' : 'stock-trail';
    const strategy = etf ? { etfStrategy: switched } : { stockStrategy: switched };
    const tradeDate = '2026-11-24';
    const prevTradeDate = '2026-11-23';
    const now = shanghaiToTimestampMs(tradeDate, 10, 0, 15);
    let switchAt: number | undefined;
    const tick = (nowMs = now) => builder.buildDashboardState({
      nowMs,
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      displayTradeDate: tradeDate,
      prevTradeDate,
      calendarDegraded: false,
      calendarSource: 'sqlite_cache',
      activeIntradayProvider: 'tencent',
      enabledCoreIndices: [],
      enabledOptionalIndices: [],
      watchlistItems: [{ symbol, name: '测试ETF', alertEnabled: false, sortOrder: 0, customThresholdsJson: null }],
      fusionWatchlistItems: etf && switchAt ? [{
        symbol, name: '测试ETF', alertEnabled: false, sortOrder: 0,
        customThresholdsJson: JSON.stringify({ etfStrategy: 'D', etfStrategySince: switchAt }),
      }] : undefined,
      failoverStatus: {
        activeSnapshotProvider: 'tencent',
        configuredIntervalSec: 3, effectiveIntervalSec: 3, consecutiveFailures: 0,
        lastUpdatedAt: nowMs, lastLatencyMs: 10,
      },
    });
    const quote = (code: string, time: number, price = 1.005) => {
      store.latestSnapshots.set(code, makeSnapshot({
        symbol: code, tradeDate, timestampMs: time, turnover: 63e9, price, prevClose: 1,
      }));
    };
    const symbols = ['000001.SH', '399106.SZ', '000016.SH', '000852.SH', symbol];
    for (const code of symbols) {
      quote(code, now - 60_000);
      store.prevBars.set(code, makeIntradayDay({
        symbol: code, tradeDate: prevTradeDate, barCount: 240, baseTurnoverPerMin: 1e9,
      }).bars);
      store.todayBars.set(code, makeIntradayDay({
        symbol: code, tradeDate, barCount: 30, baseTurnoverPerMin: 2e9,
      }).bars);
    }
    // 09:59 分钟尚未结束，模拟回补源已经带回满足正 T 买入形态的第 30 根。
    let amount = 0;
    for (const bar of store.todayBars.get(symbol)!) {
      bar.barTurnover = bar.minuteIndex < 20 ? 100 : bar.minuteIndex < 25 ? 50 : 160;
      amount += bar.barTurnover;
      bar.cumVolume = bar.cumTurnover = amount;
      bar.price = bar.minuteIndex < 29 ? 1 : 1.005;
    }
    builder.updateFusionStrategy({ enabled: true });
    expect(tick(now - 60_000).fusion?.symbolStates[symbol].inPosition).toBe(false);
    for (const code of symbols) {
      if (code !== symbol) quote(code, now);
    }
    expect(tick().status.degradedReasons).toContain('FUSION_NOT_ALIGNED_' + symbol);
    quote(symbol, now);
    quote('000852.SH', now - 60_000);
    expect(tick().status.degradedReasons).toContain('FUSION_MARKET_NOT_ALIGNED');
    quote('000852.SH', now);
    builder.updateAlertConfig({ enabled: false });
    expect(tick().fusion?.enabled).toBe(false);
    expect(db.getFusionPositions()).toHaveLength(0);

    builder.updateAlertConfig({ enabled: true });
    // 在途切换不补报切换时刻及之前的已闭合分钟，早于收盘切换则可正常开仓。
    switchAt = now - 15_000;
    if (!etf) builder.updateFusionStrategy({ stockStrategy: 'stock-trail', stockStrategySince: switchAt });
    expect(tick().fusion?.symbolStates[symbol].inPosition).toBe(false);
    switchAt -= 1;
    if (!etf) builder.updateFusionStrategy({ stockStrategySince: switchAt });
    expect(tick().fusion?.symbolStates[symbol]).toMatchObject({ inPosition: true, ...(etf ? strategy : {}) });
    expect(db.getFusionPositions()[0].entryConfig).toMatchObject(strategy);
    switchAt = undefined;
    if (!etf) builder.updateFusionStrategy({ stockStrategy: 'stock', stockStrategySince: now });
    expect(tick().recentAlerts.filter((e) => e.eventType === 'FUSION_BUY')).toHaveLength(1);
    // 辅助指数缺失不屏蔽本标的有效报价触发的硬止损。
    store.latestSnapshots.delete('000852.SH');
    quote(symbol, now, 0.97);
    expect(tick().recentAlerts[0].fusionMeta).toMatchObject({ exitReason: 'STOP_LOSS', ...strategy });
    expect(db.getFusionPositions()[0].status).toBe('CLOSED');
    const events = review.mock.calls.map(([event]) => event);
    expect(events.find((e) => e.kind === 'DECISION')?.details).toMatchObject({
      strategy: original, expectedClosedIndex: 28, closed: { minuteIndex: 28, price: 1 },
    });
    expect(events.filter((e) => e.kind === 'SKIP').map((e) => e.details.reason)).toContain('切换前已收盘的分钟');
    const signals = events.filter((e) => e.kind === 'SIGNAL');
    expect(signals).toHaveLength(2);
    expect(signals[0].details).toMatchObject({
      strategy: switched, config: strategy, positionSide: 'FWD', signal: { isEntry: true, ...strategy },
    });
    expect(signals[1].details).toMatchObject({
      strategy: switched, nextStrategy: original, previousSide: 'FWD', positionSide: null,
      quote: { price: 0.97 }, closed: { price: 1.005 }, signal: { exitReason: 'STOP_LOSS' },
    });
    expect(signals[1].dedupKey).not.toEqual(signals[0].dedupKey);
    db.close();
  });

  it('backfills 09:30-10:34 today and full 240 prev-day minutes on 10:35 startup and runs LIVE poll', async () => {
    const db = new AppDatabase(':memory:');
    const nowMs = shanghaiToTimestampMs('2026-11-24', 10, 35, 15); // minuteIndex = 65

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-24',
          barCount: 65, // 0..64 (09:30..10:34)
          baseTurnoverPerMin: 2e9,
        }),
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-23',
          barCount: 240,
          baseTurnoverPerMin: 1.5e9,
        }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const map = new Map<string, QuoteSnapshot>();
        for (const sym of symbols) {
          map.set(
            sym,
            makeSnapshot({
              symbol: sym,
              tradeDate: '2026-11-24',
              timestampMs: nowMs,
              turnover: 133e9,
              source: 'tencent',
            })
          );
        }
        return map;
      }),
    });

    const secondary = createFakeProvider('sina');
    const eastmoney = createFakeProvider('eastmoney');
    const hithink = createFakeHithink({ configured: true });

    const pushedStates: MarketDashboardState[] = [];
    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => 'fake-key',
        getStatus: () => ({ configured: true, source: 'env', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
      fusionStrategy: { enabled: false },
      onStateUpdate: (s) => pushedStates.push(s),
    });

    const state = await scheduler.tickOnce();

    expect(state.status.mode).toBe('LIVE');
    expect(state.status.phase).toBe('MORNING_SESSION');
    expect(state.status.calendarSource).toBe('hithink');
    expect(state.status.calendarDegraded).toBe(false);
    expect(state.status.activeSnapshotProvider).toBe('tencent');
    expect(state.status.degraded).toBe(false);
    expect(pushedStates).toHaveLength(1);

    // 验证 SQLite 已落盘昨日完整 240 分钟 + 今日已过 65 分钟（09:30..10:34）
    expect(db.getIntradayBars('000001.SH', '2026-11-23')).toHaveLength(240);
    expect(db.getIntradayBars('000001.SH', '2026-11-24')).toHaveLength(65);
    expect(db.getIntradayBars('399106.SZ', '2026-11-23')).toHaveLength(240);

    // 两市总成交额 = 000001.SH + 399106.SZ = 266e9，绝不叠加其他 3 只指数
    expect(state.marketTotal.cumTurnover).toBe(266e9);
    expect(state.marketTotal.degraded).toBe(false);
    expect(state.marketTotal.metrics?.volumeState).toBe('EXPANDING');
    expect(state.indices).toHaveLength(4);

    // 二次 tick 不应重复回补已有分时，只执行一次批量快照请求
    await scheduler.tickOnce();
    expect(primary.fetchIntradayMinutes).toHaveBeenCalledTimes(5); // 仅首次 5 指数各 1 次
    expect(primary.fetchBatchSnapshots).toHaveBeenCalledTimes(2);

    db.close();
  });

  it('serves REPLAY mode after close and on closed days with zero high-frequency snapshot requests', async () => {
    const db = new AppDatabase(':memory:');
    // 预置 35 个交易日以验证盘后触发 30 日滚动清理
    const openDays: string[] = [];
    for (let i = 0; i < 35; i++) {
      const dt = new Date(Date.UTC(2026, 9, 1 + i));
      openDays.push(dt.toISOString().slice(0, 10));
    }
    const lastDay = openDays[34]; // 2026-11-04
    const prevDay = openDays[33]; // 2026-11-03

    // 写入一条最旧交易日的历史数据，期望盘后被清理
    db.upsertIntradayBars([
      {
        symbol: '000001.SH',
        tradeDate: openDays[0],
        minuteIndex: 0,
        minuteStr: '09:30',
        price: 3000,
        cumVolume: 1000,
        cumTurnover: 1e8,
        barTurnover: 1e8,
        source: 'tencent',
      },
    ]);

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: lastDay, barCount: 240, baseTurnoverPerMin: 2e9 }),
        makeIntradayDay({ symbol, tradeDate: prevDay, barCount: 240, baseTurnoverPerMin: 1.8e9 }),
      ]),
    });
    const secondary = createFakeProvider('sina');
    const eastmoney = createFakeProvider('eastmoney');
    const hithink = createFakeHithink({ configured: true, tradingDays: openDays });

    // 1. 盘后 15:30 启动
    let currentNow = shanghaiToTimestampMs(lastDay, 15, 30, 0);
    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => 'fake-key',
        getStatus: () => ({ configured: true, source: 'env', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      nowFn: () => currentNow,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const postMarketState = await scheduler.tickOnce();
    expect(postMarketState.status.mode).toBe('REPLAY');
    expect(postMarketState.status.phase).toBe('POST_MARKET');
    expect(postMarketState.status.tradeDate).toBe(lastDay);
    expect(postMarketState.status.prevTradeDate).toBe(prevDay);
    expect(postMarketState.marketTotal.todaySeries).toHaveLength(240);
    expect(postMarketState.marketTotal.metrics?.volumeState).toBe('EXPANDING');
    // 盘后零高频快照请求
    expect(primary.fetchBatchSnapshots).not.toHaveBeenCalled();
    expect(secondary.fetchBatchSnapshots).not.toHaveBeenCalled();
    // 盘后自动触发一次 30 交易日清理
    expect(db.getIntradayBars('000001.SH', openDays[0])).toHaveLength(0);

    // 2. 休市日（非交易日 2026-11-07 周六）启动
    currentNow = shanghaiToTimestampMs('2026-11-07', 10, 30, 0);
    const closedDayState = await scheduler.tickOnce();
    expect(closedDayState.status.mode).toBe('REPLAY');
    expect(closedDayState.status.phase).toBe('CLOSED_DAY');
    expect(closedDayState.status.tradeDate).toBe(lastDay);
    expect(primary.fetchBatchSnapshots).not.toHaveBeenCalled();

    db.close();
  });

  it('fails over from primary to secondary on errors with exponential backoff and recovers when primary heals', async () => {
    const db = new AppDatabase(':memory:');
    let nowMs = shanghaiToTimestampMs('2026-11-24', 10, 0, 0);
    let primaryShouldFail = true;
    let primaryHealthy = false;

    const makeAllSnaps = (symbols: readonly string[], source: ProviderId) => {
      const m = new Map<string, QuoteSnapshot>();
      for (const s of symbols) {
        m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowMs, turnover: 60e9, source }));
      }
      return m;
    };

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 30, baseTurnoverPerMin: 2e9 }),
        makeIntradayDay({ symbol, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 2e9 }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        if (primaryShouldFail) {
          throw new ProviderRequestError({
            provider: 'tencent',
            message: 'timeout',
            retryable: true,
          });
        }
        return makeAllSnaps(symbols, 'tencent');
      }),
      healthCheck: vi.fn(async () => ({
        provider: 'tencent' as const,
        ok: primaryHealthy,
        latencyMs: 18,
        error: primaryHealthy ? null : 'down',
      })),
    });

    const secondary = createFakeProvider('sina', {
      fetchBatchSnapshots: vi.fn(async (symbols) => makeAllSnaps(symbols, 'sina')),
    });

    const eastmoney = createFakeProvider('eastmoney');
    const hithink = createFakeHithink({ configured: true });

    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => 'fake-key',
        getStatus: () => ({ configured: true, source: 'env', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      configuredIntervalSec: 3,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    // 第 1 次失败：退避 3 -> 6s，未切源
    const s1 = await scheduler.tickOnce();
    expect(s1.status.activeSnapshotProvider).toBe('tencent');
    expect(s1.status.pollingIntervalSec).toBe(6);
    expect(s1.status.consecutiveFailures).toBe(1);

    // 第 2 次失败：退避 6 -> 12s，未切源
    nowMs += 6_000;
    const s2 = await scheduler.tickOnce();
    expect(s2.status.activeSnapshotProvider).toBe('tencent');
    expect(s2.status.pollingIntervalSec).toBe(12);

    // 第 3 次失败：触发故障转移至新浪并当次补拉成功，间隔从 24 回落到 12
    nowMs += 12_000;
    const s3 = await scheduler.tickOnce();
    expect(s3.status.activeSnapshotProvider).toBe('sina');
    expect(s3.status.lastLatencyMs).not.toBeNull();
    expect(s3.status.consecutiveFailures).toBe(0);
    expect(s3.status.pollingIntervalSec).toBe(12);

    // 连续成功逐步回落至配置间隔 3s
    nowMs += 12_000;
    const s4 = await scheduler.tickOnce();
    expect(s4.status.pollingIntervalSec).toBe(6);
    nowMs += 6_000;
    const s5 = await scheduler.tickOnce();
    expect(s5.status.pollingIntervalSec).toBe(3);

    // 5 分钟后主源恢复健康 → 自动探测切回腾讯
    primaryShouldFail = false;
    primaryHealthy = true;
    nowMs += 5 * 60 * 1000 + 1000;
    const s6 = await scheduler.tickOnce();
    expect(primary.healthCheck).toHaveBeenCalledTimes(1);
    expect(s6.status.activeSnapshotProvider).toBe('tencent');
    expect(s6.status.pollingIntervalSec).toBe(3);

    db.close();
  });

  it('never zero-fills missing upstream minutes and runs cleanly without Hithink API key (degraded calendar)', async () => {
    const db = new AppDatabase(':memory:');
    const nowMs = shanghaiToTimestampMs('2026-11-24', 10, 10, 0); // minuteIndex = 40

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-24',
          barCount: 40,
          baseTurnoverPerMin: 2e9,
          // 模拟上游缺失第 15 分钟
          skipMinutes: symbol === '000001.SH' ? new Set([15]) : undefined,
        }),
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-23',
          barCount: 240,
          baseTurnoverPerMin: 2e9,
        }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowMs, turnover: 82e9, source: 'tencent' }));
        }
        return m;
      }),
    });

    const secondary = createFakeProvider('sina');
    const eastmoney = createFakeProvider('eastmoney');
    const hithink = createFakeHithink({ configured: false }); // 未配置 Key

    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => null,
        getStatus: () => ({ configured: false, source: 'none', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const state = await scheduler.tickOnce();

    // 未配置同花顺 Key 时基于公开源推断交易日，且日历标记降级
    expect(state.status.calendarSource).toBe('inferred_degraded');
    expect(state.status.calendarDegraded).toBe(true);
    expect(state.status.tradeDate).toBe('2026-11-24');
    expect(state.status.prevTradeDate).toBe('2026-11-23');
    expect(state.status.degraded).toBe(true);

    // 上游缺失第 15 分钟：intraday_bars 中绝不出现补 0 的第 15 分钟，且状态带降级标记
    const shBars = db.getIntradayBars('000001.SH', '2026-11-24');
    expect(shBars).toHaveLength(39);
    expect(shBars.find((b) => b.minuteIndex === 15)).toBeUndefined();
    expect(state.marketTotal.degraded).toBe(true);

    db.close();
  });

  it('captures 09:25 auction, persists closed minute bars, picks up dynamic watchlist changes, and dispatches alerts', async () => {
    const db = new AppDatabase(':memory:');
    let nowMs = shanghaiToTimestampMs('2026-11-24', 9, 25, 10); // AUCTION_GAP
    const alerts: AlertEventInput[] = [];

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-23',
          barCount: 240,
          baseTurnoverPerMin: 1e9,
          auctionTurnover: 1e9,
        }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          // 按当前时间决定成交额，构造清晰放量斜率
          const isGap = nowMs < shanghaiToTimestampMs('2026-11-24', 9, 30, 0);
          m.set(
            s,
            makeSnapshot({
              symbol: s,
              tradeDate: '2026-11-24',
              timestampMs: nowMs,
              turnover: isGap ? 1.2e9 : 25e9,
              source: 'tencent',
            })
          );
        }
        return m;
      }),
    });

    const secondary = createFakeProvider('sina');
    const eastmoney = createFakeProvider('eastmoney');
    const hithink = createFakeHithink({ configured: true });

    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => 'fake-key',
        getStatus: () => ({ configured: true, source: 'env', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
      onAlertTriggered: (ev) => alerts.push(ev),
    });

    // 1. 09:25 捕获开盘竞价并写入 auction_snapshots
    await scheduler.tickOnce();
    const shAuction = db.getAuctionSnapshot('000001.SH', '2026-11-24');
    expect(shAuction).not.toBeNull();
    expect(shAuction?.auctionTurnover).toBe(1.2e9);

    // 2. 动态添加自选股（不重启调度器），并按真实时间推进 09:30 -> 09:36 逐分钟闭合落盘并触发快速放量告警
    db.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });

    // 昨日 600519.SH 竞价 1e9、每分钟 +1e9 → prev(k) = (k + 2) * 1e9
    // 今日逐步加速放量：ratios = [0%, 0%, +2%, +5%, +9%, +14%, +25%]
    // 在 minuteIndex = 6（09:36:50，已过 50s）时斜率 >> +1.2%/分 且 区间倍数 >> 1.5x → 触发 SURGE 告警
    const targetCumByMinute = [2.0e9, 3.0e9, 4.08e9, 5.25e9, 6.54e9, 7.98e9, 10.5e9];
    for (let m = 0; m <= 6; m++) {
      nowMs = shanghaiToTimestampMs('2026-11-24', 9, 30 + m, 50);
      vi.mocked(primary.fetchBatchSnapshots).mockImplementationOnce(async (symbols) => {
        const snapMap = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          snapMap.set(
            s,
            makeSnapshot({
              symbol: s,
              tradeDate: '2026-11-24',
              timestampMs: nowMs,
              turnover: targetCumByMinute[m],
              source: 'tencent',
            })
          );
        }
        return snapMap;
      });
      const st = await scheduler.tickOnce();
      if (m === 0) {
        expect(st.watchlist.map((w) => w.symbol)).toEqual(['600519.SH']);
      }
    }

    // 验证第 0..5 分钟已随分钟切换逐根闭合落盘到 SQLite
    const closedBars = db.getIntradayBars('600519.SH', '2026-11-24');
    expect(closedBars.map((b) => b.minuteIndex)).toEqual([0, 1, 2, 3, 4, 5]);
    // 验证冷启动保护后（minuteIndex >= 5）触发了快速放量告警派发回调
    expect(alerts.some((a) => a.symbol === '600519.SH' && a.direction === 'SURGE')).toBe(true);
    expect(alerts.every((a) => a.minuteIndex >= 5)).toBe(true);

    // 3. 删除自选股后下一轮立即移出监控
    db.removeWatchlistItem('600519.SH');
    const afterRemove = await scheduler.tickOnce();
    expect(afterRemove.watchlist).toHaveLength(0);

    db.close();
  });

  it('falls back to Eastmoney intraday and Hithink low-frequency snapshot (>=15s) when public sources fail', async () => {
    const db = new AppDatabase(':memory:');
    const nowMs = shanghaiToTimestampMs('2026-11-24', 10, 20, 30);

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async () => {
        throw new ProviderRequestError({ provider: 'tencent', message: 'intraday down', retryable: true });
      }),
      fetchBatchSnapshots: vi.fn(async () => {
        throw new ProviderRequestError({
          provider: 'tencent',
          message: 'HTTP 429',
          httpStatus: 429,
          rateLimited: true,
          retryable: true,
        });
      }),
    });

    const secondary = createFakeProvider('sina', {
      fetchBatchSnapshots: vi.fn(async () => {
        throw new ProviderRequestError({
          provider: 'sina',
          message: 'HTTP 403',
          httpStatus: 403,
          rateLimited: true,
          retryable: true,
        });
      }),
    });

    const eastmoney = createFakeProvider('eastmoney', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-24',
          barCount: 50,
          baseTurnoverPerMin: 2e9,
          source: 'eastmoney',
        }),
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-23',
          barCount: 240,
          baseTurnoverPerMin: 2e9,
          source: 'eastmoney',
        }),
      ]),
    });

    const hithink = createFakeHithink({
      configured: true,
      snapshots: async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(
            s,
            makeSnapshot({
              symbol: s,
              tradeDate: '2026-11-24',
              timestampMs: nowMs,
              turnover: 102e9,
              source: 'hithink',
            })
          );
        }
        return m;
      },
    });

    const scheduler = new PollingScheduler({
      database: db,
      secretStore: {
        getApiKey: () => 'fake-key',
        getStatus: () => ({ configured: true, source: 'env', encryptionAvailable: true }),
      },
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: secondary,
      hithinkProvider: hithink,
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: eastmoney,
      configuredIntervalSec: 3,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    // 首次 tick：腾讯 429 → 切新浪并立即重试 → 新浪 403 → 切同花顺紧急兜底（降频 >=15s）
    const s1 = await scheduler.tickOnce();
    expect(s1.status.activeIntradayProvider).toBe('eastmoney');
    expect(s1.status.activeSnapshotProvider).toBe('hithink');
    expect(s1.status.pollingIntervalSec).toBeGreaterThanOrEqual(15);
    expect(s1.status.degraded).toBe(true);

    // 下一轮同花顺兜底拉取成功，但轮询间隔仍必须保持 >=15s（严禁进入秒级高频）
    const s2 = await scheduler.tickOnce();
    expect(s2.status.activeSnapshotProvider).toBe('hithink');
    expect(s2.status.pollingIntervalSec).toBeGreaterThanOrEqual(15);
    expect(s2.marketTotal.cumTurnover).toBe(204e9);

    db.close();
  });

  it('clears previous-day auction cache across PRE_MARKET -> AUCTION_GAP and captures & updates 09:25 auction', async () => {
    const db = new AppDatabase(':memory:');
    db.upsertTradingDays([
      { date: '2026-11-20', isOpen: true },
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    db.setSetting('calendar.lastSyncedDate', '2026-11-24');

    for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000688.SH']) {
      db.upsertIntradayBars(
        makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9, auctionTurnover: 10e9 }).bars
      );
      db.upsertIntradayBars(
        makeIntradayDay({ symbol: sym, tradeDate: '2026-11-20', barCount: 240, baseTurnoverPerMin: 1e9, auctionTurnover: 8e9 }).bars
      );
      db.upsertAuctionSnapshot({ symbol: sym, tradeDate: '2026-11-23', openPrice: 3500, auctionTurnover: 10e9, capturedAt: 1 });
      db.upsertAuctionSnapshot({ symbol: sym, tradeDate: '2026-11-20', openPrice: 3480, auctionTurnover: 8e9, capturedAt: 1 });
    }

    let nowMs = shanghaiToTimestampMs('2026-11-24', 9, 0, 0); // PRE_MARKET
    let auctionTurnover = 25e9;
    const primary = createFakeProvider('tencent', {
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowMs, turnover: auctionTurnover }));
        }
        return m;
      }),
    });

    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    // 09:00 盘前复盘昨日，加载了 2026-11-23 的竞价 10e9
    const sPre = await scheduler.tickOnce();
    expect(sPre.status.phase).toBe('PRE_MARKET');
    expect(sPre.indices[0].auctionTurnover).toBe(10e9);

    // 09:25:10 进入 AUCTION_GAP：昨日竞价绝不可污染今日，应真实落盘 25e9
    nowMs = shanghaiToTimestampMs('2026-11-24', 9, 25, 10);
    const sGap1 = await scheduler.tickOnce();
    expect(sGap1.status.phase).toBe('AUCTION_GAP');
    expect(db.getAuctionSnapshot('000001.SH', '2026-11-24')?.auctionTurnover).toBe(25e9);
    expect(sGap1.indices[0].auctionTurnover).toBe(25e9);
    expect(sGap1.indices[0].prevAuctionTurnover).toBe(10e9);

    // 09:25:18 上游终态修正为 26e9 时同步更新竞价落盘
    nowMs = shanghaiToTimestampMs('2026-11-24', 9, 25, 18);
    auctionTurnover = 26e9;
    const sGap2 = await scheduler.tickOnce();
    expect(db.getAuctionSnapshot('000001.SH', '2026-11-24')?.auctionTurnover).toBe(26e9);
    expect(sGap2.indices[0].auctionTurnover).toBe(26e9);

    db.close();
  });

  it('recovers next trading day when stale SQLite calendar cache lags behind today or when starting pre-open without Hithink key', async () => {
    // 场景 A：昨日缓存的同花顺日历仅覆盖到 2026-11-24，次日 2026-11-25 无 Key 盘中启动不应误判 CLOSED_DAY
    const dbA = new AppDatabase(':memory:');
    dbA.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    dbA.setSetting('calendar.lastSyncedDate', '2026-11-24');

    const nowA = shanghaiToTimestampMs('2026-11-25', 10, 30, 0);
    const primaryA = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: '2026-11-25', barCount: 60, baseTurnoverPerMin: 2e9 }),
        makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 2e9 }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-25', timestampMs: nowA, turnover: 122e9 }));
        }
        return m;
      }),
    });

    const schedulerA = new PollingScheduler({
      database: dbA,
      primarySnapshotProvider: primaryA,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: primaryA,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowA,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const stA = await schedulerA.tickOnce();
    expect(stA.status.phase).toBe('MORNING_SESSION');
    expect(stA.status.mode).toBe('LIVE');
    expect(stA.status.tradeDate).toBe('2026-11-25');
    expect(stA.status.prevTradeDate).toBe('2026-11-24');
    expect(stA.status.calendarDegraded).toBe(true);
    dbA.close();

    // 场景 B：工作日 09:20 无 Key 启动，公开分时和快照尚未出今日数据；09:25:30 出现今日快照后自动重探切入 LIVE
    const dbB = new AppDatabase(':memory:');
    let nowB = shanghaiToTimestampMs('2026-11-25', 9, 20, 0);
    let snapTradeDate = '2026-11-24';
    const primaryB = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 2e9 }),
        makeIntradayDay({ symbol, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 2e9 }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: snapTradeDate, timestampMs: nowB, turnover: 5e9 }));
        }
        return m;
      }),
    });

    const schedulerB = new PollingScheduler({
      database: dbB,
      primarySnapshotProvider: primaryB,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: primaryB,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowB,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const stPreOpen = await schedulerB.tickOnce();
    expect(stPreOpen.status.mode).toBe('REPLAY');

    // 5 分钟后 09:25:30 公开源吐出今日日期 → 自动识别今日开市切入 AUCTION_GAP / LIVE
    nowB = shanghaiToTimestampMs('2026-11-25', 9, 25, 30);
    snapTradeDate = '2026-11-25';
    const stOpened = await schedulerB.tickOnce();
    expect(stOpened.status.phase).toBe('AUCTION_GAP');
    expect(stOpened.status.mode).toBe('LIVE');
    expect(stOpened.status.tradeDate).toBe('2026-11-25');
    dbB.close();
  });

  it('captures 15:00:03 closing auction snapshot into minuteIndex 239 when transitioning AFTERNOON_SESSION -> POST_MARKET', async () => {
    const db = new AppDatabase(':memory:');
    db.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    db.setSetting('calendar.lastSyncedDate', '2026-11-24');

    for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000688.SH']) {
      db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9 }).bars);
      db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 239, baseTurnoverPerMin: 1e9 }).bars);
      db.upsertAuctionSnapshot({ symbol: sym, tradeDate: '2026-11-24', openPrice: 3500, auctionTurnover: 1e9, capturedAt: 1 });
    }

    let nowMs = shanghaiToTimestampMs('2026-11-24', 14, 59, 57);
    let snapTs = nowMs;
    let snapTurnover = 240e9;

    const primary = createFakeProvider('tencent', {
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: snapTs, turnover: snapTurnover }));
        }
        return m;
      }),
    });

    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    await scheduler.tickOnce(); // 14:59:57
    // 15:00:05 切入 POST_MARKET，触发一次终态收盘快照补拉（上游时间戳 15:00:03，含收盘集合竞价 255e9）
    nowMs = shanghaiToTimestampMs('2026-11-24', 15, 0, 5);
    snapTs = shanghaiToTimestampMs('2026-11-24', 15, 0, 3);
    snapTurnover = 255e9;
    const postState = await scheduler.tickOnce();

    expect(postState.status.phase).toBe('POST_MARKET');
    expect(postState.status.mode).toBe('REPLAY');
    const bar239 = db.getIntradayBars('000001.SH', '2026-11-24').find((b) => b.minuteIndex === 239);
    expect(bar239?.cumTurnover).toBe(255e9);

    // 盘后再次 tick 不再发快照请求
    const callsAfterClose = vi.mocked(primary.fetchBatchSnapshots).mock.calls.length;
    nowMs = shanghaiToTimestampMs('2026-11-24', 15, 10, 0);
    await scheduler.tickOnce();
    expect(primary.fetchBatchSnapshots).toHaveBeenCalledTimes(callsAfterClose);

    db.close();
  });

  it('prevents 399006.SZ cross-source scope mismatch in both REPLAY and LIVE (blocks dirty DB writes and realigns when available)', async () => {
    // 1. REPLAY 模式：昨日腾讯 + 今日东财 → 必须标 CROSS_SOURCE_SCOPE_MISMATCH 且 metrics=null
    const dbReplay = new AppDatabase(':memory:');
    dbReplay.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    dbReplay.setSetting('calendar.lastSyncedDate', '2026-11-24');
    dbReplay.upsertIntradayBars(
      makeIntradayDay({ symbol: '399006.SZ', tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 4488.64e8 / 241, auctionTurnover: 4488.64e8 / 241, source: 'tencent' }).bars
    );
    dbReplay.upsertIntradayBars(
      makeIntradayDay({ symbol: '399006.SZ', tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 4539.45e8 / 241, auctionTurnover: 4539.45e8 / 241, source: 'eastmoney' }).bars
    );

    const replayScheduler = new PollingScheduler({
      database: dbReplay,
      primarySnapshotProvider: createFakeProvider('tencent'),
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: createFakeProvider('tencent'),
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => shanghaiToTimestampMs('2026-11-24', 15, 30, 0),
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const replayState = await replayScheduler.tickOnce();
    const cybReplay = replayState.indices.find((i) => i.symbol === '399006.SZ')!;
    expect(cybReplay.degraded).toBe(true);
    expect(cybReplay.degradedReason).toBe('CROSS_SOURCE_SCOPE_MISMATCH');
    expect(cybReplay.metrics).toBeNull();
    dbReplay.close();

    // 2. LIVE 模式：昨日基线为 tencent，快照切到 hithink 且东财分时重拉失败 → 绝不把 hithink 写入 intraday_bars
    const dbLive = new AppDatabase(':memory:');
    dbLive.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    dbLive.setSetting('calendar.lastSyncedDate', '2026-11-24');
    for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000688.SH']) {
      dbLive.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9, source: 'tencent' }).bars);
      dbLive.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 30, baseTurnoverPerMin: 1e9, source: 'tencent' }).bars);
      dbLive.upsertAuctionSnapshot({ symbol: sym, tradeDate: '2026-11-24', openPrice: 2200, auctionTurnover: 1e9, capturedAt: 1 });
    }

    let nowLive = shanghaiToTimestampMs('2026-11-24', 10, 0, 30);
    const tencentFail = createFakeProvider('tencent', {
      fetchBatchSnapshots: vi.fn(async () => {
        throw new ProviderRequestError({ provider: 'tencent', message: '429', httpStatus: 429, rateLimited: true });
      }),
    });
    const sinaFail = createFakeProvider('sina', {
      fetchBatchSnapshots: vi.fn(async () => {
        throw new ProviderRequestError({ provider: 'sina', message: '403', httpStatus: 403, rateLimited: true });
      }),
    });
    const eastmoneyFail = createFakeProvider('eastmoney', {
      fetchIntradayMinutes: vi.fn(async () => {
        throw new ProviderRequestError({ provider: 'eastmoney', message: 'down', retryable: true });
      }),
    });
    const hithinkOk = createFakeHithink({
      configured: true,
      snapshots: async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowLive, turnover: 35e9, source: 'hithink' }));
        }
        return m;
      },
    });

    const liveScheduler = new PollingScheduler({
      database: dbLive,
      primarySnapshotProvider: tencentFail,
      secondarySnapshotProvider: sinaFail,
      hithinkProvider: hithinkOk,
      primaryIntradayProvider: tencentFail,
      secondaryIntradayProvider: eastmoneyFail,
      nowFn: () => nowLive,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    await liveScheduler.tickOnce(); // 切到 hithink
    const stHithink1 = await liveScheduler.tickOnce(); // 10:00:30 hithink 拉取成功
    nowLive = shanghaiToTimestampMs('2026-11-24', 10, 1, 30);
    const stHithink2 = await liveScheduler.tickOnce(); // 跨分钟至 10:01:30

    const cybLive = stHithink2.indices.find((i) => i.symbol === '399006.SZ')!;
    expect(stHithink1.status.activeSnapshotProvider).toBe('hithink');
    expect(cybLive.degraded).toBe(true);
    expect(cybLive.degradedReason).toBe('CROSS_SOURCE_SCOPE_MISMATCH');
    expect(cybLive.metrics).toBeNull();
    // 确认 399006.SZ 的 intraday_bars 中绝无 hithink 异源脏记录写入
    const cybBarsInDb = dbLive.getIntradayBars('399006.SZ', '2026-11-24');
    expect(cybBarsInDb.every((b) => b.source === 'tencent')).toBe(true);
    dbLive.close();
  });

  it('marks stale on frozen upstream timestamps, marks degraded on missing prev baseline/head gap, and nulls cross-gap barTurnover', async () => {
    const db = new AppDatabase(':memory:');
    db.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    db.setSetting('calendar.lastSyncedDate', '2026-11-24');

    const nowMs = shanghaiToTimestampMs('2026-11-24', 10, 30, 0);
    const frozenTs = shanghaiToTimestampMs('2026-11-24', 10, 15, 0); // 15 分钟前

    const primary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        // 缺失第 0 分钟与第 5 分钟，且完全缺失昨日基线
        makeIntradayDay({
          symbol,
          tradeDate: '2026-11-24',
          barCount: 60,
          baseTurnoverPerMin: 2e9,
          skipMinutes: new Set([0, 5]),
        }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: frozenTs, turnover: 120e9 }));
        }
        return m;
      }),
    });

    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: primary,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: primary,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const st = await scheduler.tickOnce();
    expect(st.status.stale).toBe(true);
    expect(st.status.degraded).toBe(true);
    expect(st.marketTotal.degraded).toBe(true);
    expect(st.marketTotal.degradedReason).toBe('MISSING_PREV_BASELINE');
    // 跨缺口第 6 分钟（前一根 5 缺失）单分钟增量必须为 null，避免虚增
    const bar6 = st.marketTotal.todaySeries.find((b) => b.minuteIndex === 6);
    expect(bar6?.barTurnover).toBeNull();

    db.close();
  });

  it('auto-wakes next morning after POST_MARKET via start() timer with zero overnight snapshot requests', async () => {
    vi.useFakeTimers();
    const db = new AppDatabase(':memory:');
    try {
      const openDays = ['2026-11-23', '2026-11-24', '2026-11-25'];
      db.upsertTradingDays(openDays.map((date) => ({ date, isOpen: true })));
      db.setSetting('calendar.lastSyncedDate', '2026-11-24');

      for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000688.SH']) {
        db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9 }).bars);
        db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 1e9 }).bars);
      }

      let nowMs = shanghaiToTimestampMs('2026-11-24', 15, 30, 0);
      const primary = createFakeProvider('tencent', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          const m = new Map<string, QuoteSnapshot>();
          for (const s of symbols) {
            m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-25', timestampMs: nowMs, turnover: 5e9 }));
          }
          return m;
        }),
      });
      const hithink = createFakeHithink({ configured: true, tradingDays: openDays });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: hithink,
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });

      const postSt = await scheduler.start();
      expect(postSt.status.phase).toBe('POST_MARKET');
      expect(primary.fetchBatchSnapshots).not.toHaveBeenCalled();

      // 盘后休眠 30 分钟期间零高频快照请求
      nowMs += 30 * 60 * 1000;
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(primary.fetchBatchSnapshots).not.toHaveBeenCalled();

      // 推进时钟至次日 09:15:00：常驻定时器自动唤醒切入 OPEN_AUCTION / LIVE
      nowMs = shanghaiToTimestampMs('2026-11-25', 9, 15, 0);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(scheduler.getLatestState()?.status.phase).toBe('OPEN_AUCTION');
      expect(scheduler.getLatestState()?.status.mode).toBe('LIVE');
      expect(primary.fetchBatchSnapshots).toHaveBeenCalled();

      // stop() 后推进时间不再产生新的快照请求
      const callsBeforeStop = vi.mocked(primary.fetchBatchSnapshots).mock.calls.length;
      scheduler.stop();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(primary.fetchBatchSnapshots).toHaveBeenCalledTimes(callsBeforeStop);
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('safely ignores in-flight results after stop()+db.close(), reloads recentAlerts from SQLite, probes sina recovery from hithink, and syncs slopeWindow', async () => {
    // 1. 重启回填 SQLite 告警事件 + updateEnergyConfig 同步 slopeWindow + hithink 滞留探测新浪恢复
    const db = new AppDatabase(':memory:');
    db.upsertTradingDays([
      { date: '2026-11-23', isOpen: true },
      { date: '2026-11-24', isOpen: true },
    ]);
    db.setSetting('calendar.lastSyncedDate', '2026-11-24');
    db.insertAlertEvent({
      symbol: '000001.SH',
      name: '上证指数',
      tradeDate: '2026-11-24',
      minuteIndex: 20,
      direction: 'SURGE',
      slope: 2.1,
      windowMultiple: 1.8,
      cumRatio: 0.12,
      message: '上证指数快速放量',
      createdAt: shanghaiToTimestampMs('2026-11-24', 9, 50, 0),
    });

    for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000688.SH']) {
      db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9, source: 'eastmoney' }).bars);
      db.upsertIntradayBars(makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 30, baseTurnoverPerMin: 1e9, source: 'eastmoney' }).bars);
      db.upsertAuctionSnapshot({ symbol: sym, tradeDate: '2026-11-24', openPrice: 3500, auctionTurnover: 1e9, capturedAt: 1 });
    }

    let nowMs = shanghaiToTimestampMs('2026-11-24', 10, 0, 15);
    let sinaHealthy = false;
    const tencent = createFakeProvider('tencent', {
      fetchBatchSnapshots: vi.fn(async () => {
        throw new ProviderRequestError({ provider: 'tencent', message: '429', httpStatus: 429, rateLimited: true });
      }),
      healthCheck: vi.fn(async () => ({ provider: 'tencent' as const, ok: false, latencyMs: 10, error: 'down' })),
    });
    const sina = createFakeProvider('sina', {
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        if (!sinaHealthy) {
          throw new ProviderRequestError({ provider: 'sina', message: '403', httpStatus: 403, rateLimited: true });
        }
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowMs, turnover: 32e9, source: 'sina' }));
        }
        return m;
      }),
      healthCheck: vi.fn(async () => ({ provider: 'sina' as const, ok: sinaHealthy, latencyMs: 12, error: sinaHealthy ? null : 'down' })),
    });
    const hithink = createFakeHithink({
      configured: true,
      snapshots: async (symbols) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(s, makeSnapshot({ symbol: s, tradeDate: '2026-11-24', timestampMs: nowMs, turnover: 32e9, source: 'hithink' }));
        }
        return m;
      },
    });

    const dbReadSpy = vi.spyOn(db, 'getIntradayBars');
    const scheduler = new PollingScheduler({
      database: db,
      primarySnapshotProvider: tencent,
      secondarySnapshotProvider: sina,
      hithinkProvider: hithink,
      primaryIntradayProvider: tencent,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowMs,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });
    scheduler.updateEnergyConfig({ slopeWindow: 10 });

    const s1 = await scheduler.tickOnce();
    expect(s1.recentAlerts).toHaveLength(1);
    expect(s1.recentAlerts[0].symbol).toBe('000001.SH');
    expect(s1.status.activeSnapshotProvider).toBe('hithink');
    expect(s1.marketTotal.metrics?.slopeWindow).toBe(10);

    // 连续第二次 tick 不再重复同步扫描 SQLite intraday_bars
    const dbReadsAfterFirst = dbReadSpy.mock.calls.length;
    nowMs += 15_000;
    await scheduler.tickOnce();
    expect(dbReadSpy).toHaveBeenCalledTimes(dbReadsAfterFirst);

    // 5 分钟后腾讯仍故障但新浪恢复 → 自动从 hithink 兜底切回 sina
    sinaHealthy = true;
    nowMs += 5 * 60 * 1000 + 1000;
    const sRecovered = await scheduler.tickOnce();
    expect(sina.healthCheck).toHaveBeenCalledTimes(1);
    expect(sRecovered.status.activeSnapshotProvider).toBe('sina');
    db.close();

    // 2. stop() + db.close() 在异步请求未完成时触发：后续 resolve 不抛 database is not open 异常
    const dbRace = new AppDatabase(':memory:');
    dbRace.upsertTradingDays([{ date: '2026-11-24', isOpen: true }]);
    dbRace.setSetting('calendar.lastSyncedDate', '2026-11-24');

    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const slowFetchGate: { resolve: ((v: Map<string, QuoteSnapshot>) => void) | null } = {
      resolve: null,
    };
    const slowPrimary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async () => []),
      fetchBatchSnapshots: vi.fn(
        () =>
          new Promise<Map<string, QuoteSnapshot>>((resolve) => {
            slowFetchGate.resolve = resolve;
            markFetchStarted();
          })
      ),
    });
    const raceScheduler = new PollingScheduler({
      database: dbRace,
      primarySnapshotProvider: slowPrimary,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: slowPrimary,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => shanghaiToTimestampMs('2026-11-24', 10, 0, 15),
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const inFlight = raceScheduler.tickOnce();
    await fetchStarted;
    raceScheduler.stop();
    dbRace.close();

    slowFetchGate.resolve?.(
      new Map([
        [
          '000001.SH',
          makeSnapshot({
            symbol: '000001.SH',
            tradeDate: '2026-11-24',
            timestampMs: shanghaiToTimestampMs('2026-11-24', 10, 0, 15),
            turnover: 50e9,
          }),
        ],
      ])
    );
    await expect(inFlight).resolves.toBeDefined();
  });

  it('reloads authoritative calendar on refreshCalendarNow after API key save and queues follow-up tick when refreshNow overlaps pollInFlight', async () => {
    // 1. 无 Key 启动进入 CALENDAR_INFERRED_DEGRADED，随后配置 Key 并调用 refreshCalendarNow 立即解除降级
    const dbCal = new AppDatabase(':memory:');
    let keyReady = false;
    const hithinkCal = createFakeHithink({ configured: false });
    vi.spyOn(hithinkCal, 'isConfigured').mockImplementation(() => keyReady);
    vi.mocked(hithinkCal.fetchTradingDays).mockResolvedValue([
      { date: '2026-11-24', isOpen: true },
      { date: '2026-11-25', isOpen: true },
    ]);

    const intradayStub = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 1e9 }),
      ]),
    });

    const calScheduler = new PollingScheduler({
      database: dbCal,
      primarySnapshotProvider: intradayStub,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: hithinkCal,
      primaryIntradayProvider: intradayStub,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => shanghaiToTimestampMs('2026-11-25', 16, 0, 0),
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const degradedState = await calScheduler.tickOnce();
    expect(degradedState.status.calendarDegraded).toBe(true);
    expect(degradedState.status.calendarSource).toBe('inferred_degraded');
    expect(hithinkCal.fetchTradingDays).not.toHaveBeenCalled();

    keyReady = true;
    const upgradedState = await calScheduler.refreshCalendarNow();
    expect(hithinkCal.fetchTradingDays).toHaveBeenCalledTimes(1);
    expect(upgradedState.status.calendarDegraded).toBe(false);
    expect(upgradedState.status.calendarSource).toBe('hithink');
    dbCal.close();

    // 2. 在途轮询期间新增自选股并多次调用 refreshNow：合并排队补跑 1 次新鲜 tick，绝不吞掉更新
    const dbQueue = new AppDatabase(':memory:');
    dbQueue.upsertTradingDays([
      { date: '2026-11-24', isOpen: true },
      { date: '2026-11-25', isOpen: true },
    ]);
    dbQueue.setSetting('calendar.lastSyncedDate', '2026-11-25');

    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let snapCallCount = 0;
    const nowLive = shanghaiToTimestampMs('2026-11-25', 10, 5, 30);

    const queuePrimary = createFakeProvider('tencent', {
      fetchIntradayMinutes: vi.fn(async (symbol) => [
        makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 1e9 }),
        makeIntradayDay({ symbol, tradeDate: '2026-11-25', barCount: 35, baseTurnoverPerMin: 1.1e9 }),
      ]),
      fetchBatchSnapshots: vi.fn(async (symbols) => {
        snapCallCount += 1;
        if (snapCallCount === 1) {
          signalFirstStarted();
          await firstGate;
        }
        const map = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          map.set(
            s,
            makeSnapshot({
              symbol: s,
              tradeDate: '2026-11-25',
              timestampMs: nowLive,
              turnover: 40e9,
            })
          );
        }
        return map;
      }),
    });

    const queueScheduler = new PollingScheduler({
      database: dbQueue,
      primarySnapshotProvider: queuePrimary,
      secondarySnapshotProvider: createFakeProvider('sina'),
      hithinkProvider: createFakeHithink({ configured: false }),
      primaryIntradayProvider: queuePrimary,
      secondaryIntradayProvider: createFakeProvider('eastmoney'),
      nowFn: () => nowLive,
      sleepFn: async () => {},
      backfillDelayMs: 0,
    });

    const inFlightTick = queueScheduler.tickOnce();
    await firstStarted;

    // 在途期间写入新自选股 + 调整斜率窗口，并发调用两次 refreshNow 应合并为单次补跑
    dbQueue.upsertWatchlistItem({
      symbol: '600519.SH',
      name: '贵州茅台',
      sortOrder: 0,
      alertEnabled: true,
      customThresholdsJson: null,
    });
    queueScheduler.updateEnergyConfig({ slopeWindow: 3 });

    const r1 = queueScheduler.refreshNow();
    const r2 = queueScheduler.refreshNow();

    releaseFirst();
    const [sFirst, sR1, sR2] = await Promise.all([inFlightTick, r1, r2]);

    expect(sFirst.watchlist).toHaveLength(0);
    expect(sR1.watchlist.map((w) => w.symbol)).toEqual(['600519.SH']);
    expect(sR2.watchlist.map((w) => w.symbol)).toEqual(['600519.SH']);
    expect(sR1.marketTotal.metrics?.slopeWindow).toBe(3);
    expect(snapCallCount).toBe(2);
    dbQueue.close();
  });

  it('defaults to SH/SZ/CYB/STAR-Composite indices and dynamically enables/disables optional indices', async () => {
    const db = new AppDatabase(':memory:');
    try {
      db.upsertTradingDays([
        { date: '2026-11-24', isOpen: true },
        { date: '2026-11-25', isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', '2026-11-25');

      const nowMs = shanghaiToTimestampMs('2026-11-25', 10, 0, 15);
      const snapshotBatches: string[][] = [];
      const intradayCalls: string[] = [];

      const primary = createFakeProvider('tencent', {
        fetchIntradayMinutes: vi.fn(async (symbol: string) => {
          intradayCalls.push(symbol);
          return [
            makeIntradayDay({ symbol, tradeDate: '2026-11-25', barCount: 30, baseTurnoverPerMin: 2e9 }),
            makeIntradayDay({ symbol, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 1.8e9 }),
          ];
        }),
        fetchBatchSnapshots: vi.fn(async (symbols: readonly string[]) => {
          snapshotBatches.push([...symbols]);
          const map = new Map<string, QuoteSnapshot>();
          for (const s of symbols) {
            map.set(
              s,
              makeSnapshot({
                symbol: s,
                tradeDate: '2026-11-25',
                timestampMs: nowMs,
                turnover: 65e9,
              })
            );
          }
          return map;
        }),
      });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        fusionStrategy: { enabled: false },
      });

      // 1. 默认状态仅展示上、深、双创，且不采集未开启的可选扩展指数
      const sDefault = await scheduler.tickOnce();
      expect(sDefault.indices.map((i) => i.symbol)).toEqual([
        '000001.SH',
        '399001.SZ',
        '399006.SZ',
        '000680.SH',
      ]);
      expect(snapshotBatches[0]).toEqual([
        '000001.SH',
        '399106.SZ',
        '399001.SZ',
        '399006.SZ',
        '000680.SH',
      ]);
      expect(intradayCalls).not.toContain('000016.SH');
      expect(intradayCalls).not.toContain('000688.SH');

      // 2. 开启沪深300与科创50后，自动补齐分时基线、纳入快照批次并按标准顺序展示
      scheduler.updateEnabledOptionalIndices(['000688.SH', '000300.SH']);
      const sEnabled = await scheduler.refreshNow();
      expect(sEnabled.indices.map((i) => i.symbol)).toEqual([
        '000001.SH',
        '399001.SZ',
        '399006.SZ',
        '000680.SH',
        '000300.SH',
        '000688.SH',
      ]);
      expect(sEnabled.indices.find((i) => i.symbol === '000300.SH')?.scope).toBe('成分股');
      expect(sEnabled.indices.find((i) => i.symbol === '000688.SH')?.scope).toBe('成分股');
      expect(snapshotBatches[1]).toContain('000300.SH');
      expect(snapshotBatches[1]).toContain('000688.SH');
      expect(intradayCalls).toContain('000300.SH');
      expect(intradayCalls).toContain('000688.SH');

      // 3. 关闭全部可选扩展指数后，立即恢复仅展示与采集默认核心指数
      scheduler.updateEnabledOptionalIndices([]);
      const sDisabled = await scheduler.refreshNow();
      expect(sDisabled.indices.map((i) => i.symbol)).toEqual([
        '000001.SH',
        '399001.SZ',
        '399006.SZ',
        '000680.SH',
      ]);
      expect(snapshotBatches[2]).not.toContain('000300.SH');
      expect(snapshotBatches[2]).not.toContain('000688.SH');

      // 4. 关闭全部 4 个主要指数展示后：indices 为空，但两市总成交额聚合与 shReference 依然完整，且不再采集非底层主要指数
      scheduler.updateEnabledCoreIndices([]);
      const sAllCoreHidden = await scheduler.refreshNow();
      expect(sAllCoreHidden.indices).toEqual([]);
      expect(sAllCoreHidden.marketTotal.cumTurnover).toBe(130e9);
      expect(sAllCoreHidden.marketTotal.shReference?.todaySeries.length).toBeGreaterThan(0);
      expect(snapshotBatches[3]).toEqual(['000001.SH', '399106.SZ']);
    } finally {
      db.close();
    }
  });

  it('reconciles missing closing auction turnover in existing 240-bar post-market cache, persists flag, and supports forced refresh', async () => {
    const db = new AppDatabase(':memory:');
    try {
      db.upsertTradingDays([
        { date: '2026-11-24', isOpen: true },
        { date: '2026-11-25', isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', '2026-11-25');

      // 模拟盘中已写入 240 根 bar，但 minuteIndex=239 停留在 14:59 竞价前（barTurnover=0，缺失尾盘竞价）
      for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH']) {
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 2e9 }).bars
        );
        const staleToday = makeIntradayDay({
          symbol: sym,
          tradeDate: '2026-11-25',
          barCount: 240,
          baseTurnoverPerMin: 2e9,
        }).bars;
        const prev238 = staleToday[238];
        staleToday[239] = {
          ...staleToday[239],
          cumTurnover: prev238.cumTurnover,
          barTurnover: 0,
        };
        db.upsertIntradayBars(staleToday);
      }

      const nowMs = shanghaiToTimestampMs('2026-11-25', 17, 4, 0);
      let authoritativeClosingExtra = 9e9; // 模拟尾盘集合竞价 +90 亿/侧
      const intradayFetchSpy = vi.fn(async (symbol: string) => {
        const dayToday = makeIntradayDay({
          symbol,
          tradeDate: '2026-11-25',
          barCount: 240,
          baseTurnoverPerMin: 2e9,
        });
        const prev238 = dayToday.bars[238];
        dayToday.bars[239] = {
          ...dayToday.bars[239],
          cumTurnover: prev238.cumTurnover + authoritativeClosingExtra,
          barTurnover: authoritativeClosingExtra,
        };
        return [
          dayToday,
          makeIntradayDay({
            symbol,
            tradeDate: '2026-11-24',
            barCount: 240,
            baseTurnoverPerMin: 2e9,
          }),
        ];
      });

      const primary = createFakeProvider('tencent', {
        fetchIntradayMinutes: intradayFetchSpy,
      });

      const scheduler1 = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        fusionStrategy: { enabled: false },
      });

      // 1. 盘后 17:04 首次启动：虽然库里已有 240 根，但未完成盘后终态校正 → 自动自愈补齐 15:00 尾盘竞价
      const st1 = await scheduler1.tickOnce();
      expect(st1.status.phase).toBe('POST_MARKET');
      expect(intradayFetchSpy).toHaveBeenCalledTimes(5);
      const shBar239 = db.getIntradayBars('000001.SH', '2026-11-25').find((b) => b.minuteIndex === 239);
      expect(shBar239?.barTurnover).toBe(9e9);
      expect(st1.status.lastUpdatedAt).toBe(nowMs);

      // 2. 重启新的调度器实例：已持久化盘后终态校正标记 → 零多余分时请求
      intradayFetchSpy.mockClear();
      const scheduler2 = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        fusionStrategy: { enabled: false },
      });
      await scheduler2.tickOnce();
      expect(intradayFetchSpy).not.toHaveBeenCalled();

      // 3. 用户手动点击「立即刷新」(forceReconcile: true) → 强制重新校对并更新终态
      authoritativeClosingExtra = 9.5e9;
      await scheduler2.refreshNow({ forceReconcile: true });
      expect(intradayFetchSpy).toHaveBeenCalledTimes(5);
      const updatedShBar239 = db
        .getIntradayBars('000001.SH', '2026-11-25')
        .find((b) => b.minuteIndex === 239);
      expect(updatedShBar239?.barTurnover).toBe(9.5e9);
    } finally {
      db.close();
    }
  });

  it('captures delayed closing auction at 15:00:15 settle tick and reconciles authoritative intraday at 15:02:00', async () => {
    vi.useFakeTimers();
    const db = new AppDatabase(':memory:');
    try {
      db.upsertTradingDays([
        { date: '2026-11-24', isOpen: true },
        { date: '2026-11-25', isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', '2026-11-25');

      for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH']) {
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 1e9 }).bars
        );
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-25', barCount: 239, baseTurnoverPerMin: 1e9 }).bars
        );
        db.upsertAuctionSnapshot({
          symbol: sym,
          tradeDate: '2026-11-25',
          openPrice: 3500,
          auctionTurnover: 1e9,
          capturedAt: 1,
        });
      }

      let nowMs = shanghaiToTimestampMs('2026-11-25', 14, 59, 57);
      let snapTs = nowMs;
      let snapTurnover = 240e9; // 14:59 未撮合前

      const snapSpy = vi.fn(async (symbols: readonly string[]) => {
        const m = new Map<string, QuoteSnapshot>();
        for (const s of symbols) {
          m.set(
            s,
            makeSnapshot({
              symbol: s,
              tradeDate: '2026-11-25',
              timestampMs: snapTs,
              turnover: snapTurnover,
            })
          );
        }
        return m;
      });

      const intradaySpy = vi.fn(async (symbol: string) => {
        const dayToday = makeIntradayDay({
          symbol,
          tradeDate: '2026-11-25',
          barCount: 240,
          baseTurnoverPerMin: 1e9,
        });
        const prev238 = dayToday.bars[238];
        dayToday.bars[239] = {
          ...dayToday.bars[239],
          cumTurnover: 258e9,
          barTurnover: 258e9 - prev238.cumTurnover,
        };
        return [
          dayToday,
          makeIntradayDay({
            symbol,
            tradeDate: '2026-11-24',
            barCount: 240,
            baseTurnoverPerMin: 1e9,
          }),
        ];
      });

      const primary = createFakeProvider('tencent', {
        fetchBatchSnapshots: snapSpy,
        fetchIntradayMinutes: intradaySpy,
      });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        fusionStrategy: { enabled: false },
      });

      // 14:59:57 启动
      await scheduler.start();
      expect(snapSpy).toHaveBeenCalledTimes(1);

      // 15:00:01 刚跨收盘：交易所尚未推完尾盘竞价，快照仍停留在 240e9
      nowMs = shanghaiToTimestampMs('2026-11-25', 15, 0, 1);
      snapTs = shanghaiToTimestampMs('2026-11-25', 14, 59, 59);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(
        db.getIntradayBars('000001.SH', '2026-11-25').find((b) => b.minuteIndex === 239)?.cumTurnover
      ).toBe(240e9);
      expect(intradaySpy).not.toHaveBeenCalled();

      // 15:00:15 收盘结算补抓点自动唤醒：拿到延迟推送的 15:00:12 终态快照 255e9
      nowMs = shanghaiToTimestampMs('2026-11-25', 15, 0, 15);
      snapTs = shanghaiToTimestampMs('2026-11-25', 15, 0, 12);
      snapTurnover = 255e9;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(
        db.getIntradayBars('000001.SH', '2026-11-25').find((b) => b.minuteIndex === 239)?.cumTurnover
      ).toBe(255e9);

      // 15:02:00 权威分时终态校正点自动唤醒：拉取权威 240 根分时校准为 258e9 并落盘标记
      const snapCallsAt150015 = snapSpy.mock.calls.length;
      nowMs = shanghaiToTimestampMs('2026-11-25', 15, 2, 0);
      await vi.advanceTimersByTimeAsync(106_000);
      expect(intradaySpy).toHaveBeenCalledTimes(5);
      expect(snapSpy).toHaveBeenCalledTimes(snapCallsAt150015);
      expect(
        db.getIntradayBars('000001.SH', '2026-11-25').find((b) => b.minuteIndex === 239)?.cumTurnover
      ).toBe(258e9);

      // 之后再推进 10 分钟：彻底零网络请求
      nowMs = shanghaiToTimestampMs('2026-11-25', 15, 12, 0);
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(intradaySpy).toHaveBeenCalledTimes(5);
      expect(snapSpy).toHaveBeenCalledTimes(snapCallsAt150015);

      scheduler.stop();
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });

  it('falls back to Eastmoney and Tencent to search exchange ETFs like 588170 when Hithink API key is not configured', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const hithink = createFakeHithink({ configured: false });
      const hithinkSearchSpy = vi.spyOn(hithink, 'searchTickers');
      const etfResult = {
        symbol: '588170.SH',
        ticker: '588170',
        name: '科创半导体ETF华夏',
        exchange: 'SH' as const,
        assetType: 'FUND' as const,
        source: 'eastmoney' as const,
      };
      const tencentEtfResult = {
        ...etfResult,
        source: 'tencent' as const,
      };

      const eastmoneySearchSpy = vi
        .fn()
        .mockResolvedValueOnce([etfResult])
        .mockRejectedValueOnce(new Error('eastmoney unavailable'));
      const tencentSearchSpy = vi.fn().mockResolvedValue([tencentEtfResult]);

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: createFakeProvider('tencent', {
          searchTickers: tencentSearchSpy,
        }),
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: hithink,
        primaryIntradayProvider: createFakeProvider('tencent'),
        secondaryIntradayProvider: createFakeProvider('eastmoney', {
          searchTickers: eastmoneySearchSpy,
        }),
      });

      // 1. 未配置同花顺 API Key 时跳过同花顺，直接走东财公开源返回 588170.SH
      const firstRes = await scheduler.searchTickers('588170', 10);
      expect(hithinkSearchSpy).not.toHaveBeenCalled();
      expect(eastmoneySearchSpy).toHaveBeenCalledWith('588170', 10);
      expect(firstRes).toEqual([etfResult]);

      // 2. 东财失败时继续降级至腾讯公开源并返回 588170.SH
      const secondRes = await scheduler.searchTickers('588170', 10);
      expect(tencentSearchSpy).toHaveBeenCalledWith('588170', 10);
      expect(secondRes).toEqual([tencentEtfResult]);
    } finally {
      db.close();
    }
  });

  it('enforces global alertsEnabled=false master switch on watchlist stocks and sanitizes dirty customThresholdsJson', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const today = '2026-11-25';
      const prev = '2026-11-24';
      const nowMs = shanghaiToTimestampMs(today, 9, 45, 59); // minuteIndex = 15

      db.upsertTradingDays([
        { date: prev, isOpen: true },
        { date: today, isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', today);

      // 自选股 600519.SH 单股提醒开启，且模拟含 null/越界/未开放字段的脏 JSON
      db.upsertWatchlistItem({
        symbol: '600519.SH',
        name: '贵州茅台',
        sortOrder: 0,
        alertEnabled: true,
        customThresholdsJson: JSON.stringify({
          surgeSlopeThreshold: null,
          coldStartMinutes: 0,
          slopeWindow: 7,
        }),
      });

      // 构造 600519.SH 明显加速放量序列（minuteIndex 10..15 逐步加速放量）
      const seedSymbol = (sym: string, surge: boolean) => {
        const prevBars = makeIntradayDay({
          symbol: sym,
          tradeDate: prev,
          barCount: 240,
          baseTurnoverPerMin: 1e8,
        });
        db.upsertIntradayBars(prevBars.bars);
        db.upsertAuctionSnapshot({
          symbol: sym,
          tradeDate: prev,
          openPrice: 100,
          auctionTurnover: 1e8,
          capturedAt: nowMs - 86_400_000,
        });

        let cum = 1e8;
        const todayBars = [];
        for (let m = 0; m < 15; m++) {
          const mult = surge && m >= 10 ? 1 + (m - 9) * 0.45 : 1.0;
          const barTurn = 1e8 * mult;
          cum += barTurn;
          todayBars.push({
            symbol: sym,
            tradeDate: today,
            minuteIndex: m,
            minuteStr: minuteIndexToLabel(m),
            price: 100,
            cumVolume: (m + 1) * 1000,
            cumTurnover: cum,
            barTurnover: barTurn,
            source: 'tencent',
          });
        }
        db.upsertIntradayBars(todayBars);
        db.upsertAuctionSnapshot({
          symbol: sym,
          tradeDate: today,
          openPrice: 100,
          auctionTurnover: 1e8,
          capturedAt: nowMs - 600_000,
        });
        return cum;
      };

      for (const idx of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH']) {
        seedSymbol(idx, false);
      }
      const stockCumBefore15 = seedSymbol('600519.SH', true);

      const triggered: string[] = [];
      const primary = createFakeProvider('tencent', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          const map = new Map<string, QuoteSnapshot>();
          for (const sym of symbols) {
            const turn = sym === '600519.SH' ? stockCumBefore15 + 4.5e8 : 17e8;
            map.set(
              sym,
              makeSnapshot({ symbol: sym, tradeDate: today, timestampMs: nowMs, turnover: turn, source: 'tencent' })
            );
          }
          return map;
        }),
      });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        alertConfig: { enabled: false },
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        onAlertTriggered: (ev) => triggered.push(ev.symbol),
      });

      // 1. 全局告警关闭时，单股 alertEnabled=true 的 600519.SH 绝不触发
      await scheduler.tickOnce();
      expect(triggered).toEqual([]);

      // 2. 开启全局告警后，脏 JSON 中的 null/非法 slopeWindow 被清洗忽略，600519.SH 按合法默认阈值正常触发
      scheduler.updateAlertConfig({ enabled: true });
      await scheduler.tickOnce();
      expect(triggered).toContain('600519.SH');
    } finally {
      db.close();
    }
  });

  it('recovers immediately from terminal snapshot provider failures (sina / hithink) and runtime Hithink key clear without 5-minute deadlock', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const today = '2026-11-25';
      const prev = '2026-11-24';
      let nowMs = shanghaiToTimestampMs(today, 10, 15, 30);
      db.upsertTradingDays([
        { date: prev, isOpen: true },
        { date: today, isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', today);

      for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH']) {
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: prev, barCount: 240, baseTurnoverPerMin: 1e9 }).bars
        );
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: today, barCount: 45, baseTurnoverPerMin: 1e9 }).bars
        );
        db.upsertAuctionSnapshot({
          symbol: sym,
          tradeDate: today,
          openPrice: 3000,
          auctionTurnover: 1e9,
          capturedAt: nowMs - 3600_000,
        });
      }

      const makeSnaps = (symbols: readonly string[], source: QuoteSnapshot['source']) => {
        const map = new Map<string, QuoteSnapshot>();
        for (const sym of symbols) {
          map.set(sym, makeSnapshot({ symbol: sym, tradeDate: today, timestampMs: nowMs, turnover: 46e9, source }));
        }
        return map;
      };

      // A) 未配置同花顺 Key 时：腾讯失败切入末端新浪，随后腾讯恢复、新浪连续失败 3 次 → 立刻回切腾讯（无需等 5 分钟）
      let txFail = true;
      let sinaFail = false;
      const primaryA = createFakeProvider('tencent', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          if (txFail) throw new ProviderRequestError({ provider: 'tencent', message: 'tx down', retryable: true });
          return makeSnaps(symbols, 'tencent');
        }),
      });
      const secondaryA = createFakeProvider('sina', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          if (sinaFail) throw new ProviderRequestError({ provider: 'sina', message: 'sina down', retryable: true });
          return makeSnaps(symbols, 'sina');
        }),
      });

      const schedA = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primaryA,
        secondarySnapshotProvider: secondaryA,
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primaryA,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });

      // 腾讯连续失败 3 次切入新浪
      await schedA.tickOnce();
      await schedA.tickOnce();
      const switchedToSina = await schedA.tickOnce();
      expect(switchedToSina.status.activeSnapshotProvider).toBe('sina');

      // 仅过 10 秒（远小于 5 分钟），腾讯已恢复但新浪连续失败 3 次 → 第 3 次立即回切腾讯并拉取成功
      txFail = false;
      sinaFail = true;
      nowMs += 10_000;
      await schedA.tickOnce();
      await schedA.tickOnce();
      const recoveredTx = await schedA.tickOnce();
      expect(recoveredTx.status.activeSnapshotProvider).toBe('tencent');
      expect(recoveredTx.status.consecutiveFailures).toBe(0);

      // B) 配置同花顺 Key 切入同花顺后：1) 遇 4001 限流立即回切腾讯；2) 运行时清除 Key 调用 handleHithinkKeyCleared 立即切回腾讯
      let hasKey = true;
      let hithinkRateLimited = false;
      let txFailB = true;
      let sinaFailB = true;
      const primaryB = createFakeProvider('tencent', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          if (txFailB) throw new ProviderRequestError({ provider: 'tencent', message: 'tx down', rateLimited: true });
          return makeSnaps(symbols, 'tencent');
        }),
      });
      const secondaryB = createFakeProvider('sina', {
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          if (sinaFailB) throw new ProviderRequestError({ provider: 'sina', message: 'sina down', rateLimited: true });
          return makeSnaps(symbols, 'sina');
        }),
      });
      const hithinkB = new HithinkProvider({
        secretStore: { getApiKey: () => (hasKey ? 'live-key' : null) },
        sleepImpl: async () => {},
      });
      vi.spyOn(hithinkB, 'fetchBatchSnapshots').mockImplementation(async (symbols) => {
        if (!hasKey) {
          throw new ProviderRequestError({ provider: 'hithink', message: 'no key', retryable: false });
        }
        if (hithinkRateLimited) {
          throw new ProviderRequestError({
            provider: 'hithink',
            message: '4001',
            apiCode: 4001,
            rateLimited: true,
          });
        }
        return makeSnaps(symbols, 'hithink');
      });

      const schedB = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primaryB,
        secondarySnapshotProvider: secondaryB,
        hithinkProvider: hithinkB,
        primaryIntradayProvider: primaryB,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });

      // 腾讯 429 → 切新浪（当次补拉也 429）→ 切同花顺，下一轮同花顺拉取成功
      await schedB.tickOnce();
      const onHithink = await schedB.tickOnce();
      expect(onHithink.status.activeSnapshotProvider).toBe('hithink');
      expect(onHithink.status.pollingIntervalSec).toBe(15);

      // 场景 B1：运行时清除同花顺 Key → 立即切回腾讯并恢复 3s 间隔
      txFailB = false;
      hasKey = false;
      const afterClear = await schedB.handleHithinkKeyCleared();
      expect(afterClear?.status.activeSnapshotProvider).toBe('tencent');
      expect(afterClear?.status.pollingIntervalSec).toBe(3);

      // 场景 B2：再次切入同花顺后遇 code=4001 限流 → 立即回切腾讯并恢复
      hasKey = true;
      txFailB = true;
      await schedB.tickOnce();
      const onHithinkAgain = await schedB.tickOnce();
      expect(onHithinkAgain.status.activeSnapshotProvider).toBe('hithink');

      txFailB = false;
      hithinkRateLimited = true;
      const after4001 = await schedB.tickOnce();
      expect(after4001.status.activeSnapshotProvider).toBe('tencent');
      expect(after4001.status.consecutiveFailures).toBe(0);
    } finally {
      db.close();
    }
  });

  it('persists null barTurnover on mid-day startup without previous minute instead of writing half-day cumulative turnover', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const today = '2026-11-25';
      const prev = '2026-11-24';
      let nowMs = shanghaiToTimestampMs(today, 10, 35, 30); // minuteIndex = 65
      let currentTurnover = 500e9;

      db.upsertTradingDays([
        { date: prev, isOpen: true },
        { date: today, isOpen: true },
      ]);
      db.setSetting('calendar.lastSyncedDate', today);
      // 仅预置昨日完整基线，今日完全空白且分时补齐失败（模拟 10:35 中途启动且补齐暂未成功）
      for (const sym of ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH']) {
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: prev, barCount: 240, baseTurnoverPerMin: 2e9 }).bars
        );
      }

      const primary = createFakeProvider('tencent', {
        fetchIntradayMinutes: vi.fn(async () => {
          throw new Error('intraday backfill temporarily unavailable');
        }),
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          const map = new Map<string, QuoteSnapshot>();
          for (const sym of symbols) {
            map.set(
              sym,
              makeSnapshot({ symbol: sym, tradeDate: today, timestampMs: nowMs, turnover: currentTurnover, source: 'tencent' })
            );
          }
          return map;
        }),
      });
      const eastmoney = createFakeProvider('eastmoney', {
        fetchIntradayMinutes: vi.fn(async () => {
          throw new Error('eastmoney intraday unavailable');
        }),
      });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: eastmoney,
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });

      // 10:35:30 (minuteIndex=65) 收到首条快照 5000 亿
      await scheduler.tickOnce();
      // 10:36:30 (minuteIndex=66) 推进使 minuteIndex=65 闭合落盘
      nowMs = shanghaiToTimestampMs(today, 10, 36, 30);
      currentTurnover = 504e9;
      await scheduler.tickOnce();
      // 10:37:30 (minuteIndex=67) 推进使 minuteIndex=66 闭合落盘
      nowMs = shanghaiToTimestampMs(today, 10, 37, 30);
      currentTurnover = 509e9;
      await scheduler.tickOnce();

      const shBars = db.getIntradayBars('000001.SH', today);
      const bar65 = shBars.find((b) => b.minuteIndex === 65);
      const bar66 = shBars.find((b) => b.minuteIndex === 66);
      // 缺前序分钟 64：minuteIndex=65 绝不得将 5000 亿累计额写入 barTurnover，必须为 null
      expect(bar65?.cumTurnover).toBe(500e9);
      expect(bar65?.barTurnover).toBeNull();
      // 65 -> 66 紧邻连续：准确落盘 40 亿单分钟增量
      expect(bar66?.cumTurnover).toBe(504e9);
      expect(bar66?.barTurnover).toBe(4e9);
    } finally {
      db.close();
    }
  });

  it('switches baselineMode to avg_5d in live/replay without extra network calls, avoids false degradation on missing yesterday, and filters 399006.SZ by source group', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const dates = ['2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25'];
      db.upsertTradingDays(dates.map((date) => ({ date, isOpen: true })));
      db.setSetting('calendar.lastSyncedDate', '2026-11-25');

      const allSymbols = ['000001.SH', '399106.SZ', '399001.SZ', '399006.SZ', '000680.SH'];
      for (const sym of allSymbols) {
        // 2 个更早的完整 tencent 历史日
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-20', barCount: 240, baseTurnoverPerMin: 1e9, source: 'tencent' }).bars
        );
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-23', barCount: 240, baseTurnoverPerMin: 1e9, source: 'tencent' }).bars
        );
        // 昨日 2026-11-24：
        // - 000001.SH / 399106.SZ 残缺仅 100 分钟（验证 avg_5d 不误降级）
        // - 399006.SZ 为 eastmoney 异源完整日（验证 avg_5d 按 tx_sina 同源过滤且不误报 CROSS_SOURCE_SCOPE_MISMATCH）
        if (sym === '399006.SZ') {
          db.upsertIntradayBars(
            makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 2e9, source: 'eastmoney' }).bars
          );
        } else if (sym === '000001.SH' || sym === '399106.SZ') {
          db.upsertIntradayBars(
            makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 100, baseTurnoverPerMin: 2e9, source: 'tencent' }).bars
          );
        } else {
          db.upsertIntradayBars(
            makeIntradayDay({ symbol: sym, tradeDate: '2026-11-24', barCount: 240, baseTurnoverPerMin: 2e9, source: 'tencent' }).bars
          );
        }
        // 今日 2026-11-25 完整 240 分钟（每分钟 1.3e9 → 相对近 2 日均值 1.0e9 为 +30% 放量；相对昨日 2.0e9 为 -35% 缩量）
        db.upsertIntradayBars(
          makeIntradayDay({ symbol: sym, tradeDate: '2026-11-25', barCount: 240, baseTurnoverPerMin: 1.3e9, source: 'tencent' }).bars
        );
      }
      db.setSetting('post_close.reconciled', { tradeDate: '2026-11-25', symbols: allSymbols });

      const nowMs = shanghaiToTimestampMs('2026-11-25', 16, 30, 0);
      const intradaySpy = vi.fn(async () => []);
      const primary = createFakeProvider('tencent', { fetchIntradayMinutes: intradaySpy });
      const eastmoney = createFakeProvider('eastmoney', { fetchIntradayMinutes: intradaySpy });

      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: eastmoney,
        baselineMode: 'prev_day',
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });

      const prevState = await scheduler.tickOnce();
      expect(prevState.status.baselineMode).toBe('prev_day');
      expect(prevState.marketTotal.degraded).toBe(true);
      expect(prevState.marketTotal.degradedReason).toBe('PREV_SERIES_INCOMPLETE');
      const cybPrev = prevState.indices.find((i) => i.symbol === '399006.SZ');
      expect(cybPrev?.degradedReason).toBe('CROSS_SOURCE_SCOPE_MISMATCH');

      // 切换为 avg_5d 并立即刷新（无需新增分时请求）
      intradaySpy.mockClear();
      scheduler.updateBaselineMode('avg_5d');
      const avgState = await scheduler.refreshNow();

      expect(intradaySpy).not.toHaveBeenCalled();
      expect(avgState.status.baselineMode).toBe('avg_5d');
      expect(avgState.marketTotal.degraded).toBe(false);
      expect(avgState.marketTotal.baselineMeta?.effectiveMode).toBe('avg_5d');
      expect(avgState.marketTotal.baselineMeta?.sampleDays).toBe(2);
      expect(avgState.marketTotal.metrics?.volumeState).toBe('EXPANDING');
      expect(avgState.marketTotal.metrics?.cumRatioPct).toBeCloseTo(30, 4);
      // prevSeries 仍保留昨日 100 根真实序列
      expect(avgState.marketTotal.prevSeries).toHaveLength(100);

      // 399006.SZ 仅使用 2 个 tx_sina 历史日均值，不误报 CROSS_SOURCE_SCOPE_MISMATCH，且 prevSeries 不被覆写
      const cybAvg = avgState.indices.find((i) => i.symbol === '399006.SZ');
      expect(cybAvg?.degraded).toBe(false);
      expect(cybAvg?.baselineMeta?.effectiveMode).toBe('avg_5d');
      expect(cybAvg?.baselineMeta?.sampleDays).toBe(2);
      expect(cybAvg?.metrics?.cumRatioPct).toBeCloseTo(30, 4);
      expect(cybAvg?.prevSeries[0]?.source).toBe('eastmoney');
    } finally {
      db.close();
    }
  });

  it('triggers threshold alerts even under calendarDegraded/missing prev baseline, skips disabled optional indices, and hydrates across restart', async () => {
    const db = new AppDatabase(':memory:');
    try {
      // 无同花顺 API Key 且无昨日分时基线：calendarDegraded=true 且 status.degraded=true
      db.upsertWatchlistItem({
        symbol: '588170.SH',
        name: '科创半导体ETF',
        sortOrder: 0,
        alertEnabled: true,
        customThresholdsJson: JSON.stringify({
          priceAbove: 3.856,
          changePctAbove: 3.0,
        }),
      });

      let nowMs = shanghaiToTimestampMs('2026-11-25', 10, 15, 0);
      let shTurnover = 4800e8;
      let szTurnover = 5000e8; // 合计 9800 亿
      let shPrice = 3350;
      let etfPrice = 3.82;
      let etfChangePct = 1.5;

      const primary = createFakeProvider('tencent', {
        fetchIntradayMinutes: vi.fn(async (symbol) => [
          makeIntradayDay({ symbol, tradeDate: '2026-11-25', barCount: 45, baseTurnoverPerMin: 2e9 }),
        ]),
        fetchBatchSnapshots: vi.fn(async (symbols) => {
          const m = new Map<string, QuoteSnapshot>();
          for (const s of symbols) {
            if (s === '000001.SH') {
              m.set(
                s,
                makeSnapshot({
                  symbol: s,
                  tradeDate: '2026-11-25',
                  timestampMs: nowMs,
                  price: shPrice,
                  prevClose: 3340,
                  changePct: ((shPrice - 3340) / 3340) * 100,
                  turnover: shTurnover,
                })
              );
            } else if (s === '399106.SZ') {
              m.set(
                s,
                makeSnapshot({
                  symbol: s,
                  tradeDate: '2026-11-25',
                  timestampMs: nowMs,
                  turnover: szTurnover,
                })
              );
            } else if (s === '588170.SH') {
              m.set(
                s,
                makeSnapshot({
                  symbol: s,
                  name: '科创半导体ETF',
                  tradeDate: '2026-11-25',
                  timestampMs: nowMs,
                  price: etfPrice,
                  prevClose: 3.7635,
                  changePct: etfChangePct,
                  turnover: 12e8,
                })
              );
            } else {
              m.set(
                s,
                makeSnapshot({
                  symbol: s,
                  tradeDate: '2026-11-25',
                  timestampMs: nowMs,
                  price: 4100,
                  prevClose: 4000,
                  changePct: 2.5,
                  turnover: 100e8,
                })
              );
            }
          }
          return m;
        }),
      });

      const triggered: AlertEventInput[] = [];
      const scheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        enabledOptionalIndices: [], // 000300.SH 未开启展示，不应参与判定
        marketThresholds: {
          turnoverMilestonesYi: [10000],
          predictedAboveYi: null,
          predictedBelowYi: null,
        },
        indexThresholds: {
          '000001.SH': { enabled: true, priceAbove: 3400 },
          '000300.SH': { enabled: true, priceAbove: 4050 }, // 未开启展示且未采集，禁止触发
        },
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        onAlertTriggered: (ev) => {
          triggered.push(ev);
          db.insertAlertEvent(ev);
        },
      });

      // 第 1 帧（ARMED）：calendarDegraded=true 且缺昨日基线
      const st1 = await scheduler.tickOnce();
      expect(st1.status.calendarDegraded).toBe(true);
      expect(st1.status.degraded).toBe(true);
      expect(triggered).toHaveLength(0);

      // 第 2 帧：两市过 10050 亿、上证上破 3405、ETF 上破 3.860 & 涨幅 +3.2%
      nowMs = shanghaiToTimestampMs('2026-11-25', 10, 15, 3);
      shTurnover = 5050e8;
      szTurnover = 5000e8;
      shPrice = 3405;
      etfPrice = 3.86;
      etfChangePct = 3.2;
      await scheduler.tickOnce();

      expect(triggered.map((e) => e.ruleKey)).toEqual([
        'MARKET_TOTAL:MARKET_MILESTONE:10000',
        '000001.SH:PRICE_ABOVE:3400',
        '588170.SH:PRICE_ABOVE:3.856',
        '588170.SH:CHANGE_PCT_ABOVE:3',
      ]);
      // 确认未开启展示的可选指数 000300.SH 未触发
      expect(triggered.some((e) => e.symbol === '000300.SH')).toBe(false);

      // 模拟盘中重启：新建 PollingScheduler 复用同一 DB，先回落再上穿，水合应彻底阻止二次触发
      const triggeredAfterRestart: AlertEventInput[] = [];
      const restarted = new PollingScheduler({
        database: db,
        primarySnapshotProvider: primary,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: primary,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        enabledOptionalIndices: [],
        marketThresholds: {
          turnoverMilestonesYi: [10000],
          predictedAboveYi: null,
          predictedBelowYi: null,
        },
        indexThresholds: {
          '000001.SH': { enabled: true, priceAbove: 3400 },
        },
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
        onAlertTriggered: (ev) => triggeredAfterRestart.push(ev),
      });

      nowMs = shanghaiToTimestampMs('2026-11-25', 10, 16, 0);
      shPrice = 3390;
      etfPrice = 3.83;
      etfChangePct = 2.0;
      await restarted.tickOnce();

      nowMs = shanghaiToTimestampMs('2026-11-25', 10, 16, 3);
      shPrice = 3410;
      etfPrice = 3.87;
      etfChangePct = 3.5;
      await restarted.tickOnce();

      expect(triggeredAfterRestart).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('respects configurable retentionTradingDays during POST_MARKET (skips pruning when null, prunes to custom N days)', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const openDates = [
        '2026-11-16',
        '2026-11-17',
        '2026-11-18',
        '2026-11-19',
        '2026-11-20',
        '2026-11-23',
        '2026-11-24',
        '2026-11-25',
      ];
      db.upsertTradingDays(openDates.map((date) => ({ date, isOpen: true })));
      for (const date of openDates) {
        db.upsertIntradayBars([
          {
            symbol: '000001.SH',
            tradeDate: date,
            minuteIndex: 0,
            minuteStr: '09:30',
            price: 3300,
            cumVolume: 1000,
            cumTurnover: 100e8,
            barTurnover: 100e8,
            source: 'tencent',
          },
        ]);
      }

      const nowMs = shanghaiToTimestampMs('2026-11-25', 15, 10, 0);
      const emptyProvider = createFakeProvider('tencent');

      // 1) retentionTradingDays = null（无限保留）：盘后不删除任何旧交易日
      const unlimitedScheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: emptyProvider,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: emptyProvider,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        retentionTradingDays: null,
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });
      await unlimitedScheduler.tickOnce();
      expect(db.getRetentionStats().distinctBarDatesCount).toBe(8);

      // 1b) 盘后从「无限保留」改短为 5 天并立刻 refreshNow：防误删机制应阻止当日瞬时删库
      unlimitedScheduler.updateRetentionTradingDays(5);
      await unlimitedScheduler.tickOnce();
      expect(db.getRetentionStats().distinctBarDatesCount).toBe(8);

      // 2) 新实例或次日盘后以 retentionTradingDays = 5 触发清理：仅保留最近 5 个开市日（11-19..11-25）
      const customScheduler = new PollingScheduler({
        database: db,
        primarySnapshotProvider: emptyProvider,
        secondarySnapshotProvider: createFakeProvider('sina'),
        hithinkProvider: createFakeHithink({ configured: false }),
        primaryIntradayProvider: emptyProvider,
        secondaryIntradayProvider: createFakeProvider('eastmoney'),
        retentionTradingDays: 5,
        nowFn: () => nowMs,
        sleepFn: async () => {},
        backfillDelayMs: 0,
      });
      await customScheduler.tickOnce();
      expect(db.getRetentionStats().distinctBarDatesCount).toBe(5);
      expect(db.getIntradayBars('000001.SH', '2026-11-18')).toHaveLength(0);
      expect(db.getIntradayBars('000001.SH', '2026-11-19')).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

// 真实调度、回补、分钟聚合、引擎和 SQLite；仅替换外部行情和时钟。
function journalFixture(db: AppDatabase, alerts = false, day = '2026-11-24', parity?: ForwardDParity) {
  let now = shanghaiToTimestampMs(day, 9, 59, 15);
  let price = 1.005;
  let missing = false;
  let quoteLag = 0;
  const symbols = ['588000.SH', '603986.SH'];
  for (const symbol of [...symbols, '600176.SH']) {
    db.upsertWatchlistItem({ symbol, name: symbol, sortOrder: 0, alertEnabled: false,
      customThresholdsJson: symbols.includes(symbol) ? null : '{"fusionEnabled":false}' });
  }
  const primary = createFakeProvider('tencent', {
    fetchIntradayMinutes: async symbol => {
      const today = makeIntradayDay({ symbol, tradeDate: day, barCount: 30, baseTurnoverPerMin: 2e9 });
      if (symbols.includes(symbol)) {
        let amount = 0;
        for (const bar of today.bars) {
          bar.barTurnover = bar.minuteIndex < 20 ? 100 : bar.minuteIndex < 25 ? 50 : 160;
          amount += bar.barTurnover;
          bar.cumVolume = bar.cumTurnover = amount;
          bar.price = bar.minuteIndex < 29 ? 1 : 1.005;
        }
      }
      return [today, makeIntradayDay({ symbol, tradeDate: day === '2026-11-24' ? '2026-11-23' : '2026-11-24',
        barCount: 240, baseTurnoverPerMin: 1e9 })];
    },
    fetchBatchSnapshots: async codes => {
      const map = new Map<string, QuoteSnapshot>();
      for (const symbol of codes) {
        if (missing && symbols.includes(symbol)) continue;
        const turnover = symbols.includes(symbol) ? 3050 : 62e9;
        const snap = makeSnapshot({ symbol, tradeDate: day, timestampMs: now - quoteLag, price, prevClose: 1, turnover });
        if (symbols.includes(symbol)) snap.volumeShares = turnover;
        map.set(symbol, snap);
      }
      return map;
    },
  });
  const dispatch = vi.fn((event: AlertEventInput) => db.insertAlertEvent(event));
  const scheduler = new PollingScheduler({
    database: db, primaryIntradayProvider: primary, primarySnapshotProvider: primary,
    secondaryIntradayProvider: createFakeProvider('eastmoney'), secondarySnapshotProvider: createFakeProvider('sina'),
    hithinkProvider: createFakeHithink({ configured: true,
      tradingDays: ['2026-11-22', '2026-11-23', '2026-11-24', '2026-11-25'] }),
    nowFn: () => now, sleepFn: async () => {}, backfillDelayMs: 0, onAlertTriggered: dispatch,
    parity, fusionStrategy: { enabled: true, maxEntriesPerDay: 2, ...(parity ? { etfStrategy: 'D' } : {}) },
    alertConfig: { enabled: alerts },
  });
  return { scheduler, dispatch, tick: async (offset = 0, nextPrice = 1.005, skip = false, lag = 0) => {
    quoteLag = lag;
    now += offset;
    price = nextPrice;
    missing = skip;
    return scheduler.tickOnce();
  } };
}

describe('前向闭合分钟来源', () => {
  const day = '2026-12-31', symbol = '588000.SH';
  const edge = shanghaiToTimestampMs(day, 10, 16);
  function setup() {
    const db = new AppDatabase(':memory:');
    const audit = new DatabaseSync(':memory:');
    const journal = new LiveJournalStore(audit);
    vi.spyOn(db, 'journal', 'get').mockReturnValue(journal);
    for (const strategyId of ['V3', 'V3-BULL', 'V3-Bear']) {
      expect(journal.setEnabled({ strategyId, version: 'd7508da-1', revision: 0,
        enabled: true, tradeDate: day }, edge - 120000).ok).toBe(true);
    }
    let override: Partial<QuoteSnapshot> = {};
    let now = edge - 55000, stamp = now, market = now, price = 1.292, delay = 0;
    db.upsertWatchlistItem({ symbol, name: symbol, sortOrder: 0, alertEnabled: true, customThresholdsJson: null });
    const provider = createFakeProvider('tencent', {
      fetchIntradayMinutes: async code => {
        // 合成缩放量窗口，仅验证生产接线，不以日终行情重建 12/31 收益。
        const today = makeIntradayDay({ symbol: code, tradeDate: day, barCount: 45, baseTurnoverPerMin: 2e9 });
        if (code === symbol) {
          let amount = 0;
          for (const b of today.bars) {
            b.barTurnover = (b.minuteIndex < 36 ? 100 : b.minuteIndex < 41 ? 50 : 160) * 300000;
            amount += b.barTurnover;
            b.price = 1.287;
            b.cumTurnover = amount;
            b.cumVolume = amount / b.price;
          }
        }
        return [today, makeIntradayDay({ symbol: code, tradeDate: '2026-12-30', barCount: 240, baseTurnoverPerMin: 1e9 })];
      },
      fetchBatchSnapshots: async codes => {
        now += delay;
        return new Map(codes.map(code => {
          const q = makeSnapshot({ symbol: code, tradeDate: day, timestampMs: code === symbol ? stamp : market,
            price, prevClose: 1.29, turnover: code === symbol ? 1582379261 : 94e9 });
          if (code === symbol) Object.assign(q, { open: 1.285, ...(stamp < edge - 2000
            ? { volumeShares: 1184961900, turnover: 1525361522 }
            : stamp < edge ? { volumeShares: 1229056900, turnover: 1582379261 }
            : { volumeShares: 1230237800, turnover: 1583907538 }), ...override });
          return [code, q];
        }));
      },
    });
    const scheduler = new PollingScheduler({ database: db, primarySnapshotProvider: provider,
      primaryIntradayProvider: provider, secondarySnapshotProvider: createFakeProvider('sina'),
      secondaryIntradayProvider: createFakeProvider('eastmoney'), hithinkProvider: createFakeHithink({
        configured: true, tradingDays: ['2026-12-29', '2026-12-30', day] }),
      fusionStrategy: { enabled: true, etfStrategy: 'D' }, alertConfig: { enabled: true },
      nowFn: () => now, sleepFn: async () => {}, backfillDelayMs: 0, onAlertTriggered: vi.fn() });
    const tick = (ms: number, q = ms, m = ms, p = 1.294, lag = 0, change: Partial<QuoteSnapshot> = {}) => {
      override = change;
      now = edge + ms; stamp = edge + q; market = edge + m; price = p; delay = lag;
      return scheduler.tickOnce();
    };
    const decisions = () => audit.prepare(`SELECT r.strategy, i.input, i.observed_at FROM journal_events e
      JOIN journal_runs r ON r.id=e.run JOIN journal_inputs i ON i.id=e.input_id
      WHERE e.kind='DECISION' AND r.strategy!='A' ORDER BY r.strategy`).all();
    return { tick, decisions, db, close() { db.close(); audit.close(); } };
  }
  it.each(['及时', '迟到', '超时'])('10:16:07 消费 t45，尾部更新%s', async mode => {
    const f = setup();
    try {
      // 输入 567 / 574 / 578 的观察顺序与时间。测试将观察时间作为最迟接收时间。
      await f.tick(-55000, -59000, -55000, 1.292, 768);
      if (mode === '及时') await f.tick(-1000, -2000, -2000);
      await f.tick(986, -2000, -3000, 1.294, mode === '超时' ? 3014 : 1338);
      expect(f.decisions()).toHaveLength(0);
      const state = await f.tick(5704, 1000, 3000, 1.294, 1303);
      const rows = f.decisions();
      expect(rows.map(r => r.strategy)).toEqual(['D', 'V3', 'V3-BULL', 'V3-Bear']);
      expect(JSON.parse(String(rows[0].input))).toMatchObject({ liveBar: true, ready: true,
        closed: { minuteIndex: 45, price: mode === '超时' ? 1.292 : 1.294 }, quote: { price: 1.294 } });
      expect(rows[0].observed_at).toBe(edge + 7007);
      const evidence = JSON.parse(String(rows[0].input)).evidence;
      if (mode === '迟到') expect(evidence).toMatchObject({
        first: { quoteAt: edge - 59000, receivedAt: edge - 54232, price: 1.292 },
        late: { quoteAt: edge - 2000, receivedAt: edge + 2324, price: 1.294 },
      });
      else expect(evidence.late).toBeUndefined();
      if (mode !== '超时') {
        expect(state.liveStrategyJournal?.signals.find(s => s.strategy === 'D')).toMatchObject({ fusionMeta: { triggerPrice: 1.294 } });
        expect(f.db.getFusionPositions()[0]).toMatchObject({ entryPrice: 1.294 });
      }
    } finally { f.close(); }
  });
  it.each(['无原观察', '换源', '量倒退', '额倒退', '同戳变价', '未来', '跨日', '异步超时'])(
    '%s 不得借用或制造实时闭合凭据', async mode => {
      const f = setup();
      try {
        if (mode !== '无原观察') await f.tick(-55000, -59000, -55000, 1.292);
        const change: Partial<QuoteSnapshot> = {};
        if (mode === '换源') change.source = 'sina';
        if (mode === '量倒退') change.volumeShares = 1;
        if (mode === '额倒退') change.turnover = 1;
        if (mode === '跨日') change.timestampMs = edge - 86402000;
        if (mode === '同戳变价') change.timestampMs = edge - 59000;
        if (mode === '未来') change.timestampMs = edge + 4000;
        if (mode === '异步超时') await f.tick(-1000, -2000, -3000, 1.294, 5000);
        else await f.tick(2000, -2000, -3000, 1.294, 0, change);
        expect(f.decisions()).toHaveLength(0);
        await f.tick(7000, 5000, 6000);
        const rows = f.decisions();
        if (mode === '无原观察') expect(rows).toHaveLength(0);
        else {
          expect(rows).toHaveLength(4);
          const input = JSON.parse(String(rows[0].input));
          expect(input.closed.price).toBe(1.292);
          expect(input.evidence.late).toBeUndefined();
        }
      } finally { f.close(); }
    });

  it.each(['同戳变价', '未来报价', '时间倒退', '跨日'])('主 D 不借缓存处理%s，合法新价仍可开仓及止损', async mode => {
    const f = setup();
    try {
      await f.tick(-55000);
      await f.tick(2000, 1000, -2000);
      const stamp = mode === '同戳变价' ? 1000 : mode === '未来报价' ? 20000 : mode === '跨日' ? -86400000 : 0;
      await f.tick(4000, stamp, 3000, 1.25);
      expect(f.db.getFusionPositions().some(p => p.status === 'OPEN')).toBe(false);
      expect(f.decisions()).toHaveLength(0);
      await f.tick(7000, 1000, 6000);
      expect(f.db.getFusionPositions()[0]).toMatchObject({ status: 'OPEN', entryPrice: 1.294 });
      await f.tick(9000, stamp, 8000, 1.25);
      expect(f.db.getFusionPositions()[0].status).toBe('OPEN');
      const state = await f.tick(11000, 10000, 10000, 1.25);
      expect(f.db.getFusionPositions()[0].status).toBe('CLOSED');
      expect(state.liveStrategyJournal?.signals.filter(s => s.strategy === 'D').map(s => s.createdAt).sort())
        .toEqual([edge + 7000, edge + 11000]);
    } finally { f.close(); }
  });

  it('大盘迟到，同一标的报价仅重试未消费分钟，新报价仍可止损', async () => {
    const f = setup();
    try {
      await f.tick(-55000);
      await f.tick(2000, 1000, -2000);
      expect(f.decisions()).toHaveLength(0);
      await f.tick(4000, 1000, 3000, 1.28);
      expect(f.decisions()).toHaveLength(0);
      await f.tick(7000, 1000, 6000);
      expect(f.decisions()).toHaveLength(4);
      await f.tick(8000, 1000);
      await f.tick(9000, 0, 9000, 1.25);
      const state = await f.tick(11000, 10000, 10000, 1.25);
      expect(f.decisions()).toHaveLength(4);
      expect(state.liveStrategyJournal?.signals.filter(s => s.strategy === 'D').map(s => s.createdAt).sort())
        .toEqual([edge + 7000, edge + 11000]);
    } finally { f.close(); }
  });
});

describe('前向静默账本', () => {
  it('无面板、普通告警关闭仍按真实聚合闭合分钟双跑，回补和缺报不能产生买卖点', async () => {
    const db = new AppDatabase(':memory:');
    const { scheduler, tick, dispatch } = journalFixture(db);
    const first = (await tick()).liveStrategyJournal!;
    expect(first.signals).toHaveLength(0);
    expect(first.summaries).toHaveLength(4);
    expect(first.summaries.every(s => s.status === 'SKIPPED')).toBe(true);
    const next = (await tick(60_000)).liveStrategyJournal!;
    expect(next.signals.map(s => s.strategy).sort()).toEqual(['A', 'D', 'stock', 'stock-trail']);
    expect(next.positions).toHaveLength(4);
    expect(new Set(next.positions.map(p => p.runId)).size).toBe(4);
    expect(db.getFusionPositions()).toEqual([]);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await tick()).liveStrategyJournal?.signals).toHaveLength(4);
    const absent = (await tick(3000, .97, true)).liveStrategyJournal!;
    expect(absent.signals).toHaveLength(4);
    expect(absent.summaries.every(s => s.status === 'SKIPPED')).toBe(true);
    scheduler.updateFusionStrategy({ enabled: false });
    expect((await tick(3000, .97)).liveStrategyJournal?.summaries.every(s => s.status === 'PAUSED')).toBe(true);
    expect(db.journal.snapshot(first.tradeDate).signals).toHaveLength(4);
    db.close();
  });

  it('盘中启动仅收到回补形态不追报，历史回放与昨日快照不能转成实录', async () => {
    const db = new AppDatabase(':memory:');
    const { tick } = journalFixture(db);
    const record = vi.spyOn(db.journal, 'record');
    const first = (await tick(60_000)).liveStrategyJournal!;
    expect(first.signals).toHaveLength(0);
    const [batch, cfg, frame] = record.mock.calls[0];
    const closed = new WeakSet(batch.symbols.flatMap(s => s.todayBars));
    const received = { ...frame, closed };
    const ready = { ...batch, entryDataReady: true };
    db.journal.record({ ...ready, mode: 'REPLAY' }, cfg, received);
    db.journal.record({ ...ready, tradeDate: '2026-11-23' }, cfg, received);
    db.journal.record({ ...ready, globalStale: true }, cfg, received);
    db.journal.record(ready, cfg, { ...received, quotes: new Map([...frame.quotes].map(
      ([sym, q]) => [sym, { ...q, tradeDate: '2026-11-23' }])) });
    expect(db.journal.snapshot(first.tradeDate).signals).toHaveLength(0);
    expect(db.journal.snapshot('2026-11-23').summaries).toHaveLength(0);
    db.close();
  });

  it.each(['588000.SH', '603986.SH'])('%s 主笔和静默笔按独立身份中止，重复操作、旧请求、同根重开均无效', async symbol => {
    const db = new AppDatabase(':memory:');
    const { tick, scheduler } = journalFixture(db, true);
    await tick();
    const state = await tick(60_000);
    const entry = state.intradayBook!.trades.find(t => t.entry.symbol === symbol)!.entry;
    const req = { entryId: entry.id, entryAt: entry.createdAt, symbol, reason: '测试中止' };
    const before = db.getFusionPositions().find(p => p.symbol === symbol)!;
    const [a, b] = state.liveStrategyJournal!.positions.filter(p => p.symbol === symbol);
    const reset = { runId: a.runId, positionId: a.positionId, reason: req.reason };
    expect(scheduler.resetStrategyPosition({ ...reset, runId: b.runId }, false).ok).toBe(false);
    expect(scheduler.resetStrategyPosition({ ...req, entryId: -1 }, true).ok).toBe(false);
    expect(scheduler.resetStrategyPosition({ ...req, entryAt: req.entryAt - 1 }, true).ok).toBe(false);
    expect(scheduler.resetStrategyPosition(reset, false).ok).toBe(true);
    expect(scheduler.resetStrategyPosition(reset, false).ok).toBe(false);
    expect(db.getFusionPositions().find(p => p.symbol === symbol)).toEqual(before);
    expect(scheduler.resetStrategyPosition(req, true).ok).toBe(true);
    expect(scheduler.resetStrategyPosition(req, true).ok).toBe(false);
    expect(scheduler.getLatestState()!.intradayBook!.trades.find(t => t.entry.id === entry.id)?.canceled).toBe(true);
    const next = await tick(3000);
    expect(next.fusion!.symbolStates[symbol].inPosition).toBe(false);
    expect(db.getFusionPositions().find(p => p.symbol === symbol)).toMatchObject({
      status: 'CLOSED', availShares: before.availShares, frozenShares: before.frozenShares,
      entriesTodayCount: before.entriesTodayCount, settlementDate: before.settlementDate,
    });
    expect(next.liveStrategyJournal!.signals).toHaveLength(4);
    expect(next.liveStrategyJournal!.positions.find(p => p.positionId === a.positionId))
      .toMatchObject({ status: 'RESET', reason: req.reason, endPrice: null });
    expect(next.liveStrategyJournal!.positions.find(p => p.positionId === b.positionId)?.status).toBe('OPEN');
    expect(next.intradayBook!.signals).toHaveLength(2);
    const after = await tick(3000, .97);
    expect(after.liveStrategyJournal!.positions.find(p => p.positionId === b.positionId)?.status).toBe('CLOSED');
    expect(scheduler.resetStrategyPosition({ ...reset, runId: b.runId, positionId: b.positionId }, false).ok).toBe(false);
    expect(after.intradayBook!.signals.filter(s => s.symbol === symbol)).toHaveLength(1);
    db.close();
  });

  it('改价、存储与内存不一致、写入异常时主笔不变', async () => {
    const db = new AppDatabase(':memory:');
    const { scheduler, tick } = journalFixture(db, true);
    await tick();
    const state = await tick(60_000);
    const entry = state.intradayBook!.trades[0].entry;
    const symbol = entry.symbol;
    const req = { entryId: entry.id, entryAt: entry.createdAt, symbol, reason: '测试' };
    const before = db.getFusionPositions().find(p => p.symbol === symbol)!;
    db.upsertFusionPosition({ ...before, entryPrice: 42 });
    expect(scheduler.resetStrategyPosition(req, true).ok).toBe(false);
    db.upsertFusionPosition(before);
    vi.spyOn(db, 'recordFusionReview').mockReturnValueOnce(false);
    expect(() => scheduler.resetStrategyPosition(req, true)).toThrow();
    expect(db.getFusionPositions().find(p => p.symbol === symbol)).toEqual(before);
    expect((await tick(3000)).fusion!.symbolStates[symbol].inPosition).toBe(true);
    db.saveManualFusionPosition(symbol, before, entry.createdAt + 1);
    expect(scheduler.resetStrategyPosition(req, true).ok).toBe(false);
    db.close();
  });

  it('跨日主笔在重启后按原始事件中止，保留当天中止信息且不产生卖出', async () => {
    const db = new AppDatabase(':memory:');
    const first = journalFixture(db, true);
    await first.tick();
    const entered = await first.tick(60_000);
    const entry = entered.intradayBook!.trades.find(t => t.entry.symbol === '603986.SH')!.entry;
    const { tick, scheduler } = journalFixture(db, true, '2026-11-25');
    await tick();
    const req = { entryId: entry.id, entryAt: entry.createdAt, symbol: entry.symbol, reason: '跨日中止' };
    expect(scheduler.resetStrategyPosition(req, true).ok).toBe(true);
    const book = scheduler.getLatestState()!.intradayBook!;
    expect(book.signals).toEqual([]);
    expect(book.trades.find(t => t.entry.id === entry.id)).toMatchObject({
      canceled: true, resetReason: req.reason, resetAt: shanghaiToTimestampMs('2026-11-25', 9, 59, 15),
    });
    expect(scheduler.getLatestState()!.liveStrategyJournal!.positions).toHaveLength(4);
    db.close();
  });

  it('单个策略抛错只留自己的跳过记录，不影响同标的另一策略与主提醒', async () => {
    const db = new AppDatabase(':memory:');
    const { tick } = journalFixture(db, true);
    await tick();
    const original = FusionStrategyEngine.prototype.evaluate;
    const spy = vi.spyOn(FusionStrategyEngine.prototype, 'evaluate').mockImplementation(function (
      this: FusionStrategyEngine, batch
    ) {
      if (batch.symbols.length === 1 && this.getConfig().stockStrategy === 'stock-trail')
        throw new Error('private data');
      return original.call(this, batch);
    });
    try {
      const state = await tick(60_000);
      expect(state.intradayBook?.signals).toHaveLength(2);
      expect(state.liveStrategyJournal?.signals.map(s => s.strategy).sort()).toEqual(['A', 'D', 'stock']);
      expect(state.liveStrategyJournal?.summaries.find(s => s.strategy === 'stock-trail')?.reason).toBe('策略计算异常');
      expect(state.liveStrategyJournal?.warnings.join()).toContain('A+#4249');
      expect(state.liveStrategyJournal?.warnings.join()).not.toContain('private data');
      spy.mockRestore();
      expect((await tick()).liveStrategyJournal?.signals).toHaveLength(3);
      expect((await tick(3000)).liveStrategyJournal?.warnings.join()).toContain('跳过 1 帧');
    } finally {
      spy.mockRestore();
      db.close();
    }
  });

  it('次日重置不覆盖昨天仍未平的持仓或向过去透露中止原因', async () => {
    const db = new AppDatabase(':memory:');
    const { tick } = journalFixture(db);
    await tick();
    const before = (await tick(60_000)).liveStrategyJournal!;
    const { runId, positionId } = before.positions[0];
    const at = shanghaiToTimestampMs('2026-11-25', 10, 30);
    expect(db.journal.reset({ runId, positionId, reason: '次日操作' }, at).ok).toBe(true);
    expect(db.journal.snapshot(before.tradeDate).positions).toEqual(before.positions);
    expect(db.journal.snapshot('2026-11-25').positions.find(p => p.positionId === positionId))
      .toMatchObject({ status: 'RESET', reason: '次日操作' });
    db.close();
  });

  it.each([[11, 30, 119], [15, 0, 239], [13, 0, 119]])(
    '%i:%i 按真实闭合分钟校验原始主笔，拒绝相邻分钟', async (h, m, closed) => {
      const db = new AppDatabase(':memory:');
      const { tick } = journalFixture(db, true);
      await tick();
      const { entry } = (await tick(60_000)).intradayBook!.trades[0];
      const row = db.getFusionPositions().find(p => p.symbol === entry.symbol)!;
      const at = shanghaiToTimestampMs(entry.tradeDate, h, m);
      const event = { ...entry, createdAt: at, minuteIndex: h === 13 ? 120 : closed, ruleKey: entry.ruleKey + ':EDGE' };
      const entryId = db.insertAlertEvent(event);
      const req = { entryId, entryAt: at, symbol: row.symbol, reason: '时钟边界' };
      const wrong = { ...row, entryMinuteIndex: closed - 1, updatedAt: at };
      db.upsertFusionPosition(wrong);
      expect(db.resetMainPosition(req, wrong, at).ok).toBe(false);
      const valid = { ...wrong, entryMinuteIndex: closed, lastEvalMinuteIndex: closed };
      db.upsertFusionPosition(valid);
      expect(db.resetMainPosition(req, valid, at).ok).toBe(true);
      db.close();
    });

  it('真实 SQLite 回滚、重启、隔夜续管，旧信号与持仓不随行情清理', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'journal-'));
    const path = join(dir, 'isolated.db');
    let db = new AppDatabase(path);
    const audit = new DatabaseSync(path);
    try {
      const first = journalFixture(db, true);
      await first.tick();
      audit.exec(`CREATE TRIGGER fail_journal BEFORE INSERT ON journal_events WHEN NEW.kind='OPEN'
        BEGIN SELECT RAISE(ABORT,'test'); END`);
      const failed = await first.tick(60_000);
      expect(failed.liveStrategyJournal?.warnings.length).toBeGreaterThan(0);
      expect(failed.liveStrategyJournal?.signals).toHaveLength(0);
      expect(failed.intradayBook?.signals).toHaveLength(2);
      const second = await first.tick(1000);
      expect(second.liveStrategyJournal?.warnings.join()).toContain('2 帧');
      audit.exec('DROP TRIGGER fail_journal');
      // 恢复时同一个报价仍在接口中，不能把已失败的帧再跑一次。
      const retry = (await first.tick()).liveStrategyJournal!;
      expect(retry.signals).toHaveLength(0);
      expect(retry.warnings.join()).toContain('10:00:15–10:00:16，2 帧写入失败');
      expect(audit.prepare("SELECT count(*) AS n FROM journal_events WHERE run='storage' AND kind='SKIP'").get()?.n).toBe(1);
      const saved = (await first.tick(3000)).liveStrategyJournal!;
      expect(saved.positions).toHaveLength(4);
      const a = saved.positions.find(p => p.strategy === 'A')!;
      const req = { runId: a.runId, positionId: a.positionId, reason: '测试' };
      audit.exec(`CREATE TRIGGER fail_reset BEFORE UPDATE ON journal_runs BEGIN SELECT RAISE(ABORT,'test'); END`);
      expect(() => db.journal.reset(req, a.entryAt)).toThrow();
      expect(audit.prepare("SELECT count(*) AS n FROM journal_events WHERE kind='RESET'").get()?.n).toBe(0);
      audit.exec('DROP TRIGGER fail_reset');
      expect(db.journal.reset(req, a.entryAt).ok).toBe(true);
      const readRow = () => JSON.parse(String(audit.prepare('SELECT state FROM journal_runs WHERE id=?').get(a.runId)?.state)).row;
      expect(readRow()).toMatchObject({ frozenShares: 1, availShares: 1, entriesTodayCount: 1 });
      db.close();
      db = new AppDatabase(path);
      expect(db.journal.snapshot(saved.tradeDate).warnings.join()).toContain('2 帧写入失败');
      const restart = journalFixture(db);
      const restored = (await restart.tick(64_000)).liveStrategyJournal!;
      expect(restored.signals).toEqual(saved.signals);
      expect(restored.positions.filter(p => p.status === 'OPEN')).toHaveLength(3);
      db.close();
      db = new AppDatabase(path);
      const next = journalFixture(db, false, '2026-11-25');
      const carried = (await next.tick()).liveStrategyJournal!;
      expect(carried.positions).toHaveLength(3);
      expect(carried.positions.every(p => !!p.stopLossPrice && saved.positions.some(old =>
        old.positionId === p.positionId && old.runId === p.runId))).toBe(true);
      expect(carried.signals).toHaveLength(0);
      expect(readRow().frozenShares).toBe(0);
      const blocked = (await next.tick(3000, .9)).liveStrategyJournal!;
      expect(blocked.positions.some(p => p.blocked)).toBe(true);
      const closed = (await next.tick(3000, .97)).liveStrategyJournal!;
      expect(closed.positions.every(p => p.status === 'CLOSED')).toBe(true);
      const past = db.journal.snapshot(saved.tradeDate);
      expect(past.positions.filter(p => p.status === 'OPEN')).toHaveLength(3);
      expect(past.positions.every(p => !p.blocked && p.endPrice === null)).toBe(true);
      expect(past.summaries).toEqual([]);
      expect(db.journal.snapshot('2026-11-23')).toMatchObject({ signals: [], positions: [], summaries: [] });
      expect(closed.signals.filter(s => !s.fusionMeta.limitBlocked)).toHaveLength(3);
      db.pruneOlderThanTradingDays(1, '2026-11-25');
      expect(db.journal.snapshot(saved.tradeDate).signals).toEqual(saved.signals);
    } finally {
      audit.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('仅测试登记第 5 个实验，复用个股 A，改参数、重载、同名换版不接管任何原笔', async () => {
    const db = new AppDatabase(':memory:');
    const storage = new DatabaseSync(':memory:');
    const extra: JournalExperiment = {
      id: 'test-stock', defaultEnabled: true, version: '1', displayName: '测试观察', scope: 'fusion_high_avg_ref',
      native: 'stock', parameters: { stopLoss: -.01 },
    };
    const injected = [...journalExperiments, extra];
    const store = vi.spyOn(db, 'journal', 'get');
    try {
      expect(journalExperiments).toHaveLength(4);
      expect(() => new LiveJournalStore(storage, [...injected, extra])).toThrow(/唯一/);
      store.mockReturnValue(new LiveJournalStore(storage, injected));
      const first = journalFixture(db, true);
      await first.tick();
      const state = await first.tick(60_000);
      const journal = state.liveStrategyJournal!;
      expect(journal.signals).toHaveLength(5);
      expect(journal.signals.filter(s => s.symbol === '603986.SH')).toHaveLength(3);
      const a = journal.positions.find(p => p.strategy === 'stock')!;
      const fifth = journal.positions.find(p => p.strategy === extra.id)!;
      expect(fifth).toMatchObject({ displayName: extra.displayName, version: '1', entryPrice: a.entryPrice });
      expect(fifth.runId).not.toBe(a.runId);
      expect(fifth.stopLossPrice).not.toBe(a.stopLossPrice);
      expect(state.intradayBook!.signals).toHaveLength(2);
      const control = new AppDatabase(':memory:');
      try {
        const baseline = journalFixture(control, true);
        await baseline.tick();
        await baseline.tick(60_000);
        expect(first.dispatch.mock.calls).toEqual(baseline.dispatch.mock.calls);
        expect(db.getFusionPositions()).toEqual(control.getFusionPositions());
      } finally { control.close(); }
      store.mockReturnValue(new LiveJournalStore(storage, injected));
      expect((await first.tick(3000)).liveStrategyJournal!.positions).toContainEqual(fifth);
      store.mockReturnValue(new LiveJournalStore(storage, [...journalExperiments, { ...extra, version: '2' }]));
      const second = journalFixture(db, true, '2026-11-25');
      await second.tick();
      const upgraded = (await second.tick(60_000)).liveStrategyJournal!;
      const versions = upgraded.positions.filter(p => p.strategy === extra.id);
      expect(versions).toHaveLength(2);
      expect(versions).toContainEqual(fifth);
      const v2 = versions.find(p => p.version === '2')!;
      expect(v2.runId).not.toBe(fifth.runId);
      expect(v2.positionId).not.toBe(fifth.positionId);
      expect(v2.displayName).toBe(fifth.displayName);
      const stop = await second.tick(3000, .99);
      expect(stop.liveStrategyJournal!.positions).toContainEqual(fifth);
      expect(stop.liveStrategyJournal!.signals.map(s => s.runId)).toEqual([v2.runId, v2.runId]);
      expect(stop.intradayBook!.signals).toHaveLength(0);
      expect(second.dispatch.mock.calls.filter(([event]) => event.fusionMeta)).toHaveLength(0);
    } finally {
      store.mockRestore();
      storage.close();
      db.close();
    }
  });

  it('10:00:18 写失败后退出，10:00:20 重启拒绝旧止损报价，恢复边界只记一次且新鲜快照正常退出', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'journal-restart-'));
    const path = join(dir, 'isolated.db');
    const date = '2026-11-24';
    let db = new AppDatabase(path);
    const audit = new DatabaseSync(path);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(shanghaiToTimestampMs(date, 10, 0, 20));
    try {
      const initial = journalFixture(db, true);
      await initial.tick();
      const saved = (await initial.tick(60_000)).liveStrategyJournal!;
      expect(saved.warnings).toEqual([]);
      audit.exec(`CREATE TRIGGER fail BEFORE UPDATE ON journal_runs WHEN NEW.strategy='stock-trail'
        BEGIN SELECT RAISE(ABORT,'test'); END`);
      const failed = await initial.tick(3000, .97);
      expect(failed.liveStrategyJournal!.warnings.join()).toContain('写入失败');
      expect(failed.intradayBook!.signals.filter(s => !s.fusionMeta.isEntry)).toHaveLength(2);
      db.close();
      audit.exec('DROP TRIGGER fail');
      db = new AppDatabase(path);
      expect(db.journal.snapshot(date).warnings.join()).toContain('上次持久化至 10:00:15，重启间隔未核验');
      expect(db.journal.snapshot('2026-11-23').warnings).toEqual([]);
      const recovered = journalFixture(db);
      const old = (await recovered.tick(65_000, .97, false, 2000)).liveStrategyJournal!;
      expect(old.signals).toEqual(saved.signals);
      expect(old.positions).toEqual(saved.positions);
      expect(old.summaries.every(s => s.reason?.includes('旧报价'))).toBe(true);
      expect(old.warnings).toHaveLength(1);
      expect(old.warnings[0]).not.toContain('帧');
      expect((await recovered.tick(1000, .97, false, 3000)).liveStrategyJournal!.signals).toEqual(saved.signals);
      const fresh = (await recovered.tick(1000, .97)).liveStrategyJournal!;
      expect(fresh.positions.every(p => p.status === 'CLOSED')).toBe(true);
      expect(fresh.signals.filter(s => !s.fusionMeta.isEntry)).toHaveLength(4);
      expect(fresh.warnings).toEqual(old.warnings);
      expect(audit.prepare("SELECT count(*) AS n FROM journal_events WHERE run='restart'").get()?.n).toBe(1);
      db.close();
      db = new AppDatabase(path);
      const tomorrow = journalFixture(db, false, '2026-11-25');
      expect((await tomorrow.tick()).liveStrategyJournal!.warnings).toEqual([]);
      expect(db.journal.snapshot(date).warnings.filter(w => w.includes('重启间隔'))).toHaveLength(1);
    } finally {
      clock.mockRestore();
      audit.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('前向版本管理与当日成绩', () => {
  it('关停只管原仓退出，主仓独立，旧请求与历史请求不能覆盖新配置', async () => {
    const db = new AppDatabase(':memory:');
    try {
      const { tick, scheduler } = journalFixture(db, true);
      await tick();
      const { liveStrategyJournal: j } = await tick(60_000);
      const get = () => scheduler.getLatestState()!.liveStrategyJournal!.catalog!.find(c => c.strategyId === 'stock')!;
      const item = get();
      expect(item).toMatchObject({ status: 'ENABLED', openCount: 1, score: { floating: 0, realized: null } });
      const req = { strategyId: item.strategyId, version: item.version, revision: item.revision,
        tradeDate: j!.tradeDate, enabled: false };
      for (const bad of [{ version: '2' }, { strategyId: 'unknown' }, { tradeDate: '2026-11-23' }])
        expect(scheduler.setJournalEnabled({ ...req, ...bad }).ok).toBe(false);
      const before = db.getFusionPositions();
      expect(scheduler.setJournalEnabled(req).ok).toBe(true);
      expect(get()).toMatchObject({ status: 'EXIT_ONLY', enabled: false, openCount: 1 });
      expect(scheduler.setJournalEnabled(req).ok).toBe(false);
      expect(db.getFusionPositions()).toEqual(before);
      expect(db.journal.snapshot(req.tradeDate).catalog!.find(c => c.strategyId === 'stock-trail')?.enabled).toBe(true);
      await tick(3000, .98, true);
      expect(get().score.floating).toBeNull();
      await tick(3000, .97);
      expect(get()).toMatchObject({ status: 'DISABLED', openCount: 0,
        score: { realized: -3.5, closedCount: 1, resetCount: 0, floating: null } });
      await tick(3000);
      expect(get().openCount).toBe(0);
      const revision = get().revision;
      expect(scheduler.setJournalEnabled({ ...req, revision, enabled: true }).ok).toBe(true);
      await tick(3000);
      expect(get().openCount).toBe(0);
      expect(scheduler.setJournalEnabled({ ...req, revision }).ok).toBe(false);
    } finally { db.close(); }
  });

  it('同 ID 两版本独立，配置审计跨重启，旧日只读，关停后跨日不重新开仓', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'switch-'));
    const file = join(dir, 'switch.db');
    let db = new AppDatabase(file);
    const audit = new DatabaseSync(file);
    try {
      const first = journalFixture(db, true);
      await first.tick();
      const j = (await first.tick(60_000)).liveStrategyJournal!;
      const req = { strategyId: 'stock', version: '1', revision: 0, tradeDate: j.tradeDate, enabled: false };
      const at = shanghaiToTimestampMs(j.tradeDate, 10, 0, 16);
      const versions = new LiveJournalStore(audit, [...journalExperiments,
        { ...journalExperiments[0], version: '2', defaultEnabled: false }]);
      expect(versions.setEnabled({ ...req, version: '2', enabled: true }, at).ok).toBe(true);
      expect(versions.setEnabled(req, at).ok).toBe(true);
      expect(versions.setEnabled(req, at).ok).toBe(false);
      const rows = versions.snapshot(req.tradeDate, at).catalog!.filter(c => c.strategyId === 'stock');
      expect(rows.map(c => c.enabled)).toEqual([false, true]);
      expect(audit.prepare('SELECT count(*) AS n FROM journal_switches').get()?.n).toBe(2);
      db.close();
      db = new AppDatabase(file);
      const restarted = journalFixture(db);
      const after = (await restarted.tick(65_000, .97)).liveStrategyJournal!;
      expect(after.catalog!.find(c => c.strategyId === 'stock')).toMatchObject({ enabled: false, openCount: 0 });
      const tomorrow = journalFixture(db, false, '2026-11-25');
      await tomorrow.tick();
      const next = (await tomorrow.tick(60_000)).liveStrategyJournal!;
      expect(next.signals.some(s => s.strategy === 'stock')).toBe(false);
      expect(next.signals.some(s => s.strategy === 'stock-trail')).toBe(true);
      expect(db.journal.snapshot(j.tradeDate, at + 86400000).readOnly).toBe(true);
      expect(db.journal.setEnabled({ ...req, enabled: true, revision: rows[0].revision }, at + 86400000).ok).toBe(false);
    } finally {
      audit.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('V3 使用当前批次开盘价、前收和独立五分钟窗口，主策略参数不改变其输入', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const { scheduler, tick } = journalFixture(db, true);
    const spy = vi.spyOn(db.journal, 'record');
    const j = (await tick()).liveStrategyJournal!;
    const item = j.catalog!.find(c => c.strategyId === 'V3')!;
    expect(scheduler.setJournalEnabled({ strategyId: item.strategyId, tradeDate: j.tradeDate,
      version: item.version, revision: item.revision, enabled: true }).ok).toBe(true);
    scheduler.updateFusionStrategy({ etfW: 10, rl2: false });
    await tick(60_000);
    const [batch, config, frame] = spy.mock.calls.at(-1)!;
    expect(frame.quotes.get('588000.SH')).toMatchObject({ open: 3510, prevClose: 1 });
    expect(frame.v3Ready).toBe(true);
    expect(config.etfW).toBe(10);
    expect(frame.v3Market?.mktProjJumpYi5).not.toBe(batch.marketContext.mktProjJumpYi5);
    scheduler.updateFusionStrategy({ etfW: 5, rl2: true });
    await tick(3000);
    expect(spy.mock.calls.at(-1)![2].v3Market).toEqual(frame.v3Market);
  } finally { db.close(); }
});

describe('策略双中心对调度的隔离', () => {
  it('未点击零写入，开仓后只读成绩与不查询的主提醒、日志及后续平仓一致', async () => {
    const { createPerformanceHandler } = await import('../../src/main/ipc/performanceQuery');
    const { readStrategyPerformance } = await import('../../src/main/storage/strategyPerformance');
    const dir = mkdtempSync(join(tmpdir(), 'centers-read-'));
    const simulate = async (query: boolean) => {
      const db = new AppDatabase(join(dir, query ? 'query.db' : 'baseline.db'));
      try {
        const { scheduler, tick, dispatch } = journalFixture(db, true);
        const audit = new DatabaseSync(db.getDatabasePath()!, { readOnly: true });
        try {
          const revision = () => audit.prepare('PRAGMA data_version').get()!.data_version;
          const before = revision();
          const read = createPerformanceHandler({ scheduler, database: db } as
            import('../../src/main/shellController').MainRuntimeContainer, async job => {
            const reader = new DatabaseSync(job.path, { readOnly: true });
            try { return readStrategyPerformance(reader, job.query, job.asOf); }
            finally { reader.close(); }
          });
          expect(revision()).toBe(before);
          await tick();
          const opened = await tick(60_000);
          expect(opened.liveStrategyJournal!.signals).toHaveLength(4);
          expect(opened.intradayBook!.signals).toHaveLength(2);
          const version = revision();
          if (query) {
            const report = await read(null, { symbol: '588000.SH', period: 'today', mode: 'common',
              versions: [{ strategyId: 'A', version: '1' }] });
            expect(report.asOf).toBe('2026-11-24');
          }
          expect(revision()).toBe(version);
          const closed = await tick(3000, .97);
          // 两个独立临时库随机生成身份。按首次出现编号，仍校验引用关系和所有业务字段。
          const ids = new Map<string, number>();
          const journal = JSON.stringify(db.journal.snapshot('2026-11-24'), (key, value) => {
            if (!value || (key !== 'runId' && key !== 'positionId')) return value;
            if (!ids.has(value)) ids.set(value, ids.size);
            return ids.get(value);
          });
          return { alerts: dispatch.mock.calls, book: closed.intradayBook,
            positions: db.getFusionPositions(), journal };
        } finally { audit.close(); }
      } finally { db.close(); }
    };
    try {
      const control = await simulate(false);
      expect(await simulate(true)).toEqual(control);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('588000 收盘报价与盘中判断分离', () => {
  const symbol = '588000.SH', day = '2026-11-24';
  const version = { strategyId: 'V3', version: 'd7508da-1' };
  const query = { symbol, period: 'today', mode: 'native', versions: [version], baseline: version } as const;
  async function setup(pm: boolean, check = false) {
    const { parseHithinkSnapshotData } = await import('../../src/main/providers/hithinkProvider');
    const { readStrategyPerformance } = await import('../../src/main/storage/strategyPerformance');
    const dir = mkdtempSync(join(process.cwd(), '.close-test-'));
    const file = join(dir, 'test.db');
    const db = new AppDatabase(file);
    const audit = new DatabaseSync(file, { readOnly: true });
    const edge = shanghaiToTimestampMs(day, pm ? 15 : 11, pm ? 0 : 30, 0);
    let now = edge - 65000, stamp = now, delay = 0, kind = 'normal', price = 1;
    db.upsertWatchlistItem({ symbol, name: symbol, sortOrder: 0, alertEnabled: true, customThresholdsJson: null });
    expect(db.journal.setEnabled({ ...version, revision: 0, enabled: true, tradeDate: day }, now - 1).ok).toBe(true);
    const provider = createFakeProvider('tencent', {
      fetchIntradayMinutes: async code => [day, '2026-11-23'].map(date => makeIntradayDay({
        symbol: code, tradeDate: date, barCount: date !== day ? 240 : pm ? 238 : 118, baseTurnoverPerMin: 1000,
      })),
      fetchBatchSnapshots: vi.fn(async codes => {
        now += delay;
        const map = new Map<string, QuoteSnapshot>();
        for (const code of codes) {
          if (code === symbol && kind === 'missing') continue;
          if (code === '399106.SZ' && kind === 'market-missing') continue;
          const snap = makeSnapshot({ symbol: code, tradeDate: day, timestampMs: stamp, turnover: 20000000, price, prevClose: 1 });
          snap.volumeShares = 20000000;
          if (code === symbol && kind.startsWith('ths')) {
            const item = { thscode: symbol, last_price: price, volume: 2e7, turnover: 20000000,
              timestamp: kind === 'ths' ? stamp : undefined };
            map.set(code, parseHithinkSnapshotData({ item: [item], timestamp: kind === 'ths-batch' ? stamp : undefined }, stamp).get(code)!);
          } else map.set(code, snap);
        }
        return map;
      }),
    });
    const dispatch = vi.fn((event: AlertEventInput) => db.insertAlertEvent(event));
    const notices = vi.fn();
    const parity = new ForwardDParity(() => db.readForwardDCheckpoint(), vi.fn(), notices);
    const scheduler = new PollingScheduler({ database: db, parity: check ? parity : undefined, primarySnapshotProvider: provider,
      primaryIntradayProvider: provider, secondarySnapshotProvider: createFakeProvider('sina'),
      secondaryIntradayProvider: createFakeProvider('eastmoney'), hithinkProvider: createFakeHithink({configured:true}),
      fusionStrategy: { enabled: true, ...(check ? { etfStrategy: 'D' } : {}) }, alertConfig: { enabled: true }, nowFn: () => now,
      sleepFn: async () => {}, backfillDelayMs: 0, onAlertTriggered: dispatch });
    const tick = (request: number, quote = request, lag = 0, source = 'normal', next = 1) => {
      now = edge + request; stamp = edge + quote; delay = lag; kind = source; price = next;
      return scheduler.tickOnce();
    };
    const report = () => readStrategyPerformance(audit, { ...query, versions: [version] }, day);
    const warnings = () => report().rows[0].warnings.join(' ');
    const evidence = () => audit.prepare('SELECT * FROM journal_close_quotes ORDER BY received_at').all();
    const snapshot = () => ({ alerts: dispatch.mock.calls, positions: db.getFusionPositions(),
      events: audit.prepare("SELECT kind,recorded_at,rule FROM journal_events ORDER BY id").all(),
      signals: db.journal.snapshot(day).signals.length });
    return { db, audit, notices, edge, tick, report, warnings, evidence, snapshot, provider,
      close() { audit.close(); db.close(); rmSync(dir, { recursive: true, force: true }); } };
  }

  it.each([false, true])('双 D 真实调度收尾保留最后一根缺判，终态不补信号 pm=%s', async pm => {
    const f = await setup(pm, true);
    try {
      await f.tick(-65000);
      vi.spyOn(f.db, 'readForwardDCheckpoint').mockReturnValue(undefined);
      await f.tick(-2000);
      expect(f.notices).not.toHaveBeenCalled();
      const after = await f.tick(2000);
      expect(after.parityWarning).toContain((pm ? '14:58' : '11:28') + ' 无法核验');
      expect(f.notices).toHaveBeenCalledExactlyOnceWith(after.parityWarning);
      await f.tick(18000);
      expect(f.notices).toHaveBeenCalledTimes(1);
    } finally { f.close(); }
  });

  it.each([false, true])('整点收到上一分钟旧报，缺终态不能制造闭合来源 pm=%s', async pm => {
    const f = await setup(pm);
    try {
      await f.tick(-65000);
      await f.tick(0, -59000);
      await f.tick(2000, 1000, 0, 'missing');
      expect(f.db.getIntradayBars(symbol, day).find(b => b.minuteIndex === (pm ? 239 : 119))).toBeUndefined();
      if (!pm) await f.tick(5401000);
      expect(f.audit.prepare(`SELECT count(*) n FROM journal_events e JOIN journal_inputs i ON i.id=e.input_id
        WHERE e.kind='DECISION' AND json_extract(i.input,'$.closed.minuteIndex')=?`).get(pm ? 239 : 119)?.n).toBe(0);
    } finally { f.close(); }
  });

  it('午收标的准时、大盘未齐，重复补抓不冲掉原凭据，下午只消费一次', async () => {
    const f = await setup(false);
    try {
      await f.tick(-65000); await f.tick(-2000); await f.tick(0, 0, 0, 'market-missing');
      await f.tick(2000, 0);
      await f.tick(5401000); await f.tick(5404000);
      const rows = f.audit.prepare(`SELECT r.strategy, e.recorded_at, json_extract(i.input,'$.evidence.first.receivedAt') firstAt
        FROM journal_events e JOIN journal_runs r ON r.id=e.run JOIN journal_inputs i ON i.id=e.input_id
        WHERE r.strategy IN ('D','V3') AND e.kind='DECISION' AND json_extract(i.input,'$.closed.minuteIndex')=119
        ORDER BY r.strategy`).all();
      expect(rows).toEqual(['D', 'V3'].map(strategy => ({ strategy, recorded_at: f.edge + 5401000, firstAt: f.edge })));
    } finally { f.close(); }
  });

  it.each([false, true])('跨过整秒的真实补抓只留行情，原决策、主提醒、成交不变 pm=%s', async pm => {
    const f = await setup(pm);
    try {
      await f.tick(-65000); await f.tick(-2000);
      expect(f.warnings()).not.toContain('收盘快照');
      const before = f.snapshot();
      const report = f.report();
      const after = await f.tick(2000, 1000);
      expect(after.status.mode).toBe('REPLAY');
      expect(f.evidence()).toMatchObject([{ minute: pm ? 239 : 119, tick_at: f.edge + 2000,
        quote_at: f.edge + 1000, received_at: f.edge + 2000, price: 1 }]);
      expect(f.snapshot()).toEqual(before);
      const result = f.report();
      expect(result.rows[0].warnings.join()).toContain((pm ? '15:00' : '11:30') + ' 收盘快照已到但无策略决策');
      result.rows[0].warnings = report.rows[0].warnings;
      expect(result).toEqual(report);
      expect(f.provider.fetchBatchSnapshots).toHaveBeenCalledTimes(3);
      if (pm) {
        await f.tick(15000, 1000);
        expect(f.evidence()).toHaveLength(1);
        expect(f.snapshot()).toEqual(before);
      } else {
        await f.tick(5401000);
        expect(f.warnings()).not.toContain('11:30 收盘快照已到');
        await f.tick(5404000);
        expect(f.audit.prepare(`SELECT r.strategy, e.recorded_at FROM journal_events e
          JOIN journal_runs r ON r.id=e.run JOIN journal_inputs i ON i.id=e.input_id
          WHERE r.strategy IN ('D','V3') AND e.kind='DECISION' AND json_extract(i.input,'$.closed.minuteIndex')=119
          ORDER BY r.strategy`).all()).toEqual(['D', 'V3'].map(strategy => ({ strategy, recorded_at: f.edge + 5401000 })));
      }
    } finally { f.close(); }
  });

  it.each([false, true])('发起在盘内、响应过界，不倒填决策，后续相同报价去重 pm=%s', async pm => {
    const f = await setup(pm);
    try {
      await f.tick(-65000);
      await f.tick(-2000, 0, 4000);
      expect(f.evidence()).toMatchObject([{ tick_at: f.edge - 2000, quote_at: f.edge, received_at: f.edge + 2000 }]);
      expect(f.audit.prepare("SELECT count(*) n FROM journal_events WHERE recorded_at>=? AND kind='DECISION'").get(f.edge)?.n).toBe(0);
      await f.tick(5000, 0);
      expect(f.evidence()).toHaveLength(1);
      expect(f.warnings()).toContain('收盘快照已到但无策略决策');
    } finally { f.close(); }
  });

  it.each([false, true])('准时真实收盘决策不误报，午休和盘后无额外策略输入 pm=%s', async pm => {
    const f = await setup(pm);
    try {
      await f.tick(-65000); await f.tick(-2000); await f.tick(0);
      const before = f.snapshot();
      expect(f.audit.prepare(`SELECT count(*) n FROM journal_events e JOIN journal_runs r ON e.run=r.id
        WHERE r.strategy='V3' AND e.kind='DECISION' AND e.recorded_at=?`).get(f.edge)?.n).toBe(1);
      await f.tick(2000, 0);
      expect(f.evidence()).toHaveLength(1);
      expect(f.warnings()).not.toContain('收盘快照');
      expect(f.snapshot()).toEqual(before);
    } finally { f.close(); }
  });

  it.each(['missing', 'future', 'stale', 'ths-batch', 'ths-local', 'ths'])('收盘核验 %s，结算修订只追加', async source => {
    const f = await setup(true);
    try {
      await f.tick(-65000); await f.tick(-2000);
      await f.tick(2000, source === 'future' ? 3000 : source === 'stale' ? -2000 : 0, 0, source);
      expect(f.evidence()[0].quote_at).toBe(source === 'ths' ? f.edge : null);
      expect(f.warnings()).toContain(source === 'ths' ? '收盘快照已到' : '缺可核验收盘快照');
      await f.tick(15000, 12000, 0, 'normal', 1.01);
      expect(f.evidence().map(r => r.price)).toEqual([source === 'ths' ? 1 : null, 1.01]);
      expect(f.warnings()).not.toContain('缺可核验收盘快照');
      expect(f.warnings()).toContain('收盘快照已到');
    } finally { f.close(); }
  });

  it('只读旧库查询和冷启动盘后不建凭据表，写入失败不影响主流程', async () => {
    const f = await setup(true);
    try {
      await f.tick(-65000); await f.tick(-2000);
      f.report();
      const before = f.snapshot();
      vi.spyOn(f.db.journal, 'recordCloseQuote').mockImplementation(() => { throw Error('storage'); });
      const state = await f.tick(2000);
      expect(state.liveStrategyJournal?.warnings.join()).toContain('收盘快照留存失败');
      expect(f.snapshot()).toEqual(before);
      expect(f.audit.prepare("SELECT 1 FROM sqlite_master WHERE name='journal_close_quotes'").get()).toBeUndefined();
    } finally { f.close(); }
    const cold = await setup(true);
    try {
      await cold.tick(15000);
      expect(cold.audit.prepare("SELECT 1 FROM sqlite_master WHERE name='journal_close_quotes'").get()).toBeUndefined();
    } finally { cold.close(); }
  });
});

it('采集完成后自动检查双 D，前向缺失只进 HUD 和校验出口', async () => {
  const db = new AppDatabase(':memory:');
  const notify = vi.fn();
  const read = vi.spyOn(db, 'readForwardDCheckpoint');
  const audit = vi.fn();
  const parity = new ForwardDParity(() => db.readForwardDCheckpoint(), audit, notify);
  const { tick, dispatch } = journalFixture(db, true, undefined, parity);
  try {
    await tick();
    const state = await tick(46000);
    expect(read).toHaveBeenCalled();
    expect(db.readForwardDCheckpoint()?.coverage).toMatchObject({ minute: 29, status: 'covered' });
    expect(state.parityWarning).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('首次配对'));
    dispatch.mockClear();
    read.mockReturnValue(undefined);
    await tick(3000);
    const failed = await tick(16000);
    expect(failed.parityWarning).toContain('前向 D');
    expect(notify).toHaveBeenCalledExactlyOnceWith(failed.parityWarning);
    expect(dispatch).not.toHaveBeenCalled();
    read.mockRestore();
    expect((await tick(3000)).parityWarning).toBeUndefined();
  } finally { db.close(); }
});

it('前向 D 单独停用，真实主 D 开仓仍派发，校验独立提示单边缺信号', async () => {
  const db = new AppDatabase(':memory:');
  const notify = vi.fn();
  const parity = new ForwardDParity(() => db.readForwardDCheckpoint(), vi.fn(), notify);
  const { tick, dispatch } = journalFixture(db, true, undefined, parity);
  try {
    const tradeDate = '2026-11-24';
    expect(db.journal.setEnabled({ strategyId: 'D', version: '1', revision: 0, enabled: false, tradeDate },
      shanghaiToTimestampMs(tradeDate, 9, 58)).ok).toBe(true);
    await tick();
    const state = await tick(60000);
    expect(state.liveStrategyJournal?.signals.some(s => s.strategy === 'A')).toBe(true);
    expect(dispatch.mock.calls.filter(([e]) => e.symbol === '588000.SH')).toHaveLength(1);
    const failed = await tick(16000);
    expect(failed.parityWarning).toContain('信号 主 D FWD开BUY@1.005 / 前向 D 无');
    expect(notify).toHaveBeenCalledWith(failed.parityWarning);
    expect(db.getFusionPositions().find(p => p.symbol === '588000.SH')?.status).toBe('OPEN');
  } finally { db.close(); }
});
