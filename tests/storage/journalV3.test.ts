import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cancelV3Order, evaluateV3, resetV3, v3Experiments, type V3Input, type V3State }
  from '../../src/main/storage/journalV3';

const day = '2026-12-29';
const next = '2026-12-30';
function frame(prices: number[], volumes: number[] = [], avg = 100, jump = 15): V3Input {
  let cumVolume = 0;
  const todayBars = prices.map((price, minuteIndex) => {
    const n = volumes[minuteIndex] ?? 100;
    cumVolume += n;
    return { minuteIndex, price, cumVolume, barTurnover: n * avg, cumTurnover: cumVolume * avg };
  });
  return { id: 'V3-Bear', tradeDate: day, enabled: true, etfReverseEnabled: true, openPrice: 100, closedMinute: prices.length - 1,
    item: { symbol: '588000.SH', name: 'ETF', enabled: true, snapshotValid: true, prevClose: 100,
      minuteIndex: prices.length, price: 110, cumVolume: null, cumTurnover: null, todayBars },
    marketContext: { source: '10d_profile', spreadPct: 0, rl2Blocked: false, revRl2BullBlocked: false,
      mktCumPctPrev: 0, mktProjJumpYi5: jump, mktCumSlope5d: 0 } };
}
function pulse(t = 24, price = 100.6, recent = 80, jump = 15) {
  return frame(Array(t).fill(100).concat(price),
    [...Array(t - 9).fill(100), ...Array(5).fill(50), ...Array(5).fill(recent)], 100, jump);
}
function tick(state: V3State, t: number, price = 100, avg = 100, tradeDate = day, volume = 100) {
  const f = frame(Array(t).fill(100).concat(price), Array(t).fill(100).concat(volume), avg);
  return evaluateV3({ ...f, state, tradeDate, id: state.id, enabled: false });
}
function opened(rev = false, id = 'V3-Bear') {
  const f = rev ? pulse(29, 99.7, 150, -10) : pulse();
  const state = evaluateV3({ ...f, id }).state;
  const result = evaluateV3({ ...frame(Array(state.minute + 2).fill(100)), state, id });
  expect(result.fill?.kind).toBe('OPEN');
  return result.state;
}

