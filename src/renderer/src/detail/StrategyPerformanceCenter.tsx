import { useLayoutEffect, useRef, useState } from 'react';
import { classifySupportedSymbol, isExchangeFundSymbol } from '../../../shared/constants';
import type { StrategyPerformanceIdentity } from '../../../shared/ipc';
import type { MarketDashboardState } from '../../../shared/types';
import type {
  PerformanceRow, PerformanceVersion, StrategyPerformanceQuery, StrategyPerformanceReport,
} from '../../../shared/strategyPerformance';
import { getSignedToneClass } from '../utils/format';
import '../styles/strategyPerformance.css';

const periods = { today: '当日', '5d': '近5日', '20d': '近20日', all: '全部', custom: '自选' };
const identity = ({ strategyId, version }: PerformanceVersion) => JSON.stringify([strategyId, version]);
const label = ({ strategyId, version }: PerformanceVersion) => strategyId + ' @' + version;
const fixed = (n: number | null, digits = 2) => n === null ? '—' : n.toFixed(digits);
const money = (n: number | null) =>
  <b className={getSignedToneClass(n)}>{n !== null && n > 0 ? '+' : ''}{fixed(n)}</b>;
const stamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});

type Candidate = PerformanceVersion & { historical: boolean };
const candidateLabel = (v: Candidate) => label(v) + (v.historical ? ' · 历史' : '');
const versionOnly = ({ strategyId, version }: Candidate) => ({ strategyId, version });

export function performanceOptions(market: MarketDashboardState, history: StrategyPerformanceIdentity[], selected: string) {
  const journal = market.liveStrategyJournal;
  const records = [...journal?.summaries ?? [], ...journal?.positions ?? [], ...journal?.signals ?? []];
  const symbols = new Map<string, string>();
  for (const item of [...market.watchlist, ...records]) {
    const type = classifySupportedSymbol(item.symbol);
    if (type === 'FUND' || type === 'STOCK') symbols.set(item.symbol, item.name);
  }
  const current = new Set(symbols.keys());
  for (const item of history) {
    if (!current.has(item.symbol)) symbols.set(item.symbol, '历史');
  }
  const symbol = symbols.has(selected) ? selected : current.has('588000.SH') ? '588000.SH' : [...symbols.keys()][0];
  const scope = isExchangeFundSymbol(symbol) ? 'etf' : 'stock';
  const versions = new Map<string, Candidate>();
  for (const item of journal?.catalog ?? []) {
    if (item.status === 'UNAVAILABLE' || item.scope !== scope || (item.symbols && !item.symbols.includes(symbol))) continue;
    versions.set(identity(item), { strategyId: item.strategyId, version: item.version, historical: false });
  }
  const observed = new Set<string>();
  function record(strategyId: string, version: string) {
    const key = identity({ strategyId, version });
    observed.add(key);
    if (!versions.has(key)) versions.set(key, { strategyId, version, historical: true });
  }
  for (const item of records) if (item.symbol === symbol) record(item.strategy, item.version);
  const liveKeys = [...versions.keys()];
  for (const item of history) if (item.symbol === symbol) record(item.strategyId, item.version);
  // 已移除标的优先使用确有记录的基准，避免默认带入未参与过的当前版本。
  const candidates = [...versions.values()];
  const defaults = candidates.filter(v => !v.historical && (current.has(symbol) || observed.has(identity(v))));
  const preferred = defaults.find(v => v.strategyId === (scope === 'etf' ? 'D' : 'stock') && v.version === '1')
    ?? defaults[0] ?? candidates.find(v => observed.has(identity(v)));
  return { symbols, symbol, candidates, defaults, preferred, liveKeys };
}

export function StrategyPerformanceCenter({ market, initialSymbol }: { market: MarketDashboardState; initialSymbol?: string }) {
  if (market.status.replay) return <p>回放期间不可查询前向模拟成绩。</p>;
  const date = market.status.tradeDate;
  if (!date) return <p>前向模拟交易日尚未就绪。</p>;
  return <Picker initialSymbol={initialSymbol} key={date} market={market} date={date}/>;
}

