import { useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { getShanghaiParts } from '../../../core/tradingClock';
import { isExchangeFundSymbol } from '../../../shared/constants';
import type { defaultSizes } from '../../../shared/intradayTrades';
import type { MarketDashboardState } from '../../../shared/types';
import { formatPrice, formatSignedPct, getSignedToneClass } from '../utils/format';
import { amount, claimReset, laneId, markFor, stamp, type PositionRow } from './journalPositions';

type Props = {
  market: MarketDashboardState;
  sizes: typeof defaultSizes;
  rows: PositionRow[];
  history: PositionRow[];
  selection: { symbol: string; lane: string; record?: string };
  choose: (symbol: string, lane: string, record: string) => void;
  onManage?: () => void;
  onHistory?: () => void;
  onToggle?: () => void;
};

const role = (r: PositionRow) => r.lane.startsWith('main:') ? '主提醒' : '静默观察';
const identity = (r: PositionRow) => JSON.stringify([r.key, r.lane, r.at, r.price, r.reverse, r.target, r.basis, r.basisUnknown]);
const opened = (r: PositionRow) => r.manual ?? stamp(r.at);

export function PositionList({ market, sizes, rows, history, selection, choose, onManage, onHistory, onToggle }: Props) {
  const [past, setPast] = useState(false);
  const [source, setSource] = useState('全部');
  const [code, setCode] = useState('');
  const [detail, setDetail] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const sent = useRef(new Set<string>());
  const activeRow = useRef<HTMLButtonElement>(null);
  const stopButton = useRef<HTMLButtonElement>(null);
  const table = useRef<HTMLDivElement>(null);
  const date = market.status.tradeDate;
  const j = market.liveStrategyJournal?.tradeDate === date ? market.liveStrategyJournal : undefined;
  const writable = j?.readOnly === false && date === getShanghaiParts(Date.now()).dateStr && !market.status.replay;
  const symbols = new Map([...rows, ...history].map(r => [r.symbol, r.name]));
  const visible = (past ? history : rows).filter(r => (!code || code === r.symbol) && (source === '全部' || role(r) === source));
  const active = visible.find(r => r.key === selection.record && r.lane === selection.lane &&
    r.symbol === selection.symbol && identity(r) === detail);
  const target = active?.target;
  const unique = target && rows.filter(r => r.target && JSON.stringify(r.target) === JSON.stringify(target)).length === 1;
  const canReset = writable && unique && !busy && !sent.current.has(JSON.stringify(target));
  const pending = canReset && confirm === detail;
  const hasDetail = !!active;
  useLayoutEffect(() => {
    if (!hasDetail) setDetail('');
    if (!canReset) setConfirm('');
  }, [hasDetail, canReset]);
  function cancelConfirmation() {
    // 确认区卸载后，中止按钮才会重新挂载。
    flushSync(() => setConfirm(''));
    stopButton.current?.focus();
  }
  function clear() {
    setDetail('');
    setConfirm('');
    setNotice('');
  }
  function changeFilter() {
    clear();
    if (table.current) table.current.scrollTop = 0;
  }
  async function reset() {
    if (!pending || !active || !target || date !== getShanghaiParts(Date.now()).dateStr ||
        !claimReset(rows, target, JSON.stringify(target), sent.current)) return;
    setConfirm('');
    setBusy(true);
    const reason = '盘中策略逐笔手动重置';
    try {
      const result = 'entryId' in target ? await window.api.resetMainStrategyPosition({ ...target, reason })
        : await window.api.resetStrategyPosition({ ...target, reason });
      if (!result.ok) sent.current.delete(JSON.stringify(target));
      setNotice(active.symbol + ' ' + active.strategy + ' · ' + result.message);
    } catch {
      setNotice(active.symbol + ' 中止结果未知，请先核对最新记录。');
    } finally { setBusy(false); }
  }
  function status(r: PositionRow) {
    if (r.ended) return r.ended.status;
    const summary = j?.summaries.find(s => laneId(s) === r.lane);
    const main = role(r) === '主提醒';
    if (main ? market.fusion?.enabled === false || market.fusion?.symbolStates?.[r.symbol]?.enabled === false
      : j?.monitorEnabled === false || summary?.status === 'PAUSED') return '跟踪暂停';
    if (summary?.status === 'SKIPPED') return '本轮跳过';
    return r.blocked ? '封板顺延' : r.reverse ? '待买回' : '待卖出';
  }
  const warnings = [...market.intradayBook?.gaps ?? [], ...j?.warnings ?? []];
  return <section className="position-list no-drag" aria-label="临时持仓" onKeyDown={e => {
    if (e.key !== 'Escape' || !active) return;
    e.stopPropagation();
    if (pending) cancelConfirmation();
    else {
      activeRow.current?.focus();
      clear();
    }
  }}>
    <header>
      <strong>临时持仓</strong>
      <small>按策略独立模拟 · 毛额未扣费 · 不下单{!writable && ' · 只读'}</small>
      <button className="btn btn-sm" onClick={onManage}>主提醒手工管理 ›</button>
      <button className="btn btn-sm" onClick={onToggle}>返回盯盘 ›</button>
    </header>
    <div className="position-filters" aria-label="持仓筛选">
      <div className="segmented-group">
        {[false, true].map(h => <button key={String(h)} className={'seg-btn' + (past === h ? ' active' : '')}
          aria-pressed={past === h} onClick={() => { changeFilter(); setPast(h); }}>
          {h ? '历史记录 ' + history.length : '未平仓 ' + rows.length}</button>)}
      </div>
      <select className="text-input" aria-label="持仓标的" value={code}
        onChange={e => { changeFilter(); setCode(e.target.value); }}>
        <option value="">全部标的</option>
        {code && !symbols.has(code) && <option value={code}>{code}</option>}
        {[...symbols].map(([id, name]) => <option key={id} value={id}>{name} {id}</option>)}
      </select>
      <div className="segmented-group">
        {['全部','主提醒','静默观察'].map(s => <button key={s} className={'seg-btn' + (source === s ? ' active' : '')}
          aria-pressed={source === s} onClick={() => { changeFilter(); setSource(s); }}>{s}</button>)}
      </div>
    </div>
    <div className="position-table" ref={table}>
      <div className="position-grid position-head">
        <span>标的 / 开仓时间</span><span>开仓版本</span><span>跟踪状态</span><span>开仓价 / 模拟数量</span>
        <span>{past ? '结束信息' : '现价 / 保护价'}</span><span>模拟盈亏</span><span>操作</span>
      </div>
      {visible.map(r => {
        const fund = isExchangeFundSymbol(r.symbol);
        const qty = fund ? sizes.etf : sizes.stock;
        const mark = !r.ended ? markFor(market, r.symbol, r.lane) : null;
        const end = r.ended ? r.ended.status === '已平仓' ? r.ended.price : null : mark?.price;
        const score = r.syncBasis === undefined || r.basisUnknown ? null : amount(r.syncBasis, end ?? null, r.reverse, qty);
        const gross = r.basisUnknown && r.syncBasis === undefined ? null : amount(r.price, end ?? null, r.reverse, qty);
        const pct = gross === null ? null : gross / (r.price * qty) * 100;
        return <button className="position-grid position-row" key={r.key} ref={active === r ? activeRow : null} aria-expanded={active === r}
          onClick={() => { clear(); if (active !== r) { choose(r.symbol, r.lane, r.key); setDetail(identity(r)); } }}>
          <span><b>{r.name}</b><small>{r.symbol} · {opened(r)}</small></span>
          <span><b>{r.strategy}</b><small>{role(r)}{r.manual ? ' · 手工或缺记录' : r.edited ? ' · 已改价' : ''}</small></span>
          <span><span className={r.ended ? '' : 'position-link'}>{status(r)}</span><small>{r.reverse ? '反T' : '正T'}</small></span>
          <span>{r.manual && '登记价 '}{formatPrice(r.price, r.symbol)}{r.basis}
            <small>{Number.isSafeInteger(qty) && qty > 0 ? qty.toLocaleString('zh-CN') + (fund ? '份' : '股') : '—'}</small></span>
          <span title={mark?.time}>{formatPrice(end, r.symbol)}
            <small>{r.ended ? r.ended.at ? stamp(r.ended.at) : '时间未知' :
              r.basisUnknown && r.syncBasis === undefined ? '跨日成本待核' : '保护 ' + formatPrice(r.protection, r.symbol)}</small></span>
          <span className={getSignedToneClass(pct)}><b>{r.syncBasis !== undefined && '持仓 '}{gross === null ? '—' : (gross > 0 ? '+' : '') + gross.toFixed(2) + ' 元'}</b>
            <small>{r.syncBasis === undefined ? formatSignedPct(pct, 2) :
              <span className={getSignedToneClass(score)}>同步后 {score === null ? '待核' : score.toFixed(2) + ' 元'}</span>}</small></span>
          <span className="position-link">{active === r ? '收起' : past ? '详情' : '管理'} ›</span>
        </button>;
      })}
      {!visible.length && <p>当前筛选下没有{past ? '历史记录' : '未平仓'}。
        <button className="btn btn-sm" onClick={() => { changeFilter(); setSource('全部'); setCode(''); }}>清除筛选</button></p>}
    </div>
    {active && <div className="position-detail" aria-label="持仓明细">
      <b>{active.name} {active.symbol}</b> · {active.strategy} · {role(active)} · {opened(active)} · {active.reverse ? '反T' : '正T'}
      {' · '}{formatPrice(active.price, active.symbol)}{active.basis} · {status(active)}
      {active.edited && ' · 已改价，模拟沿用原提示价'}
      {active.basisUnknown && ' · 跨日成本待核'}
      {active.ended ? ' · ' + (active.ended.reason || '未记录原因') :
        ' · ' + (markFor(market, active.symbol, active.lane)?.time ?? '缺价或陈旧')}
      <button className="btn btn-sm" onClick={() => { choose(active.symbol, active.lane, active.key); onToggle?.(); }}>盯盘定位 ›</button>
      {!target && !past && <small>请到主提醒手工管理核对跟踪。</small>}
      {target && !pending && <button ref={stopButton} className="btn btn-sm" disabled={!canReset} onClick={() => setConfirm(detail)}>中止此笔</button>}
      {target && !unique && '记录身份重复，无法中止'}
      {pending && <div className="journal-confirm" role="alert">
        确认中止 {active.symbol} · {active.strategy} · {opened(active)} 的跟踪？保留历史，不产生平仓信号，不下单。
        <button className="btn btn-sm" autoFocus onClick={cancelConfirmation}>取消</button>
        <button className="btn btn-sm" onClick={reset}>确认中止此笔</button>
      </div>}
    </div>}
    {(busy || notice) && <div role="status">{busy ? '正在中止…' : notice}</div>}
    <footer>
      <small>{date} 前向账本 · {past ? '仅当日相关的结束与缺口记录，不含回测' : '含跨日未平仓 · 同标的各笔不合计'}
        {!market.intradayBook && ' · 缺主提醒账本'}{!j && ' · 静默账本缺失或错日，数据不全'}
        {market.status.stale && ' · 行情陈旧'}</small>
      {!!warnings.length && <details><summary>记录缺口 {warnings.length}</summary>{warnings.join(' · ')}</details>}
      <button className="btn btn-sm" onClick={onHistory}>静默历史查询 ›</button>
    </footer>
  </section>;
}
