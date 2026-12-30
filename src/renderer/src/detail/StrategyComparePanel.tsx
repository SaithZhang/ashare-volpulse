import { useEffect, useState } from 'react';
import { isAShareStockSymbol, isExchangeFundSymbol } from '../../../shared/constants';
import type { ComparisonChoice, MarketDashboardState, ReplaySessionState, StrategyComparison } from '../../../shared/types';
import { formatClockTime } from '../utils/format';
import { ComparisonChart } from './ComparisonChart';
import { choiceName, comparisonRow, defaults, holding, replaceChoice, validPair, type Lane, type Selection } from './strategyComparison';
import '../styles/strategyCompare.css';

export function StrategyViewSwitch({ comparing, onChange, disabled }: {
  comparing: boolean;
  onChange: (comparing: boolean) => void;
  disabled?: boolean;
}) {
  return <div className="segmented-group strategy-view-switch" role="group" aria-label="策略视图">
    <button type="button" className={comparing ? 'seg-btn' : 'seg-btn active'}
      aria-pressed={!comparing} onClick={() => onChange(false)}>单策略</button>
    <button type="button" className={comparing ? 'seg-btn active' : 'seg-btn'}
      aria-pressed={comparing} onClick={() => onChange(true)} disabled={disabled}
      title={disabled ? '等待行情数据' : '静默对照 B/S，不改变实际提醒'}>多策略对照</button>
  </div>;
}

const storageKey = 'volpulse.compare.choices.v1';
function initialChoices(): Selection {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (validPair(value?.stock, 'stock') && validPair(value?.etf, 'etf')) return value;
  } catch { /* 存储不可用时在本次窗口内保留选项。 */ }
  return defaults;
}

function Cell({ lane, actual }: { lane: Lane; actual: boolean }) {
  const last = lane.points.at(-1);
  if (!last) return <span className="cmp-muted">{lane.carry ? lane.carry > 0 ? '隔夜持有' : '待回补' : '未触发'}</span>;
  const direction = actual || lane.plugin ? last.side === 'B' ? '买入' : '卖出'
    : holding(lane) ? last.reverse ? '待回补' : '持有' : last.reverse ? '已回补' : '已卖';
  return <span title={lane.name + ' · ' + last.time + ' · ' + last.reason}>
    <b className={'cmp-' + last.side}>{last.side}</b> {direction}<small>{last.time.slice(0, 5)}</small>
  </span>;
}

