import { getShanghaiParts } from '../../../core/tradingClock';
import type { ApplyMainStrategyRequest } from '../../../shared/mainStrategy';
import type {
  FusionStrategyConfig, MarketDashboardState, MonitorConfig, WatchlistItemRow, WatchlistThresholdOverride,
} from '../../../shared/types';

export type Snapshot = { config: MonitorConfig; rows: WatchlistItemRow[] };
export type StrategyChange =
  | { request: ApplyMainStrategyRequest }
  | { patch: { enabled: boolean } | { etfReverseEnabled: boolean } | { preset: FusionStrategyConfig['preset'] } }
  | { symbol: string; fusionEnabled: boolean };

export function strategyReadOnly(market: MarketDashboardState) {
  const journal = market.liveStrategyJournal;
  return !!market.status.replay || market.status.tradeDate !== getShanghaiParts(Date.now()).dateStr ||
    !!journal && (journal.readOnly !== false || journal.tradeDate !== market.status.tradeDate);
}

function fields(row: WatchlistItemRow): WatchlistThresholdOverride {
  const value = JSON.parse(row.customThresholdsJson ?? '{}');
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('标的配置异常，请刷新核对');
  return value;
}

// 普通阈值 IPC 替换整组阈值。保存和重置都以最新开关为准，ETF 版本与生效时间由原服务保留。
export async function saveOrdinaryThresholds(row: WatchlistItemRow, payload: WatchlistThresholdOverride | null) {
  const current = (await window.api.getWatchlist()).find(item => item.symbol === row.symbol);
  function ordinary(item: WatchlistItemRow) {
    const { fusionEnabled, etfStrategy, etfStrategySince, ...thresholds } = fields(item);
    return JSON.stringify(thresholds);
  }
  if (!current || ordinary(current) !== ordinary(row)) throw Error('自选阈值已变化，请重新打开');
  const { fusionEnabled } = fields(current);
  return window.api.updateWatchlistItem({
    symbol: row.symbol,
    customThresholds: typeof fusionEnabled === 'boolean' ? { ...payload, fusionEnabled } : payload,
  });
}

export async function saveStrategyChange(change: StrategyChange, snapshot: Snapshot,
  context: MarketDashboardState, active: () => boolean) {
  const [market, config, rows] = await Promise.all([
    window.api.getMarketState(), window.api.getMonitorConfig(), window.api.getWatchlist(),
  ]);
  const scope = (items: WatchlistItemRow[]) =>
    JSON.stringify(items.map(r => [r.symbol, r.customThresholdsJson]).sort());
  if (!active() || !market || strategyReadOnly(market) || strategyReadOnly(context) ||
      market.status.mode !== context.status.mode || market.status.tradeDate !== context.status.tradeDate ||
      config.alertsEnabled !== snapshot.config.alertsEnabled || !config.fusionStrategy ||
      JSON.stringify(config.fusionStrategy) !== JSON.stringify(snapshot.config.fusionStrategy) ||
      scope(rows) !== scope(snapshot.rows)) {
    return { ok: false, message: '交易状态或配置已变化' };
  }
  if ('request' in change) return window.api.applyMainStrategy(change.request);
  if ('patch' in change) {
    await window.api.updateMonitorConfig({ fusionStrategy: change.patch });
  } else {
    const row = rows.find(item => item.symbol === change.symbol);
    if (!row) return { ok: false, message: '标的已移除' };
    await window.api.updateWatchlistItem({
      symbol: row.symbol, customThresholds: { ...fields(row), fusionEnabled: change.fusionEnabled },
    });
  }
  return { ok: true, message: '已保存，等待行情同步' };
}
