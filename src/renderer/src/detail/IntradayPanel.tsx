import { useState } from 'react';
import { getFusionExitReasonLabel } from '../../../core/fusionStrategyEngine';
import { isExchangeFundSymbol } from '../../../shared/constants';
import { defaultSizes, priceIntradayBook } from '../../../shared/intradayTrades';
import type { MarketDashboardState, ReplayFusionSignal } from '../../../shared/types';
import { formatPrice, formatReplaySignal, formatSignedPct, getSignedToneClass } from '../utils/format';

const key = 'intraday-simulation-sizes';
const valid = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 100000000 && n % 100 === 0;
function readSizes() {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (saved && valid(saved.stock) && valid(saved.etf)) return saved as typeof defaultSizes;
  } catch { /* 存储不可用时仍可按默认数量查看 */ }
  return defaultSizes;
}

function money(n: number | null) {
  return <b className={getSignedToneClass(n)}>{n === null ? '—' : (n > 0 ? '+' : '') + n.toFixed(2)}</b>;
}

function leg(signal: ReplayFusionSignal, date: string) {
  const label = formatReplaySignal(signal);
  return <span title={label.reason}>
    <b style={{ color: label.color }}>{label.badge} {label.price}</b>
    <small>{signal.tradeDate !== date && signal.tradeDate.slice(5) + ' '}{label.time}</small>
  </span>;
}

export function IntradayPanel({ market, onJump }: {
  market: MarketDashboardState | null;
  onJump: (symbol: string) => void;
}) {
  const [sizes, setSizes] = useState(readSizes);
  const [error, setError] = useState('');
  const date = market?.status.tradeDate;
  const book = market?.intradayBook;
  if (!date || !book || market.status.replay) return <p>暂无本机盘中记录，回放信号不计入模拟。</p>;
  const { rows, realized, floating, total, daily } = priceIntradayBook(book, date,
    market.status.prevTradeDate, market.watchlist, sizes, market.status);
  return <section className="panel-card intraday">
    <div className="panel-title"><strong>模拟 · {date} · 做 T</strong>
      <form onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const next = { stock: Number(data.get('stock')), etf: Number(data.get('etf')) };
        if (!valid(next.stock) || !valid(next.etf)) return setError('请输入 100 的正整数倍，最多 1 亿');
        try { localStorage.setItem(key, JSON.stringify(next)); setError(''); }
        catch { setError('无法保存，仅本次生效'); }
        setSizes(next);
      }}>
        <label>股票 <input name="stock" defaultValue={sizes.stock}/> 股</label>
        <label>ETF <input name="etf" defaultValue={sizes.etf}/> 份</label>
        <button className="seg-btn">应用到全部</button>
      </form>
    </div>
    <div className="intraday-summary">
      <span>整笔已实现 {money(realized)}</span><span>浮动 {money(floating)}</span>
      <span>合计 {money(total)}</span><span>当日增量 {money(daily)}</span>
    </div>
    <p>每笔按提醒价自动模拟，毛盈亏（元），未扣费和滑点。跨日增量从昨收起算。改价保留原提示价，忽略或清除中止模拟，不计平仓。</p>
    {error && <p className="badge-warn">{error}</p>}
    {book.gaps.length > 0 && <p className="badge-warn">记录不完整，汇总仅含可匹配笔数 · {book.gaps.join(' · ')}</p>}
    {floating === null && <p className="badge-warn">行情陈旧、停牌或缺价，浮动及合计暂不可用。</p>}
    {daily === null && floating !== null && <p>缺昨收，无法计算当日增量。</p>}
    {!rows.length && <p>暂无可配对的盘中策略记录。</p>}
    {rows.length > 0 && <div className="intraday-grid">
      <span>标的 / 数量</span><span>策略 / 状态</span><span>开仓</span><span>平仓</span>
      <span>现价</span><span>整笔盈亏</span><span>当日增量</span>
    </div>}
    {rows.map(({ entry, exit, carry, reverse, current, quantity, edited, canceled, blocked, gross, pct, daily }) => {
      const { symbol, fusionMeta: meta } = entry;
      const etf = isExchangeFundSymbol(symbol);
      const available = market.watchlist.some(w => w.symbol === symbol);
      return <button key={entry.id} className="intraday-grid" disabled={!available}
        title={available ? '查看当日分时及提示' : '标的已移出自选，分时不可用'} onClick={() => onJump(symbol)}>
        <span><b>{entry.name}</b><small>{symbol.slice(0, 6)} · {quantity}{etf ? '份' : '股'}</small></span>
        <span>{meta.etfStrategy ?? (meta.strategyId === 'etf_dual_t_mutex' ? 'ETF双T' : meta.preset === 'same_freq' ? '同频' : '高均')} · {reverse ? '反T' : '正T'}
          <small>{carry && '跨日 '}{canceled ? '已中止' : exit ? '已平' : blocked ? '封板顺延' : '在持'}{edited && ' · 原价'}</small></span>
        {leg(entry, date)}
        {exit ? leg(exit, date) : <span>—</span>}
        <span>{formatPrice(current, symbol)}{!available && <small>已移出</small>}</span>
        <span>{money(gross)}<small className={getSignedToneClass(pct)}>{formatSignedPct(pct, 2)}</small></span>
        <span>{money(daily)}{exit && <small>{getFusionExitReasonLabel(exit.fusionMeta.exitReason)}</small>}</span>
      </button>;
    })}
  </section>;
}
