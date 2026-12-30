import {
  computeAshareLimitPrices, computeBarVwap, computeEtfRoll5Series,
  type FusionBarPoint, type FusionMarketContext, type FusionSymbolEvaluationInput,
} from '../../core/fusionStrategyEngine';
import type { FusionTradeSide } from '../../shared/types';
import parameters from './journalV3.parameters.json';

export type V3Id = keyof typeof parameters;
export const v3Experiments = (Object.keys(parameters) as V3Id[]).map(id => ({
  id, displayName: '588000 ' + id, version: 'd7508da-1', defaultEnabled: false,
  scope: 'etf_dual_t_mutex', native: 'V3', source: 'harryzhu123/d7508da #' + parameters[id].id,
} as const));

type Source = 'A' | 'B' | 'C';
interface Signal {
  signalDate: string;
  signalMinuteIndex: number;
  reason: string;
}
interface Order extends Signal { side: FusionTradeSide; source: Source }
export interface V3Fill extends Order {
  kind: 'OPEN' | 'CLOSED';
  price: number;
  minuteIndex: number;
  stopLossPrice: number;
}
interface Probe {
  high: number;
  low?: number;
  watch?: { start: number; max: number; sum: number; count: number };
}
interface Position {
  side: FusionTradeSide;
  source: Source;
  entryDate: string;
  entryMinuteIndex: number;
  entryPrice: number;
  entryVwap: number;
  days: number;
  peak: number;
  peakAt: number;
  high: number;
  seen: boolean;
  count: number;
  threshold?: number;
  shrinkAt?: number;
  retraces: number;
  probe: Probe;
  pending?: Signal;
  shrink?: Signal;
}
export interface V3State {
  id: string;
  date: string;
  minute: number;
  available: number;
  frozen: number;
  opened: FusionTradeSide[];
  order?: Order;
  position?: Position;
}
export interface V3Input {
  id: string;
  item: FusionSymbolEvaluationInput;
  tradeDate: string;
  marketContext: FusionMarketContext;
  enabled?: boolean;
  etfReverseEnabled?: boolean;
  state?: V3State;
  openPrice?: number | null;
  closedMinute: number | null;
  previousCloseBar?: { tradeDate: string; price: number } | null;
}
export interface V3Result { state: V3State; fill?: V3Fill; reason?: string }

export function cancelV3Order(state: V3State): V3State {
  return { ...state, order: undefined };
}

// 调用方先核对 runId 和 positionId。中止不成交、不恢复可卖额度，也不抹去次数。
export function resetV3(state: V3State): V3State {
  return { ...cancelV3Order(state), position: undefined };
}

type Rules = typeof parameters[V3Id];
type Bars = readonly FusionBarPoint[];
const positive = (value: number | null | undefined): value is number =>
  value != null && Number.isFinite(value) && value > 0;
const shares = (bars: Bars, t: number) => bars[t].cumVolume - (t ? bars[t - 1].cumVolume : 0);
const vwap = (b: FusionBarPoint) => computeBarVwap(b.price, b.cumTurnover, b.cumVolume);
const direction = (side: FusionTradeSide) => side === 'FWD' ? 1 : -1;

// 从完整前缀识别当天首次修复。即使迟加入，也不把第二次修复当成首次。
function repair(bars: Bars, open: number, prev: number): Source | undefined {
  const t = bars.length - 1;
  const gap = 1 - open / prev;
  const gapDay = gap >= 0.01 - 1e-12 && gap < 0.025 - 1e-12;
  if (!gapDay && (open < prev || t > 22)) return;
  let low = open;
  let lowAt = -1;
  let hit: number | undefined;
  for (let i = 0; i <= t; i++) {
    const p = bars[i].price;
    if (p < low) {
      low = p;
      lowAt = i;
    }
    if (p >= open || shares(bars, i) <= 0) continue;
    if (gapDay) {
      if (i - lowAt >= 2) return i === t ? 'B' : undefined;
      continue;
    }
    if (i < 18 && p <= open * 0.99375 + 1e-12) hit ??= i;
    if (hit === undefined || i < 5 || i > hit + 5 || p < low * 1.002 - 1e-12) continue;
    const recent = bars[i].cumVolume - bars[i - 3].cumVolume;
    const prior = bars[i - 3].cumVolume - (bars[i - 6]?.cumVolume ?? 0);
    if (prior > 0 && recent > prior) return i === t ? 'C' : undefined;
  }
}

