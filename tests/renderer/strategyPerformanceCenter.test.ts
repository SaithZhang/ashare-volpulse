import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { performanceOptions, PerformanceResults, StrategyPerformanceCenter } from '../../src/renderer/src/detail/StrategyPerformanceCenter';
import type { StrategyPerformanceReport } from '../../src/shared/strategyPerformance';
import type { MarketDashboardState } from '../../src/shared/types';

const date = '2026-12-30';
const symbol = '588000.SH';
const baseline = { strategyId: 'D', version: '1' };
function marketFixture() {
  return {
    status: { tradeDate: date }, watchlist: [{ symbol: '600176.SH', name: '股票' }, { symbol, name: '基金' }],
    liveStrategyJournal: {
      catalog: ['A', 'D', 'V3', 'V3-BULL', 'V3-Bear', 'stock', 'stock-trail'].map(strategyId => ({
        strategyId, version: '1', scope: strategyId.startsWith('stock') ? 'stock' : 'etf',
        source: '任意显示文案', symbols: strategyId.startsWith('V3') ? [symbol] : undefined,
      })),
      positions: [], summaries: [],
    },
  } as unknown as MarketDashboardState;
}
const render = (market: MarketDashboardState) => renderToStaticMarkup(createElement(StrategyPerformanceCenter, { market }));
const results = (report: StrategyPerformanceReport) => renderToStaticMarkup(createElement(PerformanceResults, { report }));
const report: StrategyPerformanceReport = {
  baseline, symbol, asOf: date, dates: [date], mode: 'common', commonMinutes: 45, tickSize: .001,
  costs: { quantity: 2000, commissionRate: .00025, minimumCommission: 5, sellRate: 0, slippageTicks: 2 },
  warnings: ['样本不足'], rows: [{
    ...baseline, minutes: 45, execution: '前向', gaps: 2, resets: 1, closedCount: 1, openCount: 0, overnightCount: 1,
    gross: 65, net: 55, cost: 10, incrementalNet: -12, hold: 90, vsHold: -12, vsBaseline: 0,
    winRate: 1, profitLossRatio: null, minuteNet: null, floating: null,
    maxDrawdown: 35, soldEarly: null, giveback: null, maxFloatingLoss: 20, days: [], trades: [], warnings: ['待核'],
  }],
};

describe('跨日成绩中心', () => {
  it('不访问 IPC 即可展示 588000 的 D 和三个 V3，区分其他模拟', () => {
    const html = render(marketFixture());
    expect(html).toContain('value="588000.SH" selected');
    expect(html.match(/checked=""/g)).toHaveLength(3);
    for (const text of ['D @1', 'V3 @1', 'V3-BULL', 'V3-Bear', '前向模拟', '不含主提醒、历史回算或真实成交',
      '近5日', '近20日', '自选', '共同有效样本', '查询成绩']) expect(html).toContain(text);
    expect(html).not.toContain('stock-trail');
  });
  it('按标的过滤，回放与交易日未就绪时不展示查询入口', () => {
    const m = marketFixture();
    m.watchlist.pop();
    expect(render(m)).toContain('stock-trail');
    expect(render(m)).not.toContain('V3');
    m.status.tradeDate = null;
    expect(render(m)).not.toContain('查询成绩');
    m.status.replay = {} as NonNullable<typeof m.status.replay>;
    expect(render(m)).toContain('回放期间不可查询');
  });
  it('目录使用结构化范围，实际历史记录可越过当前限制且按标的去重', () => {
    const m = marketFixture();
    const other = '510300.SH';
    m.watchlist[0].symbol = other;
    const catalog = m.liveStrategyJournal!.catalog!;
    catalog[0].source = '仅 588000.SH';
    catalog.push({ ...catalog[0], strategyId: '限定', symbols: [symbol] },
      { ...catalog[0], strategyId: '退役', status: 'UNAVAILABLE' });
    const before = performanceOptions(m, [], other);
    expect(before.candidates.map(v => v.strategyId)).toEqual(['A', 'D']);
    const old = { symbol: other, strategyId: 'V3', version: '1' };
    const after = performanceOptions(m, [old, old, { ...old, ...baseline }, { ...old, strategyId: '退役' },
      { symbol, strategyId: '其他标的', version: '1' }], other);
    expect(after.defaults).toEqual(before.defaults);
    expect(after.candidates.filter(v => v.historical).map(v => v.strategyId)).toEqual(['V3', '退役']);
    expect(after.candidates).toHaveLength(4);
  });
  it('没有自选仍可查历史，已移出标的只默认选择有记录的版本', () => {
    const m = marketFixture();
    m.watchlist = [];
    expect(render(m)).toContain('查历史标的与版本');
    const old = { symbol, strategyId: 'D', version: '0' };
    const only = performanceOptions(m, [old, old], '');
    expect(only.symbols.get(symbol)).toBe('历史');
    expect(only.preferred).toEqual({ strategyId: 'D', version: '0', historical: true });
    expect(only.defaults).toEqual([]);
    const mixed = performanceOptions(m, [old, { symbol, ...baseline }], symbol);
    expect(mixed.defaults).toEqual([{ ...baseline, historical: false }]);
    expect(mixed.preferred).toEqual(mixed.defaults[0]);
  });
  it('当前日志中已退役的版本标历史且不默认勾选', () => {
    const m = marketFixture();
    m.liveStrategyJournal!.summaries = [{ symbol, strategy: 'D', version: '0' }] as NonNullable<MarketDashboardState['liveStrategyJournal']>['summaries'];
    const html = render(m);
    expect(html).toContain('D @0 · 历史');
    expect(html.match(/checked=""/g)).toHaveLength(3);
  });
  it('平仓日整笔与区间增量并列，费用、缺口、待核和回撤可见', () => {
    const html = results(report);
    for (const text of ['+55.00', '-12.00', '35.00', '缺口 2', '中止 1', '待核', '样本不足', '万分之2.5', '2 跳']) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain('-102.00');
  });
  it('不将缺失收益显示为零，原口径提示不可比', () => {
    const html = results({ ...report, mode: 'native', rows: [{ ...report.rows[0], net: null, incrementalNet: null, vsBaseline: null }] });
    expect(html).toContain('不宜直接排名');
    expect(html).toContain('—');
    expect(html).not.toContain('>0.00<');
    expect(results({ ...report, rows: [], commonMinutes: 0, dates: [] })).toContain('无共同有效样本');
  });
});
