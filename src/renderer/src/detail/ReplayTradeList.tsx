import { useState } from 'react';
import { isExchangeFundSymbol } from '../../../shared/constants';
import { pairStrategyTrades, priceReplayTrade, type ReplaySize } from '../../../shared/replayTrades';
import type { ReplayFusionSignal, ReplaySessionState } from '../../../shared/types';
import { formatReplaySignal, formatSignedPct, getSignedToneClass } from '../utils/format';

function money(cents: number, signed = false): string {
  return (signed && cents > 0 ? '+' : '') + (cents / 100).toLocaleString('zh-CN', {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  });
}

interface Props {
  active: boolean;
  state: ReplaySessionState;
  selectedSymbol: string;
  onJump: (signal: ReplayFusionSignal) => void;
  onFullDay: () => void;
}

export function ReplayTradeList({ active, state, selectedSymbol, onJump, onFullDay }: Props) {
  const [mode, setMode] = useState<ReplaySize['mode']>('amount');
  const [amount, setAmount] = useState('100000');
  const [quantity, setQuantity] = useState('10000');
  const [all, setAll] = useState(false);
  // 两个视图来回对照时保留模拟规模，仅本次复盘有效。
  if (!active) return null;
  const selected = state.marketState?.watchlist.find((s) => s.symbol === selectedSymbol);
  const filter = !all && selected;
  const fixed = mode === 'quantity';
  const value = Number(fixed ? quantity : amount);
  const valid = Number.isSafeInteger(value) && value > 0 && value <= 100000000 &&
    (!fixed || value % 100 === 0);
  const trades = pairStrategyTrades(state.strategyReplay)
    .filter(({ entry }) => !filter || entry.symbol === filter.symbol)
    .map((trade) => ({ ...trade, ...priceReplayTrade(trade, { mode, value: valid ? value : 0 }) }));
  const settled = trades.flatMap(({ pnl }) => pnl ? [pnl] : []);
  const net = settled.reduce((sum, pnl) => sum + pnl.net, 0);
  const fees = settled.reduce((sum, pnl) => sum + pnl.fees, 0);

  const leg = (signal: ReplayFusionSignal) => {
    const label = formatReplaySignal(signal);
    const prior = signal.tradeDate !== state.tradeDate;
    return (
      <button
        type="button"
        className="trade-leg"
        disabled={prior}
        aria-current={(!prior && selectedSymbol === signal.symbol && state.stepIndex === signal.minuteIndex + 1) || undefined}
        title={(prior ? '隔夜开仓' : '点击定位') + ' · ' + label.reason}
        onClick={() => onJump(signal)}
      >
        <b className="replay-signal-badge" style={{ backgroundColor: label.color }}>{label.badge}</b>
        <time>{prior && signal.tradeDate.slice(5) + ' '}{label.time.slice(0, 5)}</time>
        <b>{label.price}</b>
      </button>
    );
  };

  return (
    <section className="panel-card compact-card replay-signals">
      <div className="panel-title">
        <span>策略复盘 · {filter ? filter.name : '全部标的'}</span>
        {selected && (
          <button className="seg-btn" type="button" onClick={() => setAll(!all)}>
            {all ? '只看当前' : '全部标的'}
          </button>
        )}
        <span className="replay-signal-note">截至 {state.currentTimeLabel}</span>
        {!state.finished && (
          <button type="button" className="btn btn-sm" onClick={onFullDay}>查看全天</button>
        )}
      </div>
      <div className="trade-summary">
        <span>已配对 {trades.filter((t) => t.exit).length} 轮</span>
        <span>未平 {trades.filter((t) => !t.exit).length} 轮</span>
        <span>已计费用 {settled.length ? money(fees) + ' 元' : '—'}</span>
        <strong className={getSignedToneClass(net)}>当日净盈亏 {settled.length ? money(net, true) + ' 元' : '—'}</strong>
        <label>
          <select className="text-input" aria-label="模拟规模" value={mode}
            onChange={(e) => setMode(e.target.value === 'quantity' ? 'quantity' : 'amount')}>
            <option value="amount">单笔预算</option>
            <option value="quantity">固定数量</option>
          </select>
          <input type="number" className="text-input" aria-label={fixed ? '每笔数量' : '每笔预算'}
            min={fixed ? 100 : 1} max={100000000} step={fixed ? 100 : 10000}
            value={fixed ? quantity : amount}
            onChange={(e) => (fixed ? setQuantity : setAmount)(e.target.value)} />
          {fixed ? '股/份' : '元'}
        </label>
      </div>
      {!valid && <div className="tone-warn">请输入不超过 1 亿的{fixed ? '正整数，数量须为 100 的倍数' : '正整数预算'}</div>}
      {state.strategyReplay.warnings.length > 0 && (
        <div className="replay-signal-note tone-warn">{state.strategyReplay.warnings.join(' · ')}</div>
      )}
      <div className="replay-signal-list">
        {trades.length === 0 && !state.strategyReplay.warnings.length &&
          <div className="replay-signal-note">截至当前分钟还没有策略开仓。</div>}
        {trades.map(({ entry, exit, blocked, quantity: qty, pnl }) => (
          <div className="trade-row" key={entry.tradeDate + '/' + entry.id}>
            <div className="trade-line">
              <strong>{entry.name} <span className="replay-signal-note">{entry.symbol}</span></strong>
              <span>{entry.fusionMeta.etfStrategy} {entry.fusionMeta.tradeSide === 'REV' ? '反 T' : '正 T'}</span>
              <span>{qty ? qty.toLocaleString('zh-CN') + (isExchangeFundSymbol(entry.symbol) ? ' 份' : ' 股')
                : valid ? '不足一手，未计盈亏' : '—'}</span>
              {leg(entry)}
              <span className="replay-signal-note">→</span>
              {exit ? leg(exit) : <span className="tone-warn">{blocked ? '封板顺延' : entry.fusionMeta.tradeSide === 'REV' ? '待买回' : '待卖出'}</span>}
              {pnl && <strong className={getSignedToneClass(pnl.net)}>
                净 {money(pnl.net, true)} 元（{formatSignedPct(pnl.netPct, 2)}）
              </strong>}
            </div>
            <div className="replay-signal-note">
              {qty > 0 && (
                <span>相对底仓 {entry.fusionMeta.tradeSide === 'REV' ? '−' : '+'}{qty.toLocaleString('zh-CN')}
                  {exit ? ' → 0' : ''} · </span>
              )}
              {entry.fusionMeta.ruleSummary}
              {blocked && ' · ' + blocked.fusionMeta.ruleSummary}
              {exit && ' → ' + exit.fusionMeta.ruleSummary}
              {pnl && ' · 毛盈亏 ' + money(pnl.gross, true) + ' 元 · 费用 ' + money(pnl.fees) + ' 元'}
            </div>
          </div>
        ))}
      </div>
      <div className="replay-signal-note trade-note">
        按上一分钟收价模拟，假设底仓和资金充足。每笔取整至 100 股/份，双边费用按开仓金额估算（ETF 0.04%，个股 {state.tradeDate && state.tradeDate < '2023-08-28' ? '0.15%' : '0.10%'}），不计滑点。只统计当日已平仓的差价。
      </div>
    </section>
  );
}
