import { describe, expect, it } from 'vitest';
import type { IntradayPredictionProfile, MinuteTurnoverPoint } from '../../src/core/energyEngine';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  FUSION_SAME_FREQ_CONFIG,
  FusionStrategyEngine,
  computeAshareLimitPrices,
  computeBarVwap,
  computeEtfRoll5Series,
  computeMarketFusionContext,
  getFusionExitReasonLabel,
  getFusionPresetConfig,
  getFusionSignalTitle,
  isFusionAlertEventType,
  resolveFusionSymbolStrategy,
  roundHalfUp,
  sanitizeFusionStrategyConfig,
  type FusionBarPoint,
  type FusionMarketContext,
} from '../../src/core/fusionStrategyEngine';

const BASE_TS = Date.parse('2026-12-25T10:00:00+08:00');
const YI = 1e8;

const OK_MARKET_CTX: FusionMarketContext = {
  source: '10d_profile',
  spreadPct: 0.4,
  rl2Blocked: false,
  revRl2BullBlocked: false,
  mktCumPctPrev: 0.05,
  mktProjJumpYi5: 120,
  mktCumSlope5d: 0.02,
};

const WEAK_MARKET_CTX: FusionMarketContext = {
  source: '10d_profile',
  spreadPct: -0.4,
  rl2Blocked: false,
  revRl2BullBlocked: false,
  mktCumPctPrev: -0.05,
  mktProjJumpYi5: -120,
  mktCumSlope5d: -0.02,
};

function makeBars(
  minuteTurnovers: readonly number[],
  priceFn: (t: number) => number,
  vwapPriceFn: (t: number) => number = () => 1.0
): FusionBarPoint[] {
  const bars: FusionBarPoint[] = [];
  let cumTurnover = 0;
  let cumVolume = 0;
  for (let t = 0; t < minuteTurnovers.length; t++) {
    const bt = minuteTurnovers[t];
    cumTurnover += bt;
    cumVolume += bt / vwapPriceFn(t);
    bars.push({
      minuteIndex: t,
      price: priceFn(t),
      cumVolume,
      cumTurnover,
      barTurnover: bt,
    });
  }
  return bars;
}

/** 构造在 t=29 恰好满足正 T 缩转放、站上均价线且 5m 动量 > 0 的闭合分钟序列 */
function buildEntrySignalBars(upToMinute = 29): FusionBarPoint[] {
  const turnovers: number[] = [];
  for (let t = 0; t <= upToMinute; t++) {
    if (t <= 19) turnovers.push(100);
    else if (t <= 24) turnovers.push(50);
    else if (t <= 29) turnovers.push(160);
    else turnovers.push(100);
  }
  return makeBars(
    turnovers,
    (t) => (t < 29 ? 1.0 : t === 29 ? 1.005 : 1.006),
    () => 1.0
  );
}

/** 构造在 t=29 恰好满足反 T 放量砸盘、跌破均价线且 5m 动量 < 0 的闭合分钟序列 */
function buildReverseSignalBars(upToMinute = 29): FusionBarPoint[] {
  const turnovers: number[] = [];
  for (let t = 0; t <= upToMinute; t++) {
    if (t <= 19) turnovers.push(100);
    else if (t <= 24) turnovers.push(50);
    else if (t <= 29) turnovers.push(160);
    else turnovers.push(100);
  }
  return makeBars(
    turnovers,
    (t) => (t < 29 ? 1.0 : t === 29 ? 0.995 : 0.994),
    () => 1.0
  );
}

function buildUniformMinuteSeries(count: number, perMinute: number): MinuteTurnoverPoint[] {
  const out: MinuteTurnoverPoint[] = [];
  let cum = 0;
  for (let t = 0; t < count; t++) {
    cum += perMinute;
    out.push({ minuteIndex: t, cumTurnover: cum });
  }
  return out;
}

