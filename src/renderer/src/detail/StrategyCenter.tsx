import { useEffect, useRef, useState } from 'react';
import { DEFAULT_FUSION_STRATEGY_CONFIG, resolveFusionSymbolStrategy } from '../../../core/fusionStrategyEngine';
import { getShanghaiParts } from '../../../core/tradingClock';
import type { JournalCatalogItem } from '../../../shared/liveStrategyJournal';
import { saveStrategyChange, strategyReadOnly, type Snapshot, type StrategyChange } from './strategyWrites';
import { formatClockTime } from '../utils/format';
export { strategyReadOnly } from './strategyWrites';
import type { FusionStrategyConfig, MarketDashboardState, MonitorConfig, ObservationStrategy, WatchlistItemRow } from '../../../shared/types';
import v3 from '../../../main/storage/journalV3.parameters.json';
import { JournalManager } from './JournalManager';
import '../styles/strategyCenter.css';

const names = { stock: 'A 原版', 'stock-trail': 'A+#4249', A: 'A 经典', D: 'D 12.28' };
type Props = {
  market: MarketDashboardState;
  suggested?: ObservationStrategy;
  onSuggestionConsumed: () => void;
  focusEtf?: string;
  onLoaded: (config: MonitorConfig, rows: WatchlistItemRow[]) => void;
  navigate: (target: 'thresholds' | 'plugins' | 'watchlist') => void;
};
type Preview = StrategyChange & { description: string };
const tabs = ['标的配置', '全局默认', '策略库'] as const;
const tracking = '主提醒和静默并行共用此开关。关闭会暂停新开与旧仓判断，重新开启后需等待有效行情。';
const versions = '下一根闭合分钟起新仓使用新版本，旧仓沿用开仓版本与参数。静默开关不变。';

export function symbolStrategy(row: WatchlistItemRow, cfg: FusionStrategyConfig) {
  const kind = resolveFusionSymbolStrategy(row.symbol);
  const etf = kind === 'etf_dual_t_mutex';
  let raw: { etfStrategy?: unknown; etfStrategySince?: number; fusionEnabled?: unknown } = {};
  try { raw = JSON.parse(row.customThresholdsJson ?? '{}') ?? {}; } catch { /* 与自选服务一致，缺省继承 */ }
  const override = etf && (raw.etfStrategy === 'A' || raw.etfStrategy === 'D') ? raw.etfStrategy : null;
  const next = etf ? override ?? cfg.etfStrategy ?? 'A' : cfg.stockStrategy ?? 'stock';
  const since = etf ? Math.max(raw.etfStrategySince ?? 0, override ? 0 : cfg.etfStrategySince ?? 0) : cfg.stockStrategySince;
  return { kind, etf, override, next, since, enabled: raw.fusionEnabled !== false };
}

export function inheritedSymbols(rows: WatchlistItemRow[], cfg: FusionStrategyConfig, scope: 'stock' | 'etf') {
  const symbols = new Set<string>();
  for (const row of rows) {
    const s = symbolStrategy(row, cfg);
    if (s.kind && s.etf === (scope === 'etf') && !s.override) symbols.add(row.symbol);
  }
  return [...symbols].sort();
}

function rule(choice: ObservationStrategy, config: FusionStrategyConfig) {
  const c = choice === 'D' ? DEFAULT_FUSION_STRATEGY_CONFIG : config;
  const label = { stock: '个股正 T', 'stock-trail': '正 T · 浮盈达 0.5% 后，高点满 15 分钟回撤 1.5% 止盈',
    A: '近 3 分钟贴均价线', D: '固定参数 · 无贴线要求 · 正 T 二冲 45 / 60 分钟，反 T 仅 60 分钟' }[choice];
  return label + ' · 缩量 ' + c.etfShrinkTh + ' / 放量 ' + c.etfExpandTh + ' 倍 · 正 T 止损 ' + (100 * c.stopLoss).toFixed(2) + '%';
}

