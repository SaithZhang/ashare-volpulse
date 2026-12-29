import type { FusionExitReason, FusionPositionRow, FusionStrategyConfig } from '../shared/types';

export interface FusionBarPoint {
  readonly minuteIndex: number;
  readonly price: number;
  readonly cumVolume: number;
  readonly cumTurnover: number;
  readonly barTurnover: number | null;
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

// 策略只读开仓事实和上次评估位置，只能返回跟踪字段，不能修改交收或账本。
export type FusionRuleState = Pick<FusionPositionRow,
  | 'entryDayMaxPrice' | 'entryDayMinPrice' | 'tracking'
  | 'refHigh' | 'seenPullback' | 'troughSinceHigh' | 'inSurge' | 'surgeStartMinuteIndex'
  | 'surgeMaxPrice' | 'surgeVolSum' | 'surgeVolCount' | 'seenAboveVwap' | 'belowVwapCount'
  | 'refLow' | 'seenBounce' | 'peakSinceLow' | 'inDipRetest' | 'retestStartMinuteIndex'
  | 'retestMinPrice' | 'retestVolSum' | 'retestVolCount' | 'seenBelowVwap' | 'aboveVwapCount'
>;

export type FusionRulePosition = FusionRuleState & Readonly<Pick<FusionPositionRow,
  | 'side' | 'entryDate' | 'entryMinuteIndex' | 'entryPrice' | 'holdTradingDays'
  | 'lastEvalDate' | 'lastEvalMinuteIndex'
>>;

export interface FusionMinuteInput {
  readonly cfg: Readonly<FusionStrategyConfig>;
  readonly tradeDate: string;
  readonly bar: FusionBarPoint;
  readonly bars: readonly FusionBarPoint[];
  readonly vwap: number | null;
  readonly curRoll5: number | null;
  readonly mktCumSlope5d: number | null;
  /** 宿主已确定顺延或实时止损，策略不得覆盖；A 仍推进计数，D 跳过。 */
  readonly hasPriorityExit: boolean;
}

export interface FusionMinuteResult {
  readonly state: Partial<FusionRuleState>;
  readonly exitReason: FusionExitReason | null;
}