describe('fusionStrategyEngine pure helpers', () => {
  it('routes ETFs to etf_dual_t_mutex, A-share stocks to fusion_high_avg_ref, and ignores indices', () => {
    expect(resolveFusionSymbolStrategy('588000.SH')).toBe('etf_dual_t_mutex');
    expect(resolveFusionSymbolStrategy('159915.SZ')).toBe('etf_dual_t_mutex');
    expect(resolveFusionSymbolStrategy('588170.SH')).toBe('etf_dual_t_mutex');
    expect(resolveFusionSymbolStrategy('603986.SH')).toBe('fusion_high_avg_ref');
    expect(resolveFusionSymbolStrategy('300750.SZ')).toBe('fusion_high_avg_ref');
    expect(resolveFusionSymbolStrategy('302132.SZ')).toBe('fusion_high_avg_ref');
    expect(resolveFusionSymbolStrategy('000001.SH')).toBeNull();
    expect(resolveFusionSymbolStrategy('399006.SZ')).toBeNull();
  });

  it('computes VWAP with zero/negative/dirty-range guards', () => {
    expect(computeBarVwap(1.02, 1_000_000, 1_000_000)).toBeCloseTo(1.0, 6);
    expect(computeBarVwap(1.0, 0, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1000, 0)).toBeNull();
    expect(computeBarVwap(0, 1000, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 690, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1310, 1000)).toBeNull();
  });

  it('computes strict w=5/3w=15 roll5 ratio and skips windows with missing or null bars', () => {
    const bars = buildEntrySignalBars(29);
    const roll5 = computeEtfRoll5Series(bars, 5);

    expect(roll5.has(18)).toBe(false);
    expect(roll5.get(19)).toBeCloseTo(1.0, 6);
    expect(roll5.get(24)).toBeCloseTo(0.5, 6);
    expect(roll5.get(29)).toBeCloseTo(160 / (1250 / 15), 6);

    const gapped = bars.map((b) => (b.minuteIndex === 22 ? { ...b, barTurnover: null } : b));
    const gappedRoll = computeEtfRoll5Series(gapped, 5);
    expect(gappedRoll.has(19)).toBe(true);
    expect(gappedRoll.has(22)).toBe(false);
    expect(gappedRoll.has(24)).toBe(false);
    expect(gappedRoll.has(29)).toBe(false);
  });

  it('computes decimal ROUND_HALF_UP A-share limit prices for ±20%/±10% ETFs and stocks including 302 prefix', () => {
    expect(roundHalfUp(1.005, 2)).toBe(1.01);
    expect(roundHalfUp(1.004, 2)).toBe(1.0);
    expect(roundHalfUp(1.2345, 3)).toBe(1.235);

    expect(computeAshareLimitPrices('588170.SH', 1.234)).toEqual({
      limitUp: 1.481,
      limitDown: 0.987,
      decimals: 3,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('159915.SZ', 2.0)).toEqual({
      limitUp: 2.4,
      limitDown: 1.6,
      decimals: 3,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('510300.SH', 4.005)).toEqual({
      limitUp: 4.406,
      limitDown: 3.605,
      decimals: 3,
      pct: 0.1,
    });
    expect(computeAshareLimitPrices('302132.SZ', 50.0)).toEqual({
      limitUp: 60.0,
      limitDown: 40.0,
      decimals: 2,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('600519.SH', 10.05)).toEqual({
      limitUp: 11.06,
      limitDown: 9.05,
      decimals: 2,
      pct: 0.1,
    });
    expect(computeAshareLimitPrices('600519.SH', 0).limitUp).toBeNull();
  });

  it('V3 临界值保留 14.996 和 0.254，原生主提醒保持两位小数', () => {
    const input = {
      todayBars: [{ minuteIndex: 234, cumTurnover: 100 * YI }],
      prevBars: [{ minuteIndex: 234, cumTurnover: 100 * YI }, { minuteIndex: 239, cumTurnover: 100 * YI }],
      prevFullDayTurnover: 100 * YI, predictionProfile: null, baseline5dBars: null,
      csi1000ChangePct: .254, sse50ChangePct: 0, minuteIndex: 239,
      currentTodayCumTurnover: 114.996 * YI, config: DEFAULT_FUSION_STRATEGY_CONFIG,
    };
    expect(computeMarketFusionContext(input)).toMatchObject({ spreadPct: .25, mktProjJumpYi5: 15, revRl2BullBlocked: true });
    expect(computeMarketFusionContext(input, 'raw')).toMatchObject({
      spreadPct: .254, mktProjJumpYi5: 14.996, revRl2BullBlocked: false,
    });
  });

  it('computes market fusion context with 10d shrinkage, fallback, RL2 shrink block, and reverse RL2 bull block', () => {
    const prevBars = buildUniformMinuteSeries(240, 50 * YI);
    const todayBars = buildUniformMinuteSeries(40, 60 * YI);
    todayBars[39] = { minuteIndex: 39, cumTurnover: todayBars[38].cumTurnover + 180 * YI };

    const minuteShares = new Map<number, number>();
    for (let t = 0; t < 240; t++) {
      minuteShares.set(t, (t + 1) / 240);
    }
    const profile: IntradayPredictionProfile = {
      sampleDays: 10,
      avgFullDayTurnover: 12000 * YI,
      avgAuctionShare: null,
      minuteShares,
    };
    const baseline5dBars = buildUniformMinuteSeries(240, 60 * YI);

    const ctx10d = computeMarketFusionContext({
      todayBars,
      prevBars,
      prevFullDayTurnover: 12000 * YI,
      predictionProfile: profile,
      baseline5dBars,
      csi1000ChangePct: 0.3,
      sse50ChangePct: 0.2,
      minuteIndex: 39,
      currentTodayCumTurnover: todayBars[39].cumTurnover,
      config: DEFAULT_FUSION_STRATEGY_CONFIG,
    });
    expect(ctx10d.source).toBe('10d_profile');
    expect(ctx10d.spreadPct).toBe(0.1);
    expect(ctx10d.mktProjJumpYi5!).toBeGreaterThan(0);
    expect(ctx10d.mktCumSlope5d!).toBeGreaterThan(0);
    expect(ctx10d.rl2Blocked).toBe(false);
    // |spread|=0.10 <= 0.25 且同比显著放量 >= +10% -> 拦截反 T 卖开
    expect(ctx10d.revRl2BullBlocked).toBe(true);

    const shrinkToday = buildUniformMinuteSeries(40, 40 * YI);
    const ctxFallback = computeMarketFusionContext({
      todayBars: shrinkToday,
      prevBars,
      prevFullDayTurnover: 12000 * YI,
      predictionProfile: null,
      baseline5dBars: null,
      csi1000ChangePct: 0.1,
      sse50ChangePct: 0.0,
      minuteIndex: 39,
      currentTodayCumTurnover: shrinkToday[39].cumTurnover,
      config: DEFAULT_FUSION_STRATEGY_CONFIG,
    });
    expect(ctxFallback.source).toBe('prev_day_fallback');
    expect(ctxFallback.mktCumPctPrev).toBeCloseTo(-0.2, 6);
    expect(ctxFallback.rl2Blocked).toBe(true);
    expect(ctxFallback.revRl2BullBlocked).toBe(false);
  });

  it('sanitizes presets and formats forward/reverse signal titles and exit labels', () => {
    expect(getFusionPresetConfig('same_freq')).toEqual(FUSION_SAME_FREQ_CONFIG);
    const sanitized = sanitizeFusionStrategyConfig({
      preset: 'same_freq',
      etfW: 99,
      stopLoss: -0.99,
      revStopLoss: -0.99,
      maxEntriesPerDay: 0,
      etfReverseEnabled: false,
      mktFilterMode: 'none',
    });
    expect(sanitized.preset).toBe('same_freq');
    expect(sanitized.etfW).toBe(15);
    expect(sanitized.stopLoss).toBe(-0.15);
    expect(sanitized.revStopLoss).toBe(-0.15);
    expect(sanitized.maxEntriesPerDay).toBe(1);
    expect(sanitized.etfReverseEnabled).toBe(false);

    expect(isFusionAlertEventType('FUSION_BUY')).toBe(true);
    expect(isFusionAlertEventType('FUSION_SELL')).toBe(true);
    expect(isFusionAlertEventType('PRICE_ABOVE')).toBe(false);
    expect(getFusionSignalTitle({ tradeSide: 'REV', isEntry: true } as never, 'FUSION_SELL')).toBe('ETF反T卖开');
    expect(getFusionSignalTitle({ tradeSide: 'REV', isEntry: false } as never, 'FUSION_BUY')).toBe('ETF反T买回');
    expect(getFusionSignalTitle({ tradeSide: 'FWD', isEntry: true } as never, 'FUSION_BUY')).toBe('做T买入');
    expect(getFusionExitReasonLabel('ACT15_T1_NO_NEW_HIGH')).toContain('T1');
    expect(getFusionExitReasonLabel('REV_STOP_LOSS')).toContain('防卖飞');
    expect(getFusionExitReasonLabel('REV_NEXT_DAY_FORCE_T1')).toContain('14:54');
  });
});

describe('FusionStrategyEngine forward-T & stock-only routing', () => {
  it('triggers forward-T entry once per closed minute, ignores repeated polls, and respects maxEntriesPerDay', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    const bars = buildEntrySignalBars(29);

    const first = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '603986.SH',
          name: '兆易创新',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });

    expect(first.triggeredEvents).toHaveLength(1);
    const ev = first.triggeredEvents[0];
    expect(ev.eventType).toBe('FUSION_BUY');
    expect(ev.fusionMeta?.strategyId).toBe('fusion_high_avg_ref');
    expect(ev.fusionMeta?.tradeSide).toBe('FWD');
    expect(ev.fusionMeta?.isEntry).toBe(true);
    expect(first.symbolStates['603986.SH'].inPosition).toBe(true);
    expect(first.symbolStates['603986.SH'].positionSide).toBe('FWD');

    const duplicate = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '603986.SH',
          name: '兆易创新',
          enabled: true,
          snapshotValid: true,
          price: 1.007,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(duplicate.triggeredEvents).toHaveLength(0);

    engine.clearPosition('603986.SH', BASE_TS + 10_000);
    const secondTry = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 60_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '603986.SH',
          name: '兆易创新',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(secondTry.triggeredEvents).toHaveLength(0);
    expect(secondTry.symbolStates['603986.SH'].statusHint).toBe('今日已触发1次');
  });

  it('never triggers reverse-T sell-open on A-share stocks even when all reverse-T conditions are met', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    const revBars = buildReverseSignalBars(29);

    const res = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '603986.SH',
          name: '兆易创新',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });

    expect(res.triggeredEvents).toHaveLength(0);
    expect(res.symbolStates['603986.SH'].strategyId).toBe('fusion_high_avg_ref');
    expect(res.symbolStates['603986.SH'].inPosition).toBe(false);
    expect(res.symbolStates['603986.SH'].statusHint).toBe('监控个股正T');
  });

  it('protects against early T2 VWAP washout during d1Grace=15 and triggers -2% STOP_LOSS immediately', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 29,
      price: 1.0,
      nowMs: BASE_TS,
    });

    let cumT = 0;
    let cumV = 0;
    const bars: FusionBarPoint[] = [];
    for (let t = 0; t <= 44; t++) {
      cumT += 100;
      cumV += 100 / 1.0;
      bars.push({
        minuteIndex: t,
        price: t >= 30 ? 0.995 : 1.0,
        cumVolume: cumV,
        cumTurnover: cumT,
        barTurnover: 100,
      });

      if (t >= 30 && t <= 43) {
        const res = engine.evaluate({
          mode: 'LIVE',
          phase: 'MORNING_SESSION',
          tradeDate: '2026-12-25',
          timestampMs: BASE_TS + t * 60_000,
          globalStale: false,
          marketContext: OK_MARKET_CTX,
          symbols: [
            {
              symbol: '588170.SH',
              name: '科创半导体ETF',
              enabled: true,
              snapshotValid: true,
              price: 0.995,
              prevClose: 1.0,
              minuteIndex: t + 1,
              cumVolume: cumV,
              cumTurnover: cumT,
              todayBars: bars.slice(),
            },
          ],
        });
        expect(res.triggeredEvents).toHaveLength(0);
      }
    }

    const exitRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 44 * 60_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.995,
          prevClose: 1.0,
          minuteIndex: 45,
          cumVolume: cumV,
          cumTurnover: cumT,
          todayBars: bars,
        },
      ],
    });
    expect(exitRes.triggeredEvents).toHaveLength(1);
    expect(exitRes.triggeredEvents[0].fusionMeta?.exitReason).toBe('ACT15_T2_VWAP_BREAK');

    // 即时 -2% 硬止损
    const slEngine = new FusionStrategyEngine({ enabled: true });
    slEngine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 29,
      price: 1.0,
      nowMs: BASE_TS,
    });
    const entryBars = buildEntrySignalBars(29);
    const slRes = slEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.98,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: entryBars[29].cumVolume,
          cumTurnover: entryBars[29].cumTurnover,
          todayBars: entryBars,
        },
      ],
    });
    expect(slRes.triggeredEvents).toHaveLength(1);
    expect(slRes.triggeredEvents[0].fusionMeta?.exitReason).toBe('STOP_LOSS');
  });

  it('respects RL2 blocking and hydrate() deduplication across app restart', () => {
    const bars = buildEntrySignalBars(29);

    const rl2Engine = new FusionStrategyEngine({ enabled: true });
    const rl2Res = rl2Engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: { ...OK_MARKET_CTX, rl2Blocked: true },
      symbols: [
        {
          symbol: '603986.SH',
          name: '兆易创新',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(rl2Res.triggeredEvents).toHaveLength(0);
    expect(rl2Res.symbolStates['603986.SH'].statusHint).toBe('RL2缩量交织避险');

    const restarted = new FusionStrategyEngine({ enabled: true });
    restarted.hydrate('2026-12-25', [], ['FUSION:588170.SH:BUY:2026-12-25:E1']);
    const afterRestart = restarted.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(afterRestart.triggeredEvents).toHaveLength(0);
  });
});