export function journalRule(item: JournalCatalogItem, config: FusionStrategyConfig) {
  const id = item.strategyId;
  if (item.version === 'd7508da-1' && Object.hasOwn(v3, id)) {
    const p = v3[id as keyof typeof v3];
    return 'harryzhu123 · d7508da #' + p.id + ' · 仅 588000.SH 静默并行。需正式开盘、前收、闭合分钟量价与五分钟大盘预测变化。' +
      '普通 A 正 / 反 T 最低动量 ' + p.forward.min_momentum_bp + ' / ' + p.reverse.min_momentum_bp +
      ' bp，大盘同向变化 ' + p.forward.min_projection_yi + ' / ' + p.reverse.min_projection_yi +
      ' 亿元。普通 A 止损 ' + p.exit.stop_bp + ' bp，低开修复 B 和急跌修复 C 均为 200 bp。冻结依据见 docs/V3_FORWARD.md。';
  }
  if (item.source === '原生' && item.version === '1' && Object.hasOwn(names, id)) {
    const basis = id === 'D' ? '3dac1c8 · 12.28 互斥版' : '4830a8f · 经典规则' +
      (id === 'stock-trail' ? '，本地 1f2c1b7 增加高点回落，买点不变' : '');
    return 'harryzhu123 · ' + basis + '。适用自选' + (item.scope === 'stock' ? '股票' : '场内 ETF 正反互斥') +
      '，需有效报价、闭合分钟量价、均价线和大盘过滤数据。' + rule(id as ObservationStrategy, config);
  }
  return '此版本未提供参数摘要，请核对版本来源';
}

export function StrategyCenter(props: Props) {
  const { market, focusEtf } = props;
  return <StrategyEditor key={JSON.stringify([focusEtf, market.status.tradeDate, market.status.mode, strategyReadOnly(market)])} {...props}/>;
}

