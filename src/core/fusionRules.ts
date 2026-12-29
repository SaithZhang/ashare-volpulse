/** 盘中和回放共用。个股使用 A 的正向规则，ETF 按宿主传入的有效参数分流。 */
import type { EtfStrategy, FusionStrategyConfig, FusionTradeSide } from '../shared/types';
import { advanceClassicMinute } from './fusionClassicExit';
import { advanceEnhancedMinute, makeProbes } from './fusionEnhancedExit';
import type {
  FusionBarPoint, FusionMarketContext, FusionMinuteInput, FusionMinuteResult,
  FusionRulePosition, FusionRuleState,
} from './fusionRuleTypes';

interface EntryInput {
  readonly cfg: Readonly<FusionStrategyConfig>;
  readonly marketContext: FusionMarketContext;
  readonly bars: readonly FusionBarPoint[];
  readonly bar: FusionBarPoint;
  readonly roll5Map: ReadonlyMap<number, number>;
  readonly vwap: number | null;
  readonly curRoll5: number | null;
  readonly entries: number;
  readonly atLimit: boolean;
}

function block(summary: string) {
  return { matched: false, summary };
}

/** 按原有顺序返回首个拦截原因；正反 T 共用量比窗口，市场方向和动量条件不同。 */
export function checkFusionEntry(
  side: FusionTradeSide, input: EntryInput
): { matched: boolean; summary: string } {
  const { cfg, marketContext: market, bars, bar, roll5Map, vwap, curRoll5, entries, atLimit } = input;
  const { minuteIndex: t, price } = bar;
  const rev = side === 'REV';
  if (!(t >= cfg.sessionStartBar && t < cfg.sessionEndBar)) return block('开仓时段外');
  if (vwap === null) return block('缺少均价线');
  if (curRoll5 === null) return block('量比不可用');
  if (!(entries < (rev ? 1 : cfg.maxEntriesPerDay))) return block(rev ? '反T次数已用完' : '正T次数已用完');
  if (rev ? market.revRl2BullBlocked : market.rl2Blocked) return block(rev ? 'RL2放量过滤' : 'RL2缩量过滤');
  if (atLimit) return block(rev ? '跌停' : '涨停');

  const prevW = roll5Map.get(t - cfg.etfW);
  if (prevW === undefined) return block('前序量比不可用');
  let minPrior = Infinity;
  for (let k = t - cfg.etfShrinkL; k < t; k++) {
    const val = roll5Map.get(k);
    if (val !== undefined && val < minPrior) minPrior = val;
  }
  const expanded =
    minPrior <= (rev ? cfg.revShrinkTh : cfg.etfShrinkTh) &&
    curRoll5 >= (rev ? cfg.revExpandTh : cfg.etfExpandTh) &&
    curRoll5 - prevW >= (rev ? cfg.revTurnDelta : cfg.etfTurnDelta) &&
    curRoll5 <= (rev ? cfg.revSpikeCap : cfg.etfSpikeCap);
  if (!expanded) return block('缩转放条件未满足');

  const jump = market.mktProjJumpYi5;
  let mktNote = '大盘量能通过';
  if (rev || cfg.mktFilterMode === 'proj_rising') {
    if (jump === null || (rev ? jump > cfg.revMktTh : jump < cfg.mktFilterTh)) {
      return block('大盘预测变化未通过');
    }
    mktNote = `大盘预测斜率 ${jump >= 0 ? '+' : ''}${jump.toFixed(0)}亿`;
  } else if (cfg.mktFilterMode === 'not_shrinking_hard' &&
      (market.mktCumPctPrev === null || market.mktCumPctPrev < cfg.mktFilterTh)) {
    return block('大盘累计量能未通过');
  }

  const byMinute = new Map(bars.map((b) => [b.minuteIndex, b]));
  if (rev ? price >= vwap : price <= vwap) return block(rev ? '未跌破均价线' : '未站上均价线');
  if (cfg.etfStrategy !== 'D') {
    const threshold = vwap * (rev ? 1 - cfg.revVwapProx : 1 + cfg.vwapProx);
    let near = false;
    for (let k = t - 3; k < t; k++) {
      const b = byMinute.get(k);
      if (b && (rev ? b.price >= threshold : b.price <= threshold)) near = true;
    }
    if (!near) return block('近三分钟未贴线');
  }
  if (rev ? price < vwap * (1 - cfg.revMaxVwapDist) : price > vwap * (1 + cfg.maxVwapDist)) {
    return block(rev ? '低于均价线过远' : '高于均价线过远');
  }
  if (rev || cfg.antiKnife) {
    const prev = byMinute.get(t - cfg.etfW);
    if (!prev || prev.price <= 0 || (rev ? price >= prev.price : price <= prev.price)) {
      return block(rev ? '反向动量不足' : '正向动量不足');
    }
  }

  const ratio = `(${minPrior.toFixed(2)}→${curRoll5.toFixed(2)}x)`;
  const signal = rev ? `放量砸盘${ratio} + 跌破均价线` : `缩转放${ratio} + 站上均价线`;
  return { matched: true, summary: `${signal} + ${mktNote}` };
}

