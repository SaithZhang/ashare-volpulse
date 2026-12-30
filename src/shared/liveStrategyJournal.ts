import type { FusionTradeSide, ObservationStrategy, ReplayFusionSignal } from './types';

export interface JournalIdentity {
  runId: string;
  strategy: ObservationStrategy;
  displayName?: string;
  version: string;
  symbol: string;
  name: string;
}

export interface JournalSummary extends JournalIdentity {
  joinedAt: number;
  observedAt: number;
  quoteAt: number | null;
  minuteIndex: number | null;
  status: 'ACTIVE' | 'SKIPPED' | 'PAUSED';
  reason: string | null;
  gaps: number;
}

export interface JournalPosition extends JournalIdentity {
  positionId: string;
  side: FusionTradeSide;
  status: 'OPEN' | 'CLOSED' | 'RESET';
  entryAt: number;
  entryPrice: number;
  stopLossPrice?: number | null;
  endAt: number | null;
  endPrice: number | null;
  reason: string | null;
  blocked: boolean;
}

export type JournalSignal = ReplayFusionSignal & JournalIdentity & {
  positionId: string | null;
  quoteAt: number | null;
};

/** 仅真实调度器的静默模拟。时间均为毫秒，重置不产生买卖点。 */
export interface LiveStrategyJournal {
  tradeDate: string;
  summaries: JournalSummary[];
  signals: JournalSignal[];
  positions: JournalPosition[];
  warnings: string[];
}

export interface ResetStrategyPositionRequest {
  runId: string;
  positionId: string;
  reason: string;
}
export interface ResetStrategyPositionResult {
  ok: boolean;
  message: string;
}

/** 仅主提醒原始开仓，拒绝改价、手工登记及失配的旧请求。 */
export interface ResetMainStrategyPositionRequest {
  entryId: number;
  symbol: string;
  entryAt: number;
  reason: string;
}
