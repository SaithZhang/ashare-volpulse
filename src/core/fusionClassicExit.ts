/** A 和个股使用可调预设。只推进本次评估的闭合分钟，跳号不清空均价线计数。 */
import type { FusionExitReason, FusionStrategyConfig } from '../shared/types';
import type { FusionMinuteInput, FusionMinuteResult, FusionRulePosition } from './fusionRuleTypes';

export function advanceClassicMinute(
  position: Readonly<FusionRulePosition>, input: FusionMinuteInput
): FusionMinuteResult {
  const { bar: { price, minuteIndex: t }, vwap, curRoll5, cfg, hasPriorityExit } = input;
  // A 只更新顶层字段，保留未参与本方向的状态。
  const pos = { ...position };
  if (pos.side === 'FWD') {
    if (vwap !== null) {
      if (price >= vwap) pos.seenAboveVwap = true;
      pos.belowVwapCount = price < vwap * (1 - cfg.vwapBuf) ? pos.belowVwapCount + 1 : 0;
    }
    advanceSurgeState(pos, price, vwap, t, curRoll5, cfg);
    const exitReason = hasPriorityExit ? null : pickExitReason(pos, input);
    const { refHigh, seenPullback, troughSinceHigh, inSurge, surgeStartMinuteIndex,
      surgeMaxPrice, surgeVolSum, surgeVolCount, seenAboveVwap, belowVwapCount } = pos;
    return { exitReason, state: {
      refHigh, seenPullback, troughSinceHigh, inSurge, surgeStartMinuteIndex,
      surgeMaxPrice, surgeVolSum, surgeVolCount, seenAboveVwap, belowVwapCount,
    } };
  }

  if (vwap !== null) {
    if (price <= vwap) pos.seenBelowVwap = true;
    pos.aboveVwapCount = price > vwap * (1 + cfg.revVwapBuf) ? pos.aboveVwapCount + 1 : 0;
  }
  advanceDipRetestState(pos, price, vwap, t, curRoll5, cfg);
  const exitReason = hasPriorityExit ? null : pickReverseExitReason(pos, input);
  const { refLow, seenBounce, peakSinceLow, inDipRetest, retestStartMinuteIndex,
    retestMinPrice, retestVolSum, retestVolCount, seenBelowVwap, aboveVwapCount } = pos;
  return { exitReason, state: {
    refLow, seenBounce, peakSinceLow, inDipRetest, retestStartMinuteIndex,
    retestMinPrice, retestVolSum, retestVolCount, seenBelowVwap, aboveVwapCount,
  } };
}

function advanceSurgeState(
  pos: FusionRulePosition,
  pv: number,
  vwap: number | null,
  t: number,
  curRoll5: number | null,
  cfg: Readonly<FusionStrategyConfig>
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

function advanceDipRetestState(
  pos: FusionRulePosition,
  pv: number,
  vwap: number | null,
  t: number,
  curRoll5: number | null,
  cfg: Readonly<FusionStrategyConfig>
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

function pickExitReason(pos: FusionRulePosition, input: FusionMinuteInput): FusionExitReason | null {
  const { tradeDate, bar: { minuteIndex: t, price }, bars, mktCumSlope5d, cfg, vwap } = input;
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

function pickReverseExitReason(pos: FusionRulePosition, input: FusionMinuteInput): FusionExitReason | null {
  const { tradeDate, bar: { minuteIndex: t, price }, bars, mktCumSlope5d, cfg } = input;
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
