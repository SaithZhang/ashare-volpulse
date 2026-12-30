import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { claimReset, journalRows, LiveJournalPanel } from '../../src/renderer/src/detail/LiveJournalPanel';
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
