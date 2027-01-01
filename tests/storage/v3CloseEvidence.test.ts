import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { getMarketPhase, shanghaiToTimestampMs, timestampToMinuteIndex } from '../../src/core/tradingClock';
import { v3Experiments } from '../../src/main/storage/journalV3';
import { readStrategyPerformance } from '../../src/main/storage/strategyPerformance';
import { journalExperiments, LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';

const day = '2026-12-29';
const symbol = '588000.SH';
const start = shanghaiToTimestampMs(day, 9, 30, 0);
const market = { source: 'prev_day_fallback' as const, spreadPct: 0, rl2Blocked: false,
  revRl2BullBlocked: false, mktCumPctPrev: 0, mktProjJumpYi5: 0, mktCumSlope5d: 0 };

it.each(['准时', '缺端点', '238 次先跳后齐'])('双收盘只保留实际消费分钟，不补盘后或重复帧，%s', mode => {
  const timely = mode === '准时', recover = mode === '238 次先跳后齐';
  const db = new DatabaseSync(':memory:');
  try {
    const experiments = [...v3Experiments, ...journalExperiments.filter(e => e.id === 'D')];
    const journal = new LiveJournalStore(db, experiments);
    for (const { id, version } of v3Experiments) {
      expect(journal.setEnabled({ strategyId: id, version, tradeDate: day, enabled: true, revision: 0 },
        start - 1000).ok).toBe(true);
    }
    const bars = Array.from({ length: 240 }, (_, minuteIndex) => ({
      minuteIndex, price: 100, barTurnover: 10000, cumVolume: (minuteIndex + 1) * 100,
      cumTurnover: (minuteIndex + 1) * 10000,
    }));
    function submit(n: number, lag = 0, stale = false) {
      const timestampMs = start + (n + (n > 120 ? 90 : 0)) * 60000 + lag;
      const phase = getMarketPhase(timestampMs, [day]);
      const quote = { symbol, name: symbol, price: 100, prevClose: 100, open: 100, high: 100, low: 100,
        changeAmt: 0, changePct: 0, volumeShares: n * 100, turnover: n * 10000,
        tradeDate: day, timestampMs: stale ? timestampMs - 2000 : timestampMs, source: 'tencent' as const };
      const todayBars = bars.slice(0, n);
      journal.record({ mode: 'LIVE', phase, tradeDate: day, timestampMs, globalStale: false,
        marketContext: market, entryDataReady: true,
        symbols: [{ ...quote, snapshotValid: true, enabled: true, minuteIndex: timestampToMinuteIndex(timestampMs),
          todayBars, cumVolume: quote.volumeShares, cumTurnover: quote.turnover }] },
      { ...DEFAULT_FUSION_STRATEGY_CONFIG, enabled: true },
      { observedAt: timestampMs, quotes: new Map([[symbol, quote]]), closed: new WeakSet(todayBars),
        v3Market: market, v3Ready: true });
    }
    submit(0);
    for (let n = 1; n <= 240; n++) {
      if (n !== 120 && n !== 240) {
        if (recover) submit(n, 0, true);
        submit(n, recover ? 3000 : 0);
      }
      else {
        if (timely) {
          submit(n);
          submit(n);
          submit(n, 500);
        }
        submit(n, 3000);
        if ((timely || recover) && n === 120) submit(n, 90 * 60000 + 1000); // 13:00:01 再见 119
      }
    }
    const expected = bars.map(b => b.minuteIndex).filter(i => timely || (recover && i === 119) || (i !== 119 && i !== 239));
    const runs = db.prepare('SELECT id,state,strategy FROM journal_runs').all();
    expect(runs).toHaveLength(4);
    for (const run of runs) {
      if (run.strategy !== 'D') expect(JSON.parse(String(run.state)).v3.minute).toBe(timely ? 239 : 238);
      const rows = db.prepare(`SELECT json_extract(i.input,'$.closed.minuteIndex') AS m
        FROM journal_events e JOIN journal_inputs i ON i.id=e.input_id
        WHERE e.run=? AND e.kind='DECISION' ORDER BY e.id`).all(run.id);
      expect(rows.map(row => row.m)).toEqual(expected);
    }
    const snapshot = journal.snapshot(day, start + 330 * 60000);
    expect(snapshot.signals).toEqual([]);
    if (recover) {
      const versions = experiments.map(e => ({ strategyId: e.id, version: e.version }));
      const report = readStrategyPerformance(db, { symbol, versions, period: 'today', mode: 'common' }, day);
      expect(db.prepare(`SELECT count(*) n FROM journal_events WHERE kind='SKIP'
        AND json_extract(details,'$.missed')=1`).get()?.n).toBe(238 * 4);
      expect.soft(snapshot.summaries.map(s => s.gaps)).toEqual([0, 0, 0, 0]);
      expect.soft(snapshot.catalog!.map(c => c.score.gaps)).toEqual([0, 0, 0, 0]);
      expect.soft(report.commonMinutes).toBe(239);
      expect(report.rows.map(r => r.gaps)).toEqual([0, 0, 0, 0]);
    }
  } finally { db.close(); }
});