// 历史索引与成绩共用一个只读请求名额，切换或卸载不会启动排队任务。
let pending = false;
function Picker({ market, date, initialSymbol }: { initialSymbol?: string; market: MarketDashboardState; date: string }) {
  const [selected, select] = useState(initialSymbol ?? '');
  const [history, setHistory] = useState<StrategyPerformanceIdentity[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  async function loadHistory() {
    if (pending) return setError('上次查询尚未结束，请稍后重试');
    pending = true;
    setLoading(true);
    setError('');
    try {
      const rows = await window.api.getStrategyPerformanceHistory();
      if (active.current) setHistory(rows);
    } catch {
      if (active.current) setError('历史记录加载失败，仍可查询当前版本。');
    } finally {
      pending = false;
      if (active.current) setLoading(false);
    }
  }
  const { symbols, symbol, candidates, preferred, defaults, liveKeys } = performanceOptions(market, history ?? [], selected);
  return <section className="spc no-drag" aria-label="跨日策略成绩中心">
    <div className="spc-line">
      <strong>跨日成绩 · 前向模拟</strong>
      {symbol && <select aria-label="成绩标的" value={symbol} onChange={e => select(e.target.value)}>
        {[...symbols].map(([id, name]) => <option key={id} value={id}>{id} {name}</option>)}
      </select>}
      {history ? <span>{history.length ? '已含历史标的与版本' : '暂无历史记录'}</span> :
        <button type="button" disabled={loading} onClick={loadHistory}>
          {loading ? '读取历史中…' : error ? '重试加载历史' : '查历史标的与版本'}
        </button>}
      <span>只读 · 不含主提醒、历史回算或真实成交</span>
    </div>
    {error && <p role="alert">{error}</p>}
    {symbol && preferred ? <Comparison key={JSON.stringify([symbol, liveKeys, defaults, preferred])}
      symbol={symbol} versions={candidates} defaults={defaults} preferred={preferred} date={date}/>
      : <p>暂无可查询的标的或前向策略版本。</p>}
  </section>;
}

function Comparison({ symbol, versions, defaults, preferred, date }: {
  symbol: string; versions: Candidate[]; defaults: Candidate[]; preferred: Candidate; date: string;
}) {
  const fund = isExchangeFundSymbol(symbol);
  const [baseline, setBaseline] = useState(identity(preferred));
  const [chosen, setChosen] = useState(() => defaults
    .filter(v => symbol !== '588000.SH' || v.strategyId.startsWith('V3') || v === preferred).map(identity));
  const [period, setPeriod] = useState<StrategyPerformanceQuery['period']>(preferred.historical ? 'all' : '5d');
  const [report, setReport] = useState<StrategyPerformanceReport>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const revision = useRef(0);
  const active = useRef(true);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; revision.current++; };
  }, []);
  function clear() {
    revision.current++;
    setError('');
    setReport(undefined);
  }
  async function query(form: HTMLFormElement) {
    if (loading) return;
    if (pending) return setError('上次查询尚未结束，请稍后重试');
    clear();
    const request = revision.current;
    const data = new FormData(form);
    const startDate = String(data.get('start'));
    const endDate = String(data.get('end'));
    if (period === 'custom' && startDate > endDate) return setError('开始日期不能晚于结束日期');
    const costs: StrategyPerformanceQuery['costs'] = {};
    for (const key of ['quantity', 'commissionRate', 'sellRate', 'minimumCommission'] as const) {
      if (data.get(key) !== '') costs[key] = Number(data.get(key)) / (key.endsWith('Rate') ? 10000 : 1);
    }
    const ticks = data.get('ticks');
    if (ticks !== '') costs.slippageTicks = Number(ticks) as 0 | 1 | 2;
    const params: StrategyPerformanceQuery = {
      symbol, period, mode: data.get('mode') === 'native' ? 'native' : 'common',
      versions: versions.filter(v => identity(v) === baseline || chosen.includes(identity(v))).map(versionOnly),
      baseline: versionOnly(versions.find(v => identity(v) === baseline)!), costs,
      ...(period === 'custom' ? { startDate, endDate } : {}),
    };
    pending = true;
    setLoading(true);
    try {
      const result = await window.api.getStrategyPerformance(params);
      if (active.current && revision.current === request) setReport(result);
    } catch (err) {
      if (active.current && revision.current === request) setError(err instanceof Error ? err.message : '查询失败');
    } finally {
      pending = false;
      if (active.current) setLoading(false);
    }
  }
  return <>
    <form onChange={clear} onSubmit={e => { e.preventDefault(); void query(e.currentTarget); }}>
      <div className="spc-line">
        {Object.entries(periods).map(([id, title]) => <button key={id} type="button" aria-pressed={id === period}
          onClick={() => { if (id !== period) { clear(); setPeriod(id as typeof period); } }}>{title}</button>)}
        <select aria-label="样本口径" name="mode"><option value="common">共同有效样本</option>
          <option value="native">各自全部样本</option></select>
        <button className="spc-submit" disabled={loading}>{loading ? '查询中…' : error ? '重试' : report ? '刷新成绩' : '查询成绩'}</button>
      </div>
      {period === 'custom' && <div className="spc-line">
        <label>起 <input type="date" name="start" required max={date}/></label>
        <label>止 <input type="date" name="end" required max={date} defaultValue={date}/></label>
      </div>}
      <div className="spc-line">
        <label>基准 <select aria-label="基准版本" value={baseline} onChange={e => {
          setBaseline(e.target.value);
          if (!chosen.includes(e.target.value)) setChosen([...chosen, e.target.value]);
        }}>
          {versions.map(v => <option key={identity(v)} value={identity(v)}>{candidateLabel(v)}</option>)}
        </select></label>
        {versions.map(v => identity(v) === baseline ? null : <label key={identity(v)}>
          <input type="checkbox" name="version" value={identity(v)}
            checked={chosen.includes(identity(v))} onChange={e => setChosen(e.target.checked
              ? [...chosen, identity(v)] : chosen.filter(id => id !== identity(v)))}/>
          {candidateLabel(v)}</label>)}
      </div>
      <details>
        <summary>数量、费用与滑点 · 留空用引擎默认值，结果列出实取参数</summary>
        <div className="spc-line">
          <label>数量（{fund ? '份' : '股'}）<input type="number" name="quantity" min="1" max="1000000000" step="1"/></label>
          <label>单边佣金（万分之）<input type="number" name="commissionRate" max="10000" min="0" step="any"/></label>
          <label>最低佣金（元）<input type="number" name="minimumCommission" max="1000000" min="0" step="any"/></label>
          <label>卖出附加（万分之）<input type="number" name="sellRate" max="10000" min="0" step="any"/></label>
          <label>滑点 <select name="ticks"><option value="">默认</option>
            {[0, 1, 2].map(n => <option key={n} value={n}>{n} 跳</option>)}</select></label>
        </div>
      </details>
    </form>
    {loading && <p role="status">正在读取前向记录，修改条件后请重新查询。</p>}
    {error && <p role="alert">{error}</p>}
    {report && <PerformanceResults report={report}/>}
  </>;
}

