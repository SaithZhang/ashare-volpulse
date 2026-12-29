import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StrategyViewSwitch } from '../../src/renderer/src/detail/StrategyComparePanel';
import { comparisonRow, defaults, exitComparison, replaceChoice, validPair } from '../../src/renderer/src/detail/strategyComparison';
import type { StrategyComparison, SymbolEnergySnapshot } from '../../src/shared/types';
import { recordedSignal } from '../replay/recordedSignal';

const item = { symbol: '510300.SH', todaySeries: [] } as unknown as SymbolEnergySnapshot;
const buy = recordedSignal({ isEntry: true, triggerPrice: 3.123 });
const sell = { ...recordedSignal({ action: 'SELL', isEntry: false, triggerPrice: 3.128 }), minuteIndex: 129 };
const fast = { ...sell, minuteIndex: 122, fusionMeta: { ...sell.fusionMeta, triggerPrice: 3.121 } };
const data: StrategyComparison = {
  step: 123, tradeDate: buy.tradeDate, plugins: [], markers: [], warnings: [],
  native: {
    A: { carried: [], signals: [buy, sell], warnings: [] },
    D: { carried: [], signals: [buy, fast], warnings: [] },
  },
};

describe('多策略对照', () => {
  it.each([false, true])('两种模式都保留入口，当前视图高亮 (comparing=%s)', comparing => {
    const html = renderToStaticMarkup(createElement(StrategyViewSwitch, { comparing, onChange: () => {} }));
    expect(html).toContain(`aria-pressed="${!comparing}">单策略</button>`);
    expect(html).toMatch(new RegExp(`aria-pressed="${comparing}"[^>]*>多策略对照</button>`));
    expect(html).not.toContain('disabled');
  });

  it('盘中和复盘默认保留实际提醒列，个股依次对照 A 与 A+#4249，ETF 依次对照 D 与 A', () => {
    const stock = { ...item, symbol: '002463.SZ' };
    expect(comparisonRow(stock, defaults, data, []).lanes.map(l => l.name))
      .toEqual(['实际提醒', 'A 原版', 'A+#4249']);
    expect(comparisonRow(item, defaults, data, []).lanes.map(l => l.name))
      .toEqual(['实际提醒', '策略 D', '策略 A']);
  });

  it('按标的类型独立选取，选中另一列会交换，存储异常不接受重复、跨类型或实际提醒', () => {
    expect(replaceChoice(defaults.stock, 0, 'stock-trail')).toEqual(['stock-trail', 'stock']);
    expect(validPair(['D', 'plugin:test'], 'etf')).toBe(true);
    expect(validPair(['stock', 'stock'], 'stock')).toBe(false);
    expect(validPair(['stock', 'A'], 'etf')).toBe(false);
    expect(validPair(['A', 'recorded'], 'etf')).toBe(false);
  });

  it('截断未来信号、跳过封板，分歧只比较模拟列，价差保留负号', () => {
    const blocked = { ...fast, fusionMeta: { ...fast.fusionMeta, limitBlocked: true } };
    const row = comparisonRow(item, defaults, data, [sell, blocked, buy]);
    expect(row.lanes.map(l => l.points.map(p => p.side))).toEqual([['B'], ['B', 'S'], ['B']]);
    expect(row.difference).toBe(true);
    const later = comparisonRow(item, defaults, { ...data, step: 130 }, [buy]);
    expect(later.difference).toBe(false);
    expect(exitComparison(later)).toContain('早卖 7 分钟 · 信号价差 -0.007 元');
    expect(comparisonRow(item, defaults, { ...data, step: 0 }, [buy]).lanes.every(l => !l.points.length)).toBe(true);
  });

  it('隔夜反 T 与空仓有分歧，隔夜点不画进今天，回补后解除分歧', () => {
    const rev = recordedSignal({ action: 'SELL', isEntry: true, tradeSide: 'REV' });
    const close = recordedSignal({ action: 'BUY', isEntry: false, tradeSide: 'REV' });
    const d = { ...data, native: {
      A: { carried: [{ ...rev, tradeDate: '2026-11-24' }], signals: [close], warnings: [] },
      D: { carried: [], signals: [], warnings: [] },
    }};
    const before = comparisonRow(item, defaults, { ...d, step: 120 }, []);
    expect(before.difference).toBe(true);
    expect(before.lanes[2].carry).toBe(-1);
    expect(before.lanes[2].points).toHaveLength(0);
    expect(comparisonRow(item, defaults, d, []).difference).toBe(false);
  });
});
