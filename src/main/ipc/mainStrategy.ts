import { isDeepStrictEqual } from 'node:util';
import { getShanghaiParts } from '../../core/tradingClock';
import { isExchangeFundSymbol } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { ApplyMainStrategyRequest } from '../../shared/mainStrategy';
import { parseEtfSelection } from '../storage/watchlistService';
import type { MainIpcContext } from './types';

const stale = { ok: false, message: '配置已变化，请刷新后重新预览' };
const invalid = { ok: false, message: '不支持该策略选择' };
const unchanged = { ok: true, message: '配置未变化' };

/** 同步核验和提交，中间不让出事件循环。只使用主进程读回的配置生成变更。 */
export function applyMainStrategy({ runtime }: MainIpcContext, request: ApplyMainStrategyRequest) {
  const { scheduler, monitorSettingsStore: store, watchlistService: watchlist } = runtime;
  const state = scheduler?.getLatestState();
  const status = state?.status;
  if (!scheduler || !store || runtime.replayEngine || runtime.isCleanupInProgress ||
      !status?.tradeDate || status.replay || state?.liveStrategyJournal?.readOnly ||
      status.tradeDate !== request?.tradeDate ||
      status.tradeDate !== getShanghaiParts(Date.now()).dateStr) {
    return { ok: false, message: '回放、历史日或调度未就绪，无法切换主提醒' };
  }
  const fusion = store.load().fusionStrategy;
  if (!fusion || !isDeepStrictEqual(fusion, request.expectedFusion)) return stale;
  const { scope, choice } = request;
  if (scope === 'symbol') {
    if (!watchlist || typeof request.symbol !== 'string' || !isExchangeFundSymbol(request.symbol) ||
        (choice !== 'A' && choice !== 'D' && choice !== null)) return invalid;
    const row = watchlist.list().find(item => item.symbol === request.symbol);
    if (!row || row.customThresholdsJson !== request.expectedThresholdsJson) return stale;
    if ((parseEtfSelection(row).etfStrategy ?? null) === choice) return unchanged;
    watchlist.update({ symbol: row.symbol, etfStrategy: choice });
  } else {
    if (scope === 'stock' && (choice === 'stock' || choice === 'stock-trail')) {
      if (fusion.stockStrategy === choice) return unchanged;
    } else if (scope === 'etf' && (choice === 'A' || choice === 'D')) {
      if (fusion.etfStrategy === choice) return unchanged;
    } else return invalid;

    const next = store.update({ fusionStrategy: scope === 'stock'
      ? { stockStrategy: choice } : { etfStrategy: choice } });
    // 只传变更版本及其生效时间，不重复应用反 T 开关，也不启动额外行情刷新。
    const saved = next.fusionStrategy!;
    scheduler.updateFusionStrategy(scope === 'stock'
      ? { stockStrategy: saved.stockStrategy, stockStrategySince: saved.stockStrategySince }
      : { etfStrategy: saved.etfStrategy, etfStrategySince: saved.etfStrategySince });
    runtime.windowManager?.broadcast(IPC_CHANNELS.MONITOR_CONFIG_UPDATED, next);
  }
  return { ok: true, message: '已保存，后续新仓使用新选择，已有持仓沿用开仓规则' };
}