function ordinary(bars: Bars, ratios: Map<number, number>, avg: number, market: FusionMarketContext,
  rules: Rules): FusionTradeSide | undefined {
  const t = bars.length - 1;
  const jump = market.mktProjJumpYi5;
  if (market.source === 'unavailable' || jump == null || !Number.isFinite(jump)) return;
  const rev = jump < 0;
  if (rev ? t < 29 || t > 179 || market.revRl2BullBlocked : t < 24 || t > 209 || market.rl2Blocked) return;
  const sign = rev ? -1 : 1;
  const r = rev ? rules.reverse : rules.forward;
  const p = bars[t].price;
  const distance = sign * (p / avg - 1) * 10000;
  const momentum = sign * (p / bars[t - 5].price - 1) * 10000;
  if (distance < r.min_distance_bp || distance > r.max_distance_bp ||
      momentum < r.min_momentum_bp || sign * jump < r.min_projection_yi) return;
  const v = rules.volume;
  const now = ratios.get(t);
  const old = ratios.get(t - 5);
  if (now === undefined || old === undefined || now + 1e-12 < (rev ? v.reverse_min : 0) ||
      now > v.cap + 1e-12 || now - old + 1e-12 < v.min_increase) return;
  for (let i = t - 1; i >= t - 10; i--) {
    if ((ratios.get(i) ?? Infinity) <= v.prior_max) return rev ? 'REV' : 'FWD';
  }
}

function retest(probe: Probe, t: number, price: number, avg: number, ratio: number | undefined, wait: number) {
  const w = probe.watch;
  if (w) {
    w.max = Math.max(w.max, price);
    if (ratio !== undefined) {
      w.sum += ratio;
      w.count++;
    }
    if (t - w.start < wait) return false;
    if (w.max <= probe.high * 1.001 && w.sum <= w.count) return true;
    probe.high = Math.max(probe.high, w.max);
    probe.low = price;
    delete probe.watch;
  } else if (price >= probe.high) {
    probe.high = probe.low = price;
  } else {
    probe.low = Math.min(probe.low ?? price, price);
    if (probe.low <= probe.high * 0.995 &&
        (price >= probe.high * 0.998 || (price >= probe.low * 1.003 && price >= avg))) {
      probe.watch = { start: t, max: price, sum: ratio ?? 1, count: 1 };
    }
  }
  return false;
}

function stopPrice(pos: Position, rules: Rules) {
  const bp = pos.source === 'A' ? rules.exit.stop_bp : 200;
  return pos.entryPrice * (1 - direction(pos.side) * bp / 10000);
}

