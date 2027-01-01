import type { FusionTradeSide, ReplayFusionSignal } from './types';

export interface JournalIdentity {
  runId: string;
  /** 稳定的前向实验 ID，与回算选择器无关。 */
  strategy: string;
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
  /** V3 跨日价格按引擎口径折算，原始开仓信号不变。 */
  basisDate?: string;
  /** 同步仓的独立计分基准。entryPrice 仍为主 D 决策成本。 */
  syncBasis?: number;
  basisUnknown?: boolean;
  stopLossPrice?: number | null;
  endAt: number | null;
  endPrice: number | null;
  reason: string | null;
  blocked: boolean;
}

export type JournalSignal = ReplayFusionSignal & JournalIdentity & {
  execution?: { signalDate: string; signalMinuteIndex: number; minuteIndex: number; source: string; reason: string };
  positionId: string | null;
  quoteAt: number | null;
};

/** 仅真实调度器的静默模拟。时间均为毫秒，重置不产生买卖点。 */
export interface LiveStrategyJournal {
  tradeDate: string;
  catalog?: JournalCatalogItem[];
  readOnly?: boolean;
  monitorEnabled?: boolean;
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

export interface JournalCatalogItem {
  /** 指定版本仅适用这些标的。未设置时按 scope 判断。 */
  symbols?: readonly string[];
  strategyId: string;
  version: string;
  displayName: string;
  source: string;
  scope: 'stock' | 'etf';
  enabled: boolean;
  revision: number;
  openCount: number;
  status: 'ENABLED' | 'EXIT_ONLY' | 'DISABLED' | 'UNAVAILABLE';
  /** 展示日平仓整笔与当日中止，所有未平按有效行情估值。股票100股、ETF10000份，毛额元。 */
  score: {
    closedCount: number;
    resetCount: number;
    realized: number | null;
    floating: number | null;
    gaps: number | null;
  };
}

export interface SetJournalEnabledRequest {
  strategyId: string;
  version: string;
  enabled: boolean;
  revision: number;
  tradeDate: string;
}
