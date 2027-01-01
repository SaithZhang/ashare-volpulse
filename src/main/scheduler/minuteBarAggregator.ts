import { getShanghaiParts, timestampToMinuteIndex, minuteIndexToLabel, type CybScopeGroup, type MarketPhase } from '../../core';
import { getCybScopeGroup } from '../../shared/seriesGuards';
import type { AuctionSnapshotRow, IntradayBarRow, QuoteSnapshot } from '../../shared/types';
import {
  SEC_09_25,
  SEC_09_26,
  SEC_11_30,
  resolveSnapshotMinute,
  type PendingMinuteBar,
  type SchedulerMarketStore,
} from './schedulerHelpers';

// 迟到报价只可修订同一根已有实时观察的分钟。保留两次原始观察供账本核验。
interface Observation {
  quoteAt: number;
  receivedAt: number;
  price: number;
  volume: number;
  turnover: number;
  source: QuoteSnapshot['source'];
}
export interface MinuteEvidence {
  first: Observation;
  late?: Observation;
}

export interface MinuteBarPersistenceSink {
  upsertIntradayBars(bars: readonly IntradayBarRow[]): void;
  upsertAuctionSnapshot(snapshot: AuctionSnapshotRow): void;
}

export interface MinuteBarAggregatorOptions {
  store: SchedulerMarketStore;
  persistence: MinuteBarPersistenceSink;
  customCybScopeGroup?: CybScopeGroup;
  isStopped?: () => boolean;
  onDirtyTradeDate?: (tradeDate: string) => void;
}

/**
 * 盘中分钟闭合聚合与 09:25 集合竞价落盘器：
 * - 负责 09:25–09:29 集合竞价终态锚点捕获与落盘
 * - 负责连续竞价分钟切换闭合、11:30/15:00 收盘点立即落盘
 * - 严格保证缺少紧邻上一分钟或首分钟缺少 09:25 锚点时 barTurnover 保持 null（绝不跨缺口伪造单分钟增量）
 * - 拦截 399006.SZ 与昨日基线口径不一致的快照写入 intraday_bars
 */
export class MinuteBarAggregator {
  private readonly store: SchedulerMarketStore;
  private readonly persistence: MinuteBarPersistenceSink;
  private readonly isStopped: () => boolean;
  private readonly onDirtyTradeDate?: (tradeDate: string) => void;
  // 仅原始聚合对象有来源凭证。SQLite 重载、回补替换的同分钟对象不能触发静默开仓。
  readonly receivedBars = new WeakSet<object>();
  readonly evidence = new WeakMap<object, MinuteEvidence>();
  private readonly pendingBars = new Map<string, PendingMinuteBar>();
  private customCybScopeGroup: CybScopeGroup;

  constructor(options: MinuteBarAggregatorOptions) {
    this.store = options.store;
    this.persistence = options.persistence;
    this.customCybScopeGroup = options.customCybScopeGroup ?? 'custom';
    this.isStopped = options.isStopped ?? (() => false);
    this.onDirtyTradeDate = options.onDirtyTradeDate;
  }

  updateCustomCybScopeGroup(group: CybScopeGroup): void {
    this.customCybScopeGroup = group;
  }

  clearPendingBars(): void {
    this.pendingBars.clear();
  }

  getPendingBar(symbol: string): PendingMinuteBar | undefined {
    return this.pendingBars.get(symbol);
  }

