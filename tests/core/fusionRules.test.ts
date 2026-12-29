import { expect, it } from 'vitest';
import { advanceFusionMinute } from '../../src/core/fusionRules';
import { FusionStrategyEngine } from '../../src/core/fusionStrategyEngine';

it.each(['A', 'D'] as const)('%s 分钟推进可重复计算，不改写原仓或嵌套观察状态', (etfStrategy) => {
  const engine = new FusionStrategyEngine({ enabled: true, etfStrategy });
  const tradeDate = '2026-12-25';
  const opened = engine.recordManualEntry({
    symbol: '588000.SH', name: 'ETF', tradeDate, minuteIndex: 10, price: 1, nowMs: 0,
  });
  const cfg = opened.entryConfig!;
  const bars = [1.02, 1.01, 1.019].map((price, i) => ({
    minuteIndex: 11 + i, price, cumVolume: 100 * (12 + i), cumTurnover: 100 * (12 + i), barTurnover: 100,
  }));
  let position = opened;
  for (const bar of bars) {
    const input = {
      cfg, tradeDate, bar, bars: bars.slice(0, bar.minuteIndex - 10),
      vwap: 1, curRoll5: 1, mktCumSlope5d: null, hasPriorityExit: false,
    };
    const before = structuredClone(position);
    const next = advanceFusionMinute(position, input);
    expect(position).toEqual(before);
    expect(advanceFusionMinute(position, input)).toEqual(next);
    expect(next.exitReason).toBeNull();
    expect(next.state).not.toHaveProperty('availShares');
    expect(next.state).not.toHaveProperty('entryConfig');
    position = { ...position, ...next.state, lastEvalMinuteIndex: bar.minuteIndex };
  }
  if (etfStrategy === 'A') expect(position.surgeStartMinuteIndex).toBe(13);
  else expect(position.tracking?.probes?.map((probe) => probe.start)).toEqual([13, 13]);
});
