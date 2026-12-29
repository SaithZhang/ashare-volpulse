import {
  FusionStrategyEngine,
  computeMarketFusionContext,
  isFusionAlertEventType,
  resolveFusionSymbolStrategy,
  type FusionSymbolEvaluationInput,
} from '../../core/fusionStrategyEngine';
import { aggregateMarketTotalSeries } from '../../core/marketAggregator';
import { getShanghaiParts, LAST_MINUTE_INDEX, minuteIndexToLabel, shanghaiToTimestampMs, timestampToMinuteIndex } from '../../core/tradingClock';
import { trackPeakDrawdown } from '../../core/fusionEnhancedExit';
import { computeChangePct, resolvePrevClose } from '../../core/volumePriceQuadrant';
import { FUSION_REQUIRED_INDEX_SYMBOLS, MARKET_TOTAL_COMPONENTS, REPLAY_ALERT_PREFIX } from '../../shared/constants';
import { toAggregatorBars } from '../../shared/seriesGuards';
import type {
  FusionPositionRow,
  FusionStrategyConfig,
  IntradayBarRow,
  ObservationStrategy,
  ReplayFusionSignal,
  ReplayNativeStrategy,
  ReplayStrategyState,
  WatchlistItemRow,
} from '../../shared/types';
import { loadMarketTotalMultiDayBaseline } from '../storage/baselineLoader';
import { parseEtfSelection } from '../storage/watchlistService';
import type { AppDatabase } from '../storage/database';
import { loadMarketTotalPredictionProfile } from '../storage/predictionProfileLoader';
import { resolvePrevReplayTradeDate } from './dayReplayEngine';

interface StrategyDay {
  positions: FusionPositionRow[];
  carried: ReplayFusionSignal[];
  signals: ReplayFusionSignal[];
  warnings: Map<string, number>;
}

function pendingEntries(day?: StrategyDay): ReplayFusionSignal[] {
  if (!day) return [];
  const pending = new Map<string, ReplayFusionSignal>();
  for (const signal of [...day.carried, ...day.signals]) {
    if (signal.fusionMeta.limitBlocked) continue;
    if (signal.fusionMeta.isEntry) pending.set(signal.symbol, signal);
    else pending.delete(signal.symbol);
  }
  return [...pending.values()];
}

export function observationStep(date: string, now: number): number {
  const { dateStr, secondsOfDay } = getShanghaiParts(now);
  return date < dateStr || (date === dateStr && secondsOfDay >= 15 * 3600) ? 240
    : date > dateStr || secondsOfDay < 9.5 * 3600 ? 0
    : (timestampToMinuteIndex(now) ?? 119) + 1;
}

/** 仅从分钟行情构建独立的连续交易日模拟仓。绝不水合实盘仓位、已发规则键或用户操作。 */
export class StrategyReplay {
  private readonly days = new Map<string, StrategyDay>();
  private cacheKey = '';
  private observationKey = '';
  private current: StrategyDay | null = null;

  constructor(private readonly db: AppDatabase) {}

  invalidate(dates?: readonly string[]): void {
    this.observationKey = '';
    const first = dates?.length ? [...dates].sort()[0] : null;
    for (const date of this.days.keys()) {
      if (!first || date >= first) this.days.delete(date);
    }
  }

  /** 按需重建今天的闭合分钟。同一分钟发生补数时也重算，不把盘中半天缓存留给次日。 */
  observe(date: string, settings: FusionStrategyConfig | undefined, choice: ObservationStrategy, now: number) {
    const step = observationStep(date, now);
    this.load(date, settings, choice, step);
    return { ...this.visible(step), tradeDate: date, step };
  }

