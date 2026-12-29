import { useEffect, useRef, useState } from 'react';
import { minuteIndexToLabel } from '../../../core/tradingClock';
import { formatPrice, formatSignedPct, getSignedToneClass, resolveSymbolChangePct, resolveSymbolPrice } from '../utils/format';
import { differs, exitComparison, type CompareRow, type Lane, type Point } from './strategyComparison';

function intervals(lane: Lane, end: number) {
  let start: number | null = lane.carry ? 0 : null;
  const spans: [number, number][] = [];
  for (const p of lane.points) {
    if (p.entry) start = p.minute;
    else if (start !== null) {
      spans.push([start, p.minute]);
      start = null;
    }
  }
  if (start !== null) spans.push([start, end]);
  return spans;
}

function valuePath(values: { minute: number; value: number }[], x: (m: number) => number, y: (v: number) => number) {
  return values.map(({ minute, value }, i) =>
    (i && minute === values[i - 1].minute + 1 ? 'L' : 'M') + x(minute).toFixed(1) + ' ' + y(value).toFixed(1)
  ).join(' ');
}

/** 普通相邻点优先让开，只有信号数超过轨道容量才合并，点选仍定位原分钟。 */
function clusters(points: Point[], x: (minute: number) => number, right: number) {
  const groups: Point[][] = [];
  const dense = points.length * 25 > right - x(0);
  for (const p of points) {
    const last = groups.at(-1);
    if (dense && last && x(p.minute) - x(last[0].minute) < 25) last.push(p);
    else groups.push([p]);
  }
  const positions = groups.map(g => x(g[0].minute));
  for (let i = 1; i < positions.length; i++) positions[i] = Math.max(positions[i], positions[i - 1] + 25);
  for (let i = positions.length - 1; i >= 0; i--) {
    positions[i] = Math.min(positions[i], i === positions.length - 1 ? right : positions[i + 1] - 25);
  }
  return groups.map((group, i) => ({ group, position: positions[i] }));
}