function resetDirection(
  rev: boolean, reference: number | null, other: number, seen: boolean
): Partial<FusionRuleState> {
  return rev ? {
    refLow: reference, seenBounce: false, peakSinceLow: other, inDipRetest: false,
    retestStartMinuteIndex: null, retestMinPrice: null, retestVolSum: 0, retestVolCount: 0,
    seenBelowVwap: seen, aboveVwapCount: 0,
  } : {
    refHigh: reference, seenPullback: false, troughSinceHigh: other, inSurge: false,
    surgeStartMinuteIndex: null, surgeMaxPrice: null, surgeVolSum: 0, surgeVolCount: 0,
    seenAboveVwap: seen, belowVwapCount: 0,
  };
}

export function fusionEntryState(
  side: FusionTradeSide, bars: readonly FusionBarPoint[], bar: FusionBarPoint, vwap: number, livePrice: number
): Partial<FusionRuleState> {
  const rev = side === 'REV';
  const extreme = rev ? Math.min : Math.max;
  const reference = bars.reduce(
    (value, b) => b.minuteIndex <= bar.minuteIndex ? extreme(value, b.price) : value, livePrice
  );
  return {
    ...resetDirection(rev, reference, livePrice, rev ? bar.price <= vwap : bar.price >= vwap),
    ...(rev ? { entryDayMinPrice: reference } : { entryDayMaxPrice: reference }),
  };
}

export function fusionOvernightState(
  pos: Readonly<FusionRulePosition>, strategy: EtfStrategy | undefined
): Partial<FusionRuleState> {
  const rev = pos.side === 'REV';
  const ref = rev ? pos.entryDayMinPrice ?? pos.refLow ?? pos.entryPrice
    : pos.entryDayMaxPrice ?? pos.refHigh ?? pos.entryPrice;
  const state = resetDirection(rev, ref, rev ? 0 : Infinity, false);
  if (strategy === 'D') {
    state.tracking = {
      peak: pos.tracking?.peak ?? pos.entryPrice!,
      peakAt: pos.tracking?.peakAt ?? pos.entryMinuteIndex ?? 0,
      probes: makeProbes(rev, ref ?? pos.entryPrice!, null),
    };
  }
  return state;
}

// A 在开仓日逐快照记录本方向极值，D 只在有效闭合分钟中更新。
export function fusionLiveExtreme(
  pos: Readonly<FusionRulePosition>, strategy: EtfStrategy | undefined, tradeDate: string, price: number
): Partial<FusionRuleState> {
  if (strategy === 'D' || pos.entryDate !== tradeDate) return {};
  return pos.side === 'REV'
    ? { entryDayMinPrice: Math.min(pos.entryDayMinPrice ?? price, price) }
    : { entryDayMaxPrice: Math.max(pos.entryDayMaxPrice ?? price, price) };
}

export function advanceFusionMinute(
  pos: Readonly<FusionRulePosition>, input: FusionMinuteInput
): FusionMinuteResult {
  return input.cfg.etfStrategy === 'D'
    ? advanceEnhancedMinute(pos, input)
    : advanceClassicMinute(pos, input);
}