export function StrategyComparePanel({ market, replay, symbol: initialSymbol, visible = true, onSeek }: {
  market: MarketDashboardState;
  replay?: ReplaySessionState;
  symbol: string;
  visible?: boolean;
  onSeek?: (step: number) => void;
}) {
  const [selection, setSelection] = useState(initialChoices);
  // 不改变单策略页的当前标的，避免影响回放提示音优先级。
  const [symbol, onSymbol] = useState(initialSymbol);
  const [only, setOnly] = useState(false);
  const [result, setResult] = useState<{ selection: Selection; data: StrategyComparison } | null>(null);
  const [failed, setFailed] = useState(false);
  const date = replay?.tradeDate ?? market.status.tradeDate;
  const step = replay?.stepIndex;
  const stock = market.watchlist.some(item => isAShareStockSymbol(item.symbol));
  const etf = market.watchlist.some(item => isExchangeFundSymbol(item.symbol));
  useEffect(() => {
    if (!visible || !date || (!stock && !etf)) return;
    let stale = false;
    const choices = [...(stock ? selection.stock : []), ...(etf ? selection.etf : [])];
    void window.api.compareStrategies(step === undefined ? 'live' : 'replay', choices).then(data => {
      if (stale) return;
      if (!data || data.tradeDate !== date || (step !== undefined && data.step !== step)) {
        setFailed(true);
        return;
      }
      setResult({ data, selection });
      setFailed(false);
    }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [visible, date, market, step, selection, stock, etf]);

  const data = !failed && result?.selection === selection && result.data.tradeDate === date &&
    (step === undefined || result.data.step <= step) ? result.data : undefined;
  const recorded = replay ? replay.recordedFusionSignals : market.intradayBook?.signals ?? [];
  const rows = data ? market.watchlist.filter(i => isAShareStockSymbol(i.symbol) || isExchangeFundSymbol(i.symbol))
    .map(item => comparisonRow(item, selection, data, recorded)) : [];
  const different = rows.filter(row => row.difference);
  const shown = only ? different : rows;
  const active = shown.find(r => r.item.symbol === symbol) ?? shown[0];
  const warnings = [...new Set([
    ...(data?.warnings ?? []), ...Object.values(data?.native ?? {}).flatMap(s => s.warnings),
    ...(market.status.stale ? ['行情陈旧'] : []),
  ])];
  const groups = (['stock', 'etf'] as const).filter(group => group === 'stock' ? stock : etf);
  function picker(group: keyof Selection, slot: number) {
    const choice = selection[group][slot];
    const options: ComparisonChoice[] = [...defaults[group], 'current',
      ...(result?.data.plugins ?? []).map(p => `plugin:${p.id}` as const)];
    if (!options.includes(choice)) options.push(choice);
    return <select key={slot} className="text-input" value={choice} aria-label={(group === 'stock' ? '个股' : 'ETF') + '对照策略 ' + (slot + 1)}
      title={choiceName(choice, result?.data)} onChange={event => {
        const next = { ...selection, [group]: replaceChoice(selection[group], slot, event.target.value as ComparisonChoice) };
        setSelection(next);
        setOnly(false);
        try { localStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* 使用内存选择。 */ }
      }}>
      {options.map(value => <option key={value} value={value}>
        {value.startsWith('plugin:') ? 'JS · ' : ''}{choiceName(value, result?.data)}
      </option>)}
    </select>;
  }
  const hasPlugin = groups.some(g => selection[g].some(v => v.startsWith('plugin:')));
  const status = !groups.length ? '暂无可对照的自选股票或 ETF' : failed ? '对照暂不可用' :
    !data ? '正在对齐分钟信号…' : '';
  return <section className="cmp" aria-label="多策略对照">
    <div className="cmp-toolbar">
      <strong>多策略对照</strong>
      <span>{date}　{replay?.currentTimeLabel ?? (market.status.mode !== 'LIVE' && data?.step === 240
        ? '收盘' : formatClockTime(market.status.lastUpdatedAt))}</span>
      <span className="cmp-mode">主提醒记录 · 其余按需回算 B/S</span>
      <button type="button" className={'btn btn-sm' + (only ? ' btn-accent' : '')} aria-pressed={only}
        onClick={() => {
          if (!only && !active?.difference && different.length) onSymbol(different[0].item.symbol);
          setOnly(!only);
        }}>只看分歧 <b>{different.length}</b></button>
    </div>
    {warnings.length > 0 && <div className="cmp-warn tone-warn">{warnings.join(' · ')}</div>}
    <div className="cmp-grid">
      <div className="cmp-list">
        {groups.map(group => {
          const items = shown.filter(r => r.group === group);
          return <div key={group}>
            <div className="cmp-columns cmp-titles">
              <span>{group === 'stock' ? '个股' : 'ETF'} · {items.length}</span><span>实际提醒</span>
              {picker(group, 0)}{picker(group, 1)}
            </div>
            {items.map(row => <button type="button" key={row.item.symbol} className="cmp-columns cmp-symbol"
              aria-pressed={active?.item.symbol === row.item.symbol} onClick={() => onSymbol(row.item.symbol)}>
              <span title={row.item.name} className="cmp-name">
                {row.difference && <i className="cmp-diff">◆ </i>}{row.item.name}
                <small>{row.item.symbol.split('.')[0]}</small>
              </span>
              {row.lanes.map((l, i) => <Cell key={i} lane={l} actual={i === 0}/>)}
            </button>)}
          </div>;
        })}
        <div className="cmp-foot"><span><i className="cmp-diff">◆</i> 分歧</span>
          <span><b className="cmp-B">B</b> 买入　<b className="cmp-S">S</b> 卖出</span></div>
      </div>
      {active && data ? <ComparisonChart key={date + active.item.symbol + selection[active.group].join('/')}
        row={active} step={data.step} onSeek={onSeek}/>
        : <div className="cmp-empty" role="status">{status || '当前无分歧'}</div>}
    </div>
    <div className="cmp-foot">
      <span>实际提醒只读 · 其余按分钟模拟 · 均非成交</span>
      <span>内置比较持仓{hasPlugin && ' · 含 JS 时比较最近 B/S，插件不推算仓位'}
        {stock && selection.stock.includes('stock-trail') && ' · 加止盈为原版 + #4249 高点回落'}</span>
    </div>
  </section>;
}