describe('588000 独立前向 V3', () => {
  it('冻结声明逐字节匹配 d7508da 的 Git blob，三套均默认关闭', () => {
    const data = readFileSync('src/main/storage/journalV3.parameters.json');
    expect(createHash('sha1').update('blob ' + data.length + '\0').update(data).digest('hex'))
      .toBe('31f4690a9fe9efc23c223e30724447f43b153a25');
    expect(v3Experiments.map(x => [x.id, x.defaultEnabled])).toEqual([
      ['V3', false], ['V3-BULL', false], ['V3-Bear', false],
    ]);
  });
  it('拒绝越界、错版、未闭合、缺样、重复和倒序，快照不参与成交', () => {
    const f = pulse();
    for (const change of [{ enabled: undefined }, { closedMinute: 23 }, { id: 'D' },
      { item: { ...f.item, symbol: '159915.SZ' } },
      { item: { ...f.item, todayBars: f.item.todayBars.slice(1) } },
      { item: { ...f.item, todayBars: f.item.todayBars.map((b, i) => i === 8 ? { ...b, barTurnover: null } : b) } }]) {
      expect(evaluateV3({ ...f, ...change }).state.order).toBeUndefined();
    }
    const first = evaluateV3(f);
    expect(first.fill).toBeUndefined();
    expect(first.state.order).toMatchObject({ side: 'FWD', signalMinuteIndex: 24 });
    expect(evaluateV3({ ...f, state: first.state }).state).toEqual(first.state);
    const g = frame(Array(26).fill(100));
    const result = evaluateV3({ ...g, state: JSON.parse(JSON.stringify(first.state)) });
    expect(result.fill).toMatchObject({ price: 100, minuteIndex: 25, stopLossPrice: 98.5 });
    expect(evaluateV3({ ...g, state: result.state }).fill).toBeUndefined();
    expect(evaluateV3({ ...f, state: result.state }).state).toEqual(result.state);
    expect(evaluateV3({ ...g, state: first.state, id: 'V3' }).fill).toBeUndefined();
    expect(evaluateV3({ ...g, state: cancelV3Order(first.state) }).fill).toBeUndefined();
    expect(resetV3(result.state)).toMatchObject({ frozen: 1, available: 1, opened: ['FWD'], minute: 25 });
    expect(resetV3(result.state).position).toBeUndefined();
    expect(result.state.position).toBeDefined();
  });
  it('A 用成交额而非份额，正T允许0.8，反T下限1.35，过滤窗口和大盘', () => {
    const f = pulse(24, 100.6, 200 / 3);
    const item = { ...f.item, todayBars: f.item.todayBars.map((b, i) =>
      ({ ...b, cumVolume: 67 * (i + 1), cumTurnover: 6700 * (i + 1) })) };
    expect(evaluateV3({ ...f, item }).state.order?.side).toBe('FWD');
    for (const bad of [pulse(23), pulse(210), pulse(24, 100.4), pulse(24, 100.8), pulse(24, 100.6, 60),
      pulse(24, 100.6, 80, 14.99), pulse(28, 99.7, 150, -10), pulse(180, 99.7, 150, -10),
      pulse(29, 99.7, 112, -10), { ...f, marketContext: { ...f.marketContext, rl2Blocked: true } }])
      expect(evaluateV3(bad).state.order).toBeUndefined();
    for (const t of [29, 179]) expect(evaluateV3(pulse(t, 99.7, 112.5, -10)).state.order?.side).toBe('REV');
    const ids = (input: V3Input) => v3Experiments.filter(({ id }) => evaluateV3({ ...input, id }).state.order).map(x => x.id);
    expect(ids(pulse(24, 100.9, 90, 5))).toEqual(['V3-BULL']);
    expect(ids(pulse(24, 100.6, 64, 5))).toEqual(['V3']);
    expect(ids(pulse(24, 100.6, 90, 15))).toHaveLength(3);
  });
  it('B 在同分钟覆盖普通反T，仅次根可开，零量、跳根、涨停均不追', () => {
    const f = pulse(29, 98.6, 150, -10);
    const item = { ...f.item, todayBars: f.item.todayBars.map((b, i) => ({
      ...b, price: i === 27 ? 98.4 : i === 28 ? 98.5 : b.price, cumTurnover: 99 * b.cumVolume,
    })) };
    expect(evaluateV3({ ...f, item }).state.order?.side).toBe('REV');
    const state = evaluateV3({ ...f, item, openPrice: 99 }).state;
    expect(state.order).toMatchObject({ side: 'FWD', source: 'B' });
    for (const g of [frame(Array(31).fill(120)), frame(Array(32).fill(99)),
      frame(Array(31).fill(99), Array(30).fill(100).concat(0))]) {
      const missed = evaluateV3({ ...g, state });
      expect(missed.fill).toBeUndefined();
      expect(missed.state.order).toBeUndefined();
    }
  });
  it('C 仅首次触及后5根，近3份额放大且反弹，缺正式开盘或错过不追', () => {
    const f = frame([100, 99.8, 99.3, 99.2, 99.2, 99.5], [1, 1, 1, 2, 2, 2]);
    const g = frame([100, 99.8, 99.3, 99.2, 99.2, 99.5, 99.6], [1, 1, 1, 2, 2, 2, 3]);
    const state = evaluateV3(f).state;
    expect(evaluateV3({ ...g, state }).fill).toMatchObject({ source: 'C', price: 99.6, signalMinuteIndex: 5 });
    for (const bad of [g, { ...f, openPrice: null }, frame([100, 99.8, 99.3, 99.2, 99.2, 99.5]),
      frame([99.3, 99.2, 99.2, 99.2, 99.2, 99.2, 99.6], [1, 1, 1, 2, 2, 2, 3])])
      expect(evaluateV3(bad).state.order).toBeUndefined();
  });
  it.each([true, false])('中止不虚构交收，次日无仓恢复恰好一份，反T=%s', rev => {
    const before = opened(rev);
    const reset = resetV3(before);
    expect(reset).toMatchObject({ available: rev ? 0 : 1, frozen: rev ? 0 : 1, opened: before.opened });
    const restored = evaluateV3({ ...pulse(), tradeDate: next, state: reset });
    expect(restored.fill).toBeUndefined();
    expect(restored.state).toMatchObject({ available: 1, frozen: 0, opened: [], order: { side: 'FWD' } });
    const held = tick(before, 0, 100, 100, next).state;
    expect(held).toMatchObject({ available: rev ? 0 : 2, frozen: 0, position: { days: 1 } });
  });
  it('关闭反T权限阻断信号和待卖开，不影响止损买回，买回冻结', () => {
    const f = pulse(29, 99.7, 150, -10);
    expect(evaluateV3({ ...f, etfReverseEnabled: undefined }).state.order).toBeUndefined();
    const queued = evaluateV3(f).state;
    expect(evaluateV3({ ...frame(Array(31).fill(100)), state: queued, etfReverseEnabled: false }).fill).toBeUndefined();
    const stop = evaluateV3({ ...frame(Array(32).fill(102)), state: opened(true), etfReverseEnabled: false });
    expect(stop.state.position?.pending?.reason).toBe('REV_STOP_LOSS');
    const cover = evaluateV3({ ...frame(Array(33).fill(103)), state: stop.state, etfReverseEnabled: false });
    expect(cover.fill).toMatchObject({ kind: 'CLOSED', signalMinuteIndex: 31, price: 103 });
    expect(cover.state).toMatchObject({ available: 0, frozen: 1 });
  });
  it('已有仓位关闭后仍退出，零量、跌停、237/238顺延到239', () => {
    let state = tick(opened(), 234, 98.5).state;
    for (const [t, p, n] of [[235, 98, 0], [236, 80, 100], [237, 99, 100], [238, 99, 100]]) {
      const r = tick(state, t, p, 100, day, n);
      expect(r.fill).toBeUndefined();
      state = r.state;
    }
    expect(tick(state, 239, 99).fill).toMatchObject({ reason: 'STOP_LOSS', signalMinuteIndex: 234, minuteIndex: 239 });
  });
  it('当日不强平，次日234排单，235成交；换日折算一次', () => {
    const eod = tick(opened(), 239);
    expect(eod.state.position?.pending).toBeUndefined();
    const f = frame([70], [100], 70);
    const adjusted = { ...f, tradeDate: next, previousCloseBar: { tradeDate: day, price: 100 },
      item: { ...f.item, prevClose: 70 }, state: eod.state };
    const state = evaluateV3(adjusted).state;
    expect(state.position?.entryPrice).toBe(70);
    expect(evaluateV3({ ...adjusted, state }).state).toEqual(state);
    const first = tick(eod.state, 233, 100, 100, next);
    expect(first.state.position?.pending).toBeUndefined();
    const due = tick(first.state, 234, 100, 100, next);
    expect(due.fill).toBeUndefined();
    expect(tick(due.state, 235, 100, 100, next).fill).toMatchObject({
      reason: 'NEXT_DAY_FORCE_T1', signalMinuteIndex: 234, minuteIndex: 235,
    });
  });
  it.each([['V3', 5, 98.25], ['V3-BULL', 4, 98.5], ['V3-Bear', 6, 98.5]] as const)(
    '%s 硬止损与均价确认使用各自参数', (id, count, stop) => {
      let s = opened(false, id);
      expect(tick(s, 26, stop).state.position?.pending?.reason).toBe('STOP_LOSS');
      for (let t = 56 - count; t <= 55; t++) {
        s = tick(s, t, 99.6).state;
        expect(s.position?.pending?.reason).toBe(t === 55 ? 'ACT15_T2_VWAP_BREAK' : undefined);
      }
    });
  it('反T深跌回弹，正T平高重计跨午休等待', () => {
    const low = tick(opened(true), 31, 97).state;
    expect(tick(low, 32, 97.77).state.position?.pending).toBeUndefined();
    expect(tick(low, 32, 97.776).state.position?.pending?.reason).toBe('REV_DEEP_REBOUND');
    const high = tick(tick(opened(), 111, 101.5).state, 119, 101.5).state;
    expect(tick(high, 148, 98.9).state.position?.pending).toBeUndefined();
    expect(tick(high, 149, 101.5 * 0.975).state.position?.pending?.reason).toBe('TRAILING_DRAWDOWN');
  });
  it('止损在收盘触发，次日第一个可成交分钟才平仓，不重复结算', () => {
    const atClose = tick(opened(), 239, 98);
    expect(atClose.fill).toBeUndefined();
    const atOpen = tick(atClose.state, 0, 97, 100, next);
    expect(atOpen.fill).toMatchObject({ signalDate: day, signalMinuteIndex: 239, minuteIndex: 0, price: 97 });
    expect(atOpen.state.available).toBe(1);
    expect(tick(atOpen.state, 0, 97, 100, next).fill).toBeUndefined();
  });
  it('普通顺向确认锁定40，重启换日保留阈值、重计连续分钟', () => {
    let s = opened();
    for (let t = 50; t <= 55; t++) s = tick(s, t, 100, 101).state;
    expect(s.position?.threshold).toBe(40);
    s = JSON.parse(JSON.stringify(s));
    for (let t = 0; t <= 39; t++) {
      s = tick(s, t, 99, 100, next).state;
      expect(s.position?.pending?.reason).toBe(t === 39 ? 'ACT15_T2_VWAP_BREAK' : undefined);
    }
  });
  it.each(['B', 'C'] as const)('%s 修复固定止损2%%，顺向确认5/15，二冲45，移动止盈15', source => {
    const first = source === 'B' ? { ...frame([98, 98, 98]), openPrice: 99 }
      : frame([100, 99.8, 99.3, 99.2, 99.2, 99.5], [1, 1, 1, 2, 2, 2]);
    const order = evaluateV3(first).state;
    const start = order.minute + 1;
    const saved = evaluateV3({ ...frame(Array(start + 1).fill(100)), state: order }).state;
    expect(saved.position?.source).toBe(source);
    expect(tick(saved, start + 1, 98.5).state.position?.pending).toBeUndefined();
    expect(tick(saved, start + 1, 98).state.position?.pending?.reason).toBe('STOP_LOSS');
    let s = tick(saved, start + 1, 100).state;
    const count = source === 'B' ? 5 : 15;
    for (let k = 1; k <= count; k++) {
      s = tick(s, 30 + k, 100, 101).state;
      expect(s.position?.pending?.reason).toBe(k === count ? 'ACT15_T2_VWAP_BREAK' : undefined);
    }
    const high = tick(saved, 31, 100.5).state;
    expect(tick(high, 46, 100.5 * 0.985).state.position?.pending?.reason).toBe('TRAILING_DRAWDOWN');
    s = tick(saved, start + 1, 99).state;
    for (let k = 0; k <= 45; k++) s = tick(s, start + 2 + k, 99.9).state;
    expect(s.position?.pending?.reason).toBe('RETEST_45');
  });
  it('缩量新高比较15+15份额，连退3根后次根平，235无成交则过期', () => {
    for (const t of [31, 231]) {
      const f = frame(Array(t).fill(100).concat(100.6), Array(t - 14).fill(100).concat(Array(15).fill(75)));
      let s = evaluateV3({ ...f, state: opened() }).state;
      for (let k = 1; k <= 3; k++) s = tick(s, t + k, 100.4).state;
      expect(s.position?.shrink?.signalMinuteIndex).toBe(t + 3);
      expect(tick(s, t + 4, 100.4).fill?.reason).toBe('SHRINK_BREAKOUT');
      if (t === 231) {
        const blocked = tick(s, 235, 100.4, 100, day, 0);
        expect(tick(blocked.state, 236, 100.4).fill).toBeUndefined();
      }
    }
  });
  it('普通正T二冲观察满60根，缺分钟不拼接观察期', () => {
    let s = tick(opened(), 31, 99).state;
    for (let t = 32; t < 92; t++) s = tick(s, t, 99.9).state;
    expect(s.position?.pending).toBeUndefined();
    expect(tick(s, 92, 99.9).state.position?.pending?.reason).toBe('ACT15_T1_NO_NEW_HIGH');
    expect(tick(s, 93, 99.9).state.position?.pending).toBeUndefined();
  });
  it.each([true, false])('午后量价退出纳入上午最后一分钟，反T=%s', rev => {
    const sign = rev ? -1 : 1;
    const prices = Array(119).fill(100).concat(100 + sign, 100);
    const f = frame(prices);
    const marketContext = { ...f.marketContext, mktCumSlope5d: -sign * 0.01 };
    const state = opened(rev);
    expect(evaluateV3({ ...f, state, marketContext }).state.position?.pending).toBeUndefined();
    const g = frame(Array(121).fill(100));
    expect(evaluateV3({ ...g, state, marketContext }).state.position?.pending?.reason)
      .toBe(rev ? 'REV_T3_VOL_RECOVER' : 'ACT15_T3_VOL_STALL');
  });
});
