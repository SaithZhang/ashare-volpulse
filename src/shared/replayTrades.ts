import { isExchangeFundSymbol } from './constants';
import type { ReplayFusionSignal, ReplayStrategyState } from './types';

export type ReplaySize = { mode: 'amount' | 'quantity'; value: number };

export interface ReplayTrade {
  entry: ReplayFusionSignal;
  exit?: ReplayFusionSignal;
  blocked?: ReplayFusionSignal;
}

/** 仅配对同一模拟引擎的互斥开平信号。实际提醒可能有忽略、手动补录，不能送进这里。 */
export function pairStrategyTrades(state: ReplayStrategyState): ReplayTrade[] {
  const trades: ReplayTrade[] = [];
  const open = new Map<string, ReplayTrade>();
  for (const signal of [...state.carried, ...state.signals]) {
    const { symbol, fusionMeta: meta } = signal;
    if (meta.isEntry) {
      const trade = { entry: signal };
      trades.push(trade);
      open.set(symbol, trade);
      continue;
    }
    const trade = open.get(symbol);
    if (!trade) continue;
    const entry = trade.entry.fusionMeta;
    if (entry.tradeSide !== meta.tradeSide || entry.action === meta.action ||
        entry.triggerPrice !== meta.entryPrice) continue;
    if (meta.limitBlocked) {
      trade.blocked = signal;
    } else {
      trade.exit = signal;
      open.delete(symbol);
    }
  }
  return trades.reverse();
}

/** 固定单笔规模，双边总成本按项目 Python 回测的入场金额计提，不做复利或跨标的资金分配。 */
export function priceReplayTrade({ entry, exit }: ReplayTrade, size: ReplaySize) {
  const etf = isExchangeFundSymbol(entry.symbol);
  const price = Math.round(entry.fusionMeta.triggerPrice * 1000);
  const lots = size.mode === 'quantity'
    ? Math.floor(size.value / 100)
    : Math.floor(size.value * 10 / price);
  const quantity = Number.isFinite(lots) && lots > 0 ? lots * 100 : 0;
  if (!quantity || !exit) return { quantity, pnl: null };
  const close = Math.round(exit.fusionMeta.triggerPrice * 1000);
  const delta = entry.fusionMeta.tradeSide === 'REV' ? price - close : close - price;
  // 价格用厘、金额用分，避免 0.700 一类价格浮点取整时少算一手。
  const costBps = etf ? 4 : exit.tradeDate < '2023-08-28' ? 15 : 10;
  const principal = price * quantity / 10;
  const gross = delta * quantity / 10;
  const fees = Math.round(principal * costBps / 10000);
  const net = gross - fees;
  return { quantity, pnl: { gross, fees, net, netPct: net / principal * 100 } };
}
