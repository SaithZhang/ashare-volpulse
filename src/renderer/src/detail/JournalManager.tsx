import { basisLabel, unknownBasis } from './journalDisplay';
import { useRef, useState } from 'react';
import type { JournalCatalogItem, JournalIdentity, JournalPosition, LiveStrategyJournal } from '../../../shared/liveStrategyJournal';
import { getShanghaiParts } from '../../../core/tradingClock';
import { formatClockTime, formatPrice, getSignedToneClass } from '../utils/format';

type Props = {
  journal: LiveStrategyJournal;
  locate?: (record: JournalIdentity, position?: JournalPosition) => void;
  disabled?: boolean;
  rules?: (item: JournalCatalogItem) => string;
};

const versionKey = (item: JournalCatalogItem) => JSON.stringify([item.strategyId, item.version]);
const statusLabel = { ENABLED: '允许新开', EXIT_ONLY: '只平不开', DISABLED: '禁止新开', UNAVAILABLE: '不可用' };

function time(at: number) {
  return getShanghaiParts(at).dateStr + ' ' + formatClockTime(at);
}

function yuan(value: number | null) {
  return <b className={getSignedToneClass(value)}>{value === null ? '—' :
    (value > 0 ? '+' : '') + value.toFixed(2)}</b>;
}

function VersionRecords({ journal, locate, item }: Props & { item: JournalCatalogItem }) {
  const matches = (r: JournalIdentity) => r.strategy === item.strategyId && r.version === item.version;
  const summaries = journal.summaries.filter(matches);
  const positions = journal.positions.filter(matches);
  const signals = journal.signals.filter(matches);
  const runs = new Map([...signals, ...positions, ...summaries].map(r => [r.runId, r]));
  return <div className="jm-records">
    <div>{item.strategyId} · v{item.version}　{item.scope === 'stock' ? '股票' : 'ETF'} · {item.source}</div>
    {!runs.size && <small>尚无该版观察记录，等待有效数据。</small>}
    {[...runs.values()].map(r => {
      const summary = summaries.find(s => s.runId === r.runId);
      const reason = journal.readOnly ? '历史记录' : journal.monitorEnabled == null ? '总开关未知' :
        !journal.monitorEnabled ? '总开关已关' : item.status === 'UNAVAILABLE' ? '版本不可用' :
        item.status === 'DISABLED' ? '禁止新开' : !summary ? '缺观察数据' :
        summary.status !== 'ACTIVE' ? summary.reason || '暂停或缺数据' :
        !summary.quoteAt ? '等待新报价' : '上次检查有效';
      return <div key={r.runId} className="jm-run">
        <button className="btn btn-sm" onClick={() => locate?.(r)}>{r.name} {r.symbol} · B/S</button>
        <span> {reason}</span>
        {summary && <small>加入 {time(summary.joinedAt)} · 上次检查 {time(summary.observedAt)} · 缺口 {summary.gaps}</small>}
        {positions.filter(p => p.runId === r.runId).map(p => {
          const rev = p.side === 'REV';
          return <button className="jm-position" key={p.positionId} onClick={() => locate?.(p, p)}>
            <span>记录 {time(p.entryAt)}{unknownBasis(p) && ' · 跨日成本待核'}</span>
            <b className={rev ? 'tone-down' : 'tone-up'}>{p.syncBasis !== undefined ? '主 D 成本' : rev ? 'S' : 'B'} {formatPrice(p.entryPrice, p.symbol)}{basisLabel(p)}</b>
            {p.status === 'CLOSED' ? <b className={rev ? 'tone-up' : 'tone-down'}>{rev ? 'B' : 'S'} {formatPrice(p.endPrice, p.symbol)}</b> :
              <span>{p.status === 'RESET' ? '已中止' : rev ? '待买回' : '待卖出'}</span>}
            <span>{p.status === 'OPEN' ? '定位未平仓' : '定位该笔 B/S'} ›</span>
          </button>;
        })}
      </div>;
    })}
  </div>;
}

