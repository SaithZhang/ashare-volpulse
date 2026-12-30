import { useEffect, useState } from 'react';
import { isAShareStockSymbol, isExchangeFundSymbol } from '../../../shared/constants';
import { pairStrategyTrades } from '../../../shared/replayTrades';
import type { MarketDashboardState, ObservationStrategy, ReplayStrategyState } from '../../../shared/types';
import { formatReplaySignal } from '../utils/format';

type Choice = 'recorded' | ObservationStrategy;
type Observation = ReplayStrategyState & { choice: ObservationStrategy; tradeDate: string; error?: string };

export function observationTarget(choice: Choice, symbol: string, market: MarketDashboardState) {
  if (choice === 'recorded') return symbol;
  const matches = choice === 'stock' || choice === 'stock-trail' ? isAShareStockSymbol : isExchangeFundSymbol;
  return matches(symbol) && market.watchlist.some(w => w.symbol === symbol)
    ? symbol : market.watchlist.find(w => matches(w.symbol))?.symbol ?? symbol;
}

/** 只在详情内替换展示副本，永不改写 HUD 和实际提醒的账本。 */
export function observationMarket(market: MarketDashboardState, choice: Choice, result?: Observation | null) {
  if (choice === 'recorded' || market.status.replay) return market;
  const data = result?.choice === choice && result.tradeDate === market.status.tradeDate ? result : null;
  return { ...market, intradayBook: {
    signals: data?.signals ?? [], trades: data ? pairStrategyTrades(data) : [], gaps: data?.warnings ?? [],
  } };
}

export function useObservation(market: MarketDashboardState | null, visible: boolean) {
  const [choice, select] = useState<Choice>('recorded');
  const [result, setResult] = useState<Observation | null>(null);
  const date = market?.status.tradeDate;
  useEffect(() => {
    if (!visible || !date || choice === 'recorded' || market?.status.replay) return;
    let canceled = false;
    void window.api.observeFusion(choice).then(data => {
      if (canceled) return;
      if (!data || data.tradeDate !== date) throw new Error('日期未对齐');
      setResult({ ...data, choice });
    }).catch(() => {
      if (!canceled) setResult({ choice, tradeDate: date, error: '观察数据暂不可用', signals: [], carried: [], warnings: [] });
    });
    return () => { canceled = true; };
  }, [visible, market, choice, date]);

  const active = result?.choice === choice && result.tradeDate === date ? result : null;
  return {
    choice, select: (next: Choice) => {
      if (next !== choice) setResult(null);
      select(next);
    },
    view: market ? observationMarket(market, choice, active) : null,
    status: choice === 'recorded' ? '' : !active ? '正在计算…' : active.error || active.warnings[0] || '',
  };
}

export function ObservationBar({ market, symbol, observation, onSymbol }: {
  market: MarketDashboardState;
  symbol?: string;
  observation: ReturnType<typeof useObservation>;
  onSymbol: (symbol: string) => void;
}) {
  const { choice, view, select, status } = observation;
  const silent = choice !== 'recorded';
  const signals = view?.intradayBook?.signals ?? [];
  const focused = symbol && market.watchlist.some(w => w.symbol === symbol);
  const shown = focused ? signals.filter(s => s.symbol === symbol) : signals.slice(-1);
  return <div className="observation-bar">
    <strong>买卖点</strong>
    <select aria-label="盘中买卖点" className="text-input" value={choice}
      onChange={e => {
        const next = e.target.value as Choice;
        select(next);
        if (symbol) onSymbol(observationTarget(next, symbol, market));
      }}>
      <option value="recorded">实际提醒</option>
      <optgroup label="静默观察 · 回算">
        <option value="stock">个股 · 原版正 T</option>
        <option value="stock-trail">个股 · 原版 + 高点回落</option>
        <option value="A">ETF · A 经典</option>
        <option value="D">ETF · D 12.28</option>
      </optgroup>
    </select>
    {silent && <span className="observation-tag">静默观察 · 按需回算 · 不发提醒</span>}
    <span className="tone-up">B 买入</span><span className="tone-down">S 卖出</span>
    {status && <span className="badge-warn">{status}</span>}
    {shown.map(signal => {
      const label = formatReplaySignal(signal);
      return <span key={signal.id} title={label.reason}>
        {!focused && '最近 · ' + signal.name + ' '}
        <b style={{ color: label.color }}>{label.badge} {label.price}</b> · {label.time}
      </span>;
    })}
    {!status && !shown.length && <span>{focused ? '该标的暂无信号' : '今日暂无信号'}</span>}
  </div>;
}
