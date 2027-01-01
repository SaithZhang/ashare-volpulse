import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { claimReset, journalRows, LiveJournalPanel } from '../../src/renderer/src/detail/LiveJournalPanel';
import { JournalManager } from '../../src/renderer/src/detail/JournalManager';
import { defaultSizes } from '../../src/shared/intradayTrades';
import type { MarketDashboardState } from '../../src/shared/types';
import { recordedSignal } from '../replay/recordedSignal';

const tradeDate = '2026-12-30';
const createdAt = Date.parse(tradeDate + 'T13:11:04+08:00');
const symbol = '600176.SH';
const name = '中国巨石';
const entry = { ...recordedSignal({ isEntry: true, triggerPrice: 25.38, stockStrategy: 'stock-trail',
  stopLossPrice: 24.87, ruleSummary: '主笔测试原因' }), tradeDate, symbol, name, createdAt, minuteIndex: 131 };
const identity = { symbol, name, runId: 'run-a', version: '1', strategy: 'stock' as const };
function fixture() {
  return {
    status: { mode: 'REPLAY', tradeDate, phase: 'POST_CLOSE' },
    watchlist: [{ symbol, todaySeries: [{ tradeDate, price: 25.53, cumVolume: 100, minuteIndex: 239 }] }],
    intradayBook: { signals: [entry], trades: [{ entry }], gaps: [] },
    liveStrategyJournal: { tradeDate, warnings: [], summaries: [], positions: [
      { ...identity, entryAt: createdAt - 86400000, entryPrice: 25.33, status: 'OPEN', positionId: 'p', side: 'REV' },
    ], signals: [{ ...entry, ...identity, fusionMeta: { ...entry.fusionMeta, ruleSummary: '另一笔原因' } }] },
  } as unknown as MarketDashboardState;
}
const render = (market: MarketDashboardState) => renderToStaticMarkup(createElement(LiveJournalPanel, { market, sizes: defaultSizes }));

const managerView = (market: MarketDashboardState) => renderToStaticMarkup(createElement(JournalManager,
  { journal: market.liveStrategyJournal!, rules: () => '策略库' }));

