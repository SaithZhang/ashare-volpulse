/** D 互斥版退出，改编自 harryzhu123 Fusion 12.28 (3dac1c8)。
 * 使用本地闭合分钟和累计份额，直接返回信号，开板顺延及实时止损由主引擎统一处理。
 */
import type { FusionExitReason, FusionRetest, FusionTracking } from '../shared/types';
import type {
  FusionBarPoint, FusionMinuteInput, FusionMinuteResult, FusionRulePosition,
} from './fusionRuleTypes';

const EPS = 1e-10;

/** #4249 的高点回落。只跟踪入场后的峰值，平高也重新等待 15 个交易分钟。 */
export function trackPeakDrawdown(
  state: FusionTracking, entry: number, price: number, clock: number
): boolean {
  if (price >= (state.peak ?? entry)) {
    state.peak = price;
    state.peakAt = clock;
  }
  const high = state.peak ?? entry;
  return high >= entry * 1.005 - EPS && clock - (state.peakAt ?? 0) >= 15 && price <= high * 0.985 + EPS;
}

export function makeProbes(rev: boolean, reference: number, other: number | null): FusionRetest[] {
  const waits: (45 | 60)[] = rev ? [60] : [60, 45];
  return waits.map((wait) => ({
    wait, reference, other, armed: false, start: null, extreme: 0, total: 0, count: 0,
  }));
}

// sign=1 跟踪二冲，sign=-1 跟踪二探。观察期间即使突破也不提前重置。
function retest(
  probe: FusionRetest, sign: number, t: number, price: number, vwap: number, ratio: number | null
): boolean {
  if (probe.start === null) {
    if (sign * (price - probe.reference) >= 0) {
      probe.reference = probe.other = price;
      probe.armed = false;
      return false;
    }
    if (probe.other === null || sign * (price - probe.other) < 0) probe.other = price;
    const point = sign > 0 ? probe.other : price;
    if (sign * (probe.reference - point) / probe.reference >= 0.005) probe.armed = true;
    const near = sign * (price - probe.reference * (1 - sign * 0.002)) >= 0;
    const turn = sign * (price - probe.other) / probe.other >= 0.003 && sign * (price - vwap) >= 0;
    if (probe.armed && (near || turn)) {
      probe.start = t;
      probe.extreme = price;
      probe.total = ratio ?? 1;
      probe.count = 1;
    }
    return false;
  }
  if (sign * (price - probe.extreme) > 0) probe.extreme = price;
  if (ratio !== null) {
    probe.total += ratio;
    probe.count++;
  }
  if (t - probe.start < probe.wait) return false;
  const held = sign * (probe.extreme - probe.reference * (1 + sign * 0.001)) <= 0;
  if (held && probe.total <= probe.count) return true;
  if (sign * (probe.extreme - probe.reference) > 0) probe.reference = probe.extreme;
  probe.start = null;
  probe.armed = false;
  probe.other = price;
  return false;
}

function minuteVolume(bars: ReadonlyMap<number, FusionBarPoint>, t: number): number {
  const bar = bars.get(t);
  if (!bar) return NaN;
  return bar.cumVolume - (t === 0 ? 0 : (bars.get(t - 1)?.cumVolume ?? NaN));
}

function shrankAtHigh(bars: ReadonlyMap<number, FusionBarPoint>, t: number): boolean {
  if (t < 29) return false;
  let prior = 0;
  let recent = 0;
  for (let k = t - 29; k <= t; k++) {
    const volume = minuteVolume(bars, k);
    if (!Number.isFinite(volume) || volume < 0) return false;
    if (k < t - 14) prior += volume;
    else recent += volume;
  }
  return prior > 0 && recent <= prior * 0.75 + EPS;
}

function dayExtreme(bars: ReadonlyMap<number, FusionBarPoint>, end: number, rev: boolean): number {
  let extreme = rev ? Infinity : -Infinity;
  for (const [k, b] of bars) {
    if (k <= end && b.price > 0 && Number.isFinite(b.price)) {
      extreme = rev ? Math.min(extreme, b.price) : Math.max(extreme, b.price);
    }
  }
  return Number.isFinite(extreme) ? extreme : NaN;
}

