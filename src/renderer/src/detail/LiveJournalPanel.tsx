import { useRef, useState } from 'react';
import { getShanghaiParts, minuteIndexToLabel } from '../../../core/tradingClock';
import { isExchangeFundSymbol } from '../../../shared/constants';
import type { defaultSizes } from '../../../shared/intradayTrades';
import type { JournalIdentity, JournalPosition, ResetMainStrategyPositionRequest, ResetStrategyPositionRequest } from '../../../shared/liveStrategyJournal';
import type { MarketDashboardState, ReplayFusionSignal } from '../../../shared/types';
import { formatClockTime, formatPrice, getSignedToneClass } from '../utils/format';
import { basisLabel, journalLabel, unknownBasis } from './journalDisplay';
import { JournalManager } from './JournalManager';
import '../styles/liveJournal.css';

type Target = Omit<ResetStrategyPositionRequest, 'reason'> | Omit<ResetMainStrategyPositionRequest, 'reason'>;
type OpenRow = {
  symbol: string; name: string; lane: string; strategy: string; at: number; price: number;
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

const laneId = (j: JournalIdentity) => JSON.stringify([j.symbol, j.runId]);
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
    const state = market.fusion?.symbolStates[symbol];
    const matched = state?.inPosition && state.entryDate === entry.tradeDate &&
      state.positionSide === (meta.tradeSide ?? 'FWD') && state.entryPrice === meta.triggerPrice;
    rows.push({ symbol, name, at, strategy: mainName(entry), lane: mainLane(entry),
      price: meta.triggerPrice, reverse: meta.tradeSide === 'REV', blocked: !!blocked,
      protection: (matched ? state.stopLossPrice : null) ?? meta.stopLossPrice,
      target: edited || !meta.isEntry || (state && !matched) ? undefined : { entryId: entry.id, symbol, entryAt: at } });
  }
  const j = market.liveStrategyJournal;
  if (j && j.tradeDate === market.status.tradeDate) {
    for (const p of j.positions) {
      if (p.status !== 'OPEN') continue;
      const entry = j.signals.find(s => s.runId === p.runId && s.positionId === p.positionId &&
        s.symbol === p.symbol && s.fusionMeta.action === (p.side === 'REV' ? 'SELL' : 'BUY'));
      rows.push({ symbol: p.symbol, name: p.name, lane: laneId(p), strategy: laneName(p),
        at: p.entryAt, price: p.entryPrice, reverse: p.side === 'REV', blocked: p.blocked,
        basisUnknown: unknownBasis(p), basis: basisLabel(p),
        protection: unknownBasis(p) ? null : p.stopLossPrice ?? entry?.fusionMeta.stopLossPrice, target: { runId: p.runId, positionId: p.positionId } });
    }
  }
  return rows;
}