export function PerformanceResults({ report }: { report: StrategyPerformanceReport }) {
  const { dates, rows, costs, commonMinutes, mode } = report;
  const rate = (n: number) => Number((n * 10000).toFixed(8));
  return <>
    <div className="spc-note">{dates.length ? dates[0] + ' 至 ' + dates.at(-1) : '无样本'} · 截至 {report.asOf}
      {' · '}共同有效 {commonMinutes} 分钟 · 金额（元）</div>
    <div className="spc-grid spc-head"><span>版本 / 明细</span><span>平仓笔数</span><span>整笔净额</span>
      <span>区间净变动</span><span>最大回撤</span><span>较基准</span></div>
    {rows.map(row => <Row key={identity(row)} row={row} baseline={identity(row) === identity(report.baseline)}/>)}
    {(!dates.length || !rows.length || !rows.some(r => r.minutes > 0)) && <p className="spc-warn">无有效样本，请更换区间或版本。</p>}
    <p className="spc-warn">{mode === 'native' ? '各版本样本可能不同，不宜直接排名。' :
      !commonMinutes ? '无共同有效样本，请减少参评版本或扩大区间。' : '共同口径排除横跨缺口的整笔。较基准按区间净变动比较。'}
      执行时点可能不同，样本不足时请谨慎比较。{report.warnings.join(' · ')}</p>
    <p>整笔按平仓日归属，区间变动按期内增量计。同量底仓叠加做 T 相对只持有的增益即区间净变动，不重复扣持有收益。— 表示缺失或不适用。</p>
    <p>数量 {costs.quantity} · 单边佣金万分之{rate(costs.commissionRate)} · 最低 {costs.minimumCommission} 元
      {' · '}卖出附加万分之{rate(costs.sellRate)} · 滑点 {costs.slippageTicks} 跳（每跳 {report.tickSize} 元）</p>
  </>;
}

