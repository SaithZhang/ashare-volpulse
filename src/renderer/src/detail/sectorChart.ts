import type { EChartsCoreOption } from 'echarts/core';
import { minuteIndexToLabel } from '../../../core/tradingClock';
import { FLOW_GROUPS, sectorDelta, type SectorSample } from '../../../shared/sectorFlow';
import { formatClockTime, formatTurnover, getSignedToneColor } from '../utils/format';
import { resolveTooltipSlotIndex } from './chartOption';

export function formatFlow(value: number): string {
  const amount = Math.abs(value);
  const [divisor, unit] = amount >= 1e8 ? [1e8, '亿'] : amount >= 1e4 ? [1e4, '万'] : [1, '元'];
  return (
    (value > 0 ? '+' : value < 0 ? '−' : '') +
    (amount / divisor).toFixed(divisor === 1 ? 0 : 2) +
    ' ' +
    unit
  );
}

export function buildSectorChart(
  samples: SectorSample[],
  markers: boolean,
  labels: boolean
): EChartsCoreOption {
  // 只展开实际采样范围，区间内缺失分钟保留空槽，午休折叠。
  const start = samples[0]?.minuteIndex ?? 0;
  const end = samples.at(-1)?.minuteIndex ?? start;
  const times = Array.from({ length: end - start + 1 }, (_, i) => minuteIndexToLabel(start + i));
  const slots = Array<SectorSample | null>(times.length).fill(null);
  for (const sample of samples) slots[sample.minuteIndex - start] = sample;
  const deltas = slots.map((row, i) => (row ? sectorDelta(slots[i - 1] ?? undefined, row) : null));
  const points = deltas.flatMap((delta, i) => {
    const marker = delta?.marker;
    if (!marker) return [];
    const color = getSignedToneColor(marker.amount);
    return [
      {
        value: [i, slots[i]!.price],
        symbol: marker.group.symbol,
        itemStyle: { color, borderColor: '#101820', borderWidth: 0.7, opacity: 1 },
        label: {
          show: labels,
          formatter: marker.text,
          color,
          fontSize: 10,
          position: marker.amount > 0 ? 'top' : 'bottom',
          distance: 4,
        },
      },
    ];
  });
  const gridLine = { lineStyle: { color: 'rgba(139,148,158,.13)' } };
  const axisText = { color: '#919cac', fontSize: 10 };
  const priceColor = '#73baff';
  const turnoverColor = '#e4ae64';
  return {
    animation: false,
    textStyle: { color: '#c9d1d9' },
    grid: [
      { top: 52, bottom: '36%', left: 75, right: 76 },
      { top: '76%', bottom: 28, left: 75, right: 76 },
    ],
    legend: {
      top: 0,
      textStyle: { color: '#b6c1cd', fontSize: 11 },
      itemWidth: 15,
      itemHeight: 8,
      itemGap: 20,
      data: ['板块点位', '累计成交额', '主力净额变化'],
    },
    axisPointer: { link: [{ xAxisIndex: 'all' }] },
    tooltip: {
      trigger: 'axis',
      confine: true,
      backgroundColor: '#101721',
      borderColor: '#445263',
      textStyle: { fontSize: 12, color: '#dce5ef' },
      formatter: (params: unknown) => {
        const i = resolveTooltipSlotIndex(params, times);
        if (i === null) return '';
        const row = slots[i];
        if (!row) return times[i] + ' · 无采样';
        const delta = deltas[i];
        const head =
          '采样 ' +
          formatClockTime(row.observedAt) +
          ' · ' +
          row.price.toFixed(2) +
          ' 点<br/>累计成交额 ' +
          formatTurnover(row.turnover);
        if (!delta) return head + '<br/>缺少可比较的相邻采样';
        return (
          head +
          '<br/>' +
          formatClockTime(slots[i - 1]!.observedAt) +
          ' → ' +
          formatClockTime(row.observedAt) +
          ' · 净额变化<br/>' +
          FLOW_GROUPS.map((group, n) => {
            const amount = delta.amounts[n];
            return (
              group.glyph +
              ' ' +
              group.name +
              '　<span style="color:' +
              getSignedToneColor(amount) +
              '">' +
              formatFlow(amount) +
              '</span>'
            );
          }).join('<br/>') +
          '<br/>主力合计　' +
          formatFlow(delta.mainNet)
        );
      },
    },
    xAxis: [0, 1].map((gridIndex) => ({
      gridIndex,
      type: 'category',
      data: times,
      boundaryGap: true,
      axisTick: { show: false },
      axisLine: { lineStyle: { color: '#37424e' } },
      axisLabel: {
        ...axisText,
        show: gridIndex === 1,
        hideOverlap: true,
        showMinLabel: true,
        showMaxLabel: true,
      },
      axisPointer: { label: { show: false } },
    })),
    yAxis: [
      {
        type: 'value',
        name: '点位',
        scale: true,
        boundaryGap: ['15%', '15%'],
        splitNumber: 4,
        axisLabel: { ...axisText, color: priceColor },
        splitLine: gridLine,
      },
      {
        type: 'value',
        name: '累计（亿）',
        scale: true,
        position: 'right',
        splitNumber: 4,
        axisLabel: { ...axisText, color: turnoverColor },
        splitLine: { show: false },
      },
      {
        type: 'value',
        name: '主力（万）',
        gridIndex: 1,
        splitNumber: 2,
        axisLabel: axisText,
        splitLine: gridLine,
      },
    ],
    series: [
      {
        name: '板块点位',
        type: 'line',
        data: slots.map((s) => s?.price ?? null),
        z: 3,
        showSymbol: samples.length < 60,
        symbol: 'circle',
        symbolSize: 4,
        color: priceColor,
      },
      {
        name: '累计成交额',
        type: 'line',
        yAxisIndex: 1,
        color: turnoverColor,
        showSymbol: false,
        lineStyle: { width: 1.5, opacity: 0.8 },
        data: slots.map((s) => (s ? s.turnover / 1e8 : null)),
      },
      {
        name: '主力净额变化',
        type: 'bar',
        xAxisIndex: 1,
        yAxisIndex: 2,
        barMaxWidth: 28,
        color: '#9caaba',
        data: deltas.map((d) =>
          d
            ? {
                value: d.mainNet / 1e4,
                itemStyle: { color: getSignedToneColor(d.mainNet), opacity: 0.75 },
              }
            : null
        ),
      },
      {
        name: '分时资金标记',
        type: 'scatter',
        symbolSize: times.length > 120 ? 7 : 10,
        z: 5,
        labelLayout: { hideOverlap: true },
        data: markers ? points : [],
      },
    ],
  };
}