export function claimReset(rows: OpenRow[], target: Target, confirmation: string, sent: Set<string>) {
  const id = JSON.stringify(target);
  if (confirmation !== id || sent.has(id) || !rows.some(r => r.target && JSON.stringify(r.target) === id)) return false;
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
    if (!lane.startsWith('main:') && journal?.catalog) {
      const summary = journal.summaries.find(s => laneId(s) === lane);
      if (journal.readOnly || !summary || summary.quoteAt !== q.timestampMs ||
          summary.observedAt < q.timestampMs || summary.observedAt - q.timestampMs > 60000) return null;
      const version = journal.catalog.find(v => v.strategyId === summary.strategy && v.version === summary.version);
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
    for (const p of market.liveStrategyJournal?.positions ?? []) {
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

function SignalChart({ market, symbol, signals }: {
  market: MarketDashboardState; symbol: string; signals: ReplayFusionSignal[];
}) {
  const bars = market.watchlist.find(w => w.symbol === symbol)?.todaySeries
    .filter(b => b.tradeDate === market.status.tradeDate && b.price > 0) ?? [];
  if (!bars.length) return <small>缺当日分时，仅展示记录。</small>;
  const prices = [...bars.map(b => b.price), ...signals.map(s => s.fusionMeta.triggerPrice)];
  const low = Math.min(...prices);
  const range = Math.max(...prices) - low;
  const x = (i: number) => 22 + i * 2.4;
  const y = (price: number) => range ? 76 - (price - low) / range * 56 : 48;
  const path = bars.map((b, i) => (bars[i - 1]?.minuteIndex === b.minuteIndex - 1 ? 'L' : 'M') +
    x(b.minuteIndex) + ' ' + y(b.price)).join(' ');
  return <svg viewBox="0 0 620 108" role="img" aria-label="当日分时与提示点">
    <path d={path} fill="none" stroke="#68b6ff" strokeWidth="1.4"/>
    {signals.map(s => {
      const label = journalLabel(s);
      return <g key={s.id} fill={label.color} transform={`translate(${x(label.minute)} ${y(s.fusionMeta.triggerPrice)})`}>
        <title>{`${label.time} ${label.badge} ${label.price} ${label.reason}`}</title>
        <circle r="3"/><text y={label.badge === 'B' ? 14 : -6} textAnchor="middle">{label.badge}{label.source && '·' + label.source}</text>
      </g>;
    })}
    <g fill="#9daab8" fontSize="10"><text x="6" y="99">09:30</text><text x="285" y="99">午休折叠</text><text x="580" y="99">15:00</text></g>
  </svg>;
}

export function LiveJournalPanel({ market, sizes }: { market: MarketDashboardState | null; sizes: typeof defaultSizes }) {
  const [focus, selectLane] = useState('');
  const [picked, pick] = useState<JournalPosition>();
  const tools = useRef<HTMLDivElement>(null);
  const openList = useRef<HTMLDivElement>(null);
  function setFocus(lane: string) {
    selectLane(lane);
    pick(undefined);
  }
  const [confirm, setConfirm] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const sent = useRef(new Set<string>());
  if (!market?.status.tradeDate || market.status.replay) return null;
  const date = market.status.tradeDate;
  const j = market.liveStrategyJournal?.tradeDate === date ? market.liveStrategyJournal : undefined;
  const book = market.intradayBook;
  const rows = journalRows(market);
  const lanes = new Map<string, { symbol: string; name: string; label: string }>();
  for (const s of [...book?.trades.map(t => t.entry) ?? [], ...book?.signals ?? []]) {
    lanes.set(mainLane(s), { symbol: s.symbol, name: s.name, label: '主提醒 ' + mainName(s) });
  }
  for (const s of [...j?.positions ?? [], ...j?.signals ?? [], ...j?.summaries ?? []]) {
    if (lanes.has(laneId(s)) && !displayName(s)) continue;
    lanes.set(laneId(s), { symbol: s.symbol, name: s.name, label: '观察 ' + laneName(s) });
  }
  const selected = lanes.has(focus) ? focus : rows[0]?.lane ?? lanes.keys().next().value;
  const active = selected ? lanes.get(selected) : undefined;
  const choices = [...lanes].filter(([, l]) => l.symbol === active?.symbol);
  const position = picked && laneId(picked) === selected ? j?.positions.find(p =>
    laneId(p) === selected && p.positionId === picked.positionId) : undefined;
  function locate(record: JournalIdentity, p?: JournalPosition) {
    setConfirm('');
    selectLane(laneId(record));
    pick(p);
    const row = p && Array.from(openList.current?.querySelectorAll<HTMLElement>('[data-position]') ?? [])
      .find(el => el.dataset.position === JSON.stringify([p.runId, p.positionId]));
    (row ?? tools.current)?.scrollIntoView({ block: 'center' });
  }
  const summary = j?.summaries.find(s => laneId(s) === selected);
  const signals = (selected?.startsWith('main:') ?
    book?.signals.filter(s => mainLane(s) === selected) : j?.signals.filter(s => laneId(s) === selected && (!position || s.positionId === position.positionId)))
    ?.filter(s => s.tradeDate === date).sort((a, b) => a.createdAt - b.createdAt) ?? [];
  const pending = rows.find(r => r.target && JSON.stringify(r.target) === confirm);
  async function reset(target: Target) {
    if (j?.readOnly || busy || !claimReset(rows, target, confirm, sent.current)) return;
    setBusy(true);
    setConfirm('');
    const reason = '盘中策略逐笔手动重置';
    try {
      const result = 'entryId' in target ? await window.api.resetMainStrategyPosition({ ...target, reason })
        : await window.api.resetStrategyPosition({ ...target, reason });
      if (!result.ok) sent.current.delete(confirm);
      setNotice(result.ok ? result.message : result.message + '。核对最新记录后可重新选择该笔重置。');
    } catch {
      sent.current.delete(confirm);
      setNotice('重置结果未知，核对最新记录后可重新选择该笔重置。');
    } finally { setBusy(false); }
  }
  return <section className="panel-card intraday journal" aria-label="盘中记录">
    <div className="panel-title"><strong>未平仓 · {rows.length} 笔</strong>
      <span>{date}　按提示价模拟 · 毛浮盈未扣费 · 各策略独立，不合计、不下单</span></div>
    {!book && <small>未收到主提醒账本</small>}
    {j && !j.summaries.length && !j.signals.length && !j.positions.length && <small>当日暂无并行观察记录</small>}
    {!j && <small>未收到当日并行观察记录，不用回算补齐。</small>}
    {[...book?.gaps ?? [], ...j?.warnings ?? []].map((w, i) => <div className="tone-warn" key={i}>{w}</div>)}
    {!rows.length && <p>现有记录中暂无未平仓笔。</p>}
    <div className="journal-open" ref={openList}>
      {rows.map(r => {
        const main = r.lane.startsWith('main:');
        const mark = markFor(market, r.symbol, r.lane);
        const etf = isExchangeFundSymbol(r.symbol);
        const qty = etf ? sizes.etf : sizes.stock;
        const gross = r.basisUnknown ? null : amount(r.price, mark?.price ?? null, r.reverse, qty);
        const id = JSON.stringify(r.target);
        return <div className="journal-row" data-position={r.target && 'runId' in r.target ?
            JSON.stringify([r.target.runId, r.target.positionId]) : undefined} key={id ?? r.lane + r.at}>
          <button className="journal-pick" aria-pressed={selected === r.lane} onClick={() => setFocus(r.lane)}>
            <span><b>{r.name}</b><small>{r.symbol.slice(0, 6)} · {main ? '主提醒' : '并行观察'}</small></span>
            <span>{r.strategy}<small>{r.reverse ? '反T · 待买回 B' : '正T · 待卖出 S'}{r.blocked && ' · 封板顺延'}</small></span>
            <span><b className={r.reverse ? 'tone-down' : 'tone-up'}>{r.reverse ? 'S' : 'B'} {formatPrice(r.price, r.symbol)}{r.basis}</b>
              <small>{!main && '记录 '}{stamp(r.at)}</small></span>
            <span>现价 {formatPrice(mark?.price, r.symbol)}<small>{mark?.time ?? '缺价或陈旧'}</small></span>
            <span>{money(gross)}
              <small>{qty}{etf ? '份' : '股'} · {r.basisUnknown ? '跨日成本待核' : '保护 ' + formatPrice(r.protection, r.symbol)}</small></span>
          </button>
          {r.target ? <button className="btn btn-sm" disabled={j?.readOnly || busy || sent.current.has(id)}
            onClick={() => { setConfirm(id); setNotice(''); }}>重置</button> : <small>自选股管理</small>}
        </div>;
      })}
    </div>
    {!j?.readOnly && pending?.target && <div className="journal-confirm" role="alert">
      确认重置{'entryId' in pending.target ? '主提醒' : '并行观察'} · {pending.name} {pending.symbol} · {pending.strategy} · {getShanghaiParts(pending.at).dateStr} {formatClockTime(pending.at)}
     　{pending.reverse ? 'S' : 'B'} {formatPrice(pending.price, pending.symbol)}{pending.basis}？
      {'entryId' in pending.target ? '仅中止此笔主提醒跟踪，不影响并行观察。' : '仅中止此笔并行观察，不影响主提醒和其他策略。'}
      保留历史，不产生平仓信号，不下单。
      <button className="btn btn-sm" onClick={() => setConfirm('')}>取消</button>
      <button className="btn btn-sm" onClick={() => pending.target && reset(pending.target)}>确认重置此笔</button>
    </div>}
    <div role="status">{confirm && !pending ? '该笔已变化，重置已失效。' : busy ? '正在重置…' : notice}</div>
    {active && <>
      <div className="journal-tools" ref={tools}>
        <strong>盘中 B/S</strong>
        <select className="text-input" aria-label="记录标的" value={active.symbol}
          onChange={e => setFocus([...lanes].find(([, l]) => l.symbol === e.target.value)![0])}>
          {[...new Map([...lanes.values()].map(l => [l.symbol, l.name]))].map(([symbol, name]) =>
            <option key={symbol} value={symbol}>{name} {symbol}</option>)}
        </select>
        {choices.length > 4 ? <select className="text-input" aria-label="记录策略与版本" value={selected}
          onChange={e => setFocus(e.target.value)}>
          {choices.map(([key, l]) => <option key={key} value={key}>{l.label}</option>)}
        </select> : choices.map(([key, l]) =>
          <button className={'seg-btn' + (selected === key ? ' active' : '')} aria-pressed={selected === key}
            key={key} onClick={() => setFocus(key)}>{l.label}</button>)}
      </div>
      {selected && <LaneSummary market={market} lane={selected} symbol={active.symbol} sizes={sizes}/>}
      {summary && <small>{stamp(summary.joinedAt)} 加入 · 最近检查 {stamp(summary.observedAt)} · 行情 {formatClockTime(summary.quoteAt)} ·
        {j?.readOnly ? '历史只读' : j?.monitorEnabled == null ? '总开关未知' : !j.monitorEnabled ? '总开关已关' :
          { ACTIVE: summary.quoteAt ? '上次检查有效' : '等待新报价', SKIPPED: '跳过', PAUSED: '暂停' }[summary.status]} {summary.reason} · 缺口 {summary.gaps}</small>}
      {position && <div>仅看该笔 · 开仓记录 {stamp(position.entryAt)} {position.side === 'REV' ? 'S' : 'B'} {formatPrice(position.entryPrice, position.symbol)}{basisLabel(position)}
       　<button className="btn btn-sm" onClick={() => pick(undefined)}>查看该版当日全部 B/S</button></div>}
      <div className="journal-detail">
        <SignalChart market={market} symbol={active.symbol} signals={signals}/>
        <div>
          {!signals.length && <small>{position ? '该笔当日暂无 B/S 记录' : '该策略当日暂无 B/S 记录'}</small>}
          {signals.map(s => {
            const label = journalLabel(s);
            return <div key={s.id}>{label.time} <b style={{ color: label.color }}>{label.badge} {label.price}</b>
             {'　'}{selected?.startsWith('main:') ? label.title :
               (s.fusionMeta.tradeSide === 'REV' ? '反T' : '正T') + (s.fusionMeta.action === 'BUY' ? '买入' : '卖出')} · {label.reason || '未记录原因'}</div>;
          })}
          {j?.positions.filter(p => laneId(p) === selected && p.status === 'RESET' && (!position || p.positionId === position.positionId)).map(p =>
            <div key={p.positionId}>{p.endAt && stamp(p.endAt)} 已重置 · 原开仓 {stamp(p.entryAt)} · {p.reason}</div>)}
        </div>
      </div>
    </>}
    {j && <JournalManager key={date} journal={j} locate={locate}/>}
    <small>主提醒改价、手工登记或旧笔缺开仓标记请到「自选股」管理。下方静默观察与多策略对照中的模拟均为按需回算。</small>
  </section>;
}