describe('FusionStrategyEngine ETF dual-T mutex (etf_dual_t_mutex)', () => {
  it('opens ETF reverse-T, blocks duplicate ticks, computes spread on REV_RECLAIM_VWAP buyback, and freezes T+1 shares', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    const bars = buildReverseSignalBars(29);

    const openRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });

    expect(openRes.triggeredEvents).toHaveLength(1);
    const openEv = openRes.triggeredEvents[0];
    expect(openEv.eventType).toBe('FUSION_SELL');
    expect(openEv.fusionMeta?.strategyId).toBe('etf_dual_t_mutex');
    expect(openEv.fusionMeta?.tradeSide).toBe('REV');
    expect(openEv.fusionMeta?.isEntry).toBe(true);
    expect(openEv.fusionMeta?.stopLossPrice).toBe(1.014); // 0.994 * 1.02 = 1.01388 -> 1.014
    expect(openRes.symbolStates['588000.SH'].positionSide).toBe('REV');
    expect(openRes.symbolStates['588000.SH'].availShares).toBe(0);

    // 推进至 t=44（revD1Grace=15 届满）并连续 5 根站上 1.002 * VWAP -> 触发 REV_RECLAIM_VWAP 买回
    let cumT = bars[29].cumTurnover;
    let cumV = bars[29].cumVolume;
    const allBars = bars.slice();
    let buybackEv = null;
    for (let t = 30; t <= 44; t++) {
      cumT += 100;
      cumV += 100 / 1.0;
      // 前 9 分钟低于 VWAP（确认 seenBelowVwap），后 6 分钟在 1.005（> 1.002*1.0）
      const px = t <= 38 ? 0.985 : 1.005;
      allBars.push({
        minuteIndex: t,
        price: px,
        cumVolume: cumV,
        cumTurnover: cumT,
        barTurnover: 100,
      });
      const r = engine.evaluate({
        mode: 'LIVE',
        phase: 'MORNING_SESSION',
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + t * 60_000,
        globalStale: false,
        marketContext: WEAK_MARKET_CTX,
        symbols: [
          {
            symbol: '588000.SH',
            name: '科创50ETF',
            enabled: true,
            snapshotValid: true,
            price: px,
            prevClose: 1.0,
            minuteIndex: t + 1,
            cumVolume: cumV,
            cumTurnover: cumT,
            todayBars: allBars.slice(),
          },
        ],
      });
      if (t < 44) {
        expect(r.triggeredEvents).toHaveLength(0);
      } else {
        expect(r.triggeredEvents).toHaveLength(1);
        buybackEv = r.triggeredEvents[0];
        expect(r.symbolStates['588000.SH'].inPosition).toBe(false);
        expect(r.symbolStates['588000.SH'].availShares).toBe(0);
        expect(r.symbolStates['588000.SH'].frozenShares).toBe(1);
      }
    }
    expect(buybackEv?.eventType).toBe('FUSION_BUY');
    expect(buybackEv?.fusionMeta?.tradeSide).toBe('REV');
    expect(buybackEv?.fusionMeta?.isEntry).toBe(false);
    expect(buybackEv?.fusionMeta?.exitReason).toBe('REV_RECLAIM_VWAP');
    // 差价 = (1 - 1.005 / 0.994) * 100 = -1.11%
    expect(buybackEv?.fusionMeta?.unrealizedPct).toBeCloseTo((1 - 1.005 / 0.994) * 100, 1);
  });

  it('triggers REV_STOP_LOSS immediately on a +2% live spike ignoring revD1Grace', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 29,
      price: 1.0,
      side: 'REV',
      nowMs: BASE_TS,
    });
    const bars = buildReverseSignalBars(29);
    const res = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.021, // 反 T 亏损 > 2%
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(res.triggeredEvents).toHaveLength(1);
    expect(res.triggeredEvents[0].eventType).toBe('FUSION_BUY');
    expect(res.triggeredEvents[0].fusionMeta?.exitReason).toBe('REV_STOP_LOSS');
  });

  it('enforces single-account T+1 mutex blocking same-day re-entry after close and settles next morning', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    // 1) 正 T 当日买入并止损平仓后 availShares=0，当日后续出现反 T 信号必须被阻断
    const fwdBars = buildEntrySignalBars(29);
    engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.0,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: fwdBars[29].cumVolume,
          cumTurnover: fwdBars[29].cumTurnover,
          todayBars: fwdBars,
        },
      ],
    });
    const slExit = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.979,
          prevClose: 1.0,
          minuteIndex: 31,
          cumVolume: fwdBars[29].cumVolume,
          cumTurnover: fwdBars[29].cumTurnover,
          todayBars: fwdBars,
        },
      ],
    });
    expect(slExit.triggeredEvents).toHaveLength(1);
    expect(slExit.symbolStates['588000.SH'].availShares).toBe(0);
    expect(slExit.symbolStates['588000.SH'].frozenShares).toBe(1);

    // 同一天 t=80 构造反 T 卖开信号：必须因 availShares=0 被拦截
    const t80Bars = fwdBars.slice();
    let cumT = fwdBars[29].cumTurnover;
    let cumV = fwdBars[29].cumVolume;
    for (let t = 30; t <= 80; t++) {
      const bt = t <= 69 ? 100 : t <= 75 ? 50 : 180;
      const px = t < 80 ? 1.001 : 0.994;
      cumT += bt;
      cumV += bt / 1.0;
      t80Bars.push({ minuteIndex: t, price: px, cumVolume: cumV, cumTurnover: cumT, barTurnover: bt });
    }
    const blockedRev = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000_000,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 81,
          cumVolume: cumV,
          cumTurnover: cumT,
          todayBars: t80Bars,
        },
      ],
    });
    expect(blockedRev.triggeredEvents).toHaveLength(0);
    expect(blockedRev.symbolStates['588000.SH'].statusHint).toBe('T+1已冻(今日禁再开)');

    // 2) 次日开盘 T+1 交收恢复 availShares=1, frozenShares=0，允许正常反 T 卖开
    const nextDayBars = buildReverseSignalBars(29);
    const nextDayRev = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-28',
      timestampMs: BASE_TS + 3 * 86_400_000,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: nextDayBars[29].cumVolume,
          cumTurnover: nextDayBars[29].cumTurnover,
          todayBars: nextDayBars,
        },
      ],
    });
    expect(nextDayRev.triggeredEvents).toHaveLength(1);
    expect(nextDayRev.triggeredEvents[0].fusionMeta?.tradeSide).toBe('REV');
    expect(nextDayRev.triggeredEvents[0].fusionMeta?.isEntry).toBe(true);
  });

  it('blocks reverse-T open at limit-down, defers buyback at limit-up until unblock, and enforces revRl2BullBlocked / toggle', () => {
    const revBars = buildReverseSignalBars(29);

    // 跌停拦截反 T 卖开
    const limDnEngine = new FusionStrategyEngine({ enabled: true });
    const dnRes = limDnEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.8,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });
    expect(dnRes.triggeredEvents).toHaveLength(0);

    // 涨停顺延反 T 买回并在开板首笔 tick 补发
    const limUpEngine = new FusionStrategyEngine({ enabled: true });
    limUpEngine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 20,
      price: 1.0,
      side: 'REV',
      nowMs: BASE_TS,
    });
    const locked = limUpEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.2,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });
    expect(locked.triggeredEvents).toHaveLength(1);
    expect(locked.triggeredEvents[0].eventType).toBe('FUSION_BUY');
    expect(locked.triggeredEvents[0].fusionMeta?.limitBlocked).toBe(true);
    expect(locked.symbolStates['588000.SH'].pendingExitReason).toBe('REV_STOP_LOSS');

    const unblocked = limUpEngine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 6_000,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.195,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });
    expect(unblocked.triggeredEvents).toHaveLength(1);
    expect(unblocked.triggeredEvents[0].fusionMeta?.limitBlocked).toBe(false);
    expect(unblocked.triggeredEvents[0].ruleKey).toContain('REV_BUY_UNBLOCK');
    expect(unblocked.symbolStates['588000.SH'].inPosition).toBe(false);

    // revRl2BullBlocked 与 etfReverseEnabled=false 均阻止反 T 卖开
    const bullBlocked = new FusionStrategyEngine({ enabled: true }).evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: { ...WEAK_MARKET_CTX, revRl2BullBlocked: true },
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });
    expect(bullBlocked.triggeredEvents).toHaveLength(0);

    const revOff = new FusionStrategyEngine({ enabled: true, etfReverseEnabled: false }).evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.994,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: revBars[29].cumVolume,
          cumTurnover: revBars[29].cumTurnover,
          todayBars: revBars,
        },
      ],
    });
    expect(revOff.triggeredEvents).toHaveLength(0);
  });

  it('triggers REV_T1_NO_NEW_LOW, REV_T3_VOL_RECOVER, and REV_NEXT_DAY_FORCE_T1', () => {
    // 1) REV_T1_NO_NEW_LOW: 卖开 1.000，反弹 >= 0.5% 至 1.006，回踩至 1.001（不破 0.999）维持 60 分钟均量比 <= 1.0
    const t1Engine = new FusionStrategyEngine({ enabled: true });
    t1Engine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 20,
      price: 1.0,
      side: 'REV',
      nowMs: BASE_TS,
    });
    const t1Prices = (t: number) => (t <= 20 ? 1.0 : t <= 25 ? 1.006 : 1.001);
    const t1Bars = makeBars(
      Array.from({ length: 87 }, () => 100),
      t1Prices,
      () => 1.001
    );
    let t1Exit: string | null = null;
    for (let t = 21; t <= 86; t++) {
      const r = t1Engine.evaluate({
        mode: 'LIVE',
        phase: 'MORNING_SESSION',
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + t * 60_000,
        globalStale: false,
        marketContext: WEAK_MARKET_CTX,
        symbols: [
          {
            symbol: '588000.SH',
            name: '科创50ETF',
            enabled: true,
            snapshotValid: true,
            price: t1Prices(t),
            prevClose: 1.0,
            minuteIndex: t + 1,
            cumVolume: t1Bars[t].cumVolume,
            cumTurnover: t1Bars[t].cumTurnover,
            todayBars: t1Bars.slice(0, t + 1),
          },
        ],
      });
      if (r.triggeredEvents.length > 0) {
        t1Exit = r.triggeredEvents[0].fusionMeta?.exitReason ?? null;
        expect(t).toBe(86);
        break;
      }
    }
    expect(t1Exit).toBe('REV_T1_NO_NEW_LOW');

    // 2) REV_T3_VOL_RECOVER: 午后逼近上午低点且大盘 5d 量能斜率 >= +0.01
    const t3Engine = new FusionStrategyEngine({ enabled: true });
    t3Engine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 60,
      price: 1.0,
      side: 'REV',
      nowMs: BASE_TS,
    });
    const t3Bars = makeBars(
      Array.from({ length: 121 }, () => 100),
      (t) => (t === 80 ? 0.96 : t === 120 ? 0.9605 : 0.99),
      () => 0.99
    );
    const t3Res = t3Engine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: { ...WEAK_MARKET_CTX, mktCumSlope5d: 0.015 },
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.9605,
          prevClose: 1.0,
          minuteIndex: 121,
          cumVolume: t3Bars[120].cumVolume,
          cumTurnover: t3Bars[120].cumTurnover,
          todayBars: t3Bars,
        },
      ],
    });
    expect(t3Res.triggeredEvents).toHaveLength(1);
    expect(t3Res.triggeredEvents[0].fusionMeta?.exitReason).toBe('REV_T3_VOL_RECOVER');

    // 3) REV_NEXT_DAY_FORCE_T1: 次日 14:54 强买
    const forceEngine = new FusionStrategyEngine({ enabled: true });
    forceEngine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-24',
      minuteIndex: 50,
      price: 1.0,
      side: 'REV',
      nowMs: BASE_TS - 86_400_000,
    });
    const forceBars = makeBars(
      Array.from({ length: 235 }, () => 100),
      () => 0.99,
      () => 1.0
    );
    const forceRes = forceEngine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: WEAK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.99,
          prevClose: 1.0,
          minuteIndex: 235,
          cumVolume: forceBars[234].cumVolume,
          cumTurnover: forceBars[234].cumTurnover,
          todayBars: forceBars,
        },
      ],
    });
    expect(forceRes.triggeredEvents).toHaveLength(1);
    expect(forceRes.triggeredEvents[0].fusionMeta?.exitReason).toBe('REV_NEXT_DAY_FORCE_T1');
  });
});