function exit(pos: Position, rules: Rules, bars: Bars, avg: number, ratio: number | undefined,
  slope: number | null, date: string): string | undefined {
  const { price, minuteIndex: t } = bars[bars.length - 1];
  const rev = pos.side === 'REV';
  const sign = direction(pos.side);
  const a = pos.source === 'A' ? rules.exit : undefined;
  const clock = pos.days * 240 + t;
  pos.high = Math.max(pos.high, price);
  pos.seen ||= sign * (price - avg) >= 0;
  const line = avg * (1 - sign * (a?.vwap_buffer_bp ?? 20) / 10000);
  pos.count = sign * (price - line) < 0 ? pos.count + 1 : 0;
  if (sign * (price - stopPrice(pos, rules)) <= 1e-10) return rev ? 'REV_STOP_LOSS' : 'STOP_LOSS';
  const ready = pos.days ? t >= 10 : pos.seen && t - pos.entryMinuteIndex >= (a?.grace ?? 15);
  const base = a?.confirmations ?? 5;
  if (ready && pos.count >= base) {
    const trend = !pos.days && sign * (avg / pos.entryVwap - 1) > 1e-10;
    pos.threshold ??= trend ? a?.trend_confirmations ?? (pos.source === 'C' ? 15 : 5) : base;
    if (pos.count >= pos.threshold) return rev ? 'REV_RECLAIM_VWAP' : 'ACT15_T2_VWAP_BREAK';
  }
  if (!rev && retest(pos.probe, t, price, avg, ratio, a ? 60 : 45))
    return a ? 'ACT15_T1_NO_NEW_HIGH' : 'RETEST_45';
  if (a && t >= 120 && slope != null && Number.isFinite(slope) && sign * slope <= -0.01) {
    const morning = bars.slice(0, 120).map(b => b.price);
    const extreme = rev ? Math.min(...morning) : Math.max(...morning);
    if (sign * (price - extreme * (1 - sign * 0.001)) >= 0)
      return rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL';
  }
  if (pos.days && t >= 234) return rev ? 'REV_NEXT_DAY_FORCE_T1' : 'NEXT_DAY_FORCE_T1';
  if (rev) {
    pos.peak = Math.min(price, pos.peak);
    if (pos.peak <= pos.entryPrice * (1 - rules.exit.reverse_drop_bp / 10000) + 1e-10 &&
        price >= pos.peak * (1 + rules.exit.reverse_bounce_bp / 10000) - 1e-10) return 'REV_DEEP_REBOUND';
    return;
  }
  if (price > pos.peak + 1e-10) {
    pos.retraces = 0;
    delete pos.shrinkAt;
    if (!pos.days && t >= 29 && price >= pos.entryPrice * 1.005 - 1e-10) {
      const mid = bars[t - 15].cumVolume;
      const prior = mid - (bars[t - 30]?.cumVolume ?? 0);
      if (prior > 0 && bars[t].cumVolume - mid <= prior * 0.75) pos.shrinkAt = t;
    }
  }
  if (price >= pos.peak) {
    pos.peak = price;
    pos.peakAt = clock;
  }
  if (pos.peak >= pos.entryPrice * (1 + (a?.trail_activation_bp ?? 50) / 10000) - 1e-10 &&
      clock - pos.peakAt >= (a?.trail_wait ?? 15) &&
      price <= pos.peak * (1 - (a?.trail_drawdown_bp ?? 150) / 10000) + 1e-10) return 'TRAILING_DRAWDOWN';
  if (pos.shrinkAt !== undefined && t - pos.shrinkAt <= 30 && t < 235) {
    pos.retraces = price <= pos.peak * 0.999 + 1e-10 ? pos.retraces + 1 : 0;
    if (pos.retraces >= 3)
      pos.shrink ??= { signalDate: date, signalMinuteIndex: t, reason: 'SHRINK_BREAKOUT' };
  }
}

function settle(state: V3State, date: string, prev: number, prior: V3Input['previousCloseBar']) {
  const pos = state.position;
  if (pos) {
    if (prior?.tradeDate === state.date && positive(prior.price) && prev !== prior.price) {
      const scale = prev / prior.price;
      pos.entryPrice *= scale;
      pos.entryVwap *= scale;
      pos.peak *= scale;
      pos.high *= scale;
    }
    pos.days++;
    pos.count = pos.retraces = 0;
    pos.seen = false;
    pos.probe = { high: pos.high };
    delete pos.shrinkAt;
    delete pos.shrink;
  }
  // 中止没有真实反向成交。无仓换日统一恢复一份，持仓换日才按实际冻结交收。
  state.available = pos ? state.available + state.frozen : 1;
  state.frozen = 0;
  state.opened = [];
  delete state.order;
  state.date = date;
  state.minute = -1;
}

