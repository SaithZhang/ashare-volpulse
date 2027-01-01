import { getShanghaiParts, minuteIndexToLabel } from '../../../core/tradingClock';
import { isExchangeFundSymbol } from '../../../shared/constants';
import type { JournalIdentity, ResetMainStrategyPositionRequest, ResetStrategyPositionRequest } from '../../../shared/liveStrategyJournal';
import type { MarketDashboardState, ReplayFusionSignal } from '../../../shared/types';
import { formatClockTime } from '../utils/format';
import { basisLabel, unknownBasis } from './journalDisplay';

type Target = Omit<ResetStrategyPositionRequest, 'reason'> | Omit<ResetMainStrategyPositionRequest, 'reason'>;
export type PositionRow = {
  ended?: { status: '已平仓' | '已中止' | '记录缺口'; at?: number | null; price?: number | null; reason?: string | null };
  key: string; signalId?: number; manual?: string; edited?: boolean; symbol: string; name: string; lane: string; strategy: string; at: number; price: number;
  reverse: boolean; syncBasis?: number; basisUnknown?: boolean; basis?: string; protection?: number | null; blocked: boolean; target?: Target;
};

function strategyName(id: string) {
  return id === 'stock-trail' ? 'A+#4249' : id === 'stock' ? 'A 原版' :
    id === 'A' || id === 'D' ? 'ETF ' + id : id;
}

export function mainName({ fusionMeta: m }: ReplayFusionSignal) {
  const id = m.stockStrategy ?? m.etfStrategy;
  return id ? strategyName(id) : m.strategyId === 'etf_dual_t_mutex' ? 'ETF双T' :
    m.preset === 'same_freq' ? '同频' : '高均';
}

export function stamp(at: number) {
  return getShanghaiParts(at).dateStr.slice(5).replace('-', '/') + ' ' + formatClockTime(at);
}

export const laneId = (j: JournalIdentity) => JSON.stringify([j.symbol, j.strategy, j.version, j.runId]);
export function displayName(j: JournalIdentity) {
  return 'displayName' in j && typeof j.displayName === 'string' ? j.displayName.trim() : '';
}
export function laneName(j: JournalIdentity) {
  return (displayName(j) || strategyName(j.strategy)) + ' · v' + j.version;
}
export const mainLane = (s: ReplayFusionSignal) => 'main:' + s.symbol + ':' + mainName(s);

export function journalRows(market: MarketDashboardState, history = false): PositionRow[] {
  if (market.status.replay) return [];
  const rows: PositionRow[] = [];
  for (const { entry, exit, canceled, edited, blocked, resetAt, resetReason } of market.intradayBook?.trades ?? []) {
    if (!!(exit || canceled) !== history) continue;
    const { symbol, name, createdAt: at, fusionMeta: meta } = entry;
    const state = market.fusion?.symbolStates?.[symbol];
    const matched = state?.inPosition && state.entryDate === entry.tradeDate &&
      state.positionSide === (meta.tradeSide ?? 'FWD') && state.entryPrice === meta.triggerPrice;
    rows.push({ key: JSON.stringify([entry.id, symbol, at]), signalId: exit?.id ?? entry.id, edited,
      ended: history ? { status: canceled ? (resetAt ? '已中止' : '记录缺口') : '已平仓',
        price: canceled ? null : exit?.fusionMeta.triggerPrice, at: canceled ? resetAt : exit?.createdAt, reason: resetReason ?? exit?.fusionMeta.ruleSummary } : undefined,
      symbol, name, at, strategy: mainName(entry), lane: mainLane(entry),
      price: meta.triggerPrice, reverse: meta.tradeSide === 'REV', blocked: !!blocked,
      protection: (matched ? state.stopLossPrice : null) ?? meta.stopLossPrice,
      target: history || edited || !meta.isEntry || (state && !matched) ? undefined : { entryId: entry.id, symbol, entryAt: at } });
  }
  // 主引擎每标的互斥。手工改价后原信号仍留在账本，不能再计一次。
  for (const p of history ? [] : market.fusion?.positions ?? []) {
    if (p.status !== 'OPEN' || rows.some(r => r.symbol === p.symbol)) continue;
    const id = isExchangeFundSymbol(p.symbol) ? p.entryConfig?.etfStrategy : p.entryConfig?.stockStrategy;
    const manual = (p.entryDate ?? '日期未知') + (p.entryMinuteIndex == null ? '' : ' ' + minuteIndexToLabel(p.entryMinuteIndex));
    rows.push({ key: JSON.stringify(['manual', p.symbol, manual, p.side, p.entryPrice]),
      manual, symbol: p.symbol, name: p.name, lane: 'main:manual:' + p.symbol,
      strategy: id ? strategyName(id) : '版本未知', at: 0, price: p.entryPrice ?? NaN,
      reverse: p.side === 'REV', blocked: !!p.pendingExitReason });
  }
  const j = market.liveStrategyJournal;
  if (j && j.tradeDate === market.status.tradeDate) {
    for (const p of j.positions) {
      if ((p.status !== 'OPEN') !== history) continue;
      const related = j.signals.filter(s => s.positionId === p.positionId &&
        laneId(s) === laneId(p));
      const entry = related.find(s => s.fusionMeta.action === (p.side === 'REV' ? 'SELL' : 'BUY'));
      rows.push({ key: JSON.stringify([p.symbol, p.runId, p.positionId]), signalId: (p.status === 'CLOSED' ? related.at(-1) : entry)?.id,
        ended: history ? { status: p.status === 'RESET' ? '已中止' : '已平仓', price: p.status === 'RESET' ? null : p.endPrice, at: p.endAt, reason: p.reason } : undefined,
        symbol: p.symbol, name: p.name, lane: laneId(p), strategy: laneName(p),
        at: p.entryAt, price: p.entryPrice, reverse: p.side === 'REV', blocked: p.blocked,
        syncBasis: p.syncBasis, basisUnknown: unknownBasis(p), basis: basisLabel(p),
        protection: unknownBasis(p) && p.syncBasis === undefined ? null : p.stopLossPrice ?? entry?.fusionMeta.stopLossPrice, target: history ? undefined : { runId: p.runId, positionId: p.positionId } });
    }
  }
  return rows;
}

