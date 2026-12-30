import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { getMarketPhase, shanghaiToTimestampMs, timestampToMinuteIndex } from '../../src/core/tradingClock';
import { v3Experiments } from '../../src/main/storage/journalV3';
import { LiveJournalStore } from '../../src/main/storage/liveStrategyJournal';

const day = '2026-12-29';
const symbol = '588000.SH';
const start = shanghaiToTimestampMs(day, 9, 30, 0);
const market = { source: 'prev_day_fallback' as const, spreadPct: 0, rl2Blocked: false,
  revRl2BullBlocked: false, mktCumPctPrev: 0, mktProjJumpYi5: 0, mktCumSlope5d: 0 };

it.each([true, false])('V3 双收盘只保留实际消费的闭合分钟，不补盘后或重复帧，准时=%s', timely => {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = new LiveJournalStore(db, v3Experiments);
    for (const { id, version } of v3Experiments) {
      expect(journal.setEnabled({ strategyId: id, version, tradeDate: day, enabled: true, revision: 0 },
        start - 1000).ok).toBe(true);
    }
    const bars = Array.from({ length: 240 }, (_, minuteIndex) => ({
      minuteIndex, price: 100, barTurnover: 10000, cumVolume: (minuteIndex + 1) * 100,
      cumTurnover: (minuteIndex + 1) * 10000,
    }));
    function submit(n: number, lag = 0) {
      const timestampMs = start + (n + (n > 120 ? 90 : 0)) * 60000 + lag;
      const phase = getMarketPhase(timestampMs, [day]);
      const quote = { symbol, name: symbol, price: 100, prevClose: 100, open: 100, high: 100, low: 100,
        changeAmt: 0, changePct: 0, volumeShares: n * 100, turnover: n * 10000,
        tradeDate: day, timestampMs, source: 'tencent' as const };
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
      if (n !== 120 && n !== 240) submit(n);
      else {
        if (timely) {
          submit(n);
          submit(n);
          submit(n, 500);
        }
        submit(n, 3000);
        if (timely && n === 120) submit(n, 90 * 60000 + 1000); // 13:00:01 再见 119
      }
    }
    const expected = bars.map(b => b.minuteIndex).filter(i => timely || (i !== 119 && i !== 239));
    const runs = db.prepare('SELECT id,state FROM journal_runs').all();
    expect(runs).toHaveLength(3);
    for (const run of runs) {
      expect(JSON.parse(String(run.state)).v3.minute).toBe(timely ? 239 : 238);
      const rows = db.prepare(`SELECT json_extract(i.input,'$.closed.minuteIndex') AS m
        FROM journal_events e JOIN journal_inputs i ON i.id=e.input_id
        WHERE e.run=? AND e.kind='DECISION' ORDER BY e.id`).all(run.id);
      expect(rows.map(row => row.m)).toEqual(expected);
    }
    expect(journal.snapshot(day).signals).toEqual([]);
  } finally { db.close(); }
});
