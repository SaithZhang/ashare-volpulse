import { getShanghaiParts, timestampToMinuteIndex } from '../core/tradingClock';
import { isExchangeFundSymbol, REPLAY_ALERT_PREFIX, SIMULATED_ALERT_PREFIX } from './constants';
import type { AlertEventRow, CollectorStatus, ReplayFusionSignal, SymbolEnergySnapshot } from './types';

export interface ManualChange {
  symbol: string;
  createdAt: number;
  kind: 'CLEAR' | 'EDIT_PRICE' | 'MANUAL_ENTRY';
  resetReason?: string | null;
  beforeSide?: string | null;
  afterSide?: string | null;
  beforeDate?: string | null;
  afterDate?: string | null;
  beforePrice?: number | null;
  afterPrice?: number | null;
}
export interface SignalTrade {
  entry: ReplayFusionSignal;
  exit?: ReplayFusionSignal;
  blocked?: ReplayFusionSignal;
  edited?: boolean;
  canceled?: boolean;
  resetAt?: number;
  resetReason?: string;
}
export interface IntradayBook {
  signals: ReplayFusionSignal[];
  trades: SignalTrade[];
  gaps: string[];
}

// 按事件时间重建。手工改价只影响后续策略触发，模拟始终使用原始提示价。
export function buildIntradayBook(date: string, until: number, events: readonly (AlertEventRow | ManualChange)[]): IntradayBook {
  const signals: ReplayFusionSignal[] = [];
  const trades: SignalTrade[] = [];
  // 引擎当前识别的入场日和价格仅用于配对，不覆盖原始提示。
  const open = new Map<string, { trade: SignalTrade; date: string; price: number }>();
  const seen = new Set<string>();
  const gaps: string[] = [];
  for (const row of events.filter(e => e.createdAt <= until).sort((a, b) =>
    a.createdAt - b.createdAt || ('id' in a && 'id' in b ? a.id - b.id : 0))) {
    const { symbol } = row;
    const tracking = open.get(symbol);
    const prior = tracking?.trade;
    if ('kind' in row) {
      if (!tracking || !prior) continue;
      if (row.kind === 'EDIT_PRICE') {
        const side = prior.entry.fusionMeta.tradeSide ?? 'FWD';
        const { afterDate, afterPrice } = row;
        if (row.beforeSide !== side || row.afterSide !== side ||
            row.beforeDate !== tracking.date || row.beforePrice !== tracking.price ||
            !validPrice(afterPrice) || !afterDate || !/^\d{4}-\d{2}-\d{2}$/.test(afterDate) ||
            afterDate < tracking.date || afterDate > getShanghaiParts(row.createdAt).dateStr ||
            (isExchangeFundSymbol(symbol) && afterDate !== tracking.date)) {
          gaps.push(symbol + ' 改价记录不匹配，保留原跟踪依据');
          continue;
        }
        tracking.date = afterDate;
        tracking.price = afterPrice;
        prior.edited = true;
      } else {
        prior.canceled = true;
        if (row.resetReason) {
          prior.resetAt = row.createdAt;
          prior.resetReason = row.resetReason;
        }
        open.delete(symbol);
      }
      continue;
    }
    const { eventType, fusionMeta: meta, tradeDate, message } = row;
    if (tradeDate > date || (eventType !== 'FUSION_BUY' && eventType !== 'FUSION_SELL') ||
        message.startsWith(SIMULATED_ALERT_PREFIX) || message.startsWith(REPLAY_ALERT_PREFIX)) continue;
    const minuteIndex = timestampToMinuteIndex(row.createdAt);
    const today = tradeDate === date;
    if (!meta || eventType !== 'FUSION_' + meta.action || !validPrice(meta.triggerPrice) ||
        minuteIndex === null || getShanghaiParts(row.createdAt).dateStr !== tradeDate) {
      if (today) gaps.push(symbol + ' 提醒时间或价格缺失');
      continue;
    }
    const key = row.ruleKey ? tradeDate + ':' + symbol + ':' + row.ruleKey : 'id:' + row.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const signal: ReplayFusionSignal = { ...row, eventType, fusionMeta: meta, minuteIndex };
    if (today) signals.push(signal);
    const reverse = meta.tradeSide === 'REV';
    const entry = meta.action === (reverse ? 'SELL' : 'BUY');
    if (meta.isEntry !== undefined && meta.isEntry !== entry) {
      if (today) gaps.push(symbol + ' 开平方向冲突');
      continue;
    }
    if (entry) {
      if (meta.limitBlocked) continue;
      if (prior) {
        prior.canceled = true;
        if (today) gaps.push(symbol + ' 前笔缺平仓记录');
      }
      const trade = { entry: signal };
      trades.push(trade);
      open.set(symbol, { trade, date: tradeDate, price: meta.triggerPrice });
      continue;
    }
    const entryDate = row.ruleKey?.match(/:(\d{4}-\d\d-\d\d)$/)?.[1];
    if (!tracking || !prior || (prior.entry.fusionMeta.tradeSide === 'REV') !== reverse ||
        (entryDate && tracking.date !== entryDate) || meta.entryPrice !== tracking.price) {
      if (today) gaps.push(symbol + ' 缺匹配开仓，未计盈亏');
      continue;
    }
    if (meta.limitBlocked) prior.blocked = signal;
    else {
      prior.exit = signal;
      open.delete(symbol);
    }
  }
  return { signals, gaps, trades: trades.filter(t => t.entry.tradeDate === date ||
    t.exit?.tradeDate === date || (t.resetAt && getShanghaiParts(t.resetAt).dateStr === date) || (!t.exit && !t.canceled)).reverse() };
}

