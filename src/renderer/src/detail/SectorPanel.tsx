import { useEffect, useMemo, useState } from 'react';
import { FLOW_GROUPS, latestSectorInterval, type SectorView } from '../../../shared/sectorFlow';
import type { CollectorStatus } from '../../../shared/types';
import { formatClockTime, formatSignedPct, formatTurnover, getSignedToneClass } from '../utils/format';
import { ChartCanvas } from './EnergyDualChart';
import { buildSectorChart, formatFlow } from './sectorChart';

const empty: SectorView = { sectors: [], samples: [], error: null };

export function SectorPanel({
  status,
  uiZoomFactor,
}: {
  status?: CollectorStatus;
  uiZoomFactor?: number;
}) {
  const [code, setCode] = useState('BK0475');
  const [query, setQuery] = useState('');
  const [view, setView] = useState<SectorView>(empty);
  const [markers, setMarkers] = useState(true);
  const [labels, setLabels] = useState(true);
  useEffect(() => {
    let active = true;
    const read = async () => {
      try {
        const result = await window.api.getSectorFlow(code);
        if (active) setView(result);
      } catch {
        if (active) setView({ ...empty, error: '本地采样读取失败' });
      }
    };
    const unsubscribe = window.api.onSectorUpdated(read);
    void read();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [code]);

  const choices = useMemo(() => {
    const term = query.trim().toUpperCase();
    return view.sectors
      .filter((s) => s.name.toUpperCase().includes(term) || (s.code + '.EM').includes(term))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  }, [view.sectors, query]);
  const samples = view.samples[0]?.code === code ? view.samples : empty.samples;
  const latest = samples.at(-1);
  const live = status?.phase === 'MORNING_SESSION' || status?.phase === 'AFTERNOON_SESSION';
  const missing = view.sectors.length > 0 && !view.sectors.some((s) => s.code === code);
  const stale =
    latest &&
    ((status?.tradeDate && status.tradeDate !== latest.tradeDate) ||
      (live && Date.now() - latest.quoteTime > 90_000));
  const warning = view.error ?? (missing ? '本批缺少该板块' : stale ? '数据陈旧' : null);
  const option = useMemo(() => buildSectorChart(samples, markers, labels), [samples, markers, labels]);
  const interval = latestSectorInterval(samples);
  const gapCount = latest ? latest.minuteIndex - samples[0].minuteIndex + 1 - samples.length : 0;
  const select = (selected: string) => {
    setCode(selected);
    setQuery('');
  };

  return (
    <>
      <section className="panel-card compact-card">
        <div className="detail-symbol-head sector-head">
          <div className="sector-controls">
            <strong>{latest?.name ?? '行业板块'}</strong>
            <span className="muted-mono">{code}.EM</span>
            {latest && (
              <strong>
                {latest.price.toFixed(2)}{' '}
                <span className={getSignedToneClass(latest.changePct)}>
                  {formatSignedPct(latest.changePct, 2)}
                </span>
              </strong>
            )}
            <span className="scope-tag">东财行业 · 30 秒采样</span>
            {warning && <span className="badge badge-warn">{warning}</span>}
          </div>
          <div className="sector-controls">
            <input
              type="search"
              aria-label="搜索板块"
              className="text-input"
              placeholder="名称或 BK 代码"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && choices[0])
                  select(choices[0].code);
              }}
            />
            <select
              className="text-input"
              aria-label="切换板块"
              value={query ? '' : code}
              onChange={(e) => select(e.target.value)}
            >
              <option value="" disabled>
                {choices.length ? '选择匹配板块' : '无匹配板块'}
              </option>
              {choices.map((s) => (
                <option key={s.code} value={s.code}>
                  {s.name} · {s.code}
                </option>
              ))}
            </select>
          </div>
        </div>
        <div className="metric-grid">
          {FLOW_GROUPS.map((group, i) => {
            const change = interval?.delta.amounts[i];
            return (
              <div key={group.key} className="metric-item">
                <div className="metric-label">
                  {group.glyph} {group.name}净额变化
                </div>
                <div className={'metric-value ' + getSignedToneClass(change)}>
                  {change == null ? '—' : formatFlow(change)}
                </div>
              </div>
            );
          })}
        </div>
        <div className="chart-meta-bar">
          <span>
            {latest?.tradeDate}　累计成交额 {formatTurnover(latest?.turnover)}
          </span>
          <span>
            {interval
              ? (interval.pending ? '上一组采样 ' : '采样 ') +
                formatClockTime(interval.start.observedAt) +
                ' → ' +
                formatClockTime(interval.end.observedAt)
              : live
                ? '等待相邻分钟的有效采样'
                : '无可比较的相邻采样'}
          </span>
        </div>
      </section>
      <section className="panel-card chart-panel-card">
        <div className="sector-controls sector-legend">
          <label>
            <input type="checkbox" checked={markers} onChange={(e) => setMarkers(e.target.checked)} />
            价格线资金标记
          </label>
          <label>
            <input
              type="checkbox"
              checked={labels}
              disabled={!markers}
              onChange={(e) => setLabels(e.target.checked)}
            />
            文字标签（拥挤时隐藏）
          </label>
          <span>
            标出净额变化绝对值最大的一档 · <b className="tone-up">红净入</b> /{' '}
            <b className="tone-down">绿净出</b> · 悬停看四档
          </span>
        </div>
        <ChartCanvas
          option={option}
          uiZoomFactor={uiZoomFactor}
          emptyMessage={latest ? undefined : (view.error ?? '暂无本地采样，交易时段启动看板后自动记录')}
        />
        <div className="chart-meta-bar">
          <span>
            东财累计净额差分 · 行情 {formatClockTime(latest?.quoteTime)} · 采样{' '}
            {formatClockTime(latest?.observedAt)}
          </span>
          <span>
            {latest &&
              '自 ' + formatClockTime(samples[0].observedAt) + ' 起 · ' + samples.length + ' 个分钟样本'}
            {gapCount > 0 && <span className="tone-warn"> · 缺 {gapCount} 分钟</span>}
            {latest && (live && !warning ? ' · 当前分钟可更新' : ' · 最近记录')}
          </span>
        </div>
      </section>
    </>
  );
}
