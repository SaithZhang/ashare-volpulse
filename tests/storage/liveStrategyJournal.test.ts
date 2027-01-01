import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { shanghaiToTimestampMs } from '../../src/core/tradingClock';
import { LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';
import { readJournalBars } from '../../src/main/storage/journalBars';
import { v3Experiments } from '../../src/main/storage/journalV3';

const day = '2026-11-24';
const at = (t: number) => shanghaiToTimestampMs(day, 9, 31 + t, 1);
function fixture() {
  const db = new DatabaseSync(':memory:');
  let journal = new LiveJournalStore(db);
  const snapshot = () => journal.snapshot(day, at(29));
  function toggle(id: string, enabled: boolean, now: number) {
    const { version, revision } = snapshot().catalog!.find(c => c.strategyId === id)!;
    expect(journal.setEnabled({ strategyId: id, version, revision, tradeDate: day, enabled }, now).ok).toBe(true);
  }
  function tick(t: number, ready = true, delta = 0, live = true, price = 100, symbol = '588000.SH',
    nextDay?: 'adjust' | 'unknown', reverse?: 'allow' | 'deny') {
    const date = nextDay ? '2026-11-25' : day;
    const timestampMs = at(t) + delta + (nextDay ? 86400000 : 0);
    let cumVolume = 0;
    const todayBars = Array.from({ length: t + 1 }, (_, i) => {
      const n = reverse ? (i < 20 ? 100 : i < 25 ? 50 : 150) : i < 15 ? 100 : i < 20 ? 50 : 90;
      cumVolume += n;
      return { minuteIndex: i, price: !reverse && i === 24 ? 100.6 : i === t ? price : 100,
        barTurnover: n * 100, cumVolume, cumTurnover: cumVolume * 100 };
    });
    const quote = { symbol, name: symbol, price: 107, prevClose: nextDay ? 98 : 100, open: 100,
      high: 107, low: 99, changeAmt: 7, changePct: 7, volumeShares: cumVolume, turnover: cumVolume * 100,
      tradeDate: date, timestampMs, source: 'tencent' as const };
    const market = { source: 'prev_day_fallback' as const, spreadPct: .254, rl2Blocked: false,
      revRl2BullBlocked: false, mktCumPctPrev: 0, mktProjJumpYi5: reverse ? -10 : 15, mktCumSlope5d: 0 };
    journal.record({ mode: 'LIVE', phase: 'MORNING_SESSION', tradeDate: date, timestampMs, globalStale: false,
      marketContext: { ...market, mktProjJumpYi5: -70 }, entryDataReady: ready,
      symbols: [{ ...quote, snapshotValid: true, enabled: true, minuteIndex: t + 1, todayBars,
        cumVolume, cumTurnover: quote.turnover }] },
    { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true, etfW: 10, rl2: false, etfReverseEnabled: reverse === 'allow' },
    { observedAt: timestampMs, quotes: new Map([[symbol, quote]]), closed: new WeakSet(live ? todayBars : []),
      v3Market: market, v3Ready: ready, previousCloseBar: nextDay === 'adjust' ? { tradeDate: day, price: 100 } : undefined });
    return journal.snapshot(date, timestampMs, new Map([[symbol, price]]));
  }
  return { db, snapshot, toggle, tick, restart() { journal = new LiveJournalStore(db); },
    reset: (runId: string, positionId: string) =>
      journal.reset({ runId, positionId, reason: '中止' }, at(25) + 100).ok };
}

describe('前向注册表和 V3 实录接线', () => {
  it('只接 588000，三版共享同一时点的分钟窗口，信号与次根模拟执行分离', () => {
    const { db, toggle, tick, snapshot, reset } = fixture();
    try {
      const catalog = snapshot().catalog!;
      expect(catalog.filter(c => c.enabled)).toHaveLength(4);
      for (const e of v3Experiments) {
        expect(catalog.find(c => c.strategyId === e.id)?.source).toContain('588000.SH');
        toggle(e.id, true, at(21));
      }
      expect(tick(22, true, 0, true, 100, '159915.SZ').summaries.some(s => s.strategy.startsWith('V3'))).toBe(false);
      tick(23);
      tick(24);
      const j = tick(25);
      const v3 = j.signals.filter(s => s.strategy.startsWith('V3'));
      expect(v3).toHaveLength(3);
      for (const s of v3) expect(s).toMatchObject({ createdAt: at(25), minuteIndex: 25,
        execution: { signalDate: day, signalMinuteIndex: 24, minuteIndex: 25, source: 'A' },
        fusionMeta: { triggerPrice: 100, mktProjJumpYi5: 15 } });
      const inputs = db.prepare("SELECT id,input FROM journal_inputs WHERE observed_at=?").all(at(25));
      expect(inputs).toHaveLength(1);
      expect(JSON.parse(String(inputs[0].input))).toMatchObject({ quote: { open: 100, prevClose: 100,
        source: 'tencent' }, v3: { market: { spreadPct: .254 } } });
      expect(readJournalBars(db, Number(inputs[0].id))?.at(-1)?.price).toBe(100);
      const p = v3[0];
      expect(reset(p.runId, p.positionId!)).toBe(true);
      expect(reset(p.runId, p.positionId!)).toBe(false);
      expect(JSON.parse(String(db.prepare('SELECT state FROM journal_runs WHERE id=?').get(p.runId)?.state)).v3)
        .toMatchObject({ frozen: 1, available: 1, opened: ['FWD'] });
      expect(snapshot().catalog!.find(c => c.strategyId === p.strategy)?.score).toMatchObject({ resetCount: 1, realized: null });
      for (const s of v3.slice(1)) toggle(s.strategy, false, at(25) + 200);
      tick(26, true, 0, true, 97);
      const exits = tick(27, true, 0, true, 96).signals.filter(s => s.strategy.startsWith('V3') && !s.fusionMeta.isEntry);
      expect(exits).toHaveLength(2);
      expect(snapshot().catalog!.find(c => c.strategyId === exits[0].strategy)?.score.realized).toBe(-40000);
    } finally { db.close(); }
  });

  it.each(['adjust', 'unknown'] as const)('跨日按前收折算，缺依据返回未知，历史 B/S 保持原价 %s', mode => {
    const { db, toggle, tick, snapshot } = fixture();
    try {
      toggle('V3', true, at(21));
      tick(23);
      tick(24);
      const before = tick(25).positions.find(p => p.strategy === 'V3')!;
      const after = tick(0, true, 0, true, 98, '588000.SH', mode);
      const p = after.positions.find(p => p.strategy === 'V3')!;
      const score = after.catalog!.find(c => c.strategyId === 'V3')!.score;
      if (mode === 'adjust') {
        expect(p.entryPrice).toBe(98);
        expect(p.stopLossPrice).toBeCloseTo(before.stopLossPrice! * .98);
        expect(score.floating).toBe(0);
      } else {
        expect(p.basisUnknown).toBe(true);
        expect(score.floating).toBeNull();
      }
      expect(snapshot().positions.find(row => row.strategy === 'V3')).toEqual(before);
      expect(snapshot().signals.find(row => row.strategy === 'V3')?.fusionMeta.triggerPrice).toBe(100);
    } finally { db.close(); }
  });

  it('跨日缺昨收绝不按旧成本排止损，恢复仅从新闭合分钟开始', () => {
    const { db, toggle, tick } = fixture();
    try {
      toggle('V3-Bear', true, at(21));
      tick(23);
      tick(24);
      tick(25);
      for (const t of [0, 1, 2]) {
        const j = tick(t, true, 0, true, 98, '588000.SH', 'unknown');
        expect(j.signals.some(s => s.strategy === 'V3-Bear')).toBe(false);
        expect(j.summaries.find(s => s.strategy === 'V3-Bear')?.reason).toContain('跨日成本未核验');
        expect(j.positions.find(s => s.strategy === 'V3-Bear')?.status).toBe('OPEN');
      }
      const same = tick(2, true, 3000, true, 98, '588000.SH', 'adjust');
      expect(same.positions.find(p => p.strategy === 'V3-Bear')?.basisUnknown).toBe(true);
      const resumed = tick(3, true, 0, true, 98, '588000.SH', 'adjust');
      expect(resumed.positions.find(p => p.strategy === 'V3-Bear')?.entryPrice).toBe(98);
      expect(resumed.signals.some(s => s.strategy === 'V3-Bear')).toBe(false);
    } finally { db.close(); }
  });

  it('相同报价撤销反 T 待开，恢复权限和重载后不得成交', () => {
    const { db, toggle, tick, restart } = fixture();
    try {
      toggle('V3-Bear', true, at(21));
      const order = () => JSON.parse(String(db.prepare(
        "SELECT state FROM journal_runs WHERE strategy='V3-Bear'").get()?.state)).v3.order;
      tick(28, true, 0, true, 100, '588000.SH', undefined, 'allow');
      tick(29, true, 0, true, 99.7, '588000.SH', undefined, 'allow');
      expect(order().side).toBe('REV');
      tick(29, true, 0, true, 99.7, '588000.SH', undefined, 'deny');
      expect(order()).toBeUndefined();
      restart();
      const next = tick(30, true, 0, true, 100, '588000.SH', undefined, 'allow');
      expect(next.signals.some(s => s.strategy === 'V3-Bear')).toBe(false);
    } finally { db.close(); }
  });

  it.each(['allow', 'deny'] as const)('反 T 权限 %s 只影响开仓，关闭后仍回补', permission => {
    const { db, toggle, tick } = fixture();
    try {
      toggle('V3-Bear', true, at(21));
      const run = (t: number, price: number, auth: 'allow' | 'deny') =>
        tick(t, true, 0, true, price, '588000.SH', undefined, auth).signals.filter(s => s.strategy === 'V3-Bear');
      run(28, 100, 'allow');
      run(29, 99.7, 'allow');
      const entries = run(30, 100, permission);
      expect(entries).toHaveLength(permission === 'allow' ? 1 : 0);
      if (permission === 'allow') {
        expect(entries[0].fusionMeta.tradeSide).toBe('REV');
        run(31, 103, 'deny');
        expect(run(32, 103, 'deny').at(-1)?.fusionMeta).toMatchObject({ action: 'BUY', isEntry: false });
      }
    } finally { db.close(); }
  });

  it.each(['关闭', '断档', '大盘缺失'])('%s 后不得补执行旧待开仓', mode => {
    const { db, toggle, tick, restart } = fixture();
    try {
      toggle('V3', true, at(21));
      tick(23);
      tick(24, mode !== '大盘缺失');
      if (mode === '关闭') {
        toggle('V3', false, at(24) + 100);
        toggle('V3', true, at(24) + 200);
      }
      restart();
      tick(25, true, 0, mode !== '断档');
      expect(tick(26).signals.some(s => s.strategy === 'V3')).toBe(false);
    } finally { db.close(); }
  });

  it('同分钟恢复只撤销本分钟暂记缺口，已覆盖后的缺报不重复扣分', () => {
    const { db, tick } = fixture();
    try {
      const gaps = (t: number, ready: boolean, delta = 0) =>
        tick(t, ready, delta).catalog!.find(c => c.strategyId === 'D')!.score.gaps;
      expect(gaps(21, true)).toBe(0);
      expect(gaps(22, false)).toBe(1);
      expect(gaps(23, false)).toBe(2);
      expect(gaps(23, true, 3000)).toBe(1);
      expect(gaps(23, false, 6000)).toBe(1);
      expect(gaps(25, true)).toBe(2);
    } finally { db.close(); }
  });

  it('大盘缺失逐标的分钟只计一次，正常未命中和主动停用不增加缺口', () => {
    const { db, toggle, tick } = fixture();
    try {
      const gaps = (t: number, ready: boolean, delta = 0) =>
        tick(t, ready, delta).catalog!.find(c => c.strategyId === 'A')!.score.gaps;
      expect(gaps(21, true)).toBe(0);
      expect(gaps(22, false)).toBe(1);
      expect(gaps(22, false, 3000)).toBe(1);
      expect(gaps(23, true)).toBe(1);
      toggle('A', false, at(23) + 100);
      expect(gaps(24, false)).toBe(1);
    } finally { db.close(); }
  });
});