/** 一次只消费末根已闭合分钟。更早的前缀仅用于算特征，不重演订单。 */
export function evaluateV3(input: V3Input): V3Result {
  const { id, item, tradeDate: date, openPrice, marketContext: market } = input;
  const initial: V3State = input.state ?? { id, date: '', minute: -1, available: 1, frozen: 0, opened: [] };
  const skip = (reason: string) => ({ state: initial, reason });
  if (!Object.hasOwn(parameters, id) || id !== initial.id || item.symbol !== '588000.SH')
    return skip('V3 实验或标的不匹配');
  const enabled = input.enabled === true;
  if (!enabled && !initial.position) return { state: cancelV3Order(initial), reason: '实验关闭' };
  const bars = item.todayBars;
  const bar = bars.at(-1);
  const prev = item.prevClose;
  if (!bar || !item.snapshotValid || !positive(prev) || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return skip('缺有效闭合行情或前收');
  const { minuteIndex: t, price } = bar;
  if (date < initial.date || (date === initial.date && t <= initial.minute)) return { state: initial };
  if (input.closedMinute !== t || t !== bars.length - 1 || t > 239 ||
      bars.some((b, i) => b.minuteIndex !== i || !positive(b.price) || !Number.isFinite(b.cumVolume) ||
        !Number.isFinite(b.cumTurnover) || shares(bars, i) < 0 || b.cumTurnover < (bars[i - 1]?.cumTurnover ?? 0)))
    return skip('闭合分钟未对齐或量额不完整');
  const avg = vwap(bar);
  if (!avg) return skip('累计均价无效');
  const rules = parameters[id as V3Id];
  const state = structuredClone(initial);
  if (state.date !== date) settle(state, date, prev, input.previousCloseBar);
  const pos = state.position;
  if (pos && t > state.minute + 1) {
    pos.count = pos.retraces = 0;
    pos.probe = { high: pos.high };
  }
  state.minute = t;
  const { limitUp, limitDown } = computeAshareLimitPrices(item.symbol, prev);
  const tradable = (buy: boolean) => t !== 237 && t !== 238 && shares(bars, t) > 0 &&
    (buy ? price < limitUp! - 1e-6 : price > limitDown! + 1e-6);
  const order = state.order;
  delete state.order;
  if (order && enabled && (order.side === 'FWD' || input.etfReverseEnabled === true) &&
      order.signalDate === date && order.signalMinuteIndex + 1 === t &&
      state.available > 0 && !state.opened.includes(order.side) && !pos && tradable(order.side === 'FWD')) {
    const prior = bars[t - 1];
    const priorAvg = vwap(prior);
    if (!priorAvg) return { state, reason: '信号分钟均价缺失' };
    const { source, side } = order;
    if (side === 'FWD') state.frozen++;
    else state.available--;
    state.opened.push(side);
    state.position = {
      source, side, entryDate: date, entryMinuteIndex: t, entryPrice: price, entryVwap: avg,
      days: 0, peak: price, peakAt: t, high: Math.max(price, prior.price),
      seen: direction(side) * (prior.price - priorAvg) >= 0, count: 0, retraces: 0,
      probe: { high: Math.max(...bars.map(b => b.price)), low: price },
    };
    return { state, fill: { ...order, kind: 'OPEN', price, minuteIndex: t,
      stopLossPrice: stopPrice(state.position, rules) } };
  }

  const ratios = computeEtfRoll5Series(bars);
  let fill: V3Fill | undefined;
  if (pos) {
    const { side, source } = pos;
    if (t > 235) delete pos.shrink;
    const due = pos.shrink ?? pos.pending;
    if (due && (side === 'REV' || state.available > 0) && tradable(side === 'REV')) {
      fill = { ...due, source, side, kind: 'CLOSED', price, minuteIndex: t, stopLossPrice: stopPrice(pos, rules) };
      if (side === 'REV') state.frozen++;
      else state.available--;
      delete state.position;
    } else {
      if (!pos.pending) {
        const reason = exit(pos, rules, bars, avg, ratios.get(t), market.mktCumSlope5d, date);
        if (reason) pos.pending = { signalDate: date, signalMinuteIndex: t, reason };
      }
      if (t >= 235) delete pos.shrink;
      return { state };
    }
  }
  if (!enabled || !state.available || t === 239) return { state, fill };
  if (!positive(openPrice)) return { state, fill, reason: '缺正式开盘价，无法判定修复优先级' };
  const branch = repair(bars, openPrice, prev);
  const side = branch ? 'FWD' : ordinary(bars, ratios, avg, market, rules);
  if (side && (side === 'FWD' || input.etfReverseEnabled === true) && !state.opened.includes(side)) {
    state.order = { side, source: branch ?? 'A', signalDate: date, signalMinuteIndex: t,
      reason: branch === 'B' ? '低开修复' : branch === 'C' ? '急跌修复' : side === 'REV' ? '普通反T' : '普通正T' };
  }
  return { state, fill };
}
