/**
 * Fusion 做 T 实时策略纯领域引擎（零 Electron、零 DOM、零 IO、零系统时钟依赖）
 *
 * 按标的类别严格自动分流：
 * 1. 场内 ETF（isExchangeFundSymbol）→ `etf_dual_t_mutex`：
 *    桌面版保留近三分钟贴均价线条件，回测对照使用 scripts/etf_dual_t_mutex.py --prox3，
 *    单户 1 份底仓 + 1 份现金口径运行「正 T（fusion_high_avg_ref）+ 反 T（rev_mirror_t1）」互斥联合与 T+1 交收。
 * 2. A 股个股（isAShareStockSymbol）→ `fusion_high_avg_ref`：
 *    严格对齐 docs/fusion-high-avg-ref-strategy.md 与 scripts/fusion_high_avg_ref.py，仅运行纯正 T（严禁反 T 卖开）。
 * 3. 其他代码（如指数）→ 跳过评估。
 *
 * 因果与实时防抖保证：
 * - 分钟级入场与 T1/T2/T3/T+1 状态推进严格只使用最新已闭合分钟 closedBar，同一闭合分钟多次 3 秒轮询绝不重复计数；
 * - 硬止损（正 T -2%、反 T 涨 +2% 防卖飞）及涨跌停开板顺延补发均允许逐 tick 即时触发。
 */

import { enhancedExit, makeProbes } from './fusionEnhancedExit';
import { isAShareStockSymbol, isExchangeFundSymbol } from '../shared/constants';
import type {
  AlertEventInput,
  AlertEventType,
  CollectorMode,
  EtfStrategy,
  FusionAlertMeta,
  FusionExitReason,
  FusionMarketFilterMode,
  FusionOvernightGate,
  FusionPositionRow,
  FusionStrategyConfig,
  FusionStrategyId,
  FusionStrategyPreset,
  FusionSymbolLiveState,
  FusionTradeSide,
} from '../shared/types';
import {
  DEFAULT_PREDICTION_PRIOR_STRENGTH,
  type IntradayPredictionProfile,
  type MinuteTurnoverPoint,
} from './energyEngine';
import type { MarketPhase } from './tradingClock';

/** 冠军默认配置（个股 fusion_high_avg_ref / ETF etf_dual_t_mutex 常开互斥） */
export const DEFAULT_FUSION_STRATEGY_CONFIG: FusionStrategyConfig = {
  etfStrategy: 'A',
  enabled: false,
  popupWindowEnabled: true,
  preset: 'high_avg_ref',
  etfW: 5,
  etfShrinkL: 10,
  etfShrinkTh: 0.95,
  etfExpandTh: 1.35,
  etfTurnDelta: 0.25,
  etfSpikeCap: 3.5,
  mktFilterMode: 'proj_rising',
  mktFilterTh: 0,
  vwapProx: 0.002,
  maxVwapDist: 0.015,
  antiKnife: true,
  sessionStartBar: 14,
  sessionEndBar: 210,
  rl2: true,
  rl2Band: 0.25,
  rl2Shrink: -0.1,
  maxEntriesPerDay: 1,
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.002,
  vwapConfirm: 5,
  tWait: 60,
  pbPct: 0.005,
  nearHighPct: 0.002,
  brkEps: 0.001,
  shrinkExitThresh: 1.0,
  enableR1D2: true,
  r1D2Slope: -0.01,
  stopLoss: -0.02,
  maxHoldDays: 1,
  overnightGate: 'always',
  enforceLimits: true,
  etfReverseEnabled: true,
  revShrinkTh: 0.95,
  revExpandTh: 1.35,
  revTurnDelta: 0.25,
  revSpikeCap: 3.5,
  revMktTh: 0,
  revVwapProx: 0.002,
  revMaxVwapDist: 0.015,
  revRl2BullBand: 0.25,
  revRl2BullExpand: 0.1,
  revStopLoss: -0.02,
  revD1Grace: 15,
  revD2Grace: 10,
  revVwapBuf: 0.002,
  revVwapConfirm: 5,
  revTWait: 60,
  revPbPct: 0.005,
  revNearLowPct: 0.002,
  revBrkEps: 0.001,
  revShrinkExitThresh: 1.0,
  revT3Slope: 0.01,
  revMaxHoldDays: 1,
};

/** 低回撤备选配置（fusion_same_freq，同步收敛反 T 端缓冲与观察窗） */
export const FUSION_SAME_FREQ_CONFIG: FusionStrategyConfig = {
  ...DEFAULT_FUSION_STRATEGY_CONFIG,
  preset: 'same_freq',
  d1Grace: 15,
  d2Grace: 10,
  vwapBuf: 0.001,
  vwapConfirm: 5,
  tWait: 45,
  overnightGate: 'always',
  revD1Grace: 15,
  revD2Grace: 10,
  revVwapBuf: 0.001,
  revVwapConfirm: 5,
  revTWait: 45,
};

export interface FusionBarPoint {
  readonly minuteIndex: number;
  readonly price: number;
  readonly cumVolume: number;
  readonly cumTurnover: number;
  readonly barTurnover: number | null;
}

export interface FusionMarketContextInput {
  readonly todayBars: readonly MinuteTurnoverPoint[];
  readonly prevBars: readonly MinuteTurnoverPoint[];
  readonly prevFullDayTurnover: number | null;
  readonly predictionProfile: IntradayPredictionProfile | null;
  readonly baseline5dBars: readonly MinuteTurnoverPoint[] | null;
  readonly csi1000ChangePct: number | null;
  readonly sse50ChangePct: number | null;
  readonly minuteIndex: number | null;
  readonly currentTodayCumTurnover: number | null;
  readonly config: FusionStrategyConfig;
}

export interface FusionMarketContext {
  readonly source: '10d_profile' | 'prev_day_fallback' | 'unavailable';
  readonly spreadPct: number | null;
  readonly rl2Blocked: boolean;
  readonly revRl2BullBlocked: boolean;
  readonly mktCumPctPrev: number | null;
  readonly mktProjJumpYi5: number | null;
  readonly mktCumSlope5d: number | null;
}

export interface FusionSymbolEvaluationInput {
  readonly etfStrategy?: EtfStrategy;
  /** 盘中切换仅从下一个新闭合分钟开始评估开仓，不阻断已有仓位退出。 */
  readonly entryAfterSwitchReady?: boolean;
  readonly symbol: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly snapshotValid: boolean;
  readonly price: number | null;
  readonly prevClose: number | null;
  readonly minuteIndex: number | null;
  readonly cumVolume: number | null;
  readonly cumTurnover: number | null;
  readonly todayBars: readonly FusionBarPoint[];
  /** 可选：若外部已接入日线 MA60 开关且昨日收盘 > MA60，可传入 true 屏蔽当日 ETF 反 T 卖开 */
  readonly revBlockedByMa60?: boolean;
}

export interface FusionEvaluationBatchInput {
  readonly mode: CollectorMode;
  readonly phase: MarketPhase;
  readonly tradeDate: string | null;
  readonly timestampMs: number;
  readonly globalStale: boolean;
  /** 大盘与辅助指数尚未对齐时仅阻止开仓，不影响已有跟踪的出场。 */
  readonly entryDataReady?: boolean;
  /** 只在盘中采集决策依据。离线计算和模拟回放不产生复盘记录。 */
  readonly captureReview?: boolean;
  readonly marketContext: FusionMarketContext;
  readonly symbols: readonly FusionSymbolEvaluationInput[];
}

export interface FusionDecision {
  readonly config: FusionStrategyConfig;
  readonly closedVwap: number | null;
  readonly roll5: number | null;
  readonly previousSide: FusionTradeSide | null;
  readonly skipped?: boolean;
  readonly reason: string;
  forward?: string;
  reverse?: string;
}

export interface FusionEvaluationBatchResult {
  readonly decisions: Record<string, FusionDecision>;
  readonly triggeredEvents: AlertEventInput[];
  readonly changedPositions: FusionPositionRow[];
  readonly symbolStates: Record<string, FusionSymbolLiveState>;
}

/** 按标的类别自动解析适用的做 T 策略（ETF 双 T 互斥 / 个股纯正 T / 其余不适用） */
export function resolveFusionSymbolStrategy(symbol: string | null | undefined): FusionStrategyId | null {
  if (!symbol) return null;
  const normalized = symbol.trim().toUpperCase();
  if (isExchangeFundSymbol(normalized)) return 'etf_dual_t_mutex';
  if (isAShareStockSymbol(normalized)) return 'fusion_high_avg_ref';
  return null;
}

/** 精确判断是否为 Fusion 做 T 告警事件 */
export function isFusionAlertEventType(
  eventType: AlertEventType | null | undefined
): eventType is 'FUSION_BUY' | 'FUSION_SELL' {
  return eventType === 'FUSION_BUY' || eventType === 'FUSION_SELL';
}

/** 获取 Fusion 信号标题（区分正 T 买卖与 ETF 反 T 卖开/买回） */
export function getFusionSignalTitle(
  meta: FusionAlertMeta | null | undefined,
  eventType: AlertEventType
): string {
  const prefix = meta?.etfStrategy ? meta.etfStrategy + ' · ' : '';
  if (meta?.tradeSide === 'REV') {
    const isRevOpen =
      typeof meta.isEntry === 'boolean' ? meta.isEntry : eventType === 'FUSION_SELL';
    return prefix + (isRevOpen ? 'ETF反T卖开' : 'ETF反T买回');
  }
  return prefix + (eventType === 'FUSION_BUY' ? '做T买入' : '做T卖出');
}

/** 获取 Fusion 出场原因的简体中文可读标签 */
export function getFusionExitReasonLabel(reason: FusionExitReason | null | undefined): string {
  switch (reason) {
    case 'RETEST_45':
      return '45分钟二冲未过前高';
    case 'TRAILING_DRAWDOWN':
      return '高点回撤止盈';
    case 'SHRINK_BREAKOUT':
      return '缩量新高后连续回落';
    case 'REV_DEEP_REBOUND':
      return '深跌反弹买回';
    case 'STOP_LOSS':
      return '硬止损(-2%)';
    case 'ACT15_T2_VWAP_BREAK':
      return 'T2·破均价线';
    case 'ACT15_T1_NO_NEW_HIGH':
      return 'T1·二次冲高缩量未新高';
    case 'ACT15_T3_VOL_STALL':
      return 'T3·午后量能失速';
    case 'NEXT_DAY_FORCE_T1':
      return '次日14:54强平(T+1)';
    case 'EOD_FORCE_T0':
      return '尾盘强平(T0)';
    case 'EOD_GATE_EXIT':
      return '尾盘未站上均价线';
    case 'REV_STOP_LOSS':
      return '反T防卖飞止损(+2%)';
    case 'REV_RECLAIM_VWAP':
      return '反T·站回均价线';
    case 'REV_T1_NO_NEW_LOW':
      return '反T·二次回踩缩量未新低';
    case 'REV_T3_VOL_RECOVER':
      return '反T·午后量能回暖接回';
    case 'REV_NEXT_DAY_FORCE_T1':
      return '反T次日14:54强买(T+1)';
    case 'REV_EOD_FORCE_T0':
      return '反T尾盘强买(T0)';
    default:
      return '做T平仓';
  }
}