  ingestSnapshots(params: {
    snapshots: ReadonlyMap<string, QuoteSnapshot>;
    displayTradeDate: string | null;
    nowMs: number;
    phase: MarketPhase;
    receivedAt?: number;
  }): void {
    const { snapshots, displayTradeDate, nowMs, phase, receivedAt = nowMs } = params;
    const { secondsOfDay: nowSecOfDay } = getShanghaiParts(nowMs);

    const received = getShanghaiParts(receivedAt);
    if (receivedAt < nowMs || received.dateStr !== getShanghaiParts(nowMs).dateStr) return;
    const current = timestampToMinuteIndex(receivedAt);
    const atEdge = resolveSnapshotMinute(receivedAt)?.elapsedSeconds === 60;
    for (const [symbol, snap] of snapshots) {
      const latest = this.store.latestSnapshots.get(symbol);
      if (snap.symbol !== symbol || !Number.isFinite(snap.timestampMs) || snap.timestampMs > receivedAt ||
          getShanghaiParts(snap.timestampMs).dateStr !== snap.tradeDate ||
          (latest && latest.timestampMs > snap.timestampMs)) continue;
      if (latest && current !== null && latest.timestampMs === snap.timestampMs &&
          (latest.price !== snap.price || latest.turnover !== snap.turnover || latest.volumeShares !== snap.volumeShares)) continue;
      const resolvedMinute = resolveSnapshotMinute(snap.timestampMs);
      // 收盘整秒与前一分钟共用索引，不能拿盘内旧报冒充端点。
      if (atEdge && resolvedMinute?.elapsedSeconds !== 60) continue;
      this.store.latestSnapshots.set(symbol, snap);

      if (!displayTradeDate || snap.tradeDate !== displayTradeDate) {
        continue;
      }

      // 仅在 09:25–09:29 集合竞价间隙捕获开盘集合竞价并落盘 auction_snapshots
      // 允许 09:25 期间随终态修正更新；冷门股 09:26 后真实零成交也允许落盘 0
      if (phase === 'AUCTION_GAP') {
        const snapParts = getShanghaiParts(snap.timestampMs);
        if (snapParts.secondsOfDay >= SEC_09_25) {
          const existingAuction = this.store.todayAuctions.get(symbol);
          const shouldRecord =
            (!existingAuction && (snap.turnover > 0 || nowSecOfDay >= SEC_09_26)) ||
            (existingAuction !== undefined && snap.turnover > existingAuction.auctionTurnover);
          if (shouldRecord && !this.isStopped()) {
            const auction = {
              openPrice: snap.open > 0 ? snap.open : snap.price,
              auctionTurnover: snap.turnover,
            };
            this.store.todayAuctions.set(symbol, auction);
            this.persistence.upsertAuctionSnapshot({
              symbol,
              tradeDate: displayTradeDate,
              openPrice: auction.openPrice,
              auctionTurnover: auction.auctionTurnover,
              capturedAt: nowMs,
            });
            this.onDirtyTradeDate?.(displayTradeDate);
          }
        }
      }

      // 399006.SZ 禁止将与昨日基线不同口径的快照写入 intraday_bars（防止污染当日序列）
      if (symbol === '399006.SZ') {
        const prevGroup = getCybScopeGroup(
          this.store.prevBars.get(symbol)?.[0]?.source,
          this.customCybScopeGroup
        );
        const snapGroup = getCybScopeGroup(snap.source, this.customCybScopeGroup);
        if (prevGroup && snapGroup && prevGroup !== snapGroup) {
          continue;
        }
      }

      // 连续竞价阶段维护分钟聚合并在分钟闭合时落盘 intraday_bars（含 11:30:xx / 15:00:xx 收盘延迟推送）
      if (!resolvedMinute) continue;

      const { minuteIndex, elapsedSeconds } = resolvedMinute;
      if (elapsedSeconds === 60) {
        // 完全相同的终态补抓保留原对象和接收时刻。修订值仍落行情，不继承凭据。
        const closed = this.store.todayBars.get(symbol)?.find(b => b.minuteIndex === minuteIndex);
        const proof = closed && this.evidence.get(closed);
        if (closed && proof && (proof.late ?? proof.first).quoteAt === snap.timestampMs &&
            closed.source === snap.source && closed.price === snap.price &&
            closed.cumVolume === snap.volumeShares && closed.cumTurnover === snap.turnover) continue;
      }
      const prevPending = this.pendingBars.get(symbol);
      const prior = prevPending && this.evidence.get(prevPending);
      const observation = { quoteAt: snap.timestampMs, receivedAt, price: snap.price,
        volume: snap.volumeShares, turnover: snap.turnover, source: snap.source };
      const onTime = current === minuteIndex && received.dateStr === displayTradeDate &&
        (elapsedSeconds !== 60 || timestampToMinuteIndex(snap.timestampMs) === current);
      let proof: MinuteEvidence | undefined;
      if (onTime) {
        if (prior && prevPending?.minuteIndex === minuteIndex && snap.timestampMs <= prior.first.quoteAt) continue;
        proof = { first: observation };
      } else {
        // 腾讯有逐标的时间。仅允许下一分钟开头、报价年龄 ≤5 秒的同源尾部更新。
        // 午收终态只留给 13:00 的新帧，15:00 后补抓永远不产生实时凭据。
        const lunch = elapsedSeconds === 60 && minuteIndex === 119 && received.secondsOfDay <= SEC_11_30 + 5;
        const adjacent = elapsedSeconds !== 60 && current === minuteIndex + 1;
        const first = prior?.first;
        if ((adjacent || lunch) && first && !prior.late && prevPending?.minuteIndex === minuteIndex &&
            received.dateStr === displayTradeDate && receivedAt - snap.timestampMs <= 5000 &&
            snap.source === 'tencent' && first.source === snap.source &&
            snap.timestampMs > first.quoteAt && receivedAt > first.receivedAt &&
            [first.price, first.volume, first.turnover, snap.price, snap.volumeShares, snap.turnover]
              .every(x => Number.isFinite(x) && x > 0) &&
            ((snap.volumeShares > first.volume && snap.turnover > first.turnover) ||
              (lunch && snap.price === first.price && snap.volumeShares === first.volume && snap.turnover === first.turnover))) {
          proof = { first, late: observation };
        }
        // 旧报价不能单独建柱或冲掉原观察。收盘补抓仍按原流程落行情。
        if (!proof && elapsedSeconds !== 60) continue;
      }
      if (prevPending && prevPending.minuteIndex > minuteIndex) continue;
      if (prevPending && prevPending.minuteIndex < minuteIndex) {
        this.persistClosedPendingBar(symbol, prevPending, displayTradeDate);
      }

      const nextPending: PendingMinuteBar = {
        minuteIndex,
        price: snap.price,
        cumVolume: snap.volumeShares,
        cumTurnover: snap.turnover,
        source: snap.source,
      };
      if (proof) this.evidence.set(nextPending, proof);
      this.pendingBars.set(symbol, nextPending);

      // 11:30 或 15:00 闭合点立即落盘
      if (elapsedSeconds === 60) {
        this.persistClosedPendingBar(symbol, nextPending, displayTradeDate);
        this.pendingBars.delete(symbol);
      }
    }
  }