  load(date: string, settings?: FusionStrategyConfig, choice: ReplayNativeStrategy = 'current', throughStep?: number): void {
    // 在建立历史模拟仓之前选择标的与规则，不能过滤已生成的信号或沿用另一策略的隔夜仓。
    const items = this.db.getWatchlist().filter((item) => {
      const id = resolveFusionSymbolStrategy(item.symbol);
      if (choice === 'current') return id !== null;
      return id === (choice === 'stock' || choice === 'stock-trail' ? 'fusion_high_avg_ref' : 'etf_dual_t_mutex');
    });
    // 指定策略独立重演，只有“按自选设置”跟随主提醒。历史重演不受盘中切换时刻限制。
    const config = new FusionStrategyEngine({
      ...settings, enabled: true,
      stockStrategy: choice === 'stock' || choice === 'stock-trail' ? choice : settings?.stockStrategy,
      stockStrategySince: undefined,
    }).getConfig();
    const key = JSON.stringify([choice, config, throughStep === undefined ? null : date,
      items.map((item) => [item.symbol, item.name, parseEtfSelection(item).etfStrategy])]);
    if (this.cacheKey !== key) this.invalidate();
    this.cacheKey = key;
    const observationKey = throughStep === undefined ? '' : throughStep + '/' + this.db.intradayRevision;
    if (observationKey && observationKey === this.observationKey) return;
    const dates = this.db.getRecordedBarDates().filter((d) => d <= date).sort();
    if (throughStep !== undefined && !dates.includes(date)) dates.push(date);
    const open = new Set(this.db.getTradingDays(true).map((d) => d.date));
    // 每日只运行一次，上一日尚未平仓时继承引擎状态与原开仓点，包含隔夜和封板顺延。
    for (const day of dates) {
      const prev = resolvePrevReplayTradeDate(day, dates, open);
      if (day === date && throughStep !== undefined) {
        this.current = this.runDay(day, prev, items, config, choice, throughStep);
        this.observationKey = observationKey;
        return;
      }
      if (this.days.has(day)) continue;
      this.days.set(day, this.runDay(day, prev, items, config, choice));
    }
    this.current = this.days.get(date) ?? null;
  }

  visible(step: number): ReplayStrategyState {
    const day = this.current;
    if (!day) return { carried: [], signals: [], warnings: [] };
    return {
      carried: day.carried,
      signals: day.signals.filter((s) => s.minuteIndex + 1 <= step),
      warnings: [...day.warnings].filter(([, since]) => since <= step).map(([reason]) => reason),
    };
  }