function clampNum(raw: unknown, min: number, max: number, fallback: number, digits = 4): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  const clamped = Math.max(min, Math.min(max, raw));
  const factor = 10 ** digits;
  return Math.round(clamped * factor) / factor;
}

/** 根据预设名生成基础策略配置 */
export function getFusionPresetConfig(preset: FusionStrategyPreset): FusionStrategyConfig {
  return preset === 'same_freq'
    ? { ...FUSION_SAME_FREQ_CONFIG }
    : { ...DEFAULT_FUSION_STRATEGY_CONFIG };
}

/** 校验并规范化 FusionStrategyConfig */
export function sanitizeFusionStrategyConfig(
  raw: Partial<FusionStrategyConfig> | null | undefined,
  base: FusionStrategyConfig = DEFAULT_FUSION_STRATEGY_CONFIG
): FusionStrategyConfig {
  const src = raw ?? {};
  const preset: FusionStrategyPreset =
    src.preset === 'same_freq' || src.preset === 'high_avg_ref' ? src.preset : base.preset;
  const mktFilterMode: FusionMarketFilterMode =
    src.mktFilterMode === 'proj_rising' ||
    src.mktFilterMode === 'not_shrinking_hard' ||
    src.mktFilterMode === 'none'
      ? src.mktFilterMode
      : base.mktFilterMode;
  const overnightGate: FusionOvernightGate =
    src.overnightGate === 'always' || src.overnightGate === 'above_vwap'
      ? src.overnightGate
      : base.overnightGate;

  return {
    etfStrategy: src.etfStrategy === 'D' || src.etfStrategy === 'A' ? src.etfStrategy : base.etfStrategy ?? 'A',
    etfStrategySince: Number.isSafeInteger(src.etfStrategySince) ? src.etfStrategySince : base.etfStrategySince,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    popupWindowEnabled:
      typeof src.popupWindowEnabled === 'boolean'
        ? src.popupWindowEnabled
        : base.popupWindowEnabled,
    preset,
    etfW: Math.round(clampNum(src.etfW, 2, 15, base.etfW, 0)),
    etfShrinkL: Math.round(clampNum(src.etfShrinkL, 3, 30, base.etfShrinkL, 0)),
    etfShrinkTh: clampNum(src.etfShrinkTh, 0.3, 1.5, base.etfShrinkTh, 3),
    etfExpandTh: clampNum(src.etfExpandTh, 1.0, 5.0, base.etfExpandTh, 3),
    etfTurnDelta: clampNum(src.etfTurnDelta, 0.05, 2.0, base.etfTurnDelta, 3),
    etfSpikeCap: clampNum(src.etfSpikeCap, 1.5, 10.0, base.etfSpikeCap, 2),
    mktFilterMode,
    mktFilterTh: clampNum(src.mktFilterTh, -5000, 5000, base.mktFilterTh, 2),
    vwapProx: clampNum(src.vwapProx, 0, 0.03, base.vwapProx, 4),
    maxVwapDist: clampNum(src.maxVwapDist, 0.002, 0.08, base.maxVwapDist, 4),
    antiKnife: typeof src.antiKnife === 'boolean' ? src.antiKnife : base.antiKnife,
    sessionStartBar: Math.round(clampNum(src.sessionStartBar, 0, 200, base.sessionStartBar, 0)),
    sessionEndBar: Math.round(clampNum(src.sessionEndBar, 30, 239, base.sessionEndBar, 0)),
    rl2: typeof src.rl2 === 'boolean' ? src.rl2 : base.rl2,
    rl2Band: clampNum(src.rl2Band, 0.05, 2.0, base.rl2Band, 3),
    rl2Shrink: clampNum(src.rl2Shrink, -0.8, 0.2, base.rl2Shrink, 3),
    maxEntriesPerDay: Math.round(clampNum(src.maxEntriesPerDay, 1, 5, base.maxEntriesPerDay, 0)),
    d1Grace: Math.round(clampNum(src.d1Grace, 0, 60, base.d1Grace, 0)),
    d2Grace: Math.round(clampNum(src.d2Grace, 0, 60, base.d2Grace, 0)),
    vwapBuf: clampNum(src.vwapBuf, 0, 0.02, base.vwapBuf, 4),
    vwapConfirm: Math.round(clampNum(src.vwapConfirm, 1, 30, base.vwapConfirm, 0)),
    tWait: Math.round(clampNum(src.tWait, 5, 180, base.tWait, 0)),
    pbPct: clampNum(src.pbPct, 0.001, 0.05, base.pbPct, 4),
    nearHighPct: clampNum(src.nearHighPct, 0, 0.02, base.nearHighPct, 4),
    brkEps: clampNum(src.brkEps, 0, 0.02, base.brkEps, 4),
    shrinkExitThresh: clampNum(src.shrinkExitThresh, 0.3, 2.0, base.shrinkExitThresh, 3),
    enableR1D2: typeof src.enableR1D2 === 'boolean' ? src.enableR1D2 : base.enableR1D2,
    r1D2Slope: clampNum(src.r1D2Slope, -0.5, 0.1, base.r1D2Slope, 4),
    stopLoss: clampNum(src.stopLoss, -0.15, -0.005, base.stopLoss, 4),
    maxHoldDays: Math.round(clampNum(src.maxHoldDays, 0, 5, base.maxHoldDays, 0)),
    overnightGate,
    enforceLimits: typeof src.enforceLimits === 'boolean' ? src.enforceLimits : base.enforceLimits,
    etfReverseEnabled:
      typeof src.etfReverseEnabled === 'boolean'
        ? src.etfReverseEnabled
        : base.etfReverseEnabled,
    revShrinkTh: clampNum(src.revShrinkTh, 0.3, 1.5, base.revShrinkTh, 3),
    revExpandTh: clampNum(src.revExpandTh, 1.0, 5.0, base.revExpandTh, 3),
    revTurnDelta: clampNum(src.revTurnDelta, 0.05, 2.0, base.revTurnDelta, 3),
    revSpikeCap: clampNum(src.revSpikeCap, 1.5, 10.0, base.revSpikeCap, 2),
    revMktTh: clampNum(src.revMktTh, -5000, 5000, base.revMktTh, 2),
    revVwapProx: clampNum(src.revVwapProx, 0, 0.03, base.revVwapProx, 4),
    revMaxVwapDist: clampNum(src.revMaxVwapDist, 0.002, 0.08, base.revMaxVwapDist, 4),
    revRl2BullBand: clampNum(src.revRl2BullBand, 0.05, 2.0, base.revRl2BullBand, 3),
    revRl2BullExpand: clampNum(src.revRl2BullExpand, -0.2, 0.8, base.revRl2BullExpand, 3),
    revStopLoss: clampNum(src.revStopLoss, -0.15, -0.005, base.revStopLoss, 4),
    revD1Grace: Math.round(clampNum(src.revD1Grace, 0, 60, base.revD1Grace, 0)),
    revD2Grace: Math.round(clampNum(src.revD2Grace, 0, 60, base.revD2Grace, 0)),
    revVwapBuf: clampNum(src.revVwapBuf, 0, 0.02, base.revVwapBuf, 4),
    revVwapConfirm: Math.round(clampNum(src.revVwapConfirm, 1, 30, base.revVwapConfirm, 0)),
    revTWait: Math.round(clampNum(src.revTWait, 5, 180, base.revTWait, 0)),
    revPbPct: clampNum(src.revPbPct, 0.001, 0.05, base.revPbPct, 4),
    revNearLowPct: clampNum(src.revNearLowPct, 0, 0.02, base.revNearLowPct, 4),
    revBrkEps: clampNum(src.revBrkEps, 0, 0.02, base.revBrkEps, 4),
    revShrinkExitThresh: clampNum(src.revShrinkExitThresh, 0.3, 2.0, base.revShrinkExitThresh, 3),
    revT3Slope: clampNum(src.revT3Slope, -0.1, 0.5, base.revT3Slope, 4),
    revMaxHoldDays: Math.round(clampNum(src.revMaxHoldDays, 0, 5, base.revMaxHoldDays, 0)),
  };
}

/**
 * 纯 JS 十进制 ROUND_HALF_UP 四舍五入（规避 JS 浮点 1.005.toFixed(2) === "1.00" 陷阱）
 */
export function roundHalfUp(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  const negative = value < 0;
  const absStr = Math.abs(value).toFixed(Math.max(decimals + 8, 12));
  const [intPart, fracPart = ''] = absStr.split('.');
  const scale = Math.max(0, Math.floor(decimals));
  const paddedFrac = fracPart.padEnd(scale + 1, '0');
  const keepDigits = intPart + paddedFrac.slice(0, scale);
  const nextDigit = Number(paddedFrac[scale] ?? '0');
  let scaled = BigInt(keepDigits);
  if (nextDigit >= 5) {
    scaled += 1n;
  }
  const factor = 10 ** scale;
  const result = Number(scaled) / factor;
  return negative ? -result : result;
}

const TWENTY_PCT_PREFIX_RE = /^(300|301|302|688|689|588|589|159915|159949|159952|159977)/;

/**
 * 计算单日涨跌停价（ROUND_HALF_UP）：
 * - ETF 保留 3 位小数，股票保留 2 位小数
 * - 创业板/科创板股票与科创/创业板 ETF 用 ±20%，其余主板与常规 ETF 用 ±10%
 */
export function computeAshareLimitPrices(
  symbol: string,
  prevClose: number | null | undefined
): { limitUp: number | null; limitDown: number | null; decimals: number; pct: number } {
  const normalized = symbol.trim().toUpperCase();
  const isEtf = isExchangeFundSymbol(normalized);
  const decimals = isEtf ? 3 : 2;
  const ticker = normalized.slice(0, 6);
  const pct = TWENTY_PCT_PREFIX_RE.test(ticker) ? 0.2 : 0.1;

  if (typeof prevClose !== 'number' || !Number.isFinite(prevClose) || prevClose <= 0) {
    return { limitUp: null, limitDown: null, decimals, pct };
  }

  const pc = roundHalfUp(prevClose, decimals);
  return {
    limitUp: roundHalfUp(pc * (1 + pct), decimals),
    limitDown: roundHalfUp(pc * (1 - pct), decimals),
    decimals,
    pct,
  };
}

/**
 * 计算分时累计均价线 VWAP = 累计成交额(元) / 累计成交量(股)。
 * 对异常源数据加 [0.7 * price, 1.3 * price] 保护，防止脏数据伪造信号。
 */
