import { describe, expect, it } from 'vitest';
import { shanghaiToTimestampMs } from '../../src/core/tradingClock';
import { parseSectorSnapshot } from '../../src/main/providers/sectorFlow';
import { latestSectorInterval, sectorDelta } from '../../src/shared/sectorFlow';

const at = (h: number, m: number, s = 0) => shanghaiToTimestampMs('2026-12-21', h, m, s);
function snapshot(time: number, patch: Record<string, unknown> = {}) {
  return {
    rc: 0,
    data: {
      total: 1,
      diff: [
        {
          f12: 'BK0475',
          f14: '银行Ⅱ',
          f13: 90,
          f297: 20261221,
          f124: time / 1000 - 1,
          f1: 2,
          f2: 449714,
          f3: -74,
          f6: 21961571049,
          f62: -883246288,
          f66: -1149776848,
          f72: 266530560,
          f78: 656580864,
          f84: 226772224,
          ...patch,
        },
      ],
    },
  };
}
const first = at(14, 5, 43);
const second = at(14, 6, 43);
const [a] = parseSectorSnapshot(snapshot(first), first);
const [b] = parseSectorSnapshot(
  snapshot(second, {
    f2: 449830,
    f6: 22039120201,
    f62: -883599376,
    f66: -1145815312,
    f72: 262215936,
    f78: 659448064,
    f84: 224986880,
  }),
  second
);

describe('东财行业快照与分钟资金标记', () => {
  it('同一批返回板块点位、涨跌幅、成交额与四档累计人民币元，按相邻差值选档', () => {
    expect(a).toMatchObject({
      price: 4497.14,
      changePct: -0.74,
      turnover: 21961571049,
      minuteIndex: 185,
    });
    expect(sectorDelta(a, b)).toMatchObject({
      amounts: [3961536, -4314624, 2867200, -1785344],
      mainNet: -353088,
      marker: { text: '大净出', group: { symbol: 'diamond' } },
    });
  });

  it('过滤缺档、错误市场、错日、无效行情时间和异常金额，不补零', () => {
    for (const patch of [
      { f66: null },
      { f78: '-' },
      { f84: '' },
      { f6: null },
      { f13: 0 },
      { f297: 20261218 },
      { f124: first / 1000 - 65 },
      { f124: first / 1000 + 6 },
      { f62: 0 },
    ]) {
      expect(parseSectorSnapshot(snapshot(first, patch), first)).toEqual([]);
    }
    const data = snapshot(first);
    data.data.total++;
    expect(() => parseSectorSnapshot(data, first)).toThrow();
    data.data.diff.push(data.data.diff[0]);
    expect(() => parseSectorSnapshot(data, first)).toThrow();
  });

  it('排除竞价和午休，保留首尾分钟，禁止跨午休比较', () => {
    for (const t of [at(9, 25), at(11, 31), at(12, 59), at(15, 1)]) {
      expect(parseSectorSnapshot(snapshot(t), t)).toEqual([]);
    }
    for (const [time, slot] of [
      [at(9, 30, 5), 0],
      [at(11, 30), 119],
      [at(13, 0, 1), 120],
      [at(15, 0), 239],
    ]) {
      expect(parseSectorSnapshot(snapshot(time), time)[0].minuteIndex).toBe(slot);
    }
    expect(sectorDelta({ ...a, minuteIndex: 119 }, { ...b, minuteIndex: 120 })).toBeNull();
  });

  it('首笔短间隔仅保留上一组卡片及时间，不把旧标记画在新分钟上', () => {
    const c = { ...b, minuteIndex: 187, observedAt: second + 30000, quoteTime: second + 29000 };
    expect(latestSectorInterval([a, b, c])).toMatchObject({ start: a, end: b, pending: true });
    expect(sectorDelta(b, c)).toBeNull();
    expect(latestSectorInterval([a, b, { ...c, minuteIndex: 188 }])).toBeNull();
  });

  it('缺样、同分钟、跨日、跨标的、间隔异常、行情未更新时不画', () => {
    expect(sectorDelta(undefined, b)).toBeNull();
    for (const patch of [
      { minuteIndex: 185 },
      { minuteIndex: 187 },
      { tradeDate: '2026-12-22' },
      { code: 'BK0737' },
      { observedAt: first + 30_000 },
      { observedAt: first + 90_000 },
      { quoteTime: a.quoteTime },
      { turnover: a.turnover - 1 },
    ]) {
      expect(sectorDelta(a, { ...b, ...patch })).toBeNull();
    }
  });
});
