import type { FusionAlertMeta, ReplayFusionSignal } from '../../src/shared/types';

export function recordedSignal(meta: Partial<FusionAlertMeta> = {}): ReplayFusionSignal {
  const action = meta.action ?? 'BUY';
  return {
    id: 1,
    symbol: '510300.SH',
    name: '测试 ETF',
    tradeDate: '2026-11-25',
    minuteIndex: 120,
    eventType: action === 'BUY' ? 'FUSION_BUY' : 'FUSION_SELL',
    createdAt: Date.parse('2026-11-25T13:00:07+08:00'),
    isRead: false,
    message: '盘中提醒',
    direction: null,
    slope: null,
    windowMultiple: null,
    cumRatio: null,
    fusionMeta: {
      action, preset: 'high_avg_ref', tradeSide: 'FWD',
      triggerPrice: 3.123, vwap: 3.12, etfRoll5: 1.25,
      mktProjJumpYi5: null, spreadPct: null, exitReason: null,
      entryPrice: null, unrealizedPct: null, stopLossPrice: null,
      limitBlocked: false, ruleSummary: '站上均价线', invalidation: '',
      ...meta,
    },
  };
}