export function claimReset(rows: PositionRow[], target: Target, confirmation: string, sent: Set<string>) {
  const id = JSON.stringify(target);
  if (confirmation !== id || sent.has(id) || rows.filter(r => r.target && JSON.stringify(r.target) === id).length !== 1) return false;
  sent.add(id);
  return true;
}

export function markFor(market: MarketDashboardState, symbol: string, lane: string) {
  const { tradeDate, mode, phase, stale, lastUpdatedAt } = market.status;
  const item = market.watchlist.find(w => w.symbol === symbol);
  if (!item || stale || item.degradedReason === 'MISSING_OR_STALE_SNAPSHOT') return null;
  const q = item.quote;
  if (mode === 'LIVE') {
    if (!q || q.tradeDate !== tradeDate) return null;
    const journal = market.liveStrategyJournal;
    if (!lane.startsWith('main:')) {
      if (!journal || journal.tradeDate !== tradeDate) return null;
      const summary = journal.summaries.find(s => laneId(s) === lane);
      if (journal.readOnly || !summary || summary.quoteAt !== q.timestampMs ||
          summary.observedAt < q.timestampMs || summary.observedAt - q.timestampMs > 60000) return null;
      const version = journal.catalog?.find(v => v.strategyId === summary.strategy && v.version === summary.version);
      if (version?.openCount === 1 && version.score.floating === null &&
          !journal.positions.some(p => p.status === 'OPEN' && laneId(p) === lane && p.syncBasis !== undefined && p.basisUnknown)) return null;
    }
    if (!q.timestampMs || !Number.isFinite(q.price) || !(q.price > 0 && q.volumeShares > 0) ||
        !lastUpdatedAt || Math.floor(lastUpdatedAt / 60000) !== Math.floor(q.timestampMs / 60000) ||
        getShanghaiParts(q.timestampMs).dateStr !== tradeDate) return null;
    return { price: q.price, time: formatClockTime(q.timestampMs) };
  }
  const bar = item.todaySeries.at(-1);
  if (mode !== 'REPLAY' || !bar || bar.tradeDate !== tradeDate || !(bar.price > 0 && bar.cumVolume > 0) ||
      bar.minuteIndex !== (phase === 'LUNCH_BREAK' ? 119 : 239)) return null;
  return { price: bar.price, time: '末分钟 ' + (bar.minuteStr || minuteIndexToLabel(bar.minuteIndex)) };
}

export function amount(start: number, end: number | null, reverse: boolean, qty: number) {
  if (!Number.isSafeInteger(qty) || qty <= 0 || !end || end <= 0 || !(start > 0) || !Number.isFinite(start + end)) return null;
  return Math.round((Math.round(end * 1000) - Math.round(start * 1000)) * qty * (reverse ? -1 : 1) / 10) / 100;
}
