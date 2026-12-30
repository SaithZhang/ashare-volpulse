import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { computeBarVwap } from '../../../core/fusionStrategyEngine';
import { getShanghaiParts, minuteIndexToLabel } from '../../../core/tradingClock';
import { isExchangeFundSymbol } from '../../../shared/constants';
import type { defaultSizes } from '../../../shared/intradayTrades';
import type { JournalIdentity, ResetMainStrategyPositionRequest, ResetStrategyPositionRequest } from '../../../shared/liveStrategyJournal';
import type { MarketDashboardState, ReplayFusionSignal } from '../../../shared/types';
import { formatClockTime, formatPrice, formatSignedPct, getSignedToneClass } from '../utils/format';
import { basisLabel, journalLabel, unknownBasis } from './journalDisplay';
import { resolveSymbolPrevClose } from '../../../shared/snapshotView';
import '../styles/liveJournal.css';

type Target = Omit<ResetStrategyPositionRequest, 'reason'> | Omit<ResetMainStrategyPositionRequest, 'reason'>;
type OpenRow = {
  key: string; signalId?: number; manual?: string; edited?: boolean; symbol: string; name: string; lane: string; strategy: string; at: number; price: number;
  reverse: boolean; basisUnknown?: boolean; basis?: string; protection?: number | null; blocked: boolean; target?: Target;
};

function strategyName(id: string) {
  return id === 'stock-trail' ? 'A+#4249' : id === 'stock' ? 'A 原版' :
    id === 'A' || id === 'D' ? 'ETF ' + id : id;
}

function mainName({ fusionMeta: m }: ReplayFusionSignal) {
  const id = m.stockStrategy ?? m.etfStrategy;
  return id ? strategyName(id) : m.strategyId === 'etf_dual_t_mutex' ? 'ETF双T' :
    m.preset === 'same_freq' ? '同频' : '高均';
}

function stamp(at: number) {
  return getShanghaiParts(at).dateStr.slice(5).replace('-', '/') + ' ' + formatClockTime(at);
}

const laneId = (j: JournalIdentity) => JSON.stringify([j.symbol, j.strategy, j.version, j.runId]);
function displayName(j: JournalIdentity) {
  return 'displayName' in j && typeof j.displayName === 'string' ? j.displayName.trim() : '';
}
function laneName(j: JournalIdentity) {
  return (displayName(j) || strategyName(j.strategy)) + ' · v' + j.version;
}
const mainLane = (s: ReplayFusionSignal) => 'main:' + s.symbol + ':' + mainName(s);

export function journalRows(market: MarketDashboardState): OpenRow[] {
  if (market.status.replay) return [];
  const rows: OpenRow[] = [];
  for (const { entry, exit, canceled, edited, blocked } of market.intradayBook?.trades ?? []) {
    if (exit || canceled) continue;
    const { symbol, name, createdAt: at, fusionMeta: meta } = entry;
    const state = market.fusion?.symbolStates?.[symbol];
    const matched = state?.inPosition && state.entryDate === entry.tradeDate &&
      state.positionSide === (meta.tradeSide ?? 'FWD') && state.entryPrice === meta.triggerPrice;
    rows.push({ key: JSON.stringify([entry.id, symbol, at]), signalId: entry.id, edited, symbol, name, at, strategy: mainName(entry), lane: mainLane(entry),
      price: meta.triggerPrice, reverse: meta.tradeSide === 'REV', blocked: !!blocked,
      protection: (matched ? state.stopLossPrice : null) ?? meta.stopLossPrice,
      target: edited || !meta.isEntry || (state && !matched) ? undefined : { entryId: entry.id, symbol, entryAt: at } });
  }
  // 主引擎每标的互斥。手工改价后原信号仍留在账本，不能再计一次。
  for (const p of market.fusion?.positions ?? []) {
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
      if (p.status !== 'OPEN') continue;
      const entry = j.signals.find(s => s.runId === p.runId && s.positionId === p.positionId &&
        laneId(s) === laneId(p) && s.fusionMeta.action === (p.side === 'REV' ? 'SELL' : 'BUY'));
      rows.push({ key: JSON.stringify([p.symbol, p.runId, p.positionId]), signalId: entry?.id, symbol: p.symbol, name: p.name, lane: laneId(p), strategy: laneName(p),
        at: p.entryAt, price: p.entryPrice, reverse: p.side === 'REV', blocked: p.blocked,
        basisUnknown: unknownBasis(p), basis: basisLabel(p),
        protection: unknownBasis(p) ? null : p.stopLossPrice ?? entry?.fusionMeta.stopLossPrice, target: { runId: p.runId, positionId: p.positionId } });
    }
  }
  return rows;
}