function Row({ row: r, baseline }: { row: PerformanceRow; baseline: boolean }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<'days' | 'trades'>();
  const warning = r.warnings.length || r.gaps || r.resets
    ? ['缺口 ' + r.gaps, '中止 ' + r.resets, ...r.warnings].join(' · ') : '';
  return <>
    <button type="button" className="spc-grid spc-row" title={warning} aria-expanded={open} onClick={() => setOpen(!open)}>
      <span>{open ? '▾' : '▸'} {label(r)}{baseline && ' · 基准'}</span>
      <span className={warning ? 'spc-warn' : ''}>{!r.minutes ? '无样本' : r.closedCount}
        {warning && (warning.includes('待核') ? ' · 待核' : r.gaps ? ' · 缺口' : ' · 提示')}</span>
      {money(r.net)}{money(r.incrementalNet)}<span>{fixed(r.maxDrawdown)}</span>{money(r.vsBaseline)}
    </button>
    {open && <div className="spc-detail">
      {warning && <div className="spc-warn">{warning}</div>}
      <div>{r.execution} · 有效 {r.minutes} 分钟 · 平仓 {r.closedCount} 笔 · 未平 {r.openCount} 笔 · 隔夜 {r.overnightCount ?? '—'}</div>
      <div>整笔毛额 {money(r.gross)} · 成本 {fixed(r.cost)} · 胜率 {r.winRate === null ? '—' : (100 * r.winRate).toFixed(1) + '%'}
        {' · '}盈亏比 {fixed(r.profitLossRatio)} · 共同分钟价净额 {money(r.minuteNet)}</div>
      <div>浮动 {money(r.floating)} · 最大浮亏 {fixed(r.maxFloatingLoss)} · 卖飞（至当日末次有效观察） {fixed(r.soldEarly)} · 回吐 {fixed(r.giveback)}</div>
      <div>持有不动 {money(r.hold)} · 相对持有增益 {money(r.vsHold)}</div>
      <div className="spc-line">
        <button aria-pressed={list === 'days'} onClick={() => setList(list === 'days' ? undefined : 'days')}>逐日（{r.days.length}）</button>
        <button aria-pressed={list === 'trades'} onClick={() => setList(list === 'trades' ? undefined : 'trades')}>逐笔（{r.trades.length}）</button>
      </div>
      {list && <div className="spc-list">
        {list === 'days' ? r.days.map(d => <div key={d.date}>
          {d.date} · 有效/共同 {d.minutes}/{d.commonMinutes} 分 · 缺口 {d.gaps} · 中止 {d.resets}
          {' · '}平仓 {d.closedCount} 笔 · 整笔净额 {money(d.realizedNet)} · 浮动 {money(d.floating)} · 增量 {money(d.incrementalNet)}
        </div>) : r.trades.map(t => <div key={t.positionId}>
          {t.side === 'REV' ? '反T' : '正T'} · {({ OPEN: '未平', CLOSED: '已平', RESET: '中止' })[t.status]}
          {' · '}{t.included ? '计入' : '未计入'} · {stamp.format(t.entryAt)} @ {t.entryPrice}（{t.syncBasis !== undefined ? '同步主 D · 前收 ' + t.syncBasis + ' 计分折算' : '折算'} {t.adjustedEntry ?? '—'}）
          → {t.endAt === null ? '—' : stamp.format(t.endAt)} @ {t.endPrice ?? '—'} · 隔夜 {t.overnightCount ?? '—'}
          {' · '}毛额 {money(t.gross)} · 成本 {fixed(t.cost)} · 净额 {money(t.net)} · 共同分钟价净额 {money(t.minuteNet)} <br/>
          最大浮亏 {fixed(t.maxFloatingLoss ?? null)} · 最大回撤 {fixed(t.maxDrawdown ?? null)}
          {' · '}回吐 {fixed(t.giveback ?? null)} · 卖飞 {fixed(t.soldEarly ?? null)} {t.reason}
        </div>)}
      </div>}
    </div>}
  </>;
}