describe('盘中实录首屏', () => {
  it('按原提示估值，末分钟优先于盘后残留快照，主提醒与同股跨日反 T 独立', () => {
    const market = fixture();
    market.watchlist[0].quote = { tradeDate, price: 30 } as NonNullable<typeof market.watchlist[number]['quote']>;
    const html = render(market);
    for (const text of ['中国巨石', '600176', 'A+#4249', '正T · 待卖出 S', 'B 25.38', '12/30 13:11:04',
      '现价 25.53', '末分钟 14:59', '100股', '+15.00 元', '保护 24.87', '观察 A 原版 · v1',
      '12/29 13:11:04', '反T · 待买回 B', 'S 25.33', '-20.00 元', '主笔测试原因', '当日分时与提示点']) {
      expect(html).toContain(text);
    }
    expect(html).toContain('<title>13:11:04 B 25.38 主笔测试原因</title>');
    expect(html).not.toContain('另一笔原因');
    expect(html).not.toContain('确认重置此笔');
    expect(html).not.toContain('-5.00 元');
  });

  it('主笔与观察笔分别绑定原始身份，未确认、重复和过期都拒绝', () => {
    const market = fixture();
    const rows = journalRows(market);
    const main = rows[0].target!;
    const other = rows[1].target!;
    expect(main).toEqual({ entryId: entry.id, symbol, entryAt: createdAt });
    expect(other).toEqual({ runId: 'run-a', positionId: 'p' });
    const sent = new Set<string>();
    expect(claimReset(rows, main, '', sent)).toBe(false);
    expect(claimReset(rows, other, JSON.stringify(main), sent)).toBe(false);
    expect(claimReset(rows, main, JSON.stringify(main), sent)).toBe(true);
    expect(claimReset(rows, main, JSON.stringify(main), sent)).toBe(false);
    market.liveStrategyJournal!.positions[0].positionId = 'new';
    expect(claimReset(journalRows(market), other, JSON.stringify(other), sent)).toBe(false);
    market.intradayBook!.trades[0].edited = true;
    expect(journalRows(market)[0].target).toBeUndefined();
  });

  it('缺价不估值，已重置和中止不留在未平仓，换日不展示旧快照', () => {
    const market = fixture();
    market.status.stale = true;
    expect(render(market)).not.toContain('+15.00');
    market.liveStrategyJournal!.positions[0].status = 'RESET';
    market.intradayBook!.trades[0].canceled = true;
    expect(journalRows(market)).toEqual([]);
    market.liveStrategyJournal!.tradeDate = '2026-12-29';
    expect(render(market)).toContain('未收到当日并行观察记录');
    market.status.replay = { active: true } as NonNullable<typeof market.status.replay>;
    expect(render(market)).toBe('');
    expect(journalRows(market)).toEqual([]);
  });

  it('按选中版本汇总跨日反 T 及中止，不借用其他版本或缺失价格', () => {
    const market = fixture();
    delete market.intradayBook;
    const positions = market.liveStrategyJournal!.positions;
    const open = positions[0];
    open.stopLossPrice = 26.12;
    positions.push(
      { ...open, positionId: 'closed', status: 'CLOSED', endPrice: 25.1 },
      { ...open, positionId: 'reset', status: 'RESET', endAt: createdAt },
      { ...open, positionId: 'other', runId: 'version2', version: '2', status: 'CLOSED', endPrice: 23 },
    );
    const html = render(market);
    for (const text of ['跨日按整笔', '已平 1 笔', '+23.00 元', '未平 1 笔', '-20.00 元', '保护 26.12', '中止 1 笔'])
      expect(html).toContain(text);
    expect(html).not.toContain('+233.00');
    positions[1].endPrice = null;
    market.status.stale = true;
    expect(render(market)).not.toContain('0.00 元');
    expect(render(market)).not.toContain('+23.00');
  });

  it('实时报价携带时点，过期快照不以历史分钟冒充现价', () => {
    const market = fixture();
    market.status.mode = 'LIVE';
    market.watchlist[0].quote = { tradeDate, price: 25.4, timestampMs: createdAt, volumeShares: 1000 } as NonNullable<typeof market.watchlist[number]['quote']>;
    market.status.lastUpdatedAt = createdAt;
    expect(render(market)).toContain('+2.00 元');
    market.status.lastUpdatedAt += 61000;
    expect(render(market)).toContain('缺价或陈旧');
    expect(render(market)).not.toContain('+15.00');
  });

  it('按注册展示名区分同名观察，未知策略保留原 ID，旧 ETF 标签不变', () => {
    const market = fixture();
    const p = market.liveStrategyJournal!.positions[0];
    Object.assign(p, { strategy: 'custom-X', displayName: '自定义策略' });
    expect(render(market)).toContain('观察 自定义策略 · v1');
    Object.assign(p, { displayName: ' ' });
    expect(render(market)).toContain('观察 custom-X · v1');
    expect(render(market)).not.toContain('ETF custom-X');
    for (const strategy of ['A', 'D']) {
      Object.assign(p, { strategy });
      expect(render(market)).toContain('观察 ETF ' + strategy + ' · v1');
    }
  });

  it('缺主账本仍可查看并行记录和缺口，不借用主提醒原因', () => {
    const market = fixture();
    delete market.intradayBook;
    market.liveStrategyJournal!.warnings.push('观察中断');
    expect(render(market)).toContain('观察中断');
    expect(render(market)).toContain('另一笔原因');
    expect(render(market)).toContain('未收到主提醒账本');
  });
});