export function claimReset(rows: OpenRow[], target: Target, confirmation: string, sent: Set<string>) {
  const id = JSON.stringify(target);
  if (confirmation !== id || sent.has(id) || rows.filter(r => r.target && JSON.stringify(r.target) === id).length !== 1) return false;
  sent.add(id);
  return true;
}

function markFor(market: MarketDashboardState, symbol: string, lane: string) {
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
      if (version?.openCount === 1 && version.score.floating === null) return null;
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

function amount(start: number, end: number | null, reverse: boolean, qty: number) {
  if (!end || end <= 0 || !(start > 0) || !Number.isFinite(start + end)) return null;
  return Math.round((Math.round(end * 1000) - Math.round(start * 1000)) * qty * (reverse ? -1 : 1) / 10) / 100;
}

function money(n: number | null) {
  return <b className={getSignedToneClass(n)}>{n === null ? '—' : (n > 0 ? '+' : '') + n.toFixed(2) + ' 元'}</b>;
}

function LaneSummary({ market, lane, symbol, sizes }: {
  market: MarketDashboardState; lane: string; symbol: string; sizes: typeof defaultSizes;
}) {
  const qty = isExchangeFundSymbol(symbol) ? sizes.etf : sizes.stock;
  const mark = markFor(market, symbol, lane)?.price ?? null;
  const closed: (number | null)[] = [];
  const open: (number | null)[] = [];
  let resets = 0;
  let unverified = false;
  if (lane.startsWith('main:')) {
    for (const { entry, exit, canceled } of market.intradayBook?.trades ?? []) {
      if (mainLane(entry) !== lane) continue;
      if (canceled) { resets++; continue; }
      const m = entry.fusionMeta;
      (exit ? closed : open).push(amount(m.triggerPrice, exit ? exit.fusionMeta.triggerPrice : mark,
        m.tradeSide === 'REV', qty));
    }
  } else {
    const journal = market.liveStrategyJournal;
    for (const p of journal && journal.tradeDate === market.status.tradeDate ? journal.positions : []) {
      if (laneId(p) !== lane) continue;
      if (p.status === 'RESET') { resets++; continue; }
      const done = p.status === 'CLOSED';
      unverified ||= unknownBasis(p);
      (done ? closed : open).push(unknownBasis(p) ? null : amount(p.entryPrice, done ? p.endPrice : mark, p.side === 'REV', qty));
    }
  }
  const total = (values: (number | null)[]) => {
    let sum = 0;
    for (const value of values) {
      if (value === null) return null;
      sum += value;
    }
    return values.length ? sum : null;
  };
  return <div className="journal-result">当日模拟 · 跨日按整笔 · {qty}{isExchangeFundSymbol(symbol) ? '份' : '股'}
   {'　'}已平 {closed.length} 笔 · 毛额 {money(total(closed))}
   {'　'}未平 {open.length} 笔 · 浮动 {money(total(open))}　中止 {resets} 笔{unverified && <span className="tone-warn"> · 跨日成本待核</span>}</div>;
}

function SignalChart({ market, symbol, signals, focus, pick }: {
  market: MarketDashboardState; symbol: string; signals: ReplayFusionSignal[];
  focus: number | undefined; pick: (id: number) => void;
}) {
  const bars = market.watchlist.find(w => w.symbol === symbol)?.todaySeries
    .filter(b => b.tradeDate === market.status.tradeDate && b.price > 0 && b.minuteIndex >= 0 && b.minuteIndex <= 239) ?? [];
  if (!bars.length) return <p>缺当日分时，仅展示记录。</p>;
  const mean = bars.flatMap(b => {
    const price = computeBarVwap(b.price, b.cumTurnover, b.cumVolume);
    return price === null ? [] : [{ minuteIndex: b.minuteIndex, price }];
  });
  const prices = [...bars, ...mean].map(b => b.price).concat(signals.map(s => s.fusionMeta.triggerPrice));
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  const x = (i: number) => 22 + i * 2.4;
  const y = (price: number) => high > low ? 179 - (price - low) / (high - low) * 138 : 110;
  const path = (points: typeof mean) => points.map((b, i) =>
    (points[i - 1]?.minuteIndex === b.minuteIndex - 1 ? 'L' : 'M') + x(b.minuteIndex) + ' ' + y(b.price)).join(' ');
  return <svg viewBox="0 0 620 222" role="group" aria-label="当日分时与提示点">
    {[41,110,179].map(v => <path key={v} d={'M22 ' + v + 'H596'} stroke="#283240"/>)}
    <path d="M309 28V190" stroke="#344151" strokeDasharray="4 4"/>
    <path d={path(mean)} fill="none" stroke="#e3b341" strokeWidth="1.6"/>
    <path d={path(bars)} fill="none" stroke="#68b6ff" strokeWidth="2"/>
    <g fill="#9daab8" fontSize="14"><text x="8" y="18">{formatPrice(high, symbol)}</text>
      <text x="610" y="198" textAnchor="end">{formatPrice(low, symbol)}</text>
      <text x="6" y="218">09:30</text><text x="265" y="218">11:30 / 13:00</text><text x="566" y="218">15:00</text>
      <text x="484" y="18" fill="#68b6ff">分时</text>{!!mean.length && <text x="542" y="18" fill="#e3b341">均价</text>}</g>
    {[...signals].sort((a, b) => Number(a.id === focus) - Number(b.id === focus)).map(s => {
      const label = journalLabel(s);
      const chosen = focus === s.id;
      const title = label.time + ' ' + label.badge + ' ' + label.price + ' ' + label.reason;
      return <g key={s.id} role="button" tabIndex={0} aria-pressed={chosen}
        onClick={() => pick(s.id)} onKeyDown={e => { if (e.key === 'Enter') pick(s.id); }}
        fill={label.color} transform={`translate(${x(label.minute)} ${y(s.fusionMeta.triggerPrice)})`}>
        <title>{title}</title>
        {chosen && <path d="M0 -180V180" stroke={label.color} strokeDasharray="3 5"/>}
        <circle r={chosen ? 8 : 5} stroke="#0d1117" strokeWidth="2"/>
        <text fontWeight="bold" fontSize="17" y={label.badge === 'B' ? 23 : -11} textAnchor="middle">{label.badge}{label.source && '·' + label.source}</text>
      </g>;
    })}
  </svg>;
}

type Selection = { symbol: string; lane: string; record?: string };
type Props = {
  market: MarketDashboardState | null; sizes: typeof defaultSizes; positions?: boolean;
  selection?: Selection; onSelect?: (next: Selection) => void; onConfig?: (symbol: string) => void;
  onManage?: () => void; onHistory?: () => void; onToggle?: () => void;
};

export function LiveJournalPanel({ market, sizes, positions, selection, onSelect, onConfig, onManage, onHistory, onToggle }: Props) {
  const [local, setLocal] = useState<Selection>({ symbol: '', lane: '' });
  const [filter, setFilter] = useState('');
  const [roleFilter, setRoleFilter] = useState('全部');
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [focus, pick] = useState<number>();
  const [confirm, setConfirm] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const sent = useRef(new Set<string>());
  const list = useRef<HTMLDivElement>(null);
  const rows = market ? journalRows(market) : [];
  const date = market?.status.tradeDate;
  const j = market?.liveStrategyJournal?.tradeDate === date ? market?.liveStrategyJournal : undefined;
  const book = market?.intradayBook;
  const lanes = new Map<string, { symbol: string; name: string; label: string }>();
  for (const s of [...book?.trades.map(t => t.entry) ?? [], ...book?.signals ?? []]) {
    lanes.set(mainLane(s), { symbol: s.symbol, name: s.name, label: '主提醒 ' + mainName(s) });
  }
  for (const r of rows) if (r.manual) lanes.set(r.lane, { ...r, label: '手工或缺记录 · ' + r.strategy });
  for (const s of [...j?.positions ?? [], ...j?.signals ?? [], ...j?.summaries ?? []]) {
    if (!lanes.has(laneId(s)) || displayName(s)) lanes.set(laneId(s), { symbol: s.symbol, name: s.name, label: '静默观察 ' + laneName(s) });
  }
  const symbols = new Map(market?.watchlist.map(w => [w.symbol, w.name]) ?? []);
  for (const l of lanes.values()) if (!symbols.get(l.symbol)) symbols.set(l.symbol, l.name);
  const current = selection ?? local;
  const symbol = symbols.has(current.symbol) ? current.symbol : rows[0]?.symbol ?? market?.watchlist[0]?.symbol ?? symbols.keys().next().value ?? '';
  const choices = [...lanes].filter(([, l]) => l.symbol === symbol);
  const state = market?.fusion?.symbolStates?.[symbol];
  if (!choices.some(([key]) => key.startsWith('main:'))) {
    const strategy = state?.etfStrategy ?? state?.nextEtfStrategy;
    choices.unshift(['main:empty:' + symbol, { symbol, name: symbols.get(symbol) ?? '', label: '主提醒' + (strategy ? ' ETF ' + strategy : '') }]);
  }
  const selected = choices.find(([key]) => key === current.lane)?.[0] ??
    rows.find(r => r.symbol === symbol)?.lane ?? choices[0][0];
  const active = choices.find(([key]) => key === selected)![1];
  const main = selected.startsWith('main:');
  const summary = j?.summaries.find(s => laneId(s) === selected);
  const signals = (main ? book?.signals.filter(s => mainLane(s) === selected) : j?.signals.filter(s => laneId(s) === selected))
    ?.filter(s => s.tradeDate === date).sort((a, b) => a.createdAt - b.createdAt) ?? [];
  const confirmation = (r: OpenRow) => JSON.stringify([r.key, r.lane, r.at, r.price, r.reverse, r.target]);
  const visible = rows.filter(r => (!onlyCurrent || r.symbol === symbol) &&
    (roleFilter === '全部' || r.lane.startsWith('main:') === (roleFilter === '主提醒')));
  const pending = confirm ? visible.find(r => r.lane === selected && r.symbol === symbol && r.target && confirmation(r) === confirm) : undefined;
  const writable = !!date && j?.readOnly === false && date === getShanghaiParts(Date.now()).dateStr && !market?.status.replay;
  useEffect(() => {
    if (!pending || !writable) setConfirm('');
  }, [pending, writable]);
  const focusedRow = rows.find(r => r.lane === selected && r.key === current.record);
  useLayoutEffect(() => {
    setNotice('');
    locate(focusedRow?.signalId);
  }, [symbol, selected, date, focusedRow?.key, focusedRow?.signalId]);
  useEffect(() => {
    if (symbol && !current.lane && current.symbol !== symbol) (onSelect ?? setLocal)({ symbol, lane: '' });
  }, [current.symbol, current.lane, symbol, onSelect]);
  if (!market || market.status.replay) return null;
  if (!date) return <p>等待交易日…</p>;
  function choose(code: string, lane = '', record?: string) {
    setConfirm('');
    // 重选同一笔不会触发布局副作用，直接在当前列表重新定位。
    if (focusedRow && record === focusedRow.key && lane === selected && code === symbol) {
      locate(focusedRow.signalId);
    } else {
      pick(undefined);
    }
    setNotice('');
    (onSelect ?? setLocal)({ symbol: code, lane, record });
  }
  function locate(id: number | undefined) {
    pick(id);
    if (id == null) {
      if (list.current) list.current.scrollTop = 0;
      return;
    }
    list.current?.querySelector('[data-signal="' + id + '"]')?.scrollIntoView({ block: 'nearest' });
  }
  async function reset(row: OpenRow) {
    const target = row.target;
    if (!writable || !target || pending !== row || busy || !claimReset(rows, target, JSON.stringify(target), sent.current)) return;
    setBusy(true);
    setConfirm('');
    const reason = '盘中策略逐笔手动重置';
    try {
      const result = 'entryId' in target ? await window.api.resetMainStrategyPosition({ ...target, reason })
        : await window.api.resetStrategyPosition({ ...target, reason });
      if (!result.ok) sent.current.delete(JSON.stringify(target));
      setNotice(row.symbol + ' ' + row.strategy + ' · ' + result.message);
    } catch {
      sent.current.delete(JSON.stringify(target));
      setNotice('重置结果未知，请先核对最新记录。');
    } finally { setBusy(false); }
  }
  const quote = (code: string) => {
    const item = market.watchlist.find(w => w.symbol === code);
    const price = markFor(market, code, 'main:')?.price;
    const prev = item?.quote?.tradeDate === date ? item.quote.prevClose : item?.prevSeries?.length
      ? resolveSymbolPrevClose({ ...item, quote: null }) : null;
    const pct = price && prev && prev > 0 ? (price / prev - 1) * 100 : null;
    return <span className={getSignedToneClass(pct)}>{formatPrice(price, code)}　{formatSignedPct(pct, 2)}</span>;
  };
  const qty = (code: string) => isExchangeFundSymbol(code) ? sizes.etf : sizes.stock;
  function profit(start: number, end: number | null, reverse: boolean, code: string) {
    const gross = amount(start, end, reverse, qty(code));
    const pct = gross == null ? null : gross / (start * qty(code)) * 100;
    return <span className={getSignedToneClass(pct)}>{money(gross)}　{formatSignedPct(pct, 2)}</span>;
  }
  const history = main ? (book?.trades ?? []).filter(t => mainLane(t.entry) === selected && (t.exit || t.canceled))
    .map(t => ({ id: t.entry.id, at: t.entry.createdAt, start: t.entry.fusionMeta.triggerPrice,
      reverse: t.entry.fusionMeta.tradeSide === 'REV', end: t.exit?.fusionMeta.triggerPrice ?? null,
      endAt: t.exit?.createdAt ?? t.resetAt, reset: t.canceled, reason: t.resetReason, unknown: false }))
    : (j?.positions ?? []).filter(p => laneId(p) === selected && p.status !== 'OPEN')
      .map(p => ({ id: p.positionId, at: p.entryAt, start: p.entryPrice, reverse: p.side === 'REV',
        end: p.endPrice, endAt: p.endAt, reset: p.status === 'RESET', reason: p.reason, unknown: unknownBasis(p) }));
  const warnings = [...book?.gaps ?? [], ...j?.warnings ?? []];
  const matching = [...symbols].filter(([code, name]) => (code + ' ' + name).toLowerCase().includes(filter.trim().toLowerCase()));
  const ordered = [...visible].sort((a, b) => Number(b.lane === selected) - Number(a.lane === selected) ||
    Number(b.symbol === symbol) - Number(a.symbol === symbol));
  return <section className={'journal no-drag' + (positions ? ' positions' : '')} aria-label="盘中记录">
    <aside aria-label="自选与记录">
      <header><strong>自选 / 记录</strong><small>{symbols.size}</small></header>
      <input type="search" className="text-input" aria-label="筛选标的" placeholder="名称 / 代码" value={filter}
        onChange={e => setFilter(e.target.value)}/>
      {!!symbols.size && !matching.length && <p>无匹配标的</p>}
      {matching.map(([code, name]) => <button className="desk-item" key={code} aria-pressed={symbol === code}
        onClick={() => choose(code)}>
        <b>{name}</b><small>{code} {rows.some(r => r.symbol === code) && ' · 有仓'}</small>{quote(code)}
      </button>)}
      {!symbols.size && <p>暂无自选或记录</p>}
      <button className="btn btn-sm" onClick={onManage}>自选股管理 ›</button>
    </aside>
    <article>
      <header><strong>{active.name} <small>{symbol}</small></strong>{quote(symbol)}
        <button className="btn btn-sm" disabled={!symbol} onClick={() => onConfig?.(symbol)}>配置此标的 ›</button></header>
      <div className="desk-lanes" aria-label="记录策略与版本">
        {choices.map(([key, l]) => <button key={key} className={'seg-btn' + (key === selected ? ' active' : '')}
          aria-pressed={key === selected} onClick={() => choose(symbol, key)}>{l.label}{rows.some(r => r.lane === key) && ' •'}</button>)}
      </div>
      <small>{date} · {active.label} · {summary ? <>
        {j?.readOnly ? '历史只读' : j?.monitorEnabled == null ? '总开关未知' : !j.monitorEnabled ? '总开关已关' :
          { ACTIVE: summary.quoteAt ? '上次检查有效' : '等待新报价', SKIPPED: '跳过', PAUSED: '暂停' }[summary.status]}
        {' '}{summary.reason} · 检查 {formatClockTime(summary.observedAt)} · 行情 {formatClockTime(summary.quoteAt)} · 缺口 {summary.gaps}
      </> : main ? state?.statusHint || '按账本展示' : '无本轮检查'}
        {market.status.stale && ' · 行情陈旧'}</small>
      {!book && <small>未收到主提醒账本</small>}
      {!j && <small>未收到当日并行观察记录，不用回算补齐。</small>}
      {warnings.length > 0 && <details className="tone-warn"><summary>记录缺口 {warnings.length} 条</summary>
        {warnings.map((w, i) => <div key={i}>{w}</div>)}</details>}
      {!positions && <SignalChart market={market} symbol={symbol} signals={signals} focus={focus} pick={locate}/>}
      {!selected.startsWith('main:manual:') && <LaneSummary market={market} lane={selected} symbol={symbol} sizes={sizes}/>}
      <header><strong>{positions ? '当日记录' : '盘中 B/S'} · {signals.length} 条</strong>
        <button className="btn btn-sm" disabled={!symbol} onClick={() => { choose(symbol, selected); onHistory?.(); }}>静默历史查询 ›</button></header>
      <div className="desk-signals" ref={list}>
        {!signals.length && <small>该版本当日暂无 B/S 记录</small>}
        {signals.map(s => {
          const label = journalLabel(s);
          return <button className="desk-item" data-signal={s.id} key={s.id} aria-pressed={focus === s.id}
            onClick={() => locate(s.id)}>
            {label.time} <b style={{ color: label.color }}>{label.badge} {label.price}</b>
            {'　'}{main ? label.title : (s.fusionMeta.tradeSide === 'REV' ? '反T' : '正T') + (s.fusionMeta.action === 'BUY' ? '买入' : '卖出')}
            <small>{label.reason || '未记录原因'}</small>
          </button>;
        })}
        {history.map(h => <div className="desk-record" key={h.id}>
          {stamp(h.at)} {h.reverse ? '反T' : '正T'} {formatPrice(h.start, symbol)} → {h.endAt && stamp(h.endAt)}
          {h.reset ? ' 已中止' : <> 已平 {formatPrice(h.end, symbol)}　{h.unknown ? '跨日成本待核' : profit(h.start, h.end, h.reverse, symbol)}</>}
          <small>{h.reason}</small>
        </div>)}
      </div>
    </article>
    <aside aria-label="全部临时持仓">
      <header><strong>未平仓 · {visible.length}{visible.length !== rows.length && '/' + rows.length} 笔</strong><button className="btn btn-sm"
        onClick={() => { choose(symbol, selected, current.record); onToggle?.(); }}>{positions ? '返回盯盘' : '管理持仓'} ›</button></header>
      {positions && <div className="desk-lanes" aria-label="持仓筛选">
        {['全部', '主提醒', '静默'].map(label => <button className={'seg-btn' + (label === roleFilter ? ' active' : '')}
          aria-pressed={label === roleFilter} key={label} onClick={() => { setConfirm(''); setRoleFilter(label); }}>{label}</button>)}
        <label><input type="checkbox" checked={onlyCurrent}
          onChange={e => { setConfirm(''); setOnlyCurrent(e.target.checked); }}/>当前标的</label>
      </div>}
      <small>按提示价模拟 · 毛浮盈未扣费 · 各策略独立，不合计、不下单。{!writable && '只读'}</small>
      <div role="status">{busy ? '正在重置…' : notice}</div>
      {!visible.length && <p>{rows.length ? '筛选范围内暂无未平仓笔。' : '现有记录中暂无未平仓笔。'}</p>}
      {ordered.map(r => {
        const mark = markFor(market, r.symbol, r.lane);
        const role = r.manual ? '手工或缺记录' : r.lane.startsWith('main:') ? '主提醒' : '静默观察';
        return <div className="desk-position" key={r.key}>
          <button className="desk-item" aria-pressed={focusedRow ? focusedRow === r : selected === r.lane} onClick={() => choose(r.symbol, r.lane, r.key)}>
            <b>{r.name}</b> {r.symbol} <small>{role} · {r.strategy}</small>
            {r.manual ? (r.reverse ? '反T · 待买回' : '正T · 待卖出') : r.reverse ? '反T · 待买回 B' : '正T · 待卖出 S'}{r.blocked && ' · 封板顺延'}
            <small>{r.manual ?? stamp(r.at)}　{r.manual ? '登记价' : r.reverse ? 'S' : 'B'} {formatPrice(r.price, r.symbol)}{r.basis}</small>
            现价 {formatPrice(mark?.price, r.symbol)} · {mark?.time ?? '缺价或陈旧'}
            <small>{qty(r.symbol)}{isExchangeFundSymbol(r.symbol) ? '份' : '股'} · {r.basisUnknown ? '跨日成本待核' : '保护 ' + formatPrice(r.protection, r.symbol)}</small>
            {r.edited && <small>已改价，模拟沿用原提示价</small>}
            {profit(r.price, r.basisUnknown ? null : mark?.price ?? null, r.reverse, r.symbol)}
          </button>
          {positions && (r.target ? <button className="btn btn-sm" disabled={!writable || busy || sent.current.has(JSON.stringify(r.target))}
            onClick={() => { choose(r.symbol, r.lane, r.key); setConfirm(confirmation(r)); }}>中止此笔</button>
            : <button className="btn btn-sm" onClick={onManage}>主提醒手工管理 ›</button>)}
          {pending === r && writable && <div className="journal-confirm" role="alert">
            确认中止{role} · {r.name} {r.symbol} · {r.strategy} · {getShanghaiParts(r.at).dateStr} {formatClockTime(r.at)}
            {'　'}{r.reverse ? 'S' : 'B'} {formatPrice(r.price, r.symbol)}{r.basis} · 记录 {r.key}？
            仅中止此笔跟踪，不影响其他策略。保留历史，不产生平仓信号，不下单。
            <button className="btn btn-sm" onClick={() => setConfirm('')}>取消</button>
            <button className="btn btn-sm" onClick={() => reset(r)}>确认中止此笔</button>
          </div>}
        </div>;
      })}
      <small>主提醒手工登记、改价及旧笔请到自选股管理。操作会改变主提醒跟踪，不代表真实成交。</small>
    </aside>
  </section>;
}