export function ComparisonChart({ row, step, onSeek }: { row: CompareRow; step: number; onSeek?: (step: number) => void }) {
  const { item, lanes, difference } = row;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  const [picked, pick] = useState('');
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const format = (n?: number | null) => formatPrice(n, item.symbol);
  const bars = item.todaySeries.filter(b => b.minuteIndex < step && b.price > 0);
  // 切换时钟时，旧帧的末笔快照不能提前出现在截断的分时图上。
  const visible = bars.length === item.todaySeries.length ? item : { ...item, quote: null, todaySeries: bars };
  const change = resolveSymbolChangePct(visible);
  const prices = bars.map(b => ({ minute: b.minuteIndex, value: b.price }));
  const mean = bars.filter(b => b.cumVolume > 0 && b.cumTurnover > 0)
    .map(b => ({ minute: b.minuteIndex, value: b.cumTurnover / b.cumVolume }));
  const peak = prices.reduce((a, b) => a.value >= b.value ? a : b, { minute: 0, value: 0 });
  const low = Math.min(peak.value, ...prices.map(p => p.value), ...mean.map(p => p.value));
  const high = Math.max(peak.value, ...mean.map(p => p.value));
  const margin = Math.max((high - low) * 0.07, high * 0.0006, 0.001);
  const top = 27, bottom = 189, left = 73, right = Math.max(width - 17, left + 1);
  const end = Math.max(0, step - 1);
  const domain = Math.max(30, end);
  const x = (m: number) => left + (right - left) * Math.max(0, m) / domain;
  const y = (v: number) => bottom - (bottom - top) * (v - low + margin) / (high - low + 2 * margin);
  const all = lanes.flatMap((lane, i) => lane.points.map(p => ({ ...p, lane: i })))
    .sort((a, b) => a.minute - b.minute || a.lane - b.lane);
  const chosen = all.find(p => p.key === picked);
  const selected = chosen ?? all.at(-1);
  const highlight = chosen?.minute ?? end;
  const prev = all.filter(p => p.minute < highlight).at(-1);
  const next = all.find(p => p.minute > highlight);
  const interval = [5, 10, 15, 20, 30, 60, 120].find(i => x(i) - left >= 65) ?? 120;
  const ticks = Array.from({ length: Math.floor(end / interval) + 1 }, (_, i) => i * interval);
  const description = !chosen && exitComparison(row);
  const times = [...new Set([0, ...all.map(p => Math.max(p.minute, 0)), end])].sort((a, b) => a - b);
  const plugin = lanes.some(l => l.plugin);
  const unavailable = !prices.length;
  const legend = difference ? (plugin ? '信号分歧' : '持仓分歧') : (plugin ? '信号一致' : '持仓一致');
  return <div className="cmp-focus">
    <div className="cmp-head">
      <strong>{item.name}</strong>
      <span className={getSignedToneClass(change)}><b>{format(resolveSymbolPrice(visible))}</b> {formatSignedPct(change, 2)}</span>
      <span className={difference ? 'cmp-diff' : ''}>{difference && '◆ '}{legend}</span>
    </div>
    <div className="cmp-key">
      <span>分时价</span><span>均价 {format(mean.at(-1)?.value)}</span>
      <span>持仓区间</span><span>分歧时段</span>
      <div className="cmp-nav" aria-label="查看已出现的信号">
        <button type="button" disabled={!prev} onClick={() => prev && pick(prev.key)}>‹ 上一信号</button>
        <button type="button" disabled={!next} onClick={() => next && pick(next.key)}>下一信号 ›</button>
      </div>
    </div>
    <div ref={box} className="cmp-graph">
      <svg width="100%" height="326" role="img" aria-label={item.name + '分时、均价和买卖点对照'}>
        {times.map((m, i) => differs(lanes[1], lanes[2], m) &&
          <rect key={m} x={x(m)} y={top} width={Math.max(1, x(times[i + 1] ?? end) - x(m))} height={bottom - top} fill="var(--color-warn-soft)" />)}
        {!unavailable && [0, 1, 2, 3, 4].map(i => {
          const n = low - margin + (high - low + 2 * margin) * i / 4;
          return <g key={i}>
            <line x1={left} y1={y(n)} x2={right} y2={y(n)} stroke="var(--border-subtle)" />
            <text x={left - 10} y={y(n) + 4} textAnchor="end">{format(n)}</text>
          </g>;
        })}
        {ticks.filter(m => Math.abs(x(m) - x(highlight)) > 48).map(m => <g key={m}>
          <line x1={x(m)} x2={x(m)} y1={top} y2={bottom} stroke="var(--border-subtle)" strokeDasharray="3 5"/>
          <text x={x(m)} y={bottom + 18} textAnchor="middle">{minuteIndexToLabel(m)}</text>
        </g>)}
        {unavailable ? <text x="50%" y="104" textAnchor="middle">{step ? '暂无可用分钟线' : '09:25 集合竞价'}</text> : <>
          <path d={valuePath(mean, x, y)} fill="none" stroke="#f1bc64" strokeWidth="1.5" strokeDasharray="5 4"/>
          <path d={valuePath(prices, x, y)} fill="none" stroke="var(--color-flat)" strokeWidth="1.9" strokeLinejoin="round"/>
          <line x1={x(peak.minute)} x2={x(peak.minute)} y1="19" y2={y(peak.value) - 3} stroke="var(--text-secondary)" />
          <text x={Math.max(left, Math.min(width - 50, x(peak.minute)))} y="14" textAnchor="middle" className="cmp-peak">
            {minuteIndexToLabel(peak.minute)}　{format(peak.value)}
          </text>
          <circle cx={x(prices.at(-1)!.minute)} cy={y(prices.at(-1)!.value)} r="3" fill="var(--color-flat)"/>
        </>}
        <line x1={x(highlight)} x2={x(highlight)} y1={top} y2={bottom} stroke="var(--color-flat)" strokeDasharray="3 4" opacity=".65"/>
        <text x={Math.min(width - 19, x(highlight))} y={bottom + 18} textAnchor="middle" className="cmp-cursor">
          {chosen?.time.slice(0, 5) ?? (step ? step === 240 ? '15:00' : minuteIndexToLabel(end) : '09:25')}
        </text>
        {lanes.map((l, i) => {
          const cy = 234 + 36 * i;
          return <g key={i}>
            <line x1={0} x2={width} y1={cy - 18} y2={cy - 18} stroke="var(--border-subtle)" />
            <line x1={left} x2={right} y1={cy} y2={cy} stroke="var(--border-subtle)" strokeWidth="2"/>
            {intervals(l, end).map(([from, to], j) => <line key={j} x1={x(from)} x2={x(to)} y1={cy} y2={cy}
              stroke="#718aa8" strokeWidth="4" strokeDasharray={l.carry && from === 0 ? '4 3' : undefined}/>)}
            {!l.points.length && <text x={left + 6} y={cy - 5}>{l.carry ? '隔夜延续' : '暂无信号'}</text>}
          </g>;
        })}
      </svg>
      {lanes.map((lane, i) => <div key={i} className="cmp-track" style={{ top: 234 + 36 * i }}>
        <span title={lane.name}>{lane.name}</span>
        {clusters(lane.points, x, right).map(({ group, position }) => {
          const idx = group.findIndex(p => p.key === selected?.key);
          const p = group[idx < 0 ? 0 : idx];
          return <button type="button" key={group[0].key} className={'cmp-mark cmp-' + p.side} aria-pressed={idx >= 0}
            style={{ left: position }} title={group.map(s => s.time + ' ' + s.side + ' ' + format(s.price) + ' · ' + s.reason).join('\n')}
            aria-label={lane.name + ' ' + p.time + ' ' + p.side + ' ' + format(p.price)}
            onClick={() => pick(group.length > 1 ? group[(idx + 1) % group.length].key : picked === p.key ? '' : p.key)}>
            {p.side}{group.length > 1 && <sup>{group.length}</sup>}
          </button>;
        })}
      </div>)}
    </div>
    <div className="cmp-info">
      {selected ? <>
        <div><time>{selected.time}</time> {lanes[selected.lane].name}{' · '}
          <b className={'cmp-' + selected.side}>{selected.side} {format(selected.price)}</b>
          {chosen && <button type="button" onClick={() => pick('')}>回到当前</button>}
          {onSeek && selected.minute + 1 !== step &&
            <button type="button" onClick={() => { pick(''); onSeek(selected.minute + 1); }}>定位回放</button>}
        </div>
        <div>{selected.reason}{description && ' · ' + description}</div>
      </> : '截至当前暂无买卖点'}
    </div>
    {item.degraded && <span className="tone-warn">{item.degradedReason || '行情降级'}</span>}
  </div>;
}