describe('并行策略管理与前向成绩', () => {
  function snapshot() {
    const market = fixture();
    const journal = market.liveStrategyJournal!;
    journal.readOnly = false;
    journal.catalog = ['1','2','3','Bull','Bear'].map((version, i) => ({
      strategyId: 'mixed', version, displayName: '观察实验', source: '仅 588000',
      scope: 'etf', enabled: i === 0, revision: 7, openCount: i === 1 ? 1 : 0,
      status: i === 0 ? 'ENABLED' : i === 1 ? 'EXIT_ONLY' : i === 2 ? 'UNAVAILABLE' : 'DISABLED',
      score: { closedCount: i === 0 ? 1 : 0, resetCount: 2, realized: i === 0 ? 35 : null,
        floating: i === 1 ? -17 : null, gaps: null },
    }));
    journal.positions = journal.catalog.map(item => ({ ...journal.positions[0], strategy: item.strategyId,
      runId: 'r' + item.version, version: item.version, displayName: item.displayName }));
    return market;
  }
  it('盯盘不提供策略写开关，策略库单独显示各版本金额', () => {
    const html = render(snapshot());
    expect(html).not.toContain('role="switch"');
    expect(html).toContain('aria-label="记录策略与版本"');
    const manager = managerView(snapshot());
    expect(manager.match(/role="switch"/g)).toHaveLength(5);
    for (const s of ['+35.00','-17.00','仅 588000','只平不开','总开关未知','非成交','2 / —','vBull','vBear'])
      expect(manager).toContain(s);
    expect(manager).not.toContain('+15.00');
    expect(manager).toMatch(/v3 允许新开" disabled/);
  });
  it('实时观察缺本轮报价时不沿用自选缓存伪造零浮盈', () => {
    const market = fixture();
    delete market.intradayBook;
    market.status.mode = 'LIVE';
    market.status.lastUpdatedAt = createdAt;
    market.watchlist[0].quote = { tradeDate, price: 25.33, timestampMs: createdAt, volumeShares: 1000 } as NonNullable<typeof market.watchlist[number]['quote']>;
    const j = market.liveStrategyJournal!;
    j.readOnly = false;
    j.monitorEnabled = true;
    j.catalog = [];
    j.summaries = [{ ...identity, joinedAt: createdAt, observedAt: createdAt, quoteAt: null, status: 'PAUSED',
      reason: '标的已暂停', minuteIndex: 131, gaps: 1 }];
    expect(render(market)).toContain('标的已暂停');
    expect(render(market)).toContain('缺价或陈旧');
    expect(render(market)).not.toContain('0.00 元');
    j.summaries[0].quoteAt = createdAt;
    j.summaries[0].status = 'ACTIVE';
    expect(render(market)).toContain('0.00 元');
    market.status.lastUpdatedAt += 57000;
    expect(render(market)).not.toContain('0.00 元');
  });

  it('历史或无明确写权限时禁用所有版本开关，总开关闭合时不标正在追踪', () => {
    const market = snapshot();
    for (const flag of [true, undefined]) {
      market.liveStrategyJournal!.readOnly = flag;
      expect(managerView(market).match(/允许新开" disabled/g)).toHaveLength(5);
    }
    market.liveStrategyJournal!.readOnly = false;
    market.fusion = { enabled: false, symbolStates: {} } as NonNullable<MarketDashboardState['fusion']>;
    market.liveStrategyJournal!.monitorEnabled = true;
    expect(managerView(market)).toContain('做 T 总开关已开');
    market.liveStrategyJournal!.monitorEnabled = false;
    expect(managerView(market)).toContain('已关，暂停开平仓');
  });
});

describe('V3 闭合分钟和跨日成本', () => {
  it.each([
    ['A', '普通', 0, 1, '09:31', '09:32'],
    ['B', '低开', 119, 120, '11:30', '13:01'],
    ['C', '急跌', 238, 239, '14:59', '15:00'],
  ] as const)('%s 悬浮和详情使用闭合分钟，记录时间独立', (source, name, signalMinuteIndex, minuteIndex, start, end) => {
    const market = fixture();
    const s = market.liveStrategyJournal!.signals[0];
    s.execution = { source, signalDate: tradeDate, signalMinuteIndex, minuteIndex, reason: '分支原因' };
    expect(render(market)).not.toContain('模拟执行');
    delete market.intradayBook;
    const html = render(market);
    const label = source + ' ' + name + ' · 信号 ' + start + ' → 模拟执行 ' + end;
    expect(html.split(label)).toHaveLength(3);
    expect(html).toContain('<title>' + label + ' B 25.38 分支原因 · 到达 13:11:04</title>');
    expect(html).toContain('translate(' + (22 + minuteIndex * 2.4) + ' ');
    expect(html).toContain('B·' + source);
  });

  it('跨日卖出保留日期及原价，未核成本同时遮蔽已平和未平金额，其他版本正常', () => {
    const market = fixture();
    delete market.intradayBook;
    const j = market.liveStrategyJournal!;
    const p = j.positions[0];
    p.basisDate = tradeDate;
    expect(render(market)).toContain('S 25.33（折算）');
    p.basisUnknown = true;
    p.stopLossPrice = 26.99;
    j.positions.push({ ...p, positionId: 'closed', status: 'CLOSED', endPrice: 25.1, endAt: createdAt });
    j.signals[0] = { ...j.signals[0], positionId: 'closed', eventType: 'FUSION_SELL',
      fusionMeta: { ...entry.fusionMeta, action: 'SELL', isEntry: false, triggerPrice: 25.1 },
      execution: { source: 'C', signalDate: '2026-12-29', signalMinuteIndex: 239, minuteIndex: 0, reason: '退出' } };
    j.catalog = ['1', '2'].map(version => ({ strategyId: 'stock', version, displayName: '策略', scope: 'stock',
      source: '测试', revision: 1, enabled: true, status: 'ENABLED', openCount: 1,
      score: { closedCount: 1, resetCount: 0, realized: version === '1' ? 23 : 77, floating: -20, gaps: 0 } }));
    const html = render(market);
    expect(html).toContain('跨日成本待核');
    expect(html).toContain('信号 2026-12-29 15:00 → 模拟执行 09:31 S 25.10');
    expect(html).toContain('S 25.33');
    expect(html).toContain('12/29 13:11:04');
    expect(html).not.toContain('26.99');
    expect(html).not.toContain('+23.00');
    expect(html).not.toContain('0.00 元');
    expect(html).not.toContain('-20.00');
    expect(managerView(market).split('-20.00')).toHaveLength(2);
    expect(managerView(market)).toContain('+77.00');
  });
});

describe('A 工作台边界', () => {
  it('手工跟踪只出现一次，无原始提示时没有 B/S 或可中止目标', () => {
    const market = fixture();
    delete market.liveStrategyJournal;
    market.fusion = { symbolStates: {}, positions: [
      { symbol, name, status: 'OPEN', side: 'FWD', entryDate: tradeDate, entryPrice: 25.38, entryMinuteIndex: 131 },
    ] } as unknown as NonNullable<MarketDashboardState['fusion']>;
    expect(journalRows(market)).toHaveLength(1);
    market.intradayBook!.trades[0].edited = true;
    expect(journalRows(market)).toHaveLength(1);
    delete market.intradayBook;
    expect(journalRows(market)[0].target).toBeUndefined();
    const html = renderToStaticMarkup(createElement(LiveJournalPanel, { market, sizes: defaultSizes, positions: true }));
    expect(html).toContain('手工或缺记录');
    expect(html).toContain('登记价');
    expect(html).not.toContain('data-signal');
    expect(html).not.toContain('中止此笔');
    expect(html).toContain('主提醒手工管理');
  });

  it('均价异常不拉伸分时，旧交易日不画点，缺价无收益百分比', () => {
    const market = fixture();
    const bar = market.watchlist[0].todaySeries[0];
    bar.cumTurnover = bar.cumVolume * 1000;
    expect(render(market)).not.toContain('均价');
    bar.cumTurnover = bar.cumVolume * 25.4;
    expect(render(market)).toContain('均价');
    expect(render(market)).toContain('+0.59%');
    market.intradayBook!.signals = [{ ...entry, tradeDate: '2026-12-29' }];
    market.status.stale = true;
    const html = render(market);
    expect(html).not.toContain('data-signal');
    expect(html).not.toContain('+0.59%');
  });

  it('同一静默请求若对应两个标的，拒绝歧义中止', () => {
    const market = fixture();
    const positions = market.liveStrategyJournal!.positions;
    positions.push({ ...positions[0], symbol: '588000.SH' });
    const rows = journalRows(market);
    const target = rows[1].target!;
    expect(rows[1].key).not.toBe(rows[2].key);
    expect(claimReset(rows, target, JSON.stringify(target), new Set())).toBe(false);
  });
});

describe('全宽临时持仓', () => {
  const list = (market: MarketDashboardState) => renderToStaticMarkup(createElement(LiveJournalPanel, {
    market, sizes: { stock: 200, etf: 5000 }, positions: true, selection: { symbol: '588000.SH', lane: '' },
  }));
  it('忽略外部选股，使用模拟数量和正确方向，缺价与待核成本不估值', () => {
    const market = fixture();
    const html = list(market);
    for (const text of ['未平仓 2','历史记录 0','全部标的','200股','+30.00 元','-40.00 元','+0.59%','-0.79%'])
      expect(html).toContain(text);
    for (const text of ['自选与记录','desk-signals','中止此笔','当日分时与提示点']) expect(html).not.toContain(text);
    market.liveStrategyJournal!.positions[0].basisUnknown = true;
    expect(list(market)).not.toContain('-40.00 元');
    expect(list(market)).toContain('跨日成本待核');
    market.status.stale = true;
    expect(list(market)).not.toContain(' 元');
    market.liveStrategyJournal!.tradeDate = '2025-01-01';
    expect(list(market)).toContain('数据不全');
    expect(list(market)).toContain('未平仓 1');
    market.status.replay = { active:true } as NonNullable<typeof market.status.replay>;
    expect(list(market)).toBe('');
  });

  it('历史只读，区分缺口、中止和已平，定位平仓信号', () => {
    const market = fixture();
    market.intradayBook!.trades = [
      { entry, canceled: true },
      { entry: { ...entry, id: 22 }, canceled: true, resetAt: createdAt },
      { entry: { ...entry, id: 23 }, exit: { ...entry, id: 24 } },
    ];
    Object.assign(market.liveStrategyJournal!.positions[0], { status:'RESET', endPrice:99 });
    const history = journalRows(market, true);
    expect(history.map(r => r.ended?.status)).toEqual(['记录缺口','已中止','已平仓','已中止']);
    expect(history.every(r => !r.target)).toBe(true);
    expect(history[2].signalId).toBe(24);
    expect(history[3].ended?.price).toBeNull();
    expect(render(market)).toContain('中止 1 笔');
    expect(list(market)).toContain('历史记录 4');
  });
});

it('同步仓同一行情分列主 D 成本毛浮盈和前收后成绩，待核时仍可对账', () => {
  const market = fixture();
  const code = '588000.SH';
  market.intradayBook = undefined;
  market.watchlist[0].symbol = code;
  market.watchlist[0].todaySeries[0].price = 1.315;
  const j = market.liveStrategyJournal!;
  j.signals = [];
  Object.assign(j.positions[0], { symbol: code, strategy: 'D', side: 'FWD', entryPrice: 1.294,
    stopLossPrice: 1.268, syncBasis: 1.311 });
  const html = render(market);
  for (const text of ['主 D 成本 1.294','计分基准 1.311','持仓毛浮盈','+210.00 元','同步后成绩','+40.00 元'])
    expect(html).toContain(text);
  j.positions[0].basisUnknown = true;
  expect(render(market)).toContain('+210.00 元');
  expect(render(market)).not.toContain('+40.00 元');
});