function validPrice(p: unknown): p is number {
  return typeof p === 'number' && Number.isFinite(p) && p > 0;
}

export const defaultSizes = { stock: 100, etf: 10000 };

export function priceIntradayBook(book: IntradayBook, date: string, prevDate: string | null,
  watchlist: readonly SymbolEnergySnapshot[], sizes = defaultSizes, status?: CollectorStatus) {
  const rows = book.trades.map(trade => {
    const { entry, exit, canceled } = trade;
    const item = watchlist.find(w => w.symbol === entry.symbol);
    const quote = item?.quote?.tradeDate === date ? item.quote : null;
    const last = item?.todaySeries.at(-1);
    const bar = last?.tradeDate === date ? last : null;
    // 午休、收盘以已闭合的最后一分钟为准，避免沿用暂停轮询前的旧快照。
    const settled = status?.mode === 'REPLAY' && !status.replay;
    const expected = status?.phase === 'LUNCH_BREAK' ? 119 : 239;
    const useBar = settled || !quote;
    const mark = useBar ? bar?.price : quote.price;
    const volume = useBar ? bar?.cumVolume : quote.volumeShares;
    const unavailable = status?.stale || item?.degradedReason === 'MISSING_OR_STALE_SNAPSHOT' ||
      (settled && bar?.minuteIndex !== expected) ||
      (!useBar && status?.mode === 'LIVE' && status.lastUpdatedAt !== null &&
        status.lastUpdatedAt - quote.timestampMs > 60000);
    const current = !unavailable && validPrice(mark) && validPrice(volume) ? mark : null;
    const prev = item?.prevSeries.at(-1);
    const carry = entry.tradeDate !== date;
    const base = entry.fusionMeta.triggerPrice;
    const previous = prev?.tradeDate === prevDate && prev.minuteIndex === 239 ? prev.price : quote?.prevClose;
    const dailyBase = carry ? previous : base;
    const reverse = entry.fusionMeta.tradeSide === 'REV';
    const quantity = isExchangeFundSymbol(entry.symbol) ? sizes.etf : sizes.stock;
    const end = canceled ? null : exit?.fusionMeta.triggerPrice ?? current;
    const diff = (end: number, start: number) => (reverse ? -1 : 1) *
      (Math.round(end * 1000) - Math.round(start * 1000)) / 1000;
    const gross = end === null ? null : Math.round(diff(end, base) * quantity * 100) / 100;
    const pct = end === null ? null : diff(end, base) / base * 100;
    const daily = end === null || !validPrice(dailyBase) ? null : Math.round(diff(end, dailyBase) * quantity * 100) / 100;
    return { ...trade, current, quantity, reverse, carry, gross, pct, daily, dailyBase };
  });
  // 分子和分母取同一组有效笔。反T的名义金额同样为正，跨日增量改用昨收。
  const summarize = (field: 'gross' | 'daily', closed?: boolean) => {
    let cents = 0;
    let principalCents = 0;
    for (const row of rows) {
      if (row.canceled || (closed !== undefined && !!row.exit !== closed)) continue;
      const base = field === 'daily' ? row.dailyBase : row.entry.fusionMeta.triggerPrice;
      if (row[field] === null || !validPrice(base)) return { amount: null, pct: null };
      cents += Math.round(row[field] * 100);
      principalCents += Math.round(base * row.quantity * 100);
    }
    return { amount: cents / 100, pct: principalCents ? cents / principalCents * 100 : null };
  };
  const realized = summarize('gross', true);
  const floating = summarize('gross', false);
  const total = summarize('gross');
  const daily = summarize('daily');
  return {
    rows, realized: realized.amount, floating: floating.amount, total: total.amount, daily: daily.amount,
    realizedPct: realized.pct, floatingPct: floating.pct, totalPct: total.pct, dailyPct: daily.pct,
  };
}
