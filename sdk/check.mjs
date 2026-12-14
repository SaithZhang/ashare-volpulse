// 在普通 Node 进程中从分发目录导入，验证 SDK 不依赖 Electron 或桌面配置。
import assert from 'node:assert/strict';
import {
  aggregateMarketTotalSeries, AlertEngine, buildPredictionProfile, evaluateEnergy,
  evaluateEnergySeries, upstreamMinuteLabelToIndex,
} from '../dist/sdk/index.mjs';

assert.deepEqual(['09:30', '09:31', '11:30', '13:00', '13:01', '15:00', '15:01']
  .map(upstreamMinuteLabelToIndex), [null, 0, 119, null, 120, 239, null]);
const points = (step) => Array.from({ length: 240 }, (_, minuteIndex) =>
  ({ minuteIndex, cumTurnover: (minuteIndex + 1) * step }));
const prevSeries = aggregateMarketTotalSeries(points(2), points(3)).bars;
const todaySeries = aggregateMarketTotalSeries(points(3), points(7)).bars;
const predictionProfile = buildPredictionProfile([{ bars: prevSeries }]);
const series = evaluateEnergySeries({ todaySeries, prevSeries, predictionProfile });
assert.equal(series.length, 240);
assert.equal(series[120].windowMultiple, 2);
assert.equal(series[120].slope, 0);
assert.equal(series[239].predictedFullDayTurnover, 2400);
const missing = aggregateMarketTotalSeries(points(2), points(3).slice(0, 239));
assert.deepEqual(missing.missingSzMinutes, [239]);
const metrics = evaluateEnergy({ todaySeries, prevSeries: missing.bars, minuteIndex: 239 });
assert.equal(metrics.volumeState, 'UNAVAILABLE');
assert.equal(new AlertEngine().evaluate({ metrics, degraded: missing.degraded }).skipReason, 'DEGRADED');
console.log('VolPulse SDK smoke passed');