export function advanceEnhancedMinute(
  position: Readonly<FusionRulePosition>, input: FusionMinuteInput
): FusionMinuteResult {
  if (input.hasPriorityExit) return { exitReason: null, state: {} };
  // 探针数组会在观察期内更新，不能与输入快照共享引用。
  const row = { ...position, tracking: structuredClone(position.tracking) };
  const { tradeDate, bar, bars, vwap, curRoll5, mktCumSlope5d } = input;
  const exitReason = enhancedExit(
    row, tradeDate, bar, new Map(bars.map((b) => [b.minuteIndex, b])),
    vwap ?? NaN, curRoll5, mktCumSlope5d
  );
  const { tracking, entryDayMaxPrice, entryDayMinPrice, seenAboveVwap, seenBelowVwap,
    aboveVwapCount, belowVwapCount } = row;
  return { exitReason, state: {
    tracking, entryDayMaxPrice, entryDayMinPrice, seenAboveVwap, seenBelowVwap,
    aboveVwapCount, belowVwapCount,
  } };
}

// 兼容原有原地推进函数；纯策略入口只向它传入独立副本。
export function enhancedExit(
  row: FusionRulePosition, date: string, bar: FusionBarPoint,
  bars: ReadonlyMap<number, FusionBarPoint>, vwap: number, ratio: number | null,
  slope: number | null
): FusionExitReason | null {
  const state = (row.tracking ??= {});
  const entry = row.entryPrice!;
  const rev = row.side === 'REV';
  const sign = rev ? -1 : 1;
  const { minuteIndex: t, price } = bar;
  // 行情断档后上一段不能计入“连续”确认，保留持仓与已知峰值。
  if (row.lastEvalDate === date && row.lastEvalMinuteIndex !== null && t > row.lastEvalMinuteIndex + 1) {
    row.aboveVwapCount = row.belowVwapCount = state.retraces = 0;
  }
  const first = date === row.entryDate;
  const clock = row.holdTradingDays * 240 + t;
  const force = t >= 234 && !first;
  const forcedReason = rev ? 'REV_NEXT_DAY_FORCE_T1' : 'NEXT_DAY_FORCE_T1';

  if (!Number.isFinite(price) || price <= 0) {
    row.aboveVwapCount = row.belowVwapCount = state.retraces = 0;
    return force ? forcedReason : null;
  }
  row.entryDayMaxPrice = Math.max(row.entryDayMaxPrice ?? entry, price);
  row.entryDayMinPrice = Math.min(row.entryDayMinPrice ?? entry, price);
  const seen = rev ? 'seenBelowVwap' : 'seenAboveVwap';
  const confirms = rev ? 'aboveVwapCount' : 'belowVwapCount';
  row[seen] ||= sign * (price - vwap) >= 0;
  row[confirms] = sign * (price - vwap * (1 - sign * 0.002)) < 0 ? row[confirms] + 1 : 0;
  if (sign * (price / entry - 1) <= -0.02) return rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
  const grace = first ? row[seen] && t - (row.entryMinuteIndex ?? 0) >= 15 : t >= 10;
  if (row[confirms] >= 5 && grace) return rev ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK';

  const probes = state.probes ??= makeProbes(rev, (rev ? row.refLow : row.refHigh) ?? entry, entry);
  for (const probe of probes) {
    if (retest(probe, sign, t, price, vwap, ratio)) {
      if (rev) return 'REV_T1_NO_NEW_LOW';
      return probe.wait === 45 ? 'RETEST_45' : 'ACT15_T1_NO_NEW_HIGH';
    }
  }
  if (t >= 120 && slope !== null && sign * slope <= -0.01) {
    const extreme = dayExtreme(bars, 119, rev);
    if (sign * (price - extreme * (1 - sign * 0.001)) >= 0) {
      return rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL';
    }
  }
  if (force) return forcedReason;

  const peak = state.peak ?? entry;
  if (rev) {
    state.peak = Math.min(peak, price);
    return state.peak <= entry * 0.965 + EPS && price >= state.peak * 1.004 - EPS
      ? 'REV_DEEP_REBOUND' : null;
  }

  // 严格新高才重算成交份额。平高仅重置移动止盈的 15 分钟时钟。
  if (price > peak + EPS) {
    state.retraces = 0;
    state.shrinkAt = first && price >= entry * 1.005 - EPS && shrankAtHigh(bars, t) ? t : undefined;
  }
  if (trackPeakDrawdown(state, entry, price, clock)) return 'TRAILING_DRAWDOWN';
  const high = state.peak ?? entry;
  // 缩量新高后，连续 3 根回落，最迟取 14:54 这根闭合分钟。
  if (first && state.shrinkAt !== undefined && t - state.shrinkAt <= 30 && t < 235) {
    state.retraces = price <= high * 0.999 + EPS ? (state.retraces ?? 0) + 1 : 0;
    if (state.retraces >= 3) return 'SHRINK_BREAKOUT';
  }
  return null;
}
