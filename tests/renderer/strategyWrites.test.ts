import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FUSION_STRATEGY_CONFIG as fusionStrategy } from '../../src/core/fusionStrategyEngine';
import { getShanghaiParts } from '../../src/core/tradingClock';
import { saveOrdinaryThresholds, saveStrategyChange } from '../../src/renderer/src/detail/strategyWrites';
import type { MarketDashboardState, MonitorConfig } from '../../src/shared/types';

const tradeDate = getShanghaiParts(Date.now()).dateStr;
const market = { status: { tradeDate, mode: 'LIVE' } } as MarketDashboardState;
const symbol = '588000.SH';
const fields = { priceAbove: 2, cooldownMinutes: 9, etfStrategy: 'D', etfStrategySince: 123, fusionEnabled: false };
const row = { symbol, name: '测试', sortOrder: 0, alertEnabled: false, customThresholdsJson: JSON.stringify(fields) };
const snapshot = { rows: [row], config: { alertsEnabled: true, fusionStrategy } as MonitorConfig };
function setup() {
  const api = {
    getMarketState: vi.fn(async () => market), getMonitorConfig: vi.fn(async () => snapshot.config),
    getWatchlist: vi.fn(async () => snapshot.rows), updateWatchlistItem: vi.fn(), updateMonitorConfig: vi.fn(),
    applyMainStrategy: vi.fn(async () => ({ ok: true })), setJournalEnabled: vi.fn(),
  };
  vi.stubGlobal('window', { api });
  return api;
}
afterEach(() => vi.unstubAllGlobals());

describe('策略配置写入范围', () => {
  it('单只只改开关，保留普通阈值、ETF 版本与生效时间', async () => {
    const api = setup();
    await saveStrategyChange({ symbol, fusionEnabled: true }, snapshot, market, () => true);
    expect(api.updateWatchlistItem).toHaveBeenCalledExactlyOnceWith({ symbol, customThresholds: { ...fields, fusionEnabled: true } });
    expect(api.updateMonitorConfig).not.toHaveBeenCalled();
    expect(api.applyMainStrategy).not.toHaveBeenCalled();
    expect(api.setJournalEnabled).not.toHaveBeenCalled();
  });

  it('普通阈值保存与恢复均保留最新单只开关，无版本写入；阈值并发修改则拒绝', async () => {
    const api = setup();
    const old = { ...row, customThresholdsJson: JSON.stringify({ priceAbove: 2, cooldownMinutes: 9, fusionEnabled: true }) };
    await saveOrdinaryThresholds(old, { priceBelow: 1 });
    await saveOrdinaryThresholds(old, null);
    expect(api.updateWatchlistItem.mock.calls).toEqual([
      [{ symbol, customThresholds: { priceBelow: 1, fusionEnabled: false } }],
      [{ symbol, customThresholds: { fusionEnabled: false } }],
    ]);
    await expect(saveOrdinaryThresholds({ ...row, customThresholdsJson: null }, null)).rejects.toThrow('已变化');
    expect(api.updateWatchlistItem).toHaveBeenCalledTimes(2);
  });

  it('版本切换交给原 IPC，其他全局修改只传目标字段', async () => {
    const api = setup();
    const request = { tradeDate, expectedFusion: fusionStrategy, scope: 'symbol', symbol,
      expectedThresholdsJson: row.customThresholdsJson, choice: null } as const;
    await saveStrategyChange({ request }, snapshot, market, () => true);
    expect(api.applyMainStrategy).toHaveBeenCalledExactlyOnceWith(request);
    for (const patch of [{ enabled: false }, { etfReverseEnabled: false }, { preset: 'same_freq' }] as const) {
      await saveStrategyChange({ patch }, snapshot, market, () => true);
      expect(api.updateMonitorConfig).toHaveBeenLastCalledWith({ fusionStrategy: patch });
    }
    expect(api.updateMonitorConfig).toHaveBeenCalledTimes(3);
    expect(api.updateWatchlistItem).not.toHaveBeenCalled();
    expect(api.setJournalEnabled).not.toHaveBeenCalled();
  });

  it('离开页面、回放、只读、交易日变化、版本或阈值过期均不写', async () => {
    const api = setup();
    const attempt = async (active = true) => expect((await saveStrategyChange(
      { symbol, fusionEnabled: true }, snapshot, market, () => active)).ok).toBe(false);
    await attempt(false);
    for (const changed of [{ status: { ...market.status, replay: {} } }, { liveStrategyJournal: { tradeDate, readOnly: true } },
      { status: { tradeDate: '2000-01-01' } }]) {
      api.getMarketState.mockResolvedValueOnce({ ...market, ...changed } as MarketDashboardState);
      await attempt();
    }
    api.getMonitorConfig.mockResolvedValueOnce({ ...snapshot.config, fusionStrategy: { ...fusionStrategy, etfStrategySince: 1 } });
    await attempt();
    api.getWatchlist.mockResolvedValueOnce([{ ...row, customThresholdsJson: '{}' }]);
    await attempt();
    expect(api.updateWatchlistItem).not.toHaveBeenCalled();
    expect(api.updateMonitorConfig).not.toHaveBeenCalled();
    expect(api.applyMainStrategy).not.toHaveBeenCalled();
    expect(api.setJournalEnabled).not.toHaveBeenCalled();
  });
});
