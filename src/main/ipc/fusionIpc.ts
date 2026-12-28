import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  formatFusionPrice,
  resolveFusionSymbolStrategy,
} from '../../core/fusionStrategyEngine';
import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import {
  SIMULATED_ALERT_PREFIX,
  isAShareStockSymbol,
  isExchangeFundSymbol,
} from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type {
  AlertEventInput,
  FusionAlertMeta,
  FusionPositionRow,
  FusionTradeSide,
} from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册 Fusion 做 T 持仓管理、手动登记、模拟弹窗测试与弹窗关闭 IPC */
export function registerFusionIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.FUSION_GET_POSITIONS, (): FusionPositionRow[] => {
    if (!runtime.database) return [];
    return runtime.database.getFusionPositions();
  });

  ipcMain.handle(
    IPC_CHANNELS.FUSION_CLEAR_POSITION,
    (_event, symbol: string): FusionPositionRow[] => {
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (runtime.scheduler) {
        const rows = runtime.scheduler.clearFusionPosition(normalized);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      runtime.database.deleteFusionPosition(normalized);
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_RECORD_MANUAL_ENTRY,
    (_event, symbol: string, price: number, side?: FusionTradeSide): FusionPositionRow[] => {
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new Error('开仓价格必须为大于 0 的有效数字');
      }
      const strategyId = resolveFusionSymbolStrategy(normalized);
      if (strategyId === null) {
        throw new Error('仅支持对沪深 A 股个股或场内 ETF 登记做 T 持仓');
      }
      const resolvedSide: FusionTradeSide = side === 'REV' ? 'REV' : 'FWD';
      if (resolvedSide === 'REV' && strategyId !== 'etf_dual_t_mutex') {
        throw new Error('反T卖开仅适用于场内ETF，个股仅支持正T买入');
      }

      if (runtime.scheduler) {
        const rows = runtime.scheduler.recordManualFusionEntry(normalized, price, resolvedSide);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      const nowMs = Date.now();
      const tradeDate = getShanghaiParts(nowMs).dateStr;
      const isEtf = strategyId === 'etf_dual_t_mutex';
      const watchlistName =
        runtime.database.getWatchlist().find((w) => w.symbol.toUpperCase() === normalized)?.name ??
        normalized;
      runtime.database.upsertFusionPosition({
        symbol: normalized,
        name: watchlistName,
        status: 'OPEN',
        side: resolvedSide,
        availShares: resolvedSide === 'REV' ? 0 : 1,
        frozenShares: resolvedSide === 'FWD' && isEtf ? 1 : 0,
        settlementDate: tradeDate,
        entryDate: tradeDate,
        entryMinuteIndex: timestampToMinuteIndex(nowMs) ?? 0,
        entryPrice: price,
        entryDayMaxPrice: price,
        entryDayMinPrice: price,
        holdTradingDays: 0,
        lastEvalDate: tradeDate,
        lastEvalMinuteIndex: timestampToMinuteIndex(nowMs),
        refHigh: price,
        seenPullback: false,
        troughSinceHigh: price,
        inSurge: false,
        surgeStartMinuteIndex: null,
        surgeMaxPrice: null,
        surgeVolSum: 0,
        surgeVolCount: 0,
        seenAboveVwap: resolvedSide === 'FWD',
        belowVwapCount: 0,
        refLow: price,
        seenBounce: false,
        peakSinceLow: price,
        inDipRetest: false,
        retestStartMinuteIndex: null,
        retestMinPrice: null,
        retestVolSum: 0,
        retestVolCount: 0,
        seenBelowVwap: resolvedSide === 'REV',
        aboveVwapCount: 0,
        pendingExitReason: null,
        entriesTodayDate: tradeDate,
        entriesTodayCount: resolvedSide === 'FWD' ? 1 : 0,
        revEntriesTodayCount: resolvedSide === 'REV' ? 1 : 0,
        updatedAt: nowMs,
      });
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_SIMULATE_ALERT,
    (_event, action: 'BUY' | 'SELL', symbol?: string, side?: FusionTradeSide) => {
      if (runtime.replayEngine) {
        throw new Error('回放模式下禁止触发模拟做 T 弹窗，防止写入实盘告警库。');
      }
      if (!runtime.alertDispatcher) {
        throw new Error('AlertDispatcher is not initialized.');
      }
      if (action !== 'BUY' && action !== 'SELL') {
        throw new Error(`Invalid fusion action: ${String(action)}`);
      }
      const tradeSide: FusionTradeSide = side === 'REV' ? 'REV' : 'FWD';
      const watchlist = runtime.database?.getWatchlist() ?? [];
      let targetSym = symbol?.trim().toUpperCase() || '';
      if (!targetSym) {
        if (tradeSide === 'REV') {
          targetSym =
            watchlist.find((w) => isExchangeFundSymbol(w.symbol))?.symbol.toUpperCase() ??
            '588000.SH';
        } else {
          targetSym =
            watchlist.find((w) => isAShareStockSymbol(w.symbol))?.symbol.toUpperCase() ??
            '603986.SH';
        }
      }
      const targetName =
        watchlist.find((w) => w.symbol.toUpperCase() === targetSym)?.name ??
        (tradeSide === 'REV' ? '科创50ETF' : '兆易创新');
      const isEtf = isExchangeFundSymbol(targetSym);
      const nowMs = Date.now();
      const { dateStr } = getShanghaiParts(nowMs);
      const minuteIndex = timestampToMinuteIndex(nowMs) ?? 30;
      const cfg =
        runtime.monitorSettingsStore?.load().fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;

      const isEntry = tradeSide === 'REV' ? action === 'SELL' : action === 'BUY';
      const strategyId = tradeSide === 'REV' || isEtf ? 'etf_dual_t_mutex' : 'fusion_high_avg_ref';
      const triggerPrice = isEtf ? 1.125 : 88.6;
      const vwap = isEtf ? (tradeSide === 'REV' ? 1.131 : 1.12) : 88.15;
      const entryPrice = isEtf
        ? tradeSide === 'REV'
          ? 1.142
          : 1.108
        : 87.3;
      const stopLossPrice =
        tradeSide === 'REV'
          ? triggerPrice * (1 - cfg.revStopLoss)
          : isEntry
            ? triggerPrice * (1 + cfg.stopLoss)
            : entryPrice * (1 + cfg.stopLoss);

      let ruleSummary: string;
      let invalidation: string;
      let msg: string;
      if (tradeSide === 'REV' && isEntry) {
        ruleSummary = '放量砸盘(0.78→1.68x) + 跌破均价线 + 大盘预测斜率 -160亿';
        invalidation = `涨破 ${formatFusionPrice(stopLossPrice, targetSym)}（+2%）防卖飞买回（模拟演练）`;
        msg = `${SIMULATED_ALERT_PREFIX} ETF反T卖开 ${formatFusionPrice(triggerPrice, targetSym)}（防卖飞 ${formatFusionPrice(stopLossPrice, targetSym)}）`;
      } else if (tradeSide === 'REV') {
        ruleSummary = '反T·二次回踩缩量未新低（模拟演练）';
        invalidation = '买回底仓后当日 T+1 冻结，次日开盘恢复可用';
        msg = `${SIMULATED_ALERT_PREFIX} 反T·二次回踩缩量未新低 ${formatFusionPrice(triggerPrice, targetSym)}（差价 +1.49%）`;
      } else if (isEntry) {
        ruleSummary = '缩转放(0.82→1.62x) + 站上均价线 + 大盘预测斜率 +185亿';
        invalidation = `跌破 ${formatFusionPrice(stopLossPrice, targetSym)}（-2%）硬止损`;
        msg = `${SIMULATED_ALERT_PREFIX} 买入触发 ${formatFusionPrice(triggerPrice, targetSym)}（止损 ${formatFusionPrice(stopLossPrice, targetSym)}）`;
      } else {
        ruleSummary = 'T1·二次冲高缩量未新高（模拟演练）';
        invalidation = 'T 出来的利润不存在卖飞，平仓后等待下次合格信号';
        msg = `${SIMULATED_ALERT_PREFIX} T1·二次冲高缩量未新高 ${formatFusionPrice(triggerPrice, targetSym)}（浮盈 +1.49%）`;
      }

      const meta: FusionAlertMeta = {
        action,
        preset: cfg.preset,
        strategyId,
        tradeSide,
        isEntry,
        triggerPrice,
        vwap,
        etfRoll5: isEntry ? 1.62 : 0.88,
        mktProjJumpYi5: tradeSide === 'REV' ? (isEntry ? -160 : 95) : isEntry ? 185 : -140,
        spreadPct: tradeSide === 'REV' ? -0.32 : isEntry ? 0.48 : -0.35,
        exitReason: isEntry
          ? null
          : tradeSide === 'REV'
            ? 'REV_T1_NO_NEW_LOW'
            : 'ACT15_T1_NO_NEW_HIGH',
        entryPrice: isEntry ? triggerPrice : entryPrice,
        unrealizedPct: isEntry ? 0 : 1.49,
        stopLossPrice,
        limitBlocked: false,
        ruleSummary,
        invalidation,
      };

      const simEvent: AlertEventInput = {
        symbol: targetSym,
        name: targetName,
        tradeDate: dateStr,
        minuteIndex,
        eventType: action === 'BUY' ? 'FUSION_BUY' : 'FUSION_SELL',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: null,
        fusionMeta: meta,
        message: msg,
        createdAt: nowMs,
      };

      const dispatched = runtime.alertDispatcher.dispatch(simEvent, { isSimulated: true });
      if (cfg.popupWindowEnabled !== false) {
        runtime.windowManager?.showFusionPopup(dispatched);
      }
      return dispatched;
    }
  );

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_DISMISS, (_event, alertId?: number) => {
    runtime.windowManager?.dismissFusionPopup(
      typeof alertId === 'number' && Number.isFinite(alertId) ? alertId : undefined
    );
  });

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_GET_QUEUE, () => {
    return runtime.windowManager?.getFusionPopupQueue() ?? [];
  });
}