  persistClosedPendingBar(
    symbol: string,
    pending: PendingMinuteBar,
    displayTradeDate: string | null
  ): void {
    if (!displayTradeDate || this.isStopped()) return;

    const existing = this.store.todayBars.get(symbol) ?? [];
    const prevBar = existing.find((b) => b.minuteIndex === pending.minuteIndex - 1);
    const auction = this.store.todayAuctions.get(symbol);

    let barTurnover: number | null;
    if (prevBar) {
      barTurnover = Math.max(0, pending.cumTurnover - prevBar.cumTurnover);
    } else if (pending.minuteIndex === 0 && auction) {
      barTurnover = Math.max(0, pending.cumTurnover - auction.auctionTurnover);
    } else {
      // 缺少紧邻上一分钟（如休眠唤醒、盘中中途启动且补齐尚未完成）或首分钟缺少 09:25 竞价锚点时，
      // 保持 null，绝不将跨多分钟乃至半天的累计成交额伪造进单根 1m 增量柱
      barTurnover = null;
    }

    const bar: IntradayBarRow = {
      symbol,
      tradeDate: displayTradeDate,
      minuteIndex: pending.minuteIndex,
      minuteStr: minuteIndexToLabel(pending.minuteIndex),
      price: pending.price,
      cumVolume: pending.cumVolume,
      cumTurnover: pending.cumTurnover,
      barTurnover,
      source: pending.source,
    };

    this.persistence.upsertIntradayBars([bar]);
    const proof = this.evidence.get(pending);
    if (proof) {
      this.receivedBars.add(bar);
      this.evidence.set(bar, proof);
    }
    this.onDirtyTradeDate?.(displayTradeDate);

    const idx = existing.findIndex((b) => b.minuteIndex === bar.minuteIndex);
    const updated = [...existing];
    if (idx >= 0) {
      updated[idx] = bar;
    } else {
      updated.push(bar);
      updated.sort((a, b) => a.minuteIndex - b.minuteIndex);
    }
    this.store.todayBars.set(symbol, updated);
  }

  flushAllPendingBars(displayTradeDate: string | null): void {
    for (const [symbol, pending] of this.pendingBars) {
      this.persistClosedPendingBar(symbol, pending, displayTradeDate);
    }
    this.pendingBars.clear();
  }
}
