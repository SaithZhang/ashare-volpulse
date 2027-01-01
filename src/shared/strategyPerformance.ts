import type { FusionTradeSide } from './types';

export interface PerformanceVersion { strategyId: string; version: string }
export interface PerformanceCosts {
  quantity: number;
  /** 小数费率，双边各收一次 */
  commissionRate: number;
  minimumCommission: number;
  sellRate: number;
  slippageTicks: 0 | 1 | 2;
}
export interface StrategyPerformanceQuery {
  symbol: string;
  versions: PerformanceVersion[];
  baseline?: PerformanceVersion;
  period: 'today' | '5d' | '20d' | 'all' | 'custom';
  startDate?: string;
  endDate?: string;
  mode: 'common' | 'native';
  costs?: Partial<PerformanceCosts>;
}
export interface PerformanceTrade {
  positionId: string;
  side: FusionTradeSide;
  status: 'OPEN' | 'CLOSED' | 'RESET';
  entryAt: number;
  endAt: number | null;
  entryPrice: number;
  syncBasis?: number;
  adjustedEntry: number | null;
  endPrice: number | null;
  overnightCount: number | null;
  gross: number | null;
  cost: number | null;
  net: number | null;
  minuteNet: number | null;
  maxFloatingLoss?: number | null;
  maxDrawdown?: number | null;
  giveback?: number | null;
  soldEarly?: number | null;
  included: boolean;
  reason: string | null;
}
export interface PerformanceDay {
  date: string;
  minutes: number;
  commonMinutes: number;
  gaps: number;
  resets: number;
  closedCount: number;
  realizedNet: number | null;
  floating: number | null;
  incrementalNet: number | null;
}
export interface PerformanceRow extends PerformanceVersion {
  execution: string;
  minutes: number;
  gaps: number;
  resets: number;
  closedCount: number;
  openCount: number;
  overnightCount: number | null;
  /** 平仓日归属整笔，胜率为 0..1 */
  gross: number | null;
  net: number | null;
  cost: number | null;
  winRate: number | null;
  profitLossRatio: number | null;
  minuteNet: number | null;
  floating: number | null;
  incrementalNet: number | null;
  hold: number | null;
  vsHold: number | null;
  vsBaseline: number | null;
  /** 以下均为非负损失金额 */
  soldEarly: number | null;
  giveback: number | null;
  maxFloatingLoss: number | null;
  maxDrawdown: number | null;
  days: PerformanceDay[];
  trades: PerformanceTrade[];
  warnings: string[];
}
export interface StrategyPerformanceReport {
  symbol: string;
  asOf: string;
  dates: string[];
  mode: 'common' | 'native';
  baseline: PerformanceVersion;
  costs: PerformanceCosts;
  tickSize: number;
  commonMinutes: number;
  rows: PerformanceRow[];
  warnings: string[];
}

export function isPerformanceDate(x: unknown): x is string {
  return typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) &&
    Number.isFinite(Date.parse(x)) && new Date(x).toISOString().startsWith(x);
}

export function isStrategyPerformanceQuery(value: unknown): value is StrategyPerformanceQuery {
  const q = value as StrategyPerformanceQuery;
  const valid = (v: PerformanceVersion) => v && [v.strategyId, v.version].every(x =>
    typeof x === 'string' && x.length > 0 && x.length <= 100 && x.trim() === x);
  if (!q || typeof q.symbol !== 'string' || !/^\d{6}\.(SH|SZ)$/.test(q.symbol) ||
      !Array.isArray(q.versions) || !q.versions.length || q.versions.length > 64 ||
      !Array.from(q.versions).every(valid) || (q.baseline !== undefined && !valid(q.baseline)) ||
      !['today', '5d', '20d', 'all', 'custom'].includes(q.period) ||
      !['common', 'native'].includes(q.mode)) return false;
  if (q.period === 'custom' && (!isPerformanceDate(q.startDate) || !isPerformanceDate(q.endDate) ||
      q.startDate > q.endDate)) return false;
  const c = q.costs;
  if (c === undefined) return true;
  return !!c && typeof c === 'object' && !Array.isArray(c) && Object.entries(c).every(([k, n]) =>
    Number.isFinite(n) && n >= 0 && (k === 'quantity' ? Number.isInteger(n) && n > 0 && n <= 1e9 :
      k === 'commissionRate' || k === 'sellRate' ? n <= 1 :
      k === 'minimumCommission' ? n <= 1e6 : k === 'slippageTicks' && [0, 1, 2].includes(n)));
}
