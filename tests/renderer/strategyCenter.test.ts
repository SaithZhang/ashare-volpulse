import { describe, expect, it } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG } from '../../src/core/fusionStrategyEngine';
import { getShanghaiParts } from '../../src/core/tradingClock';
import { configPositions, inheritedSymbols, journalRule, strategyReadOnly, symbolStrategy } from '../../src/renderer/src/detail/StrategyCenter';
import type { JournalCatalogItem } from '../../src/shared/liveStrategyJournal';
import type { MarketDashboardState, WatchlistItemRow } from '../../src/shared/types';

const config = { ...DEFAULT_FUSION_STRATEGY_CONFIG, etfStrategy: 'D', stockStrategy: 'stock-trail' } as const;
const row = { symbol: '588000.SH', name: '测试', alertEnabled: false, sortOrder: 0,
  customThresholdsJson: '{"etfStrategy":"A","fusionEnabled":false,"cooldownMinutes":9}' };
const item = (strategyId: string, version = '1') => ({
  strategyId, version, source: '原生', scope: 'etf',
} as JournalCatalogItem);

describe('策略配置中心', () => {
  it('列表合计跨日主仓和静默，手工改价不重复，变更只锁主仓', () => {
    const { symbol } = row;
    const tradeDate = '2026-12-30';
    const state = {
      status: { tradeDate },
      intradayBook: { trades: [{ edited: true, entry: { symbol, tradeDate: '2026-12-29', fusionMeta: { etfStrategy: 'A' } } }], gaps: [] },
      fusion: { positions: [{ symbol, status: 'OPEN' }, { symbol: '600000.SH', status: 'OPEN' }] },
      liveStrategyJournal: { tradeDate, signals: [], positions: [
        { symbol, status: 'OPEN', strategy: 'D', version: '1' }, { symbol, status: 'CLOSED' },
      ] },
    } as unknown as MarketDashboardState;
    const result = configPositions(state);
    expect(result.complete).toBe(true);
    expect(result.counts.get(symbol)).toBe(2);
    expect(result.counts.get('600000.SH')).toBe(1);
    expect(result.lockedMain([symbol])).toBe('1 笔主提醒旧仓锁定。');
    expect(configPositions({ ...state, liveStrategyJournal: undefined }).complete).toBe(false);
    const missing = configPositions({ status: state.status } as MarketDashboardState);
    expect(missing.complete).toBe(false);
    expect(missing.lockedMain([symbol])).toContain('未知');
  });

  it('全局 D、单只 A，不混用普通告警和单只做 T 开关', () => {
    expect(symbolStrategy(row, config)).toMatchObject({ next: 'A', override: 'A', enabled: false });
    for (const customThresholdsJson of [null, '{', '{"etfStrategy":"V3"}']) {
      expect(symbolStrategy({ ...row, customThresholdsJson }, config)).toMatchObject({ next: 'D', override: null, enabled: true });
    }
    expect(symbolStrategy({ ...row, symbol: '600000.SH' }, config)).toMatchObject({ next: 'stock-trail', override: null });
  });

  it('按作用域冻结去重排序的继承集合，包含暂停标的，排除覆盖和不适用标的', () => {
    const paused = { ...row, symbol: '159915.SZ', customThresholdsJson: '{"fusionEnabled":false}' };
    const inherited = { ...row, customThresholdsJson: null };
    const stock = { ...row, symbol: '600000.SH' };
    const rows: WatchlistItemRow[] = [row, paused, paused, stock, stock, { ...row, symbol: '000001.SZ' }, { ...row, symbol: 'UNKNOWN' }];
    const before = inheritedSymbols(rows, config, 'etf');
    expect(before).toEqual(['159915.SZ']);
    expect(inheritedSymbols(rows, config, 'stock')).toEqual(['000001.SZ', '600000.SH']);
    rows[0] = inherited;
    expect(inheritedSymbols(rows, config, 'etf')).toEqual(['159915.SZ', '588000.SH']);
    expect(inheritedSymbols([inherited], config, 'etf')).not.toEqual(before);
    expect(before).toEqual(['159915.SZ']);
  });

  it('当日盘后复盘模式与真实回放分离，历史日禁止修改', () => {
    const state = { status: { tradeDate: getShanghaiParts(Date.now()).dateStr, mode: 'REPLAY' } } as MarketDashboardState;
    expect(strategyReadOnly(state)).toBe(false);
    expect(strategyReadOnly({ ...state, status: { ...state.status, replay: { active: true } } } as MarketDashboardState)).toBe(true);
    expect(strategyReadOnly({ ...state, status: { ...state.status, tradeDate: '2000-01-01' } })).toBe(true);
  });

  it('区分七版规则、适用路径和未知版本，不复用同名旧参数', () => {
    for (const id of ['stock', 'stock-trail', 'A']) expect(journalRule(item(id), config)).toContain('4830a8f');
    expect(journalRule(item('D'), config)).toContain('45 / 60 分钟，反 T 仅 60');
    for (const [id, stop] of [['V3', 175], ['V3-BULL', 150], ['V3-Bear', 150]] as const) {
      const text = journalRule(item(id, 'd7508da-1'), config);
      expect(text).toContain('普通 A 止损 ' + stop);
      expect(text).toContain('200 bp');
    }
    for (const id of ['V3', 'D', 'extra']) expect(journalRule(item(id, 'future'), config)).toContain('未提供');
  });
});