export function computeBarVwap(
  price: number | null | undefined,
  cumTurnover: number | null | undefined,
  cumVolumeShares: number | null | undefined
): number | null {
  if (
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price <= 0 ||
    typeof cumTurnover !== 'number' ||
    !Number.isFinite(cumTurnover) ||
    cumTurnover <= 0 ||
    typeof cumVolumeShares !== 'number' ||
    !Number.isFinite(cumVolumeShares) ||
    cumVolumeShares <= 0
  ) {
    return null;
  }
  const vwap = cumTurnover / cumVolumeShares;
  if (!Number.isFinite(vwap) || vwap < price * 0.7 || vwap > price * 1.3) {
    return null;
  }
  return vwap;
}

/** 格式化标的价格（ETF 保留 3 位，股票保留 2 位） */
export function formatFusionPrice(price: number | null | undefined, symbol: string): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '—';
  const digits = isExchangeFundSymbol(symbol.trim().toUpperCase()) ? 3 : 2;
  return price.toFixed(digits);
}

/**
 * 计算标的自有 w 分钟滚动量比序列（严格对齐 scripts/fusion_high_avg_ref.py）：
 * e_mean[t] = mean(barTurnover[t-w+1..t])
 * e_base[t] = mean(barTurnover[t-4*w+1..t-w])  (即之前 3*w 分钟均值)
 * roll[t] = e_mean[t] / e_base[t]
 * 若窗口内任一分钟缺失或 barTurnover 为 null，该点严格置 null，绝不补零。
 */
export function computeEtfRoll5Series(
  bars: readonly FusionBarPoint[],
  w = 5
): Map<number, number> {
  const result = new Map<number, number>();
  const win = Math.max(2, Math.floor(w));
  const baseWin = 3 * win;
  const totalNeed = 4 * win;
  const byMinute = new Map<number, number>();

  for (const b of bars) {
    if (
      b.minuteIndex >= 0 &&
      b.minuteIndex < 240 &&
      typeof b.barTurnover === 'number' &&
      Number.isFinite(b.barTurnover) &&
      b.barTurnover >= 0
    ) {
      byMinute.set(b.minuteIndex, b.barTurnover);
    }
  }

  for (let t = totalNeed - 1; t < 240; t++) {
    let recentSum = 0;
    let valid = true;
    for (let k = t - win + 1; k <= t; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      recentSum += val;
    }
    if (!valid) continue;

    let baseSum = 0;
    for (let k = t - totalNeed + 1; k <= t - win; k++) {
      const val = byMinute.get(k);
      if (val === undefined) {
        valid = false;
        break;
      }
      baseSum += val;
    }
    if (!valid) continue;

    const eMean = recentSum / win;
    const eBase = baseSum / baseWin;
    if (eBase > 1e-9) {
      result.set(t, eMean / eBase);
    }
  }

  return result;
}

function buildMinuteTurnoverMap(series: readonly MinuteTurnoverPoint[]): Map<number, number> {
  const map = new Map<number, number>();
  for (const pt of series) {
    if (
      pt.minuteIndex >= 0 &&
      pt.minuteIndex < 240 &&
      Number.isFinite(pt.cumTurnover) &&
      pt.cumTurnover >= 0
    ) {
      map.set(pt.minuteIndex, pt.cumTurnover);
    }
  }
  return map;
}

/**
 * 计算两市大盘因果过滤上下文（000001.SH + 399106.SZ + 中证1000-上证50）。
 */
export function computeMarketFusionContext(input: FusionMarketContextInput): FusionMarketContext {
  const {
    todayBars,
    prevBars,
    prevFullDayTurnover,
    predictionProfile,
    baseline5dBars,
    csi1000ChangePct,
    sse50ChangePct,
    minuteIndex,
    currentTodayCumTurnover,
    config,
  } = input;

  const spreadPct =
    typeof csi1000ChangePct === 'number' &&
    Number.isFinite(csi1000ChangePct) &&
    typeof sse50ChangePct === 'number' &&
    Number.isFinite(sse50ChangePct)
      ? Math.round((csi1000ChangePct - sse50ChangePct) * 100) / 100
      : null;

  if (minuteIndex === null || minuteIndex < 0 || minuteIndex >= 240) {
    return {
      source: 'unavailable',
      spreadPct,
      rl2Blocked: false,
      revRl2BullBlocked: false,
      mktCumPctPrev: null,
      mktProjJumpYi5: null,
      mktCumSlope5d: null,
    };
  }

  const todayMap = buildMinuteTurnoverMap(todayBars);
  if (
    typeof currentTodayCumTurnover === 'number' &&
    Number.isFinite(currentTodayCumTurnover) &&
    currentTodayCumTurnover >= 0
  ) {
    todayMap.set(minuteIndex, currentTodayCumTurnover);
  }
  const prevMap = buildMinuteTurnoverMap(prevBars);
  const base5dMap = baseline5dBars ? buildMinuteTurnoverMap(baseline5dBars) : null;

  const resolvedPrevFull =
    typeof prevFullDayTurnover === 'number' && Number.isFinite(prevFullDayTurnover) && prevFullDayTurnover > 0
      ? prevFullDayTurnover
      : (prevMap.get(239) ?? null);

  const curCum = todayMap.get(minuteIndex);
  const prevCum = prevMap.get(minuteIndex);
  const mktCumPctPrev =
    curCum !== undefined && prevCum !== undefined && prevCum > 1e-9
      ? (curCum - prevCum) / prevCum
      : null;

  const w = Math.max(2, Math.floor(config.etfW));
  const lam = DEFAULT_PREDICTION_PRIOR_STRENGTH;

  let source: FusionMarketContext['source'] = 'unavailable';
  const computeProjDeltaYi = (t: number): number | null => {
    const todayT = todayMap.get(t);
    if (todayT === undefined || resolvedPrevFull === null || resolvedPrevFull <= 0) return null;

    let wBar: number | null = null;
    let aFullBar: number | null = null;
    if (
      predictionProfile &&
      predictionProfile.sampleDays >= 2 &&
      predictionProfile.avgFullDayTurnover > 0
    ) {
      const share = predictionProfile.minuteShares.get(t);
      if (share !== undefined && share > 0 && share <= 1) {
        wBar = share;
        aFullBar = predictionProfile.avgFullDayTurnover;
        source = '10d_profile';
      }
    }
    if (wBar === null || aFullBar === null) {
      const prevT = prevMap.get(t);
      if (prevT !== undefined && prevT > 0 && resolvedPrevFull > 0) {
        wBar = Math.min(1, prevT / resolvedPrevFull);
        aFullBar = resolvedPrevFull;
        if (source === 'unavailable') {
          source = 'prev_day_fallback';
        }
      }
    }
    if (wBar === null || aFullBar === null || wBar <= 0) return null;

    const rT = todayT / (aFullBar * wBar);
    const alpha = wBar / (wBar + lam);
    const projFull = todayT + (alpha * rT + (1 - alpha)) * aFullBar * (1 - wBar);
    return (projFull - resolvedPrevFull) / 1e8;
  };

  let mktProjJumpYi5: number | null = null;
  if (minuteIndex >= w) {
    const dCur = computeProjDeltaYi(minuteIndex);
    const dPrev = computeProjDeltaYi(minuteIndex - w);
    if (dCur !== null && dPrev !== null) {
      mktProjJumpYi5 = Math.round((dCur - dPrev) * 100) / 100;
    }
  }

  let mktCumSlope5d: number | null = null;
  if (base5dMap && minuteIndex >= w) {
    const cur5 = base5dMap.get(minuteIndex);
    const prev5 = base5dMap.get(minuteIndex - w);
    const todayPrev = todayMap.get(minuteIndex - w);
    if (
      curCum !== undefined &&
      todayPrev !== undefined &&
      cur5 !== undefined &&
      prev5 !== undefined &&
      cur5 > 1e-9 &&
      prev5 > 1e-9
    ) {
      mktCumSlope5d = curCum / cur5 - todayPrev / prev5;
    }
  }

  const rl2Blocked = Boolean(
    config.rl2 &&
      spreadPct !== null &&
      Math.abs(spreadPct) <= config.rl2Band &&
      mktCumPctPrev !== null &&
      mktCumPctPrev <= config.rl2Shrink
  );

  const revRl2BullBlocked = Boolean(
    config.rl2 &&
      spreadPct !== null &&
      Math.abs(spreadPct) <= config.revRl2BullBand &&
      mktCumPctPrev !== null &&
      mktCumPctPrev >= config.revRl2BullExpand
  );

  return {
    source,
    spreadPct,
    rl2Blocked,
    revRl2BullBlocked,
    mktCumPctPrev,
    mktProjJumpYi5,
    mktCumSlope5d,
  };
}

function createEmptyPosition(
  symbol: string,
  name: string,
  nowMs: number,
  settlementDate: string | null = null
): FusionPositionRow {
  return {
    symbol,
    name,
    status: 'CLOSED',
    side: 'FWD',
    availShares: 1,
    frozenShares: 0,
    settlementDate,
    entryDate: null,
    entryMinuteIndex: null,
    entryPrice: null,
    entryDayMaxPrice: null,
    entryDayMinPrice: null,
    holdTradingDays: 0,
    lastEvalDate: null,
    lastEvalMinuteIndex: null,
    refHigh: null,
    seenPullback: false,
    troughSinceHigh: null,
    inSurge: false,
    surgeStartMinuteIndex: null,
    surgeMaxPrice: null,
    surgeVolSum: 0,
    surgeVolCount: 0,
    seenAboveVwap: false,
    belowVwapCount: 0,
    refLow: null,
    seenBounce: false,
    peakSinceLow: null,
    inDipRetest: false,
    retestStartMinuteIndex: null,
    retestMinPrice: null,
    retestVolSum: 0,
    retestVolCount: 0,
    seenBelowVwap: false,
    aboveVwapCount: 0,
    pendingExitReason: null,
    entriesTodayDate: null,
    entriesTodayCount: 0,
    revEntriesTodayCount: 0,
    updatedAt: nowMs,
  };
}

