import { isExchangeFundSymbol } from '../../../shared/constants';
import type { ComparisonChoice, ReplayFusionSignal, ReplayNativeStrategy, StrategyComparison, SymbolEnergySnapshot } from '../../../shared/types';
import { formatClockTime, formatPrice } from '../utils/format';

export type Pair = [ComparisonChoice, ComparisonChoice];
export type Selection = { stock: Pair; etf: Pair };
export const defaults: Selection = { stock: ['stock', 'stock-trail'], etf: ['D', 'A'] };
const names = { stock: 'A 原版', 'stock-trail': 'A+#4249', A: '策略 A', D: '策略 D', current: '按自选' };

export function choiceName(choice: ComparisonChoice, data?: StrategyComparison) {
  return names[choice as ReplayNativeStrategy] ??
    data?.plugins.find(p => 'plugin:' + p.id === choice)?.name ?? '插件不可用';
}

export function validPair(value: unknown, group: keyof Selection): value is Pair {
  return Array.isArray(value) && value.length === 2 && value[0] !== value[1] &&
    value.every(v => typeof v === 'string' && (defaults[group].some(c => c === v) || v === 'current' ||
      (v.startsWith('plugin:') && v.length > 7 && v.length <= 160)));
}

/** 两个槽位选择同一项时对调，始终保留两套不同的策略。 */
export function replaceChoice(pair: Pair, slot: number, choice: ComparisonChoice): Pair {
  if (pair[1 - slot] === choice) return [pair[1], pair[0]];
  return slot === 0 ? [choice, pair[1]] : [pair[0], choice];
}

export interface Point {
  key: string;
  minute: number;
  time: string;
  side: 'B' | 'S';
  price?: number;
  reason: string;
  entry?: boolean;
  reverse?: boolean;
}

export interface Lane {
  name: string;
  points: Point[];
  carry: number;
  plugin?: boolean;
}

function fusionPoints(signals: ReplayFusionSignal[], symbol: string, data: StrategyComparison, id: string) {
  const points: Point[] = [];
  for (const s of signals) {
    const m = s.fusionMeta;
    if (s.tradeDate !== data.tradeDate || s.symbol !== symbol || m.limitBlocked || s.minuteIndex >= data.step) continue;
    const buy = m.action === 'BUY';
    const reverse = m.tradeSide === 'REV';
    points.push({
      key: id + ':' + symbol + ':' + s.createdAt + ':' + s.id, minute: s.minuteIndex,
      time: formatClockTime(s.createdAt), side: buy ? 'B' : 'S', price: m.triggerPrice,
      entry: m.isEntry ?? (reverse ? !buy : buy), reverse, reason: m.ruleSummary,
    });
  }
  return points.sort((a, b) => a.minute - b.minute || a.time.localeCompare(b.time));
}

function simulation(choice: ComparisonChoice, symbol: string, data: StrategyComparison): Lane {
  const name = choiceName(choice, data);
  const state = data.native[choice as ReplayNativeStrategy];
  if (state) {
    const carried = state.carried.find(s => s.symbol === symbol);
    return {
      name, points: fusionPoints(state.signals, symbol, data, choice),
      carry: carried ? (carried.fusionMeta.tradeSide === 'REV' ? -1 : 1) : 0,
    };
  }
  const points: Point[] = [];
  for (const s of data.markers) {
    if ('plugin:' + s.pluginId !== choice || s.symbol !== symbol || s.stepIndex > data.step) continue;
    const side = (s.chartMarker?.label ?? s.tag).trim().toUpperCase();
    if (side !== 'B' && side !== 'S') continue;
    points.push({ key: choice + ':' + symbol + ':' + s.stepIndex + ':' + s.ruleKey,
      minute: s.minuteIndex, time: formatClockTime(s.timestampMs), side,
      price: s.chartMarker?.price, reason: s.message });
  }
  return { name, points: points.sort((a, b) => a.minute - b.minute), carry: 0, plugin: true };
}

export function holding(lane: Lane, minute = 240) {
  let direction = lane.carry;
  for (const point of lane.points) {
    if (point.minute > minute) break;
    direction = point.entry ? (point.reverse ? -1 : 1) : 0;
  }
  return direction;
}

export function differs(a: Lane, b: Lane, minute = 240) {
  // JS 没有正反 T、成交或平仓语义，只比较最近 B/S，不猜测持仓。
  if (a.plugin || b.plugin) {
    const last = (l: Lane) => l.points.filter(p => p.minute <= minute).at(-1)?.side;
    return last(a) !== last(b);
  }
  return holding(a, minute) !== holding(b, minute);
}

export function comparisonRow(item: SymbolEnergySnapshot, selected: Selection, data: StrategyComparison, recorded: ReplayFusionSignal[]) {
  const group: keyof Selection = isExchangeFundSymbol(item.symbol) ? 'etf' : 'stock';
  const actual: Lane = { name: '实际提醒', carry: 0, points: fusionPoints(recorded, item.symbol, data, 'actual') };
  const [a, b] = selected[group].map(c => simulation(c, item.symbol, data));
  return { item, group, lanes: [actual, a, b], difference: differs(a, b) };
}

export type CompareRow = ReturnType<typeof comparisonRow>;

/** 只在同一笔独立模拟的正 T 开仓可核对时比较卖点，不与实际提醒配对。 */
export function exitComparison({ item, lanes: [, a, b] }: CompareRow) {
  const entry = (l: Lane) => l.points.filter(p => p.entry && !p.reverse).at(-1);
  const x = entry(a), y = entry(b);
  if (!x || !y || x.minute !== y.minute || x.price !== y.price) return null;
  const sa = a.points.at(-1)!, sb = b.points.at(-1)!;
  const sold = (p: Point) => p.side === 'S' && !p.entry && !p.reverse && p.price != null;
  if (sold(sa) && sold(sb) && sa.minute !== sb.minute) {
    const [first, second, lane] = sa.minute < sb.minute ? [sa, sb, a] : [sb, sa, b];
    const delta = first.price! - second.price!;
    return lane.name + ' 早卖 ' + (second.minute - first.minute) + ' 分钟 · 信号价差 ' +
      (delta > 0 ? '+' : '') + delta.toFixed(isExchangeFundSymbol(item.symbol) ? 3 : 2) + ' 元';
  }
  if (sold(sa) !== sold(sb)) {
    const [out, other] = sold(sa) ? [sa, b] : [sb, a];
    const prices = item.todaySeries.filter(v => v.minuteIndex >= x.minute - 1 && v.minuteIndex < out.minute && v.price > 0);
    if (!prices.length) return other.name + ' 仍持有';
    const peak = Math.max(...prices.map(v => v.price));
    return '入场后高点 ' + formatPrice(peak, item.symbol) + ' · 回落 ' +
      ((1 - out.price! / peak) * 100).toFixed(2) + '% · ' + other.name + ' 仍持有';
  }
  return null;
}
