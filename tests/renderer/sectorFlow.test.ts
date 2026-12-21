import { describe, expect, it } from 'vitest';
import { sectorDelta, type SectorSample } from '../../src/shared/sectorFlow';
import { buildSectorChart } from '@renderer/detail/sectorChart';

const first = Date.parse('2026-12-21T14:05:43+08:00');
const second = first + 60_000;
const a: SectorSample = {
  code: 'BK0475',
  name: '银行Ⅱ',
  tradeDate: '2026-12-21',
  minuteIndex: 185,
  observedAt: first,
  quoteTime: first - 1000,
  price: 4497.14,
  changePct: -0.74,
  turnover: 21961571049,
  superNet: 0,
  largeNet: 0,
  mediumNet: 0,
  smallNet: 0,
};
const b = {
  ...a,
  minuteIndex: 186,
  observedAt: second,
  quoteTime: second - 1000,
  price: 4498.3,
  largeNet: -4314624,
};

describe('板块资金图', () => {
  it('零变化不画，并列时按图例顺序，四档符号和净入净出颜色正确', () => {
    const next = { ...a, observedAt: second, quoteTime: b.quoteTime, minuteIndex: b.minuteIndex };
    expect(sectorDelta(a, next)?.marker).toBeNull();
    const tied = { ...next, superNet: a.superNet + 1, smallNet: a.smallNet - 1 };
    expect(sectorDelta(a, tied)?.marker?.text).toBe('超净入');
    for (const [key, symbol] of Object.entries({
      superNet: 'circle',
      largeNet: 'diamond',
      mediumNet: 'rect',
      smallNet: 'triangle',
    })) {
      for (const sign of [1, -1]) {
        const point = { ...next, [key]: 10000000000 * sign };
        const chart = buildSectorChart([a, point], true, true);
        expect(chart.series).toContainEqual(
          expect.objectContaining({
            name: '分时资金标记',
            data: [
              expect.objectContaining({
                symbol,
                value: [1, point.price],
                itemStyle: expect.objectContaining({ color: sign > 0 ? '#ff7b72' : '#56d364' }),
              }),
            ],
          })
        );
      }
    }
  });

  it('开关、缺口空槽、悬停四档与稀疏散点时间对齐', () => {
    const data = [a, b, { ...b, minuteIndex: 188 }];
    const chart = buildSectorChart(data, true, false) as {
      series: { data: unknown[] }[];
      tooltip: { formatter(p: unknown): string };
    };
    expect(chart.series[0].data).toEqual([4497.14, 4498.3, null, 4498.3]);
    expect(chart.series[3].data).toHaveLength(1);
    expect(chart.series[3].data[0]).toMatchObject({ label: { show: false } });
    const tip = chart.tooltip.formatter([{ seriesType: 'scatter', value: [1, b.price], dataIndex: 0 }]);
    for (const label of ['14:06:43', '超大单', '大单', '中单', '小单', '431.46'])
      expect(tip).toContain(label);
    expect(buildSectorChart(data, false, true).series).toContainEqual(
      expect.objectContaining({ name: '分时资金标记', data: [] })
    );
  });
});
