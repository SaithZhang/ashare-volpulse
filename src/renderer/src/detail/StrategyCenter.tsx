import { useEffect, useRef, useState } from 'react';
import { DEFAULT_FUSION_STRATEGY_CONFIG, resolveFusionSymbolStrategy } from '../../../core/fusionStrategyEngine';
import { getShanghaiParts } from '../../../core/tradingClock';
import type { JournalCatalogItem } from '../../../shared/liveStrategyJournal';
import type { ApplyMainStrategyRequest } from '../../../shared/mainStrategy';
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
type Snapshot = { config: MonitorConfig; rows: WatchlistItemRow[] };
type Preview = { request: ApplyMainStrategyRequest; description: string };

export function strategyReadOnly(market: MarketDashboardState) {
  return !!market.status.replay || market.status.tradeDate !== getShanghaiParts(Date.now()).dateStr ||
    market.liveStrategyJournal?.readOnly === true;
}

export function symbolStrategy(row: WatchlistItemRow, cfg: FusionStrategyConfig) {
  const kind = resolveFusionSymbolStrategy(row.symbol);
  const etf = kind === 'etf_dual_t_mutex';
  let raw: { etfStrategy?: unknown; fusionEnabled?: unknown } = {};
  try { raw = JSON.parse(row.customThresholdsJson ?? '{}') ?? {}; } catch { /* 与自选服务一致，缺省继承 */ }
  const override = etf && (raw.etfStrategy === 'A' || raw.etfStrategy === 'D') ? raw.etfStrategy : null;
  const next = etf ? override ?? cfg.etfStrategy ?? 'A' : cfg.stockStrategy ?? 'stock';
  return { kind, etf, override, next, enabled: raw.fusionEnabled !== false };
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

export function StrategyCenter({ market, suggested, onSuggestionConsumed, focusEtf, onLoaded, navigate }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [preview, setPreview] = useState<Preview>();
  const [message, notify] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [filter, setFilter] = useState(focusEtf ?? '');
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
      if (initial) globalPreview(initial, { config, rows });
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
    if (!preview || sending.current || stale || strategyReadOnly(market)) return;
    sending.current = true;
    const seq = generation.current;
    setBusy(true);
    try {
      const result = await window.api.applyMainStrategy(preview.request);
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

  if (!cfg || !snapshot || !tradeDate) return <div role="status">{message || '读取策略配置…'}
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

  return <section className="panel-card sc" aria-label="策略配置">
    <div className="sc-line">
      <strong>主提醒 · {paused ? '暂停' : '监控已开'}</strong>
      <span>告警 {config.alertsEnabled ? '开' : '关'} · 做 T {cfg.enabled ? '开' : '关'} · ETF 反 T {cfg.etfReverseEnabled ? '开' : '关'}</span>
      <button className="btn btn-sm" disabled={busy || !!preview} onClick={() => load()}>刷新配置</button>
      <button className="btn btn-sm" disabled={locked} onClick={() => navigate('thresholds')}>参数设置 ›</button>
      <button className="btn btn-sm" disabled={locked} onClick={() => navigate('watchlist')}>自选开关 ›</button>
      <button className="btn btn-sm" disabled={locked} onClick={() => navigate('plugins')}>插件管理 ›</button>
    </div>
    {readOnly && <div className="tone-warn">回放或历史日只读 · 以下为当前配置，非历史参数</div>}
    {message && <div role="status" className="sc-message">{message}</div>}
    {preview && !readOnly && <div className="journal-confirm sc-message" role="alert">
      <strong>预览主提醒</strong> · {preview.description} 下笔使用新设置，旧仓仍锁定开仓版本和参数，不改并行。
      <button className="btn btn-sm" disabled={busy} onClick={submit}>{busy ? '保存中…' : '确认主提醒变更'}</button>
      <button className="btn btn-sm" disabled={busy} onClick={() => setPreview(undefined)}>取消</button>
    </div>}
    <div className="sc-line">
      <strong>股票默认</strong>{versionButtons(stock, ['stock', 'stock-trail'])}
      <strong>ETF 默认</strong>{versionButtons(etf, ['A', 'D'])}
    </div>
    <small>原生股票 · {rule(stock, cfg)}<br/>原生 ETF · {rule(etf, cfg)}</small>
    <details><summary>主提醒依赖、回退与插件边界</summary>
      需自选标的有效报价、闭合分钟量价与大盘数据。告警、做 T 总开关和单只做 T 均需开启，反 T 新开另需反 T 权限。
      原生规则来源见下方同名版本详情。恢复时重新选择原默认版本，单只 ETF 选继承并确认。
      JS 插件独立管理，不提供主提醒版本。静默版本开关不控制主提醒。
    </details>
    <div className="sc-line"><strong>单只生效值 · {shown.length}</strong>
      <input className="text-input" aria-label="筛选自选" placeholder="代码或名称" value={filter} onChange={e => setFilter(e.target.value)}/>
      {filter && <button className="btn btn-sm" onClick={() => setFilter('')}>全部</button>}
      <span>关闭总开关或单只做 T 会暂停旧仓判断</span>
    </div>
    <div className="sc-list">
      <div className="sc-row"><span>自选 / 做 T</span><span>主提醒来源</span><span>下次新开</span><span>旧仓锁定</span></div>
      {!shown.length && <small>没有匹配的自选标的</small>}
      {shown.map(row => {
        const s = symbolStrategy(row, cfg);
        const open = positions?.find(p => p.symbol === row.symbol);
        const entry = open?.entryConfig;
        const old = entry && (s.etf ? entry.etfStrategy ?? 'A' : entry.stockStrategy ?? 'stock');
        return <div className="sc-row" key={row.symbol}>
          <span>{row.name} {row.symbol} · {s.enabled ? '开' : '关'}</span>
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
          </select> : <span>{s.kind ? '继承股票默认' : '不适用'}</span>}
          <span>{s.kind ? names[s.next] + (paused || !s.enabled ? ' · 暂停' : '') : '—'}</span>
          <span title={old && entry ? rule(old, entry) : undefined}>{old ? names[old] : open || !positions ? '未知' : '—'}</span>
        </div>;
      })}
    </div>
    <strong>静默并行 · 只记模拟，不发主提醒 · 点击版本查看规则和来源</strong>
    {journal && journal.tradeDate === tradeDate
      ? <JournalManager key={tradeDate} disabled={locked} journal={readOnly ? { ...journal, readOnly: true } : journal}
          rules={item => journalRule(item, cfg)}/>
      : <small>等待同日并行版本目录，暂不可切换</small>}
  </section>;
}