function formatPct(val: number, digits = 2): string {
  const sign = val >= 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)}%`;
}

/**
 * Fusion 做 T 实时状态机引擎：
 * - ETF：单户 1 份底仓 + 1 份现金口径运行 `etf_dual_t_mutex`（正反 T 互斥 + T+1 可用/冻结交收）
 * - 个股：仅运行 `fusion_high_avg_ref`（纯正 T，严禁反 T 卖开）
 */
export class FusionStrategyEngine {
  private config: FusionStrategyConfig;
  private readonly positions = new Map<string, FusionPositionRow>();
  private readonly triggeredRuleKeys = new Set<string>();
  private hydratedTradeDate: string | null = null;
  private readonly lastSignalBySymbol = new Map<
    string,
    { action: 'BUY' | 'SELL'; reason: string }
  >();

  constructor(config?: Partial<FusionStrategyConfig>) {
    this.config = sanitizeFusionStrategyConfig(config, DEFAULT_FUSION_STRATEGY_CONFIG);
  }

  getConfig(): FusionStrategyConfig {
    return { ...this.config };
  }

  updateConfig(next: Partial<FusionStrategyConfig> | null | undefined): void {
    const base =
      next?.preset && next.preset !== this.config.preset
        ? {
            ...getFusionPresetConfig(next.preset),
            etfStrategy: this.config.etfStrategy,
            etfStrategySince: this.config.etfStrategySince,
            enabled: this.config.enabled,
            popupWindowEnabled: this.config.popupWindowEnabled,
            etfReverseEnabled: this.config.etfReverseEnabled,
          }
        : this.config;
    this.config = sanitizeFusionStrategyConfig(next, base);
  }

  // A 沿用用户预设，D 使用 12.28 固定参数。开关与盘中策略选择独立。
  private etfConfig(choice = this.config.etfStrategy ?? 'A'): FusionStrategyConfig {
    const { enabled, popupWindowEnabled, etfReverseEnabled } = this.config;
    const base = choice === 'D' ? DEFAULT_FUSION_STRATEGY_CONFIG : this.config;
    return { ...base, enabled, popupWindowEnabled, etfReverseEnabled, etfStrategy: choice };
  }

  /** 启动或切日水合持久化持仓与当日已发 ruleKey（防止重启重复触发） */
  hydrate(
    tradeDate: string | null,
    rows: readonly FusionPositionRow[],
    triggeredKeys: readonly string[]
  ): void {
    this.hydratedTradeDate = tradeDate;
    this.positions.clear();
    this.triggeredRuleKeys.clear();
    this.lastSignalBySymbol.clear();

    for (const k of triggeredKeys) {
      if (k && k.startsWith('FUSION:')) {
        this.triggeredRuleKeys.add(k);
      }
    }

    for (const row of rows) {
      const sym = row.symbol.trim().toUpperCase();
      const pos = structuredClone(row);
      pos.symbol = sym;
      if (pos.status === 'OPEN' && isExchangeFundSymbol(sym)) {
        pos.entryConfig ??= this.etfConfig('A');
      }
      this.positions.set(sym, pos);
    }
  }

  getHydratedTradeDate(): string | null {
    return this.hydratedTradeDate;
  }

  getPositions(): FusionPositionRow[] {
    return structuredClone([...this.positions.values()]);
  }

  /** 用户手动清除/忽略某只标的的跟踪状态（标记已平仓或未买入/未卖出） */
  clearPosition(symbol: string, nowMs: number): FusionPositionRow {
    const sym = symbol.trim().toUpperCase();
    const existing = this.positions.get(sym);
    const next: FusionPositionRow = {
      ...createEmptyPosition(sym, existing?.name ?? sym, nowMs, existing?.settlementDate ?? null),
      availShares: 1,
      frozenShares: 0,
      entriesTodayDate: existing?.entriesTodayDate ?? null,
      entriesTodayCount: existing?.entriesTodayCount ?? 0,
      revEntriesTodayCount: existing?.revEntriesTodayCount ?? 0,
      updatedAt: nowMs,
    };
    this.positions.set(sym, next);
    return { ...next };
  }

  /** 用户手动登记或修正真实开仓价（非 ETF 强制为 FWD 正 T） */
  recordManualEntry(params: {
    symbol: string;
    name: string;
    tradeDate: string;
    minuteIndex: number | null;
    price: number;
    side?: FusionTradeSide;
    etfStrategy?: EtfStrategy;
    nowMs: number;
  }): FusionPositionRow {
    const sym = params.symbol.trim().toUpperCase();
    const isEtf = isExchangeFundSymbol(sym);
    const resolvedSide: FusionTradeSide = isEtf && params.side === 'REV' ? 'REV' : 'FWD';
    const existing = this.positions.get(sym);
    if (isEtf && existing?.status === 'OPEN') {
      if (resolvedSide !== existing.side) throw new Error('请先结束原方向的做 T 跟踪');
      existing.entryPrice = params.price;
      existing.updatedAt = params.nowMs;
      return structuredClone(existing);
    }
    const sameDay = existing?.entriesTodayDate === params.tradeDate;
    const prevFwdCount = sameDay ? existing!.entriesTodayCount : 0;
    const prevRevCount = sameDay ? existing!.revEntriesTodayCount : 0;

    const next: FusionPositionRow = {
      ...createEmptyPosition(sym, params.name, params.nowMs, params.tradeDate),
      status: 'OPEN',
      ...(isEtf ? { entryConfig: this.etfConfig(params.etfStrategy) } : {}),
      side: resolvedSide,
      availShares: resolvedSide === 'REV' ? 0 : 1,
      frozenShares: resolvedSide === 'FWD' && isEtf ? 1 : 0,
      settlementDate: params.tradeDate,
      entryDate: params.tradeDate,
      entryMinuteIndex: params.minuteIndex ?? 0,
      entryPrice: params.price,
      entryDayMaxPrice: params.price,
      entryDayMinPrice: params.price,
      holdTradingDays: 0,
      lastEvalDate: params.tradeDate,
      lastEvalMinuteIndex: params.minuteIndex,
      refHigh: params.price,
      troughSinceHigh: params.price,
      seenAboveVwap: resolvedSide === 'FWD',
      refLow: params.price,
      peakSinceLow: params.price,
      seenBelowVwap: resolvedSide === 'REV',
      entriesTodayDate: params.tradeDate,
      entriesTodayCount: resolvedSide === 'FWD' ? Math.max(1, prevFwdCount) : prevFwdCount,
      revEntriesTodayCount: resolvedSide === 'REV' ? Math.max(1, prevRevCount) : prevRevCount,
      updatedAt: params.nowMs,
    };
    this.positions.set(sym, next);
    this.lastSignalBySymbol.set(sym, {
      action: resolvedSide === 'REV' ? 'SELL' : 'BUY',
      reason: resolvedSide === 'REV' ? '手动登记反T卖开' : '手动登记正T买入',
    });
    return structuredClone(next);
  }

  /**
   * 跨交易日开盘执行 A 股 T+1 交收（frozen -> avail）并推进隔夜正/反 T 状态机。
   */
  private settleAndRollOverForNewDay(
    pos: FusionPositionRow,
    tradeDate: string,
    nowMs: number
  ): boolean {
    if (pos.settlementDate === tradeDate) return false;

    if (pos.entriesTodayDate !== tradeDate) {
      pos.entriesTodayCount = 0;
      pos.revEntriesTodayCount = 0;
    }

    // 兼容旧数据库升级：若持仓为当日开仓且仅缺 settlementDate，只补标交收日而不提前解冻
    if (pos.status === 'OPEN' && pos.entryDate === tradeDate) {
      pos.settlementDate = tradeDate;
      pos.updatedAt = nowMs;
      return true;
    }

    pos.availShares = pos.status === 'OPEN' ? (pos.side === 'FWD' ? 2 : 0) : 1;
    pos.frozenShares = 0;
    pos.settlementDate = tradeDate;

    if (pos.status === 'OPEN' && pos.entryDate && pos.entryDate < tradeDate && pos.lastEvalDate !== tradeDate) {
      pos.holdTradingDays = Math.max(1, pos.holdTradingDays + 1);
      if (pos.side === 'FWD') {
        pos.refHigh = pos.entryDayMaxPrice ?? pos.refHigh ?? pos.entryPrice;
        pos.seenPullback = false;
        pos.troughSinceHigh = Number.POSITIVE_INFINITY;
        pos.inSurge = false;
        pos.surgeStartMinuteIndex = null;
        pos.surgeMaxPrice = null;
        pos.surgeVolSum = 0;
        pos.surgeVolCount = 0;
        pos.seenAboveVwap = false;
        pos.belowVwapCount = 0;
      } else {
        pos.refLow = pos.entryDayMinPrice ?? pos.refLow ?? pos.entryPrice;
        pos.seenBounce = false;
        pos.peakSinceLow = 0;
        pos.inDipRetest = false;
        pos.retestStartMinuteIndex = null;
        pos.retestMinPrice = null;
        pos.retestVolSum = 0;
        pos.retestVolCount = 0;
        pos.seenBelowVwap = false;
        pos.aboveVwapCount = 0;
      }
      if (pos.entryConfig?.etfStrategy === 'D') {
        const rev = pos.side === 'REV';
        const ref = (rev ? pos.refLow : pos.refHigh) ?? pos.entryPrice!;
        pos.tracking = {
          peak: pos.tracking?.peak ?? pos.entryPrice!,
          peakAt: pos.tracking?.peakAt ?? pos.entryMinuteIndex ?? 0,
          probes: makeProbes(rev, ref, null),
        };
      }
      pos.lastEvalDate = tradeDate;
      pos.lastEvalMinuteIndex = null;
    }

    pos.updatedAt = nowMs;
    return true;
  }

  evaluate(input: FusionEvaluationBatchInput): FusionEvaluationBatchResult {
    const live = this.config;
    const triggeredEvents: AlertEventInput[] = [];
    const changedPositions: FusionPositionRow[] = [];
    const decisions: Record<string, FusionDecision> = {};
    const symbolStates: Record<string, FusionSymbolLiveState> = {};

    const canEvaluateSignals =
      live.enabled &&
      input.mode === 'LIVE' &&
      (input.phase === 'MORNING_SESSION' || input.phase === 'AFTERNOON_SESSION') &&
      !input.globalStale &&
      Boolean(input.tradeDate);

    for (const symInput of input.symbols) {
      const sym = symInput.symbol.trim().toUpperCase();
      const strategyId = resolveFusionSymbolStrategy(sym);
      const isEtf = strategyId === 'etf_dual_t_mutex';
      let pos = this.positions.get(sym);
      const selected = isEtf ? this.etfConfig(symInput.etfStrategy) : { ...live, etfStrategy: undefined };
      const cfg = isEtf && pos?.status === 'OPEN' ? pos.entryConfig! : selected;
      const enhanced = cfg.etfStrategy === 'D';
      let posChanged = false;

      if (pos && input.tradeDate) {
        if (this.settleAndRollOverForNewDay(pos, input.tradeDate, input.timestampMs)) {
          posChanged = true;
        }
      }

      const closedBar =
        symInput.todayBars.length > 0 ? symInput.todayBars[symInput.todayBars.length - 1] : null;
      const liveVwap = computeBarVwap(symInput.price, symInput.cumTurnover, symInput.cumVolume);
      const closedVwap = closedBar
        ? computeBarVwap(closedBar.price, closedBar.cumTurnover, closedBar.cumVolume)
        : null;
      const displayVwap = liveVwap ?? closedVwap;
      const roll5Map = computeEtfRoll5Series(symInput.todayBars, cfg.etfW);
      const curRoll5 = closedBar ? (roll5Map.get(closedBar.minuteIndex) ?? null) : null;

      const isOpen = pos?.status === 'OPEN' && pos.entryPrice !== null && pos.entryPrice > 0;
      const posSide: FusionTradeSide | null = isOpen ? pos!.side : null;
      const entriesToday =
        pos && input.tradeDate && pos.entriesTodayDate === input.tradeDate
          ? pos.entriesTodayCount
          : 0;
      const revEntriesToday =
        pos && input.tradeDate && pos.entriesTodayDate === input.tradeDate
          ? pos.revEntriesTodayCount
          : 0;
      const availShares = pos ? pos.availShares : 1;

      const entryPrice = isOpen ? pos!.entryPrice! : null;
      const decimals = isEtf ? 3 : 2;
      const unrealizedPct =
        entryPrice !== null && symInput.price !== null
          ? posSide === 'REV'
            ? (1 - symInput.price / entryPrice) * 100
            : (symInput.price / entryPrice - 1) * 100
          : null;
      const stopLossPrice =
        entryPrice !== null
          ? posSide === 'REV'
            ? roundHalfUp(entryPrice * (1 - cfg.revStopLoss), decimals)
            : roundHalfUp(entryPrice * (1 + cfg.stopLoss), decimals)
          : null;

      let statusHint: string;
      if (strategyId === null) {
        statusHint = '仅适用个股/ETF';
      } else if (!live.enabled) {
        statusHint = '全局已关';
      } else if (!symInput.enabled) {
        statusHint = '单股已关';
      } else if (isOpen && posSide === 'REV') {
        statusHint = !isEtf
          ? '异常反T状态(请点平仓)'
          : pos!.pendingExitReason
            ? '涨停顺延待买回'
            : `反T空底仓 D${pos!.holdTradingDays} 盯买回`;
      } else if (isOpen) {
        statusHint = pos!.pendingExitReason
          ? '跌停顺延待卖'
          : `正T持仓 D${pos!.holdTradingDays} 盯卖出`;
      } else if (isEtf && availShares < 1) {
        statusHint = 'T+1已冻(今日禁再开)';
      } else if (isEtf && cfg.etfReverseEnabled) {
        const fwdDone = entriesToday >= cfg.maxEntriesPerDay;
        const revDone = revEntriesToday >= 1 || Boolean(symInput.revBlockedByMa60);
        if (fwdDone && revDone) {
          statusHint = '今日信号已触发';
        } else if (input.marketContext.rl2Blocked && input.marketContext.revRl2BullBlocked) {
          statusHint = 'RL2交织避险';
        } else {
          statusHint = '监控ETF正反T互斥';
        }
      } else if (entriesToday >= cfg.maxEntriesPerDay) {
        statusHint = `今日已触发${entriesToday}次`;
      } else if (input.marketContext.rl2Blocked) {
        statusHint = 'RL2缩量交织避险';
      } else {
        statusHint = isEtf ? '监控ETF正T' : '监控个股正T';
      }

      const eventCount = triggeredEvents.length;
      const reviewing = input.captureReview && live.enabled && strategyId && symInput.enabled &&
        input.mode === 'LIVE' && input.tradeDate &&
        (input.phase === 'MORNING_SESSION' || input.phase === 'AFTERNOON_SESSION');
      const decision = (reason: string): FusionDecision => ({
        config: { ...cfg }, closedVwap, roll5: curRoll5, previousSide: posSide, reason,
      });
      if (reviewing) {
        const skipped = input.globalStale ? '行情陈旧'
          : !symInput.snapshotValid || !(symInput.price && symInput.price > 0) ? '标的快照缺失或未对齐'
          : !closedBar ? (symInput.minuteIndex === 0 ? '首分钟尚未闭合' : '缺少已闭合分钟')
          : !isOpen && input.entryDataReady === false ? '大盘或辅助指数未对齐'
          : !isOpen && isEtf && symInput.entryAfterSwitchReady === false ? '切换前已收盘的分钟'
          : null;
        if (skipped) decisions[sym] = { ...decision(skipped), skipped: true };
      }

      if (
        strategyId !== null &&
        canEvaluateSignals &&
        symInput.enabled &&
        symInput.snapshotValid &&
        symInput.price !== null &&
        symInput.price > 0 &&
        input.tradeDate
      ) {
        const tradeDate = input.tradeDate;
        const livePrice = symInput.price;
        const liveMinute = symInput.minuteIndex ?? closedBar?.minuteIndex ?? 0;
        const limits = computeAshareLimitPrices(sym, symInput.prevClose);
        const atLimitUp =
          cfg.enforceLimits && limits.limitUp !== null && livePrice >= limits.limitUp - 1e-6;
        const atLimitDown =
          cfg.enforceLimits && limits.limitDown !== null && livePrice <= limits.limitDown + 1e-6;

        if (!pos) {
          pos = createEmptyPosition(sym, symInput.name, input.timestampMs, tradeDate);
          this.positions.set(sym, pos);
        }
        pos.name = symInput.name;

        const isNewClosedMinute =
          (isOpen || (input.entryDataReady !== false && (!isEtf || symInput.entryAfterSwitchReady !== false))) &&
          closedBar !== null &&
          (pos.lastEvalDate !== tradeDate || pos.lastEvalMinuteIndex !== closedBar.minuteIndex);

        if (reviewing && isNewClosedMinute && closedBar &&
            (!isOpen || pos.entryDate !== tradeDate || closedBar.minuteIndex > (pos.entryMinuteIndex ?? -1))) {
          decisions[sym] = decision(isOpen ? '继续跟踪' : '检查开仓');
        }

        if (!isOpen) {
          const canOpenByT1 = !isEtf || pos.availShares >= 1;

          // 让判断和复盘共用同一处拦截条件，记录每个方向首个未通过的检查。
          const commonBlock = !canOpenByT1 ? '无可卖份额'
            : !isNewClosedMinute || !closedBar ? '无新闭合分钟'
            : !(closedBar.minuteIndex >= cfg.sessionStartBar && closedBar.minuteIndex < cfg.sessionEndBar)
              ? '开仓时段外'
            : closedVwap === null ? '缺少均价线'
            : curRoll5 === null ? '量比不可用' : null;
          const forwardBlock = commonBlock ?? (
            !(entriesToday < cfg.maxEntriesPerDay) ? '正T次数已用完'
              : input.marketContext.rl2Blocked ? 'RL2缩量过滤' : atLimitUp ? '涨停' : null
          );
          const record = isNewClosedMinute ? decisions[sym] : undefined;
          if (record && forwardBlock) record.forward = forwardBlock;

          // 1) 正 T 买开（个股与 ETF 均执行；仅基于完整已闭合分钟判定）
          if (!forwardBlock && closedBar && closedVwap !== null && curRoll5 !== null) {
            const tClosed = closedBar.minuteIndex;
            const entryCheck = this.checkEntryConditions({
              bars: symInput.todayBars,
              roll5Map,
              t: tClosed,
              price: closedBar.price,
              vwap: closedVwap,
              curRoll5,
              marketContext: input.marketContext,
              cfg,
            });
            if (record) record.forward = entryCheck.summary;
            if (entryCheck.matched) {
              const nextEntryCount = entriesToday + 1;
              const ruleKey = `FUSION:${sym}:BUY:${tradeDate}:E${nextEntryCount}`;
              if (this.triggeredRuleKeys.has(ruleKey)) {
                if (record) record.forward = '当日已提醒';
              } else {
                this.triggeredRuleKeys.add(ruleKey);
                const slPrice = roundHalfUp(livePrice * (1 + cfg.stopLoss), decimals);
                const dayMax = symInput.todayBars.reduce(
                  (mx, b) => (b.minuteIndex <= tClosed ? Math.max(mx, b.price) : mx),
                  livePrice
                );
                pos.status = 'OPEN';
                if (isEtf) pos.entryConfig = { ...cfg };
                pos.side = 'FWD';
                pos.availShares = isEtf ? pos.availShares : 1;
                pos.frozenShares = isEtf ? pos.frozenShares + 1 : 0;
                pos.settlementDate = tradeDate;
                pos.entryDate = tradeDate;
                pos.entryMinuteIndex = tClosed;
                pos.entryPrice = livePrice;
                pos.entryDayMaxPrice = Math.max(dayMax, livePrice);
                pos.holdTradingDays = 0;
                pos.refHigh = Math.max(dayMax, livePrice);
                pos.seenPullback = false;
                pos.troughSinceHigh = livePrice;
                pos.inSurge = false;
                pos.surgeStartMinuteIndex = null;
                pos.surgeMaxPrice = null;
                pos.surgeVolSum = 0;
                pos.surgeVolCount = 0;
                pos.seenAboveVwap = closedBar.price >= closedVwap;
                pos.belowVwapCount = 0;
                pos.pendingExitReason = null;
                pos.entriesTodayDate = tradeDate;
                pos.entriesTodayCount = nextEntryCount;
                pos.revEntriesTodayCount = revEntriesToday;
                pos.lastEvalDate = tradeDate;
                pos.lastEvalMinuteIndex = tClosed;
                pos.updatedAt = input.timestampMs;
                posChanged = true;

                const meta: FusionAlertMeta = {
                  action: 'BUY',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId,
                  tradeSide: 'FWD',
                  isEntry: true,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: Math.round(curRoll5 * 100) / 100,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason: null,
                  entryPrice: livePrice,
                  unrealizedPct: 0,
                  stopLossPrice: slPrice,
                  limitBlocked: false,
                  ruleSummary: entryCheck.summary,
                  invalidation: `跌破 ${formatFusionPrice(slPrice, sym)}（${(cfg.stopLoss * 100).toFixed(0)}%）硬止损；首日${cfg.d1Grace}分钟后跌破均价线连续${cfg.vwapConfirm}分钟离场`,
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: liveMinute,
                  eventType: 'FUSION_BUY',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey,
                  fusionMeta: meta,
                  message: `买入触发 ${formatFusionPrice(livePrice, sym)}（均价 ${formatFusionPrice(displayVwap, sym)} · 量比 ${curRoll5.toFixed(2)}x · 止损 ${formatFusionPrice(slPrice, sym)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'BUY', reason: entryCheck.summary });
                statusHint = '刚触发正T买入';
              }
            }
          }

          // 2) 反 T 卖开（严格限定 ETF 且开启 etfReverseEnabled，个股永不触发）
          const reverseBlock = !isEtf || !cfg.etfReverseEnabled ? '反T未启用'
            : pos.status === 'OPEN' ? '正反T互斥'
            : symInput.revBlockedByMa60 ? 'MA60过滤'
            : commonBlock ?? (!(revEntriesToday < 1) ? '反T次数已用完'
              : input.marketContext.revRl2BullBlocked ? 'RL2放量过滤' : atLimitDown ? '跌停' : null);
          if (record && isEtf && reverseBlock) record.reverse = reverseBlock;
          if (!reverseBlock && closedBar && closedVwap !== null && curRoll5 !== null) {
            const tClosed = closedBar.minuteIndex;
            const revCheck = this.checkReverseEntryConditions({
              bars: symInput.todayBars,
              roll5Map,
              t: tClosed,
              price: closedBar.price,
              vwap: closedVwap,
              curRoll5,
              marketContext: input.marketContext,
              cfg,
            });
            if (record) record.reverse = revCheck.summary;
            if (revCheck.matched) {
              const nextRevCount = revEntriesToday + 1;
              const ruleKey = `FUSION:${sym}:REV_SELL:${tradeDate}:E${nextRevCount}`;
              if (this.triggeredRuleKeys.has(ruleKey)) {
                if (record) record.reverse = '当日已提醒';
              } else {
                this.triggeredRuleKeys.add(ruleKey);
                const revSlPrice = roundHalfUp(livePrice * (1 - cfg.revStopLoss), decimals);
                const dayMin = symInput.todayBars.reduce(
                  (mn, b) => (b.minuteIndex <= tClosed ? Math.min(mn, b.price) : mn),
                  livePrice
                );
                pos.status = 'OPEN';
                if (isEtf) pos.entryConfig = { ...cfg };
                pos.side = 'REV';
                pos.availShares = Math.max(0, pos.availShares - 1);
                pos.frozenShares = 0;
                pos.settlementDate = tradeDate;
                pos.entryDate = tradeDate;
                pos.entryMinuteIndex = tClosed;
                pos.entryPrice = livePrice;
                pos.entryDayMinPrice = Math.min(dayMin, livePrice);
                pos.holdTradingDays = 0;
                pos.refLow = Math.min(dayMin, livePrice);
                pos.seenBounce = false;
                pos.peakSinceLow = livePrice;
                pos.inDipRetest = false;
                pos.retestStartMinuteIndex = null;
                pos.retestMinPrice = null;
                pos.retestVolSum = 0;
                pos.retestVolCount = 0;
                pos.seenBelowVwap = closedBar.price <= closedVwap;
                pos.aboveVwapCount = 0;
                pos.pendingExitReason = null;
                pos.entriesTodayDate = tradeDate;
                pos.entriesTodayCount = entriesToday;
                pos.revEntriesTodayCount = nextRevCount;
                pos.lastEvalDate = tradeDate;
                pos.lastEvalMinuteIndex = tClosed;
                pos.updatedAt = input.timestampMs;
                posChanged = true;

                const meta: FusionAlertMeta = {
                  action: 'SELL',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId: 'etf_dual_t_mutex',
                  tradeSide: 'REV',
                  isEntry: true,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: Math.round(curRoll5 * 100) / 100,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason: null,
                  entryPrice: livePrice,
                  unrealizedPct: 0,
                  stopLossPrice: revSlPrice,
                  limitBlocked: false,
                  ruleSummary: revCheck.summary,
                  invalidation: `涨破 ${formatFusionPrice(revSlPrice, sym)}（+${Math.abs(cfg.revStopLoss * 100).toFixed(0)}%）防卖飞买回；首日${cfg.revD1Grace}分钟后站回均价线连续${cfg.revVwapConfirm}分钟接回`,
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: liveMinute,
                  eventType: 'FUSION_SELL',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey,
                  fusionMeta: meta,
                  message: `ETF反T卖开 ${formatFusionPrice(livePrice, sym)}（均价 ${formatFusionPrice(displayVwap, sym)} · 量比 ${curRoll5.toFixed(2)}x · 防卖飞 ${formatFusionPrice(revSlPrice, sym)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'SELL', reason: revCheck.summary });
                statusHint = '刚触发反T卖开';
              }
            }
          }

          if (isNewClosedMinute && closedBar !== null && pos.status !== 'OPEN') {
            pos.lastEvalDate = tradeDate;
            pos.lastEvalMinuteIndex = closedBar.minuteIndex;
          }
        } else if (pos.side === 'FWD') {
          // === 正 T 持仓出场 ===
          if (!enhanced && pos.entryDate === tradeDate) {
            pos.entryDayMaxPrice = Math.max(pos.entryDayMaxPrice ?? livePrice, livePrice);
          }

          const entryP = pos.entryPrice!;
          const liveRet = livePrice / entryP - 1;
          let exitReason: FusionExitReason | null = null;
          let exitMinuteIdx = liveMinute;

          if (pos.pendingExitReason !== null) {
            exitReason = pos.pendingExitReason;
          } else if (liveRet <= cfg.stopLoss) {
            exitReason = 'STOP_LOSS';
          }

          if (isNewClosedMinute && closedBar !== null) {
            const tClosed = closedBar.minuteIndex;
            const inEntryBar = pos.entryDate === tradeDate && tClosed <= (pos.entryMinuteIndex ?? -1);
            if (!inEntryBar) {
              if (!enhanced && closedVwap !== null) {
                if (closedBar.price >= closedVwap) {
                  pos.seenAboveVwap = true;
                }
                pos.belowVwapCount =
                  closedBar.price < closedVwap * (1 - cfg.vwapBuf) ? pos.belowVwapCount + 1 : 0;
              }
              if (!enhanced) this.advanceSurgeState(pos, closedBar.price, closedVwap, tClosed, curRoll5, cfg);

              if (exitReason === null) {
                exitReason = enhanced ? enhancedExit(
                  pos, tradeDate, closedBar, new Map(symInput.todayBars.map((b) => [b.minuteIndex, b])),
                  closedVwap ?? NaN, curRoll5, input.marketContext.mktCumSlope5d
                ) : this.pickExitReason({
                  pos,
                  tradeDate,
                  t: tClosed,
                  price: closedBar.price,
                  vwap: closedVwap,
                  bars: symInput.todayBars,
                  mktCumSlope5d: input.marketContext.mktCumSlope5d,
                  cfg,
                });
                if (exitReason !== null) {
                  exitMinuteIdx = liveMinute;
                }
              }
              pos.lastEvalDate = tradeDate;
              pos.lastEvalMinuteIndex = tClosed;
              pos.updatedAt = input.timestampMs;
              posChanged = true;
            }
          }

          if (exitReason !== null) {
            const retPct = liveRet * 100;
            const reasonLabel = getFusionExitReasonLabel(exitReason);

            if (atLimitDown) {
              const blockedKey = `FUSION:${sym}:SELL_LOCK:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (pos.pendingExitReason !== exitReason) {
                pos.pendingExitReason = exitReason;
                pos.updatedAt = input.timestampMs;
                posChanged = true;
              }
              if (!this.triggeredRuleKeys.has(blockedKey)) {
                this.triggeredRuleKeys.add(blockedKey);
                const meta: FusionAlertMeta = {
                  action: 'SELL',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId,
                  tradeSide: 'FWD',
                  isEntry: false,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: true,
                  ruleSummary: `${reasonLabel}（当前跌停封板，开板顺延卖出）`,
                  invalidation: '开板脱离跌停后将立即补发卖出提醒',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_SELL',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey: blockedKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发（跌停封板暂难成交，开板顺延）· 浮盈 ${formatPct(retPct)}`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, {
                  action: 'SELL',
                  reason: `${reasonLabel}（跌停顺延）`,
                });
                statusHint = '跌停顺延待卖';
              }
            } else {
              const wasBlocked = pos.pendingExitReason !== null;
              const keySuffix = wasBlocked ? 'SELL_UNBLOCK' : 'SELL';
              const ruleKey = `FUSION:${sym}:${keySuffix}:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (!this.triggeredRuleKeys.has(ruleKey)) {
                this.triggeredRuleKeys.add(ruleKey);
                const keepEntriesDate = pos.entriesTodayDate;
                const keepEntriesCount = pos.entriesTodayCount;
                const keepRevEntriesCount = pos.revEntriesTodayCount;
                const keepEvalMin = closedBar?.minuteIndex ?? pos.lastEvalMinuteIndex;
                const nextAvail = isEtf ? Math.max(0, pos.availShares - 1) : 1;
                const nextFrozen = isEtf ? pos.frozenShares : 0;
                const meta: FusionAlertMeta = {
                  action: 'SELL',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId,
                  tradeSide: 'FWD',
                  isEntry: false,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: false,
                  ruleSummary: wasBlocked ? `${reasonLabel}（已开板补发）` : reasonLabel,
                  invalidation: 'T 出来的利润不存在卖飞，平仓后等待下次合格信号',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_SELL',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发 ${formatFusionPrice(livePrice, sym)}（入场 ${formatFusionPrice(entryP, sym)} · 浮盈 ${formatPct(retPct)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'SELL', reason: reasonLabel });
                const closed = createEmptyPosition(sym, symInput.name, input.timestampMs, tradeDate);
                closed.availShares = nextAvail;
                closed.frozenShares = nextFrozen;
                closed.entriesTodayDate = keepEntriesDate;
                closed.entriesTodayCount = keepEntriesCount;
                closed.revEntriesTodayCount = keepRevEntriesCount;
                closed.lastEvalDate = tradeDate;
                closed.lastEvalMinuteIndex = keepEvalMin;
                this.positions.set(sym, closed);
                pos = closed;
                posChanged = true;
                statusHint = `已触发${reasonLabel}`;
              }
            }
          }
        } else if (pos.side === 'REV' && isEtf) {
          // === ETF 反 T 空底仓买回 ===
          if (!enhanced && pos.entryDate === tradeDate) {
            pos.entryDayMinPrice = Math.min(pos.entryDayMinPrice ?? livePrice, livePrice);
          }

          const entryP = pos.entryPrice!;
          const liveRet = 1 - livePrice / entryP;
          let exitReason: FusionExitReason | null = null;
          let exitMinuteIdx = liveMinute;

          if (pos.pendingExitReason !== null) {
            exitReason = pos.pendingExitReason;
          } else if (liveRet <= cfg.revStopLoss) {
            exitReason = 'REV_STOP_LOSS';
          }

          if (isNewClosedMinute && closedBar !== null) {
            const tClosed = closedBar.minuteIndex;
            const inEntryBar = pos.entryDate === tradeDate && tClosed <= (pos.entryMinuteIndex ?? -1);
            if (!inEntryBar) {
              if (!enhanced && closedVwap !== null) {
                if (closedBar.price <= closedVwap) {
                  pos.seenBelowVwap = true;
                }
                pos.aboveVwapCount =
                  closedBar.price > closedVwap * (1 + cfg.revVwapBuf) ? pos.aboveVwapCount + 1 : 0;
              }
              if (!enhanced) this.advanceDipRetestState(pos, closedBar.price, closedVwap, tClosed, curRoll5, cfg);

              if (exitReason === null) {
                exitReason = enhanced ? enhancedExit(
                  pos, tradeDate, closedBar, new Map(symInput.todayBars.map((b) => [b.minuteIndex, b])),
                  closedVwap ?? NaN, curRoll5, input.marketContext.mktCumSlope5d
                ) : this.pickReverseExitReason({
                  pos,
                  tradeDate,
                  t: tClosed,
                  price: closedBar.price,
                  vwap: closedVwap,
                  bars: symInput.todayBars,
                  mktCumSlope5d: input.marketContext.mktCumSlope5d,
                  cfg,
                });
                if (exitReason !== null) {
                  exitMinuteIdx = liveMinute;
                }
              }
              pos.lastEvalDate = tradeDate;
              pos.lastEvalMinuteIndex = tClosed;
              pos.updatedAt = input.timestampMs;
              posChanged = true;
            }
          }

          if (exitReason !== null) {
            const retPct = liveRet * 100;
            const reasonLabel = getFusionExitReasonLabel(exitReason);

            if (atLimitUp) {
              const blockedKey = `FUSION:${sym}:REV_BUY_LOCK:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (pos.pendingExitReason !== exitReason) {
                pos.pendingExitReason = exitReason;
                pos.updatedAt = input.timestampMs;
                posChanged = true;
              }
              if (!this.triggeredRuleKeys.has(blockedKey)) {
                this.triggeredRuleKeys.add(blockedKey);
                const meta: FusionAlertMeta = {
                  action: 'BUY',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId: 'etf_dual_t_mutex',
                  tradeSide: 'REV',
                  isEntry: false,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: true,
                  ruleSummary: `${reasonLabel}（当前涨停封板，开板顺延买回）`,
                  invalidation: '开板脱离涨停后将立即补发买回提醒',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_BUY',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey: blockedKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发（涨停封板暂难买回，开板顺延）· 差价 ${formatPct(retPct)}`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, {
                  action: 'BUY',
                  reason: `${reasonLabel}（涨停顺延）`,
                });
                statusHint = '涨停顺延待买回';
              }
            } else {
              const wasBlocked = pos.pendingExitReason !== null;
              const keySuffix = wasBlocked ? 'REV_BUY_UNBLOCK' : 'REV_BUY';
              const ruleKey = `FUSION:${sym}:${keySuffix}:${tradeDate}:${exitReason}:${pos.entryDate ?? tradeDate}`;
              if (!this.triggeredRuleKeys.has(ruleKey)) {
                this.triggeredRuleKeys.add(ruleKey);
                const keepEntriesDate = pos.entriesTodayDate;
                const keepEntriesCount = pos.entriesTodayCount;
                const keepRevEntriesCount = pos.revEntriesTodayCount;
                const keepEvalMin = closedBar?.minuteIndex ?? pos.lastEvalMinuteIndex;
                // 严格遵循 A 股 T+1：买回的份额当日进入 frozen，avail 保持不变直到次日交收
                const nextAvail = pos.availShares;
                const nextFrozen = pos.frozenShares + 1;
                const meta: FusionAlertMeta = {
                  action: 'BUY',
                  ...(isEtf ? { etfStrategy: cfg.etfStrategy } : {}),
                  preset: cfg.preset,
                  strategyId: 'etf_dual_t_mutex',
                  tradeSide: 'REV',
                  isEntry: false,
                  triggerPrice: livePrice,
                  vwap: displayVwap,
                  etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
                  mktProjJumpYi5: input.marketContext.mktProjJumpYi5,
                  spreadPct: input.marketContext.spreadPct,
                  exitReason,
                  entryPrice: entryP,
                  unrealizedPct: Math.round(retPct * 100) / 100,
                  stopLossPrice,
                  limitBlocked: false,
                  ruleSummary: wasBlocked ? `${reasonLabel}（已开板补发）` : reasonLabel,
                  invalidation: '买回底仓后份额当日冻结，次日开盘恢复 T+1 可用',
                };
                triggeredEvents.push({
                  symbol: sym,
                  name: symInput.name,
                  tradeDate,
                  minuteIndex: exitMinuteIdx,
                  eventType: 'FUSION_BUY',
                  direction: null,
                  slope: null,
                  windowMultiple: null,
                  cumRatio: null,
                  ruleKey,
                  fusionMeta: meta,
                  message: `${reasonLabel} 触发 ${formatFusionPrice(livePrice, sym)}（卖开 ${formatFusionPrice(entryP, sym)} · 差价 ${formatPct(retPct)}）`,
                  createdAt: input.timestampMs,
                });
                this.lastSignalBySymbol.set(sym, { action: 'BUY', reason: reasonLabel });
                const closed = createEmptyPosition(sym, symInput.name, input.timestampMs, tradeDate);
                closed.availShares = nextAvail;
                closed.frozenShares = nextFrozen;
                closed.entriesTodayDate = keepEntriesDate;
                closed.entriesTodayCount = keepEntriesCount;
                closed.revEntriesTodayCount = keepRevEntriesCount;
                closed.lastEvalDate = tradeDate;
                closed.lastEvalMinuteIndex = keepEvalMin;
                this.positions.set(sym, closed);
                pos = closed;
                posChanged = true;
                statusHint = `已触发${reasonLabel}`;
              }
            }
          }
        }
      }

      // 实时止损和开板补发可以出现在同一根闭合分钟之后的任意快照。
      if (reviewing && triggeredEvents.length > eventCount) {
        const event = triggeredEvents[eventCount];
        decisions[sym] = {
          ...(decisions[sym] ?? decision('')), skipped: false, reason: event.fusionMeta!.ruleSummary,
        };
      }
      if (posChanged && pos) {
        changedPositions.push(structuredClone(pos));
      }

      const lastSig = this.lastSignalBySymbol.get(sym) ?? null;
      const openNow = pos?.status === 'OPEN';
      symbolStates[sym] = {
        ...(isEtf ? {
          etfStrategy: openNow ? cfg.etfStrategy : selected.etfStrategy,
          nextEtfStrategy: selected.etfStrategy,
        } : {}),
        enabled: live.enabled && symInput.enabled && strategyId !== null,
        strategyId,
        inPosition: openNow,
        positionSide: openNow ? pos!.side : null,
        availShares: isEtf ? (pos ? pos.availShares : 1) : null,
        frozenShares: isEtf ? (pos ? pos.frozenShares : 0) : null,
        entryDate: openNow ? pos!.entryDate : null,
        entryPrice: openNow ? pos!.entryPrice : null,
        holdTradingDays: openNow ? pos!.holdTradingDays : 0,
        unrealizedPct:
          openNow && unrealizedPct !== null ? Math.round(unrealizedPct * 100) / 100 : null,
        stopLossPrice: openNow ? stopLossPrice : null,
        vwap: displayVwap !== null ? roundHalfUp(displayVwap, decimals) : null,
        etfRoll5: curRoll5 !== null ? Math.round(curRoll5 * 100) / 100 : null,
        entriesToday,
        revEntriesToday,
        lastSignalAction: lastSig?.action ?? null,
        lastSignalReason: lastSig?.reason ?? null,
        pendingExitReason: pos?.pendingExitReason ?? null,
        statusHint,
      };
    }

    return {
      triggeredEvents,
      changedPositions,
      symbolStates,
      decisions,
    };
  }

  private checkEntryConditions(params: {
    bars: readonly FusionBarPoint[];
    roll5Map: ReadonlyMap<number, number>;
    t: number;
    price: number;
    vwap: number;
    curRoll5: number;
    marketContext: FusionMarketContext;
    cfg: FusionStrategyConfig;
  }): { matched: boolean; summary: string } {
    const { bars, roll5Map, t, price, vwap, curRoll5, marketContext, cfg } = params;

    const prevW = roll5Map.get(t - cfg.etfW);
    if (prevW === undefined) return { matched: false, summary: '前序量比不可用' };
    let minPrior = Number.POSITIVE_INFINITY;
    for (let k = t - cfg.etfShrinkL; k <= t - 1; k++) {
      const val = roll5Map.get(k);
      if (val !== undefined && val < minPrior) {
        minPrior = val;
      }
    }
    const etfS2e =
      minPrior <= cfg.etfShrinkTh &&
      curRoll5 >= cfg.etfExpandTh &&
      curRoll5 - prevW >= cfg.etfTurnDelta &&
      curRoll5 <= cfg.etfSpikeCap;
    if (!etfS2e) return { matched: false, summary: '缩转放条件未满足' };

    if (cfg.mktFilterMode === 'proj_rising') {
      if (
        marketContext.mktProjJumpYi5 === null ||
        marketContext.mktProjJumpYi5 < cfg.mktFilterTh
      ) {
        return { matched: false, summary: '大盘预测变化未通过' };
      }
    } else if (cfg.mktFilterMode === 'not_shrinking_hard') {
      if (
        marketContext.mktCumPctPrev === null ||
        marketContext.mktCumPctPrev < cfg.mktFilterTh
      ) {
        return { matched: false, summary: '大盘累计量能未通过' };
      }
    }

    const barByMin = new Map<number, FusionBarPoint>();
    for (const b of bars) barByMin.set(b.minuteIndex, b);
    let min3Prev = Number.POSITIVE_INFINITY;
    for (let k = t - 3; k <= t - 1; k++) {
      const bp = barByMin.get(k);
      if (bp && bp.price < min3Prev) min3Prev = bp.price;
    }
    const vwapOk =
      price > vwap &&
      (cfg.etfStrategy === 'D' || min3Prev <= vwap * (1 + cfg.vwapProx)) &&
      price <= vwap * (1 + cfg.maxVwapDist);
    if (!vwapOk) {
      const summary = price <= vwap ? '未站上均价线'
        : cfg.etfStrategy !== 'D' && min3Prev > vwap * (1 + cfg.vwapProx) ? '近三分钟未贴线' : '高于均价线过远';
      return { matched: false, summary };
    }

    if (cfg.antiKnife) {
      const bpPrev5 = barByMin.get(t - cfg.etfW);
      if (!bpPrev5 || bpPrev5.price <= 0 || price <= bpPrev5.price) {
        return { matched: false, summary: '正向动量不足' };
      }
    }

    const mktNote =
      cfg.mktFilterMode === 'proj_rising' && marketContext.mktProjJumpYi5 !== null
        ? `大盘预测斜率 ${marketContext.mktProjJumpYi5 >= 0 ? '+' : ''}${marketContext.mktProjJumpYi5.toFixed(0)}亿`
        : '大盘量能通过';
    return {
      matched: true,
      summary: `缩转放(${minPrior.toFixed(2)}→${curRoll5.toFixed(2)}x) + 站上均价线 + ${mktNote}`,
    };
  }

  private checkReverseEntryConditions(params: {
    bars: readonly FusionBarPoint[];
    roll5Map: ReadonlyMap<number, number>;
    t: number;
    price: number;
    vwap: number;
    curRoll5: number;
    marketContext: FusionMarketContext;
    cfg: FusionStrategyConfig;
  }): { matched: boolean; summary: string } {
    const { bars, roll5Map, t, price, vwap, curRoll5, marketContext, cfg } = params;

    const prevW = roll5Map.get(t - cfg.etfW);
    if (prevW === undefined) return { matched: false, summary: '前序量比不可用' };
    let minPrior = Number.POSITIVE_INFINITY;
    for (let k = t - cfg.etfShrinkL; k <= t - 1; k++) {
      const val = roll5Map.get(k);
      if (val !== undefined && val < minPrior) {
        minPrior = val;
      }
    }
    const etfDropExpand =
      minPrior <= cfg.revShrinkTh &&
      curRoll5 >= cfg.revExpandTh &&
      curRoll5 - prevW >= cfg.revTurnDelta &&
      curRoll5 <= cfg.revSpikeCap;
    if (!etfDropExpand) return { matched: false, summary: '缩转放条件未满足' };

    if (
      marketContext.mktProjJumpYi5 === null ||
      marketContext.mktProjJumpYi5 > cfg.revMktTh
    ) {
      return { matched: false, summary: '大盘预测变化未通过' };
    }

    const barByMin = new Map<number, FusionBarPoint>();
    for (const b of bars) barByMin.set(b.minuteIndex, b);
    let max3Prev = Number.NEGATIVE_INFINITY;
    for (let k = t - 3; k <= t - 1; k++) {
      const bp = barByMin.get(k);
      if (bp && bp.price > max3Prev) max3Prev = bp.price;
    }
    const vwapBreakOk =
      price < vwap &&
      (cfg.etfStrategy === 'D' || max3Prev >= vwap * (1 - cfg.revVwapProx)) &&
      price >= vwap * (1 - cfg.revMaxVwapDist);
    if (!vwapBreakOk) {
      const summary = price >= vwap ? '未跌破均价线'
        : cfg.etfStrategy !== 'D' && max3Prev < vwap * (1 - cfg.revVwapProx) ? '近三分钟未贴线' : '低于均价线过远';
      return { matched: false, summary };
    }

    const bpPrev5 = barByMin.get(t - cfg.etfW);
    if (!bpPrev5 || bpPrev5.price <= 0 || price >= bpPrev5.price) {
      return { matched: false, summary: '反向动量不足' };
    }

    const mktNote = `大盘预测斜率 ${marketContext.mktProjJumpYi5 >= 0 ? '+' : ''}${marketContext.mktProjJumpYi5.toFixed(0)}亿`;
    return {
      matched: true,
      summary: `放量砸盘(${minPrior.toFixed(2)}→${curRoll5.toFixed(2)}x) + 跌破均价线 + ${mktNote}`,
    };
  }

  private advanceSurgeState(
    pos: FusionPositionRow,
    pv: number,
    vwap: number | null,
    t: number,
    curRoll5: number | null,
    cfg: FusionStrategyConfig
  ): void {
    const refHigh = pos.refHigh ?? pv;
    if (!pos.inSurge) {
      if (pv >= refHigh) {
        pos.refHigh = pv;
        pos.troughSinceHigh = pv;
        pos.seenPullback = false;
      } else {
        const trough = Math.min(pos.troughSinceHigh ?? pv, pv);
        pos.troughSinceHigh = trough;
        if (refHigh > 0 && (refHigh - trough) / refHigh >= cfg.pbPct) {
          pos.seenPullback = true;
        }
        const reboundHit =
          pv >= refHigh * (1 - cfg.nearHighPct) ||
          (trough > 0 && (pv - trough) / trough >= 0.003 && (vwap === null || pv >= vwap));
        if (pos.seenPullback && reboundHit) {
          pos.inSurge = true;
          pos.surgeStartMinuteIndex = t;
          pos.surgeMaxPrice = pv;
          pos.surgeVolSum = curRoll5 !== null && Number.isFinite(curRoll5) ? curRoll5 : 1.0;
          pos.surgeVolCount = 1;
        }
      }
    } else {
      if (pos.surgeMaxPrice === null || pv > pos.surgeMaxPrice) {
        pos.surgeMaxPrice = pv;
      }
      if (curRoll5 !== null && Number.isFinite(curRoll5)) {
        pos.surgeVolSum += curRoll5;
        pos.surgeVolCount += 1;
      }
    }
  }

  private advanceDipRetestState(
    pos: FusionPositionRow,
    pv: number,
    vwap: number | null,
    t: number,
    curRoll5: number | null,
    cfg: FusionStrategyConfig
  ): void {
    const refLow = pos.refLow ?? pv;
    if (!pos.inDipRetest) {
      if (pv <= refLow) {
        pos.refLow = pv;
        pos.peakSinceLow = pv;
        pos.seenBounce = false;
      } else {
        const peak = Math.max(pos.peakSinceLow ?? pv, pv);
        pos.peakSinceLow = peak;
        if (refLow > 0 && (pv - refLow) / refLow >= cfg.revPbPct) {
          pos.seenBounce = true;
        }
        const retestHit =
          pv <= refLow * (1 + cfg.revNearLowPct) ||
          (peak > 0 && (peak - pv) / peak >= 0.003 && (vwap === null || pv <= vwap));
        if (pos.seenBounce && retestHit) {
          pos.inDipRetest = true;
          pos.retestStartMinuteIndex = t;
          pos.retestMinPrice = pv;
          pos.retestVolSum = curRoll5 !== null && Number.isFinite(curRoll5) ? curRoll5 : 1.0;
          pos.retestVolCount = 1;
        }
      }
    } else {
      if (pos.retestMinPrice === null || pv < pos.retestMinPrice) {
        pos.retestMinPrice = pv;
      }
      if (curRoll5 !== null && Number.isFinite(curRoll5)) {
        pos.retestVolSum += curRoll5;
        pos.retestVolCount += 1;
      }
    }
  }

  private pickExitReason(params: {
    pos: FusionPositionRow;
    tradeDate: string;
    t: number;
    price: number;
    vwap: number | null;
    bars: readonly FusionBarPoint[];
    mktCumSlope5d: number | null;
    cfg: FusionStrategyConfig;
  }): FusionExitReason | null {
    const { pos, tradeDate, t, price, vwap, bars, mktCumSlope5d, cfg } = params;
    if (pos.pendingExitReason !== null) {
      return pos.pendingExitReason;
    }

    const entryP = pos.entryPrice!;
    const retNow = price / entryP - 1;

    if (retNow <= cfg.stopLoss) {
      return 'STOP_LOSS';
    }

    if (pos.belowVwapCount >= cfg.vwapConfirm) {
      if (pos.entryDate === tradeDate) {
        if (pos.seenAboveVwap && t >= (pos.entryMinuteIndex ?? 0) + cfg.d1Grace) {
          return 'ACT15_T2_VWAP_BREAK';
        }
      } else if (t >= cfg.d2Grace) {
        return 'ACT15_T2_VWAP_BREAK';
      }
    }

    if (
      pos.inSurge &&
      pos.surgeStartMinuteIndex !== null &&
      t - pos.surgeStartMinuteIndex >= cfg.tWait
    ) {
      const surgeMax = pos.surgeMaxPrice ?? price;
      const refHigh = pos.refHigh ?? price;
      if (surgeMax <= refHigh * (1 + cfg.brkEps)) {
        const avgRv = pos.surgeVolSum / Math.max(pos.surgeVolCount, 1);
        if (avgRv <= cfg.shrinkExitThresh) {
          return 'ACT15_T1_NO_NEW_HIGH';
        }
        if (surgeMax > refHigh) {
          pos.refHigh = surgeMax;
        }
        pos.inSurge = false;
        pos.seenPullback = false;
        pos.troughSinceHigh = price;
      } else {
        pos.refHigh = surgeMax;
        pos.inSurge = false;
        pos.seenPullback = false;
        pos.troughSinceHigh = price;
      }
    }

    if (cfg.enableR1D2 && t > 119 && mktCumSlope5d !== null && mktCumSlope5d <= cfg.r1D2Slope) {
      let amHigh = 0;
      for (const b of bars) {
        if (b.minuteIndex <= 119 && b.price > amHigh) {
          amHigh = b.price;
        }
      }
      if (amHigh > 0 && price >= amHigh * 0.999) {
        return 'ACT15_T3_VOL_STALL';
      }
    }

    if (t >= 234) {
      if (pos.holdTradingDays >= cfg.maxHoldDays) {
        return pos.holdTradingDays === 0 ? 'EOD_FORCE_T0' : 'NEXT_DAY_FORCE_T1';
      }
      if (cfg.overnightGate === 'above_vwap' && vwap !== null && price < vwap) {
        return 'EOD_GATE_EXIT';
      }
    }

    return null;
  }

  private pickReverseExitReason(params: {
    pos: FusionPositionRow;
    tradeDate: string;
    t: number;
    price: number;
    bars: readonly FusionBarPoint[];
    vwap: number | null;
    mktCumSlope5d: number | null;
    cfg: FusionStrategyConfig;
  }): FusionExitReason | null {
    const { pos, tradeDate, t, price, bars, mktCumSlope5d, cfg } = params;
    if (pos.pendingExitReason !== null) {
      return pos.pendingExitReason;
    }

    const entryP = pos.entryPrice!;
    const retNow = 1 - price / entryP;

    if (retNow <= cfg.revStopLoss) {
      return 'REV_STOP_LOSS';
    }

    if (pos.aboveVwapCount >= cfg.revVwapConfirm) {
      if (pos.entryDate === tradeDate) {
        if (pos.seenBelowVwap && t >= (pos.entryMinuteIndex ?? 0) + cfg.revD1Grace) {
          return 'REV_RECLAIM_VWAP';
        }
      } else if (t >= cfg.revD2Grace) {
        return 'REV_RECLAIM_VWAP';
      }
    }

    if (
      pos.inDipRetest &&
      pos.retestStartMinuteIndex !== null &&
      t - pos.retestStartMinuteIndex >= cfg.revTWait
    ) {
      const retestMin = pos.retestMinPrice ?? price;
      const refLow = pos.refLow ?? price;
      if (retestMin >= refLow * (1 - cfg.revBrkEps)) {
        const avgRv = pos.retestVolSum / Math.max(pos.retestVolCount, 1);
        if (avgRv <= cfg.revShrinkExitThresh) {
          return 'REV_T1_NO_NEW_LOW';
        }
        if (retestMin < refLow) {
          pos.refLow = retestMin;
        }
        pos.inDipRetest = false;
        pos.seenBounce = false;
        pos.peakSinceLow = price;
      } else {
        pos.refLow = retestMin;
        pos.inDipRetest = false;
        pos.seenBounce = false;
        pos.peakSinceLow = price;
      }
    }

    if (t > 119 && mktCumSlope5d !== null && mktCumSlope5d >= cfg.revT3Slope) {
      let amLow = Number.POSITIVE_INFINITY;
      for (const b of bars) {
        if (b.minuteIndex <= 119 && b.price < amLow) {
          amLow = b.price;
        }
      }
      if (Number.isFinite(amLow) && amLow > 0 && price <= amLow * 1.001) {
        return 'REV_T3_VOL_RECOVER';
      }
    }

    if (t >= 234 && pos.holdTradingDays >= cfg.revMaxHoldDays) {
      return pos.holdTradingDays === 0 ? 'REV_EOD_FORCE_T0' : 'REV_NEXT_DAY_FORCE_T1';
    }

    return null;
  }
}