describe('ETF 按标的切换 A / D', () => {
  const symbol = '588000.SH';
  const tradeDate = '2026-12-25';
  const manual = { symbol, name: 'ETF', tradeDate, minuteIndex: 10, nowMs: BASE_TS, price: 1 };
  const batch = {
    mode: 'LIVE', phase: 'MORNING_SESSION', timestampMs: BASE_TS, tradeDate,
    globalStale: false, entryDataReady: true, marketContext: OK_MARKET_CTX,
  } as const;
  function frame(bars: FusionBarPoint[], etfStrategy?: 'A' | 'D', price = bars.at(-1)!.price) {
    const bar = bars.at(-1)!;
    return {
      symbol, name: 'ETF', etfStrategy, enabled: true, snapshotValid: true, price,
      prevClose: 1, minuteIndex: bar.minuteIndex + 1, cumVolume: bar.cumVolume,
      cumTurnover: bar.cumTurnover, todayBars: bars,
    };
  }
  function uniform(t: number, price: number) {
    return makeBars(Array(t + 1).fill(100), () => price);
  }

  describe.each(['FWD', 'REV'] as const)('%s 均价线五根确认', (side) => {
    const rev = side === 'REV';
    const count = rev ? 'aboveVwapCount' : 'belowVwapCount';
    const exitReason = rev ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK';
    const price = rev ? 1.003 : 0.997;

    describe.each(['A', 'D'] as const)('策略 %s', (etfStrategy) => {
      it.each([
        { scenario: '连续达标', A: 40, D: 40 },
        { scenario: '40 不达标', A: 45, D: 45 },
        { scenario: '40 缺失', A: 41, D: 45 },
        { scenario: '40 随 41 补齐', A: 41, D: 45 },
      ])('$scenario，A 在 $A、D 在 $D 退出', (test) => {
        const engine = new FusionStrategyEngine({ enabled: true });
        engine.recordManualEntry({ ...manual, side, etfStrategy });
        const exitAt = test[etfStrategy];
        const gap = test.scenario === '40 缺失' || test.scenario === '40 随 41 补齐';
        const series = makeBars(Array(46).fill(100), (t) =>
          t < 36 || (t === 40 && test.scenario === '40 不达标') ? 1 : price);

        for (let t = 35; t <= exitAt; t++) {
          // 断档期间不评估 40。补齐时 40 存在于历史序列，但最新闭合分钟已是 41。
          if (t === 40 && gap) continue;
          const bars = series.slice(0, t + 1).filter((b) =>
            test.scenario !== '40 缺失' || b.minuteIndex !== 40);
          const input = { ...batch, symbols: [frame(bars, etfStrategy)] };
          const result = engine.evaluate(input);
          const position = engine.getPositions()[0];
          expect(result.changedPositions).toEqual([position]);
          expect(position.lastEvalMinuteIndex).toBe(t);
          if (t < exitAt) {
            expect(result.triggeredEvents).toEqual([]);
            expect(result.symbolStates[symbol]).toMatchObject({ inPosition: true, positionSide: side });
            expect(position).toMatchObject({
              status: 'OPEN', side, entryConfig: { etfStrategy }, [count]: t < 40 ? t - 35 : t - 40,
            });
          } else {
            // 事件记实时快照分钟，持仓记刚评估的闭合分钟。
            expect(result.triggeredEvents).toHaveLength(1);
            expect(result.triggeredEvents[0]).toMatchObject({
              symbol, minuteIndex: exitAt + 1, eventType: rev ? 'FUSION_BUY' : 'FUSION_SELL',
              fusionMeta: { etfStrategy, tradeSide: side, isEntry: false, exitReason,
                limitBlocked: false, triggerPrice: price },
            });
            expect(position).toMatchObject({ status: 'CLOSED', availShares: 0, frozenShares: 1 });
            expect(result.symbolStates[symbol]).toMatchObject({ inPosition: false, positionSide: null });
          }
          expect(engine.evaluate(input).triggeredEvents).toEqual([]);
          expect(engine.getPositions()[0]).toEqual(position);
        }
      });

      it('实时止损优先于同帧均价线退出，封板时保留原有计数差异', () => {
        const engine = new FusionStrategyEngine({ enabled: true });
        engine.recordManualEntry({ ...manual, side, etfStrategy });
        const bars = makeBars(Array(41).fill(100), (t) => t < 36 ? 1 : price);
        for (let t = 36; t < 40; t++) {
          expect(engine.evaluate({ ...batch, symbols: [frame(bars.slice(0, t + 1))] }).triggeredEvents).toEqual([]);
        }
        const locked = { ...batch, symbols: [frame(bars, 'A', rev ? 1.2 : 0.8)] };
        const reason = rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
        const result = engine.evaluate(locked);
        expect(result.triggeredEvents).toHaveLength(1);
        expect(result.triggeredEvents[0].fusionMeta).toMatchObject({
          etfStrategy, tradeSide: side, exitReason: reason, limitBlocked: true,
        });
        expect(engine.getPositions()[0]).toMatchObject({
          status: 'OPEN', side, pendingExitReason: reason, [count]: etfStrategy === 'A' ? 5 : 4,
        });
        expect(engine.evaluate(locked).triggeredEvents).toEqual([]);
      });
    });
  });

  it('复盘按实际参数记录贴线拦截与跳过原因，重复轮询不新建判断，回放与午休不采集', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    const bars = buildEntrySignalBars().map((bar) =>
      bar.minuteIndex >= 26 && bar.minuteIndex < 29 ? { ...bar, price: 1.004 } : bar);
    const input = { ...batch, captureReview: true, symbols: [frame(bars, 'A')] };
    expect(engine.evaluate({ ...input, mode: 'REPLAY' }).decisions).toEqual({});
    expect(engine.evaluate({ ...input, phase: 'LUNCH_BREAK' }).decisions).toEqual({});
    expect(engine.evaluate({ ...input, globalStale: true }).decisions[symbol]).toMatchObject({
      skipped: true, reason: '行情陈旧',
    });
    expect(engine.evaluate(input).decisions[symbol]).toMatchObject({
      config: { etfStrategy: 'A' }, forward: '近三分钟未贴线', closedVwap: 1,
    });
    expect(engine.evaluate(input).decisions).toEqual({});
    const withLog = new FusionStrategyEngine({ enabled: true });
    const plain = new FusionStrategyEngine({ enabled: true });
    const next = { ...input, symbols: [frame(bars, 'D')] };
    const live = withLog.evaluate(next);
    const baseline = plain.evaluate({ ...next, captureReview: false });
    expect(live.triggeredEvents).toEqual(baseline.triggeredEvents);
    expect(live.changedPositions).toEqual(baseline.changedPositions);
    expect(live.decisions[symbol].config.etfStrategy).toBe('D');
    expect(baseline.decisions).toEqual({});
  });

  it.each(['FWD', 'REV'] as const)('%s 同帧仅 D 免贴线，个股及显式 A 忽略 D 默认', (side) => {
    const engine = new FusionStrategyEngine({ enabled: true, etfStrategy: 'D' });
    const rev = side === 'REV';
    const bars = (rev ? buildReverseSignalBars() : buildEntrySignalBars()).map((bar) =>
      bar.minuteIndex >= 26 && bar.minuteIndex < 29 ? { ...bar, price: rev ? 0.996 : 1.004 } : bar
    );
    const input = {
      ...batch, marketContext: rev ? WEAK_MARKET_CTX : OK_MARKET_CTX,
      symbols: [frame(bars), { ...frame(bars, 'A'), symbol: '159915.SZ' },
        { ...frame(bars), symbol: '600519.SH' }],
    };
    const classic = new FusionStrategyEngine({ enabled: true, etfStrategy: 'A' });
    const blocked = classic.evaluate({ ...input, captureReview: true, symbols: [frame(bars)] });
    expect(blocked.triggeredEvents).toEqual([]);
    expect(blocked.decisions[symbol][rev ? 'reverse' : 'forward']).toBe('近三分钟未贴线');
    expect(classic.getPositions()[0].status).toBe('CLOSED');
    const result = engine.evaluate(input);
    expect(result.triggeredEvents).toHaveLength(1);
    expect(result.triggeredEvents[0]).toMatchObject({
      symbol, fusionMeta: { etfStrategy: 'D', tradeSide: side, isEntry: true },
    });
    expect(engine.evaluate(input).triggeredEvents).toHaveLength(0);
    const stopped = engine.evaluate({
      ...input, entryDataReady: false,
      symbols: [{ ...frame(bars, 'A', rev ? 1.03 : 0.97), entryAfterSwitchReady: false }],
    });
    expect(stopped.triggeredEvents[0].fusionMeta).toMatchObject({
      etfStrategy: 'D', exitReason: rev ? 'REV_STOP_LOSS' : 'STOP_LOSS',
    });
    const restart = new FusionStrategyEngine({ enabled: true });
    restart.hydrate(tradeDate, engine.getPositions(), []);
    for (const choice of ['D', 'A', 'D'] as const) {
      const check = restart.evaluate({ ...input, symbols: [frame(buildEntrySignalBars(30), choice)] });
      expect(check.triggeredEvents).toHaveLength(0);
      expect(check.symbolStates[symbol]).toMatchObject({
        availShares: 0, frozenShares: 1, entriesToday: rev ? 0 : 1, revEntriesToday: rev ? 1 : 0,
      });
    }
  });

  it('从 A 切到 D 后原仓仍按 A 平仓，交收后新仓才使用 D', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry(manual);
    engine.updateConfig({ etfStrategy: 'D' });
    const closed = engine.evaluate({ ...batch, symbols: [frame(uniform(29, 1), undefined, 0.97)] });
    expect(closed.triggeredEvents[0].fusionMeta).toMatchObject({
      etfStrategy: 'A', tradeSide: 'FWD', exitReason: 'STOP_LOSS',
    });
    const bars = buildEntrySignalBars().map((bar) =>
      bar.minuteIndex >= 26 && bar.minuteIndex < 29 ? { ...bar, price: 1.004 } : bar);
    const next = { ...batch, tradeDate: '2026-12-28', symbols: [frame(bars)] };
    expect(engine.evaluate(next).triggeredEvents[0].fusionMeta).toMatchObject({
      etfStrategy: 'D', tradeSide: 'FWD', isEntry: true,
    });
    expect(engine.getPositions()[0]).toMatchObject({
      status: 'OPEN', entryDate: next.tradeDate, entryConfig: { etfStrategy: 'D' },
    });
  });

  it('A 标准版开仓后即使改预设、改价、重启和反复切换，连续五根 1.997 也不触发 0.1% 出场', () => {
    const first = new FusionStrategyEngine({ enabled: true });
    first.recordManualEntry({ ...manual, price: 2 });
    first.updateConfig({ preset: 'same_freq', etfStrategy: 'D' });
    const edited = first.recordManualEntry({ ...manual, minuteIndex: 24, price: 2.001 });
    expect(edited).toMatchObject({ entryMinuteIndex: 10, entryConfig: { etfStrategy: 'A', vwapBuf: 0.002 } });
    const engine = new FusionStrategyEngine(first.getConfig());
    engine.hydrate(tradeDate, first.getPositions(), []);
    const bars = makeBars(Array(30).fill(200), () => 1.997, () => 2);
    for (let t = 25; t <= 29; t++) {
      const choice = t % 2 ? 'D' : 'A';
      const result = engine.evaluate({ ...batch, symbols: [frame(bars.slice(0, t + 1), choice)] });
      expect(result.triggeredEvents).toEqual([]);
      expect(result.symbolStates[symbol]).toMatchObject({
        inPosition: true, etfStrategy: 'A', nextEtfStrategy: choice,
      });
    }
  });

  it('D 反 T 深跌反弹在隔夜重启和关闭反 T 开仓开关后仍按 D 接回', () => {
    const first = new FusionStrategyEngine({ enabled: true });
    first.recordManualEntry({ ...manual, side: 'REV', etfStrategy: 'D' });
    first.evaluate({ ...batch, symbols: [frame(uniform(29, 0.96), 'A')] });
    const engine = new FusionStrategyEngine({ enabled: true, etfReverseEnabled: false });
    const next = '2026-12-28';
    engine.hydrate(next, first.getPositions(), []);
    const result = engine.evaluate({ ...batch, tradeDate: next, symbols: [frame(uniform(0, 0.965), 'A')] });
    expect(result.triggeredEvents[0].fusionMeta).toMatchObject({
      etfStrategy: 'D', tradeSide: 'REV', exitReason: 'REV_DEEP_REBOUND',
    });
    expect(getFusionSignalTitle(result.triggeredEvents[0].fusionMeta, 'FUSION_BUY')).toContain('D');
  });

  it('封板顺延中的反 T 切换、改价及重启不改原退出原因，开板只补发一次', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({ ...manual, side: 'REV' });
    const locked = { ...batch, symbols: [frame(uniform(29, 1), 'D', 1.2)] };
    expect(engine.evaluate(locked).triggeredEvents[0].fusionMeta?.limitBlocked).toBe(true);
    engine.recordManualEntry({ ...manual, price: 1.001, etfStrategy: 'D', side: 'REV' });
    const again = new FusionStrategyEngine({ enabled: true, etfStrategy: 'D' });
    again.hydrate(tradeDate, engine.getPositions(), []);
    const unlocked = { ...batch, symbols: [frame(uniform(29, 1), 'D', 1)] };
    expect(again.evaluate(unlocked).triggeredEvents[0].fusionMeta).toMatchObject({
      limitBlocked: false, exitReason: 'REV_STOP_LOSS', etfStrategy: 'A',
    });
    expect(again.evaluate(unlocked).triggeredEvents).toHaveLength(0);
  });

  it('D 高点后计满 15 个交易分钟，跨午休回撤退出', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({ ...manual, etfStrategy: 'D' });
    const tick = (t: number, p: number) => engine.evaluate({
      ...batch, phase: t < 120 ? 'MORNING_SESSION' : 'AFTERNOON_SESSION',
      symbols: [frame(uniform(t, p), 'A')],
    }).triggeredEvents;
    expect(tick(110, 1.03)).toEqual([]);
    for (let t = 111; t < 125; t++) expect(tick(t, 1.01)).toEqual([]);
    expect(tick(125, 1.01)[0].fusionMeta?.exitReason).toBe('TRAILING_DRAWDOWN');
  });

  it('D 缩量新高后连续三根回落才退出，重复轮询不计数', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({ ...manual, etfStrategy: 'D' });
    const bars = makeBars([...Array(15).fill(100), ...Array(19).fill(75)],
      (t) => t === 29 ? 1.01 : 1.008);
    const tick = (t: number) => engine.evaluate({
      ...batch, symbols: [frame(bars.slice(0, t + 1), 'A')],
    }).triggeredEvents;
    for (const t of [29, 30, 30, 31]) expect(tick(t)).toEqual([]);
    expect(tick(32)[0].fusionMeta?.exitReason).toBe('SHRINK_BREAKOUT');
    const gap = new FusionStrategyEngine({ enabled: true });
    gap.recordManualEntry({ ...manual, etfStrategy: 'D' });
    for (const t of [29, 30, 31, 33]) {
      expect(gap.evaluate({
        ...batch, symbols: [frame(bars.slice(0, t + 1), 'A')],
      }).triggeredEvents).toEqual([]);
    }
  });

  it('D 二冲观察 45 分钟，峰值和观察进度不被返回快照修改', () => {
    const engine = new FusionStrategyEngine({ enabled: true });
    engine.recordManualEntry({ ...manual, etfStrategy: 'D' });
    const tick = (t: number, p: number) => engine.evaluate({
      ...batch, symbols: [frame(uniform(t, p), 'A')],
    }).triggeredEvents;
    tick(11, 1.02);
    tick(12, 1.01);
    tick(13, 1.019);
    const copy = engine.getPositions()[0];
    copy.tracking!.probes = [];
    for (let t = 14; t < 58; t++) expect(tick(t, 1.019)).toEqual([]);
    expect(tick(58, 1.019)[0].fusionMeta?.exitReason).toBe('RETEST_45');
  });
});