export function JournalManager(props: Props) {
  const { journal } = props;
  const [selected, select] = useState('');
  const [preview, setPreview] = useState<JournalCatalogItem>();
  const [saving, setSaving] = useState('');
  const [message, notify] = useState('');
  const [lastKey, setLastKey] = useState('');
  const busy = useRef(false);
  const saved = useRef(new Map<string, number>());
  const locked = (item: JournalCatalogItem) => !props.rules || props.disabled || journal.readOnly !== false ||
    journal.tradeDate !== getShanghaiParts(Date.now()).dateStr || item.status === 'UNAVAILABLE' ||
    saved.current.get(versionKey(item)) === item.revision;
  async function toggle(item: JournalCatalogItem) {
    if (busy.current || locked(item)) return;
    setPreview(undefined);
    busy.current = true;
    const key = versionKey(item);
    setSaving(key);
    setLastKey(key);
    notify('');
    const { strategyId, version, enabled, revision } = item;
    const name = item.displayName + ' v' + version;
    try {
      const result = await window.api.setJournalEnabled({ strategyId, version, enabled: !enabled, revision, tradeDate: journal.tradeDate });
      if (result.ok) saved.current.set(key, revision);
      notify(name + ' · ' + result.message + (result.ok ? '' : '，请核对最新状态后重试'));
    } catch {
      notify(name + ' · 保存结果未知，请核对最新状态后重试');
    } finally {
      busy.current = false;
      setSaving('');
    }
  }
  return <details className="jm" open={props.rules ? true : undefined}>
    <summary>并行策略管理与前向成绩 · {journal.catalog?.length ?? 0} 版{journal.readOnly !== false && (journal.readOnly ? ' · 历史只读' : ' · 状态未确认，只读')}</summary>
    <div className="jm-head">
      {journal.readOnly ? <strong>历史只读</strong> :
        <strong className={journal.monitorEnabled ? '' : 'tone-warn'}>做 T 总开关{journal.monitorEnabled == null ? '未知' : journal.monitorEnabled ? '已开' : '已关，暂停开平仓'}</strong>}
      {'　'}版本开关仅控制新开，不改主提醒。平旧仓也需总开关、标的开关和有效行情，重启或恢复后等待新报价。
      <small>{journal.tradeDate} 实录模拟 · 非成交 · 股票 100 股 / ETF 10000 份 · 已平按当日平仓整笔，浮动含跨日未平 · 毛额元，未扣费</small>
    </div>
    {!journal.catalog?.length && <small>尚未收到版本列表</small>}
    {!!journal.catalog?.length && <div className="jm-grid jm-columns">
      <span>版本 / 来源</span><span>已平毛额</span><span>浮动</span><span>已平 / 未平</span><span>中止 / 缺口</span><span>允许新开</span>
    </div>}
    {journal.catalog?.map(item => {
      const key = versionKey(item);
      const { score } = item;
      const expanded = selected === key;
      const pending = journal.positions.filter(p => p.strategy === item.strategyId && p.version === item.version && unknownBasis(p));
      const closedUnknown = pending.some(p => p.status === 'CLOSED');
      const openUnknown = pending.some(p => p.status === 'OPEN');
      return <div key={key}>
        <div className="jm-grid">
          <button className="jm-name" aria-expanded={expanded} onClick={() => select(expanded ? '' : key)}>
            {expanded ? '▾' : '▸'} {item.displayName} · v{item.version}
            {(closedUnknown || openUnknown) && <small className="tone-warn">跨日成本待核</small>}
            <small>{item.scope === 'etf' ? 'ETF' : '股票'} · {item.source}</small>
          </button>
          {yuan(closedUnknown ? null : score.realized)}{yuan(openUnknown ? null : score.floating)}
          <span>{score.closedCount} / {item.openCount}</span><span>{score.resetCount} / {score.gaps ?? '—'}</span>
          {!props.rules ? <span>{statusLabel[item.status]}</span> : <button className="btn btn-sm" role="switch" aria-checked={item.enabled}
            title={item.enabled ? '关闭本版新开，已有仓仍可平仓' : '允许本版在有效新报价后开仓'}
            aria-label={item.displayName + ' v' + item.version + ' 允许新开'} disabled={!!saving || locked(item)}
            onClick={() => setPreview(item)}>{saving === key ? '保存中…' : saved.current.get(key) === item.revision ?
              '等待同步' : statusLabel[item.status]}</button>}
        </div>
        {expanded && props.rules && <div className="jm-records">
          <strong>{item.strategyId} · v{item.version} · {item.source}</strong>
          {item.symbols && <small>限定标的 · {item.symbols.join('、') || '无'}</small>}
          <div>{props.rules(item)}</div>
          <small>回退时关闭此版新开，按需恢复原版。旧仓仍按各自开仓规则判断。</small>
        </div>}
        {preview && versionKey(preview) === key && <div className="journal-confirm" role="alert">
          {preview.revision !== item.revision || preview.enabled !== item.enabled || locked(item)
            ? '版本状态已变，请取消后重新预览'
            : <>
              {item.displayName} v{item.version} · {item.enabled ? '允许新开 → 停止新开' : '停止新开 → 允许新开'} · {item.symbols?.join('、') ?? (item.scope === 'stock' ? '适用股票' : '适用 ETF')} · 仅静默并行，不改主提醒。
              {item.openCount} 笔未平仍按原版判断，需总开关、单只做 T 和有效行情。
              <button className="btn btn-sm" disabled={!!saving} onClick={() => toggle(item)}>确认并行变更</button>
            </>}
          <button className="btn btn-sm" onClick={() => setPreview(undefined)}>取消</button>
        </div>}
        {lastKey === key && <div role="status">{message}</div>}
        {expanded && props.locate && <VersionRecords {...props} item={item}/>}
      </div>;
    })}
  </details>;
}