function StrategyEditor({ market, suggested, onSuggestionConsumed, focusEtf, onLoaded, navigate }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [preview, setPreview] = useState<Preview>();
  const [message, notify] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [tab, setTab] = useState<typeof tabs[number]>(focusEtf ? '标的配置' : '全局默认');
  const [selected, select] = useState(focusEtf ?? '');
  const [filter, setFilter] = useState('');
  const generation = useRef(0);
  const sending = useRef(false);
  const readOnly = strategyReadOnly(market);
  const tradeDate = market.status.tradeDate;
  const journal = market.liveStrategyJournal;
  const cfg = snapshot?.config.fusionStrategy;

  function globalPreview(choice: ObservationStrategy, { config, rows }: Snapshot) {
    const expectedFusion = config.fusionStrategy;
    if (!expectedFusion || !tradeDate || readOnly) return;
    const stock = choice === 'stock' || choice === 'stock-trail';
    const current = stock ? expectedFusion.stockStrategy ?? 'stock' : expectedFusion.etfStrategy ?? 'A';
    if (current === choice) return;
    const expectedInheritedSymbols = inheritedSymbols(rows, expectedFusion, stock ? 'stock' : 'etf');
    const affectedSymbols = new Set(expectedInheritedSymbols);
    const open = market.fusion?.positions.filter(p => p.status === 'OPEN' && affectedSymbols.has(p.symbol));
    const snapshot = { tradeDate, expectedFusion, expectedInheritedSymbols };
    setPreview({
      request: stock ? { ...snapshot, scope: 'stock', choice } : { ...snapshot, scope: 'etf', choice },
      description: (stock ? '股票默认' : 'ETF 默认') + ' · ' + names[current] + ' → ' + names[choice] +
        ' · 跟随默认的 ' + expectedInheritedSymbols.length + ' 只自选及以后新增标的生效，单只覆盖不变。' +
        (open ? '其中 ' + open.length + ' 笔旧仓锁定。' : '旧仓数量未知。'),
    });
  }

  async function load(initial?: ObservationStrategy, saved = '') {
    const seq = ++generation.current;
    setPreview(undefined);
    setSnapshot(undefined);
    setStale(false);
    notify('');
    try {
      const [config, rows] = await Promise.all([window.api.getMonitorConfig(), window.api.getWatchlist()]);
      if (seq !== generation.current) return;
      if (!config.fusionStrategy) throw new Error();
      setSnapshot({ config, rows });
      if (saved) onLoaded(config, rows);
      notify(saved);
      if (initial && !focusEtf) globalPreview(initial, { config, rows });
    } catch {
      if (seq === generation.current) notify(saved + ' 配置读取失败，请重试');
    }
  }
  useEffect(() => {
    // 仅首次进入时使用。读取尚未返回就隐藏窗口，也不应再次触发预览。
    if (suggested) onSuggestionConsumed();
    void load(suggested);
    return () => { generation.current++; };
  }, []);

  async function submit() {
    if (!preview || !snapshot || sending.current || stale || strategyReadOnly(market)) return;
    sending.current = true;
    const seq = generation.current;
    setBusy(true);
    try {
      const result = await saveStrategyChange(preview, snapshot, market, () => seq === generation.current);
      if (seq !== generation.current) return;
      if (result.ok) await load(undefined, result.message || '已保存');
      else { setStale(true); notify(result.message + ' · 请刷新并重新预览'); }
    } catch {
      if (seq === generation.current) { setStale(true); notify('提交结果未知，请刷新核对后重试'); }
    } finally {
      sending.current = false;
      setBusy(false);
      setPreview(undefined);
    }
  }

  if (!tradeDate) return <div role="status">交易日未确认，暂不可配置</div>;
  if (!cfg || !snapshot) return <div role="status">{message || '读取策略配置…'}
    {message && <button className="btn btn-sm" onClick={() => load()}>重试</button>}</div>;
  const { config, rows } = snapshot;
  const paused = !config.alertsEnabled || !cfg.enabled;
  const locked = readOnly || busy || stale || !!preview;
  const positions = market.fusion?.positions.filter(p => p.status === 'OPEN');
  const shown = rows.filter(r => (r.symbol + r.name).toLowerCase().includes(filter.trim().toLowerCase()));
  const stock = cfg.stockStrategy ?? 'stock';
  const etf = cfg.etfStrategy ?? 'A';
  const versionButtons = (current: ObservationStrategy, options: ObservationStrategy[]) =>
    options.map(choice => <button className={'seg-btn' + (current === choice ? ' active' : '')} key={choice}
      disabled={locked || current === choice} aria-pressed={current === choice} title={rule(choice, cfg)}
      onClick={() => globalPreview(choice, snapshot)}>{names[choice]}</button>);

  const row = selected ? rows.find(r => r.symbol === selected) : rows[0];
  const s = row && symbolStrategy(row, cfg);
  const open = positions?.find(p => p.symbol === row?.symbol);
  const entry = open?.entryConfig;
  const old = entry && (s?.etf ? entry.etfStrategy ?? 'A' : entry.stockStrategy ?? 'stock');
  const applicable = journal?.tradeDate === tradeDate && row && s?.kind ? journal.catalog?.filter(item =>
    item.scope === (s.etf ? 'etf' : 'stock') && (!item.symbols || item.symbols.includes(row.symbol))) : undefined;
  const toggle = (label: string, value: boolean, change: StrategyChange, hint: string) =>
    <div className="sc-field"><div><strong>{label}</strong><small>{hint}</small></div>
      <button className={'seg-btn' + (value ? ' active' : '')} role="switch" aria-label={label}
        aria-checked={value} disabled={locked} onClick={() => setPreview({
          ...change, description: label + (value ? ' · 开 → 关。' : ' · 关 → 开。') + hint,
        })}>{value ? '已开启' : '已关闭'}</button></div>;
  const presetLabel = (value: string) => value === 'same_freq' ? '缓冲 0.1% · 等待 45 分钟' : '缓冲 0.2% · 等待 60 分钟';

  return <section className="panel-card sc" aria-label="策略配置">
    <div className="sc-line">
      {tabs.map(name => <button key={name} className={'seg-btn' + (tab === name ? ' active' : '')}
        aria-pressed={name === tab} disabled={busy || !!preview} onClick={() => setTab(name)}>{name}</button>)}
      <span>主提醒 {paused ? '暂停' : '已开'} · 告警 {config.alertsEnabled ? '开' : '关'} · 做 T {cfg.enabled ? '开' : '关'} · ETF 反 T {cfg.etfReverseEnabled ? '开' : '关'}</span>
      <button className="btn btn-sm" disabled={busy || !!preview} onClick={() => load()}>刷新配置</button>
    </div>
    {readOnly && <div className="tone-warn">回放、历史日或状态未确认，只读 · 以下为当前配置，非历史参数</div>}
    {message && <div role="status" className="sc-message">{message}</div>}
    {preview && !readOnly && <div className="journal-confirm sc-message" role="alert">
      <strong>{'request' in preview ? '预览主提醒' : '预览做 T 配置'}</strong>
      <div>{preview.description} {'request' in preview && versions}</div>
      <button className="btn btn-sm" disabled={busy} onClick={submit}>{busy ? '保存中…' : 'request' in preview ? '确认主提醒变更' : '确认配置变更'}</button>
      <button className="btn btn-sm" disabled={busy} onClick={() => setPreview(undefined)}>取消</button>
    </div>}
    {tab === '标的配置' && <>
      <div className="sc-line">
        <input className="text-input" aria-label="筛选自选" placeholder="代码或名称" value={filter} disabled={!!preview || busy}
          onChange={e => setFilter(e.target.value)}/>
        <select className="text-input" aria-label="配置标的" value={row?.symbol ?? ''} disabled={!!preview || busy}
          onChange={e => { select(e.target.value); setFilter(''); }}>
          {!row && <option value="">请选择自选标的</option>}
          {row && !shown.includes(row) && <option value={row.symbol}>{row.name} {row.symbol}</option>}
          {shown.map(r => <option key={r.symbol} value={r.symbol}>{r.name} {r.symbol}</option>)}
        </select>
        <span>{shown.length} 只匹配</span>
        <button className="btn btn-sm" disabled={busy || !!preview} onClick={() => navigate('watchlist')}>自选管理 ›</button>
      </div>
      {!row || !s ? <small>{selected} 未在自选中，请选择自选标的</small> : !s.kind ? <small>该标的不适用做 T</small> : <>
        {toggle(row.name + ' ' + row.symbol + ' · 单只做 T', s.enabled,
          { symbol: row.symbol, fusionEnabled: !s.enabled }, '仅此标的。' + tracking)}
        <div className="sc-field">
          <div><strong>主提醒 · 下笔 {names[s.next]}{paused || !s.enabled ? '（暂停）' : ''}</strong>
            <small>{s.override ? '单只指定' : '继承默认'} · {s.since ? '版本切换于 ' + getShanghaiParts(s.since).dateStr + ' ' + formatClockTime(s.since) : '未记录切换时间'}</small>
            <small>{rule(s.next, cfg)}</small>
          </div>
          {s.etf ? <select className="text-input" disabled={locked} aria-label={row.symbol + ' 主提醒来源'}
            value={s.override ?? ''} onChange={e => {
              const value = e.target.value;
              if (value !== 'A' && value !== 'D' && value !== '') return;
              setPreview({ request: { scope: 'symbol', tradeDate, expectedFusion: cfg, symbol: row.symbol,
                expectedThresholdsJson: row.customThresholdsJson, choice: value || null },
                description: row.name + ' ' + row.symbol + ' · ' + (s.override ? '单只 ' : '继承 ') + names[s.next] +
                  ' → ' + (value ? '单只 ' + names[value] : '恢复继承 ' + names[etf]) + '，仅影响此标的。' });
            }}>
            <option value="">继承 · {etf}</option><option value="A">单只 A</option><option value="D">单只 D</option>
          </select> : <button className="btn btn-sm" disabled={busy || !!preview} onClick={() => setTab('全局默认')}>股票统一设置 ›</button>}
        </div>
        <div>主提醒旧仓 · {old && entry ? names[old] + ' · ' + rule(old, entry) : open || !positions ? '版本未知' : '无'}
          {open && (paused || !s.enabled) && ' · 判断暂停'}</div>
        <strong>适用静默版本 · 仅模拟记录，开关在策略库调整</strong>
        {!applicable?.length ? <small>暂无适用版本或目录未同步</small> : applicable.map(item =>
          <small key={item.strategyId + item.version}>{item.displayName} v{item.version} · {item.status === 'UNAVAILABLE' ? '不可用' :
            item.enabled ? '允许新开' : '停止新开'} · 本标的未平 {journal?.positions.filter(p => p.symbol === row.symbol &&
              p.strategy === item.strategyId && p.version === item.version && p.status === 'OPEN').length} 笔
            {(!s.enabled || !cfg.enabled) && ' · 判断暂停'}</small>)}
      </>}
    </>}
    {tab === '全局默认' && <>
      {toggle('做 T 总开关', cfg.enabled, { patch: { enabled: !cfg.enabled } }, '全部适用自选。' + tracking)}
      {toggle('ETF 反 T 卖开', cfg.etfReverseEnabled, { patch: { etfReverseEnabled: !cfg.etfReverseEnabled } },
        '仅 ETF 主提醒与静默反 T。关闭会停止反 T 新开、撤销静默待开，已开仓继续跟踪，需总开关和单只开启。')}
      <div className="sc-line"><strong>股票默认</strong>{versionButtons(stock, ['stock', 'stock-trail'])}
        <strong>ETF 默认</strong>{versionButtons(etf, ['A', 'D'])}</div>
      <small>主提醒 · {versions}<br/>股票 · {rule(stock, cfg)}<br/>ETF · {rule(etf, cfg)}</small>
      <div className="sc-line"><strong>A 与股票预设</strong>
        {(['high_avg_ref', 'same_freq'] as const).map(preset =>
          <button className={'seg-btn' + (cfg.preset === preset ? ' active' : '')} key={preset}
            disabled={locked || cfg.preset === preset} aria-pressed={cfg.preset === preset}
            onClick={() => setPreview({ patch: { preset }, description: 'A 与股票预设 · ' + presetLabel(cfg.preset) +
              ' → ' + presetLabel(preset) + '。适用于主提醒及沿用这些参数的静默新仓，D 固定参数不变，旧仓按开仓参数判断。' })}>{presetLabel(preset)}</button>)}
      </div>
      <small>主提醒需开启告警、做 T 和单只开关，且有有效报价、闭合分钟量价和大盘数据。信号仅跟踪，不下单。</small>
      <div className="sc-line">
        <button className="btn btn-sm" disabled={locked} onClick={() => navigate('thresholds')}>参数设置 ›</button>
        <button className="btn btn-sm" disabled={locked} onClick={() => navigate('plugins')}>插件管理 ›</button>
        <span>JS 插件独立管理，不提供主提醒版本。</span>
      </div>
    </>}
    {tab === '策略库' && <>
      <strong>静默并行 · 只记模拟，不发主提醒 · 点击版本查看规则和来源</strong>
      {journal && journal.tradeDate === tradeDate
        ? <JournalManager key={tradeDate} disabled={locked} journal={readOnly ? { ...journal, readOnly: true } : journal}
            rules={item => journalRule(item, cfg)}/>
        : <small>等待同日并行版本目录，暂不可切换</small>}
    </>}
  </section>;
}