  private runDay(
    tradeDate: string, prev: string | null, items: WatchlistItemRow[], config: FusionStrategyConfig,
    choice: ReplayNativeStrategy, throughStep = 240
  ): StrategyDay {
    const prior = prev ? this.days.get(prev) : undefined;
    const result: StrategyDay = {
      positions: [], carried: pendingEntries(prior), signals: [], warnings: new Map(),
    };
    const warn = (reason: string, step = 0) => {
      if (!result.warnings.has(reason)) result.warnings.set(reason, step);
    };
    if (!items.length) {
      warn(choice === 'current' ? '当前自选中没有适用的股票或 ETF'
        : choice === 'stock' || choice === 'stock-trail' ? '当前自选中没有适用的个股' : '当前自选中没有适用的 ETF');
      return result;
    }
    if (!prev || !prior) {
      warn('缺少上一交易日行情，无法建立基线');
      return result;
    }
    const engine = new FusionStrategyEngine(config);
    engine.hydrate(tradeDate, prior.positions, []);
    const series = (symbol: string) => {
      const prevClose = resolvePrevClose({ prevSeries: this.db.getIntradayBars(symbol, prev) });
      const bars = this.db.getIntradayBars(symbol, tradeDate);
      return { prevClose, byMinute: new Map(bars.map((b) => [b.minuteIndex, b])) };
    };
    const [sse50, csi1000] = FUSION_REQUIRED_INDEX_SYMBOLS.map(series);
    const useSpread = config.rl2;
    if (useSpread && (!sse50.prevClose || !csi1000.prevClose)) {
      warn('辅助指数昨收缺失，暂停开仓');
      if (!result.carried.length) return result;
    }
    const total = (date: string) => {
      const [sh, sz] = MARKET_TOTAL_COMPONENTS.map((symbol) =>
        toAggregatorBars(this.db.getIntradayBars(symbol, date))
      );
      return aggregateMarketTotalSeries(sh, sz).bars;
    };
    const prevBars = total(prev);
    const prevFullDayTurnover = prevBars.at(-1)?.minuteIndex === LAST_MINUTE_INDEX
      ? prevBars.at(-1)!.cumTurnover : null;
    if (!prevFullDayTurnover) warn('两市昨日收盘数据缺失，暂停开仓');
    const market = new Map(total(tradeDate).map((b) => [b.minuteIndex, b]));
    const todayBars: Array<(typeof prevBars)[number]> = [];
    const predictionProfile = loadMarketTotalPredictionProfile(this.db, tradeDate);
    const baseline5dBars = loadMarketTotalMultiDayBaseline(this.db, tradeDate)?.bars ?? null;
    if (!baseline5dBars) warn('缺少多日基线，无法评估午后量能出场条件');
    const stocks = items.map((item) => ({
      symbol: item.symbol, name: item.name,
      etfStrategy: choice === 'A' || choice === 'D' ? choice : parseEtfSelection(item).etfStrategy,
      ...series(item.symbol), history: [] as IntradayBarRow[],
    }));
    const change = (index: typeof sse50, t: number) =>
      computeChangePct(index.byMinute.get(t)?.price, index.prevClose);

    // 用 t 的完整分钟收价近似下一分钟首个快照。最后一根收盘后不再虚构下一分钟成交。
    for (let t = 0; t < Math.min(LAST_MINUTE_INDEX, throughStep - 1); t++) {
      const minuteIndex = t + 1;
      const step = minuteIndex + 1;
      const bar = market.get(t);
      if (bar) todayBars.push(bar);
      const marketContext = computeMarketFusionContext({
        todayBars, prevBars, prevFullDayTurnover, predictionProfile, baseline5dBars,
        minuteIndex: bar ? t : null, currentTodayCumTurnover: bar?.cumTurnover ?? null,
        sse50ChangePct: change(sse50, t), csi1000ChangePct: change(csi1000, t), config,
      });
      const entryDataReady = !!bar && !!prevFullDayTurnover &&
        (!useSpread || (marketContext.spreadPct !== null && marketContext.mktCumPctPrev !== null));
      if (!entryDataReady) warn('两市或辅助指数有缺口，缺失分钟不新开仓', step);
      const symbols: FusionSymbolEvaluationInput[] = [];
      for (const stock of stocks) {
        const cur = stock.byMinute.get(t);
        if (!cur || !(cur.price > 0) || (config.enforceLimits && !stock.prevClose)) {
          warn(stock.name + ' 分钟行情或昨收缺失，跳过缺失时段', step);
          continue;
        }
        stock.history.push(cur);
        symbols.push({
          etfStrategy: stock.etfStrategy,
          symbol: stock.symbol, name: stock.name, enabled: true, snapshotValid: true,
          price: cur.price, prevClose: stock.prevClose, minuteIndex,
          cumVolume: cur.cumVolume, cumTurnover: cur.cumTurnover, todayBars: stock.history,
        });
      }
      const [hh, mm] = minuteIndexToLabel(minuteIndex).split(':').map(Number);
      // LIVE 是纯引擎的信号计算开关，这个实例不与调度器、实盘存储或通知通道连接。
      const batch = engine.evaluate({
        mode: 'LIVE', phase: minuteIndex < 120 ? 'MORNING_SESSION' : 'AFTERNOON_SESSION',
        tradeDate, timestampMs: shanghaiToTimestampMs(tradeDate, hh, mm),
        globalStale: false, entryDataReady, marketContext, symbols,
      });
      for (const ev of batch.triggeredEvents) {
        if (!ev.fusionMeta || !isFusionAlertEventType(ev.eventType)) continue;
        result.signals.push({
          ...ev, id: -(result.signals.length + 1), isRead: true, eventType: ev.eventType,
          fusionMeta: ev.fusionMeta, message: REPLAY_ALERT_PREFIX + ' ' + ev.message,
        });
      }
    }
    result.positions = engine.getPositions();
    // 收盘后不发新信号，但最后一根的峰值要带到下一交易日。
    if (config.stockStrategy === 'stock-trail' && throughStep === 240) {
      for (const pos of result.positions) {
        if (pos.status !== 'OPEN' || !pos.entryPrice || resolveFusionSymbolStrategy(pos.symbol) !== 'fusion_high_avg_ref') continue;
        const price = stocks.find(s => s.symbol === pos.symbol)?.byMinute.get(LAST_MINUTE_INDEX)?.price;
        if (price && price > 0) trackPeakDrawdown(pos.tracking ??= {}, pos.entryPrice, price,
          pos.holdTradingDays * 240 + LAST_MINUTE_INDEX);
      }
    }
    return result;
  }
}