describe('个股主提醒 · 仅加入高点回落', () => {
  function simulate(last: number, trail: boolean, switchAndRestart = false) {
    let engine = new FusionStrategyEngine({ enabled: true, stockStrategy: trail ? 'stock-trail' : 'stock' });
    const events = [];
    for (let t = 29; t <= 50; t++) {
      if (switchAndRestart && t === 36) {
        engine.updateConfig({ stockStrategy: trail ? 'stock' : 'stock-trail' });
        const positions = engine.getPositions();
        expect(positions[0].entryConfig?.stockStrategy).toBe(trail ? 'stock-trail' : 'stock');
        if (trail) expect(positions[0].tracking).toEqual({ peak: 1.04, peakAt: 35 });
        engine = new FusionStrategyEngine(engine.getConfig());
        engine.hydrate('2026-12-25', positions, []);
      }
      const bars = buildEntrySignalBars(t);
      // 入场之前的高点不参与回撤。30 分钟创新高，35 分钟平高应重置计时。
      bars[12] = { ...bars[12], price: 1.08 };
      for (let j = 30; j <= t; j++) bars[j] = { ...bars[j], price: j === 30 || j === 35 ? 1.04 : j === 50 ? last : 1.02 };
      const bar = bars[t];
      const result = engine.evaluate({
        mode: 'LIVE', phase: 'MORNING_SESSION', tradeDate: '2026-12-25',
        timestampMs: BASE_TS + (t - 29) * 60000, globalStale: false, marketContext: OK_MARKET_CTX,
        symbols: [{ symbol: '603986.SH', name: '测试股', enabled: true, snapshotValid: true,
          price: bar.price, prevClose: 1, minuteIndex: t + 1, cumVolume: bar.cumVolume,
          cumTurnover: bar.cumTurnover, todayBars: bars }],
      });
      for (const e of result.triggeredEvents) {
        expect(e.fusionMeta?.stockStrategy).toBe(trail ? 'stock-trail' : 'stock');
        expect(getFusionSignalTitle(e.fusionMeta, e.eventType!)).toContain(trail ? 'A+#4249 ·' : 'A ·');
        events.push([t, e.eventType, e.fusionMeta?.exitReason]);
      }
    }
    return events;
  }

  it('买点不变，平高满 15 分钟且回撤达到阈值才退出，默认实例不触发', () => {
    const buy = [29, 'FUSION_BUY', null];
    expect(simulate(1.02, false)).toEqual([buy]);
    expect(simulate(1.025, true)).toEqual([buy]);
    expect(simulate(1.02, true)).toEqual([buy, [50, 'FUSION_SELL', 'TRAILING_DRAWDOWN']]);
    expect(simulate(0.97, true)).toEqual([buy, [50, 'FUSION_SELL', 'STOP_LOSS']]);
  });

  it('盘中双向切换及重启均不替换已开仓的退出规则', () => {
    expect(simulate(1.02, true, true)).toEqual([[29, 'FUSION_BUY', null], [50, 'FUSION_SELL', 'TRAILING_DRAWDOWN']]);
    expect(simulate(1.02, false, true)).toEqual([[29, 'FUSION_BUY', null]]);
  });

  it('旧仓按 A 保护。手动新开仓按当前策略，之后切换不重置该笔策略', () => {
    const params = { symbol: '603986.SH', name: '测试股', tradeDate: '2026-12-25',
      price: 1, minuteIndex: 30, nowMs: BASE_TS };
    const engine = new FusionStrategyEngine({ enabled: true, stockStrategy: 'stock-trail', etfStrategy: 'D' });
    const legacy = { ...engine.recordManualEntry(params), entryConfig: undefined };
    engine.hydrate(params.tradeDate, [legacy], []);
    expect(engine.getPositions()[0].entryConfig?.stockStrategy).toBe('stock');
    engine.clearPosition(params.symbol, BASE_TS);
    const entry = engine.recordManualEntry(params);
    expect(entry.entryConfig?.stockStrategy).toBe('stock-trail');
    expect(entry.entryConfig?.etfStrategy).toBeUndefined();
    engine.updateConfig({ stockStrategy: 'stock' });
    expect(engine.recordManualEntry({ ...params, price: 1.01 }).entryConfig?.stockStrategy).toBe('stock-trail');
    expect(engine.recordManualEntry({ ...params, symbol: '588000.SH' }).entryConfig?.etfStrategy).toBe('D');
  });
});
