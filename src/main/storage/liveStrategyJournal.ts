import type { MinuteEvidence } from '../scheduler/minuteBarAggregator';
import { initJournalBars, recordJournalBars } from './journalBars';
import { cancelV3Order, evaluateV3, resetV3, v3Experiments, type V3Fill, type V3State } from './journalV3';
import parameters from './journalV3.parameters.json';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG, FusionStrategyEngine, resolveFusionSymbolStrategy, sanitizeFusionStrategyConfig,
  type FusionMarketContext, type FusionEvaluationBatchInput, type FusionSymbolEvaluationInput,
} from '../../core/fusionStrategyEngine';
import { minuteIndexToLabel, shanghaiToTimestampMs, getElapsedSecondsInMinute, getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import type { AlertEventInput, CollectorStatus, SymbolEnergySnapshot, FusionPositionRow, FusionStrategyConfig, StockStrategy, QuoteSnapshot } from '../../shared/types';
import type {
  JournalCatalogItem, SetJournalEnabledRequest, JournalIdentity, JournalPosition, JournalSignal, JournalSummary, LiveStrategyJournal,
  ResetStrategyPositionRequest, ResetStrategyPositionResult,
} from '../../shared/liveStrategyJournal';

type Parameters = Partial<Omit<FusionStrategyConfig, 'stockStrategy' | 'etfStrategy' |
  'stockStrategySince' | 'etfStrategySince' | 'enabled' | 'popupWindowEnabled' | 'etfReverseEnabled' | 'preset'>>;

export type JournalExperiment = {
  readonly id: string;
  readonly defaultEnabled?: boolean;
  readonly source?: string;
  readonly displayName: string;
  readonly version: string;
} & (
  | { scope: 'fusion_high_avg_ref'; native: StockStrategy; parameters?: Parameters }
  | { scope: 'etf_dual_t_mutex'; native: 'A'; parameters?: Parameters }
  // 原生 D 始终使用固定参数，不接受会被引擎忽略的覆盖。
  | { scope: 'etf_dual_t_mutex'; native: 'D'; parameters?: never }
);

// 身份只看 id 和 version，不按名称或原生算法合并。规则或固定参数变更须升版。
export const journalExperiments: readonly JournalExperiment[] = [
  { id: 'stock', displayName: 'A 原版', version: '1', defaultEnabled: true, scope: 'fusion_high_avg_ref', native: 'stock' },
  { id: 'stock-trail', displayName: 'A+#4249', version: '1', defaultEnabled: true, scope: 'fusion_high_avg_ref', native: 'stock-trail' },
  { id: 'A', displayName: 'ETF A', version: '1', defaultEnabled: true, scope: 'etf_dual_t_mutex', native: 'A' },
  { id: 'D', displayName: 'ETF D', version: '1', defaultEnabled: true, scope: 'etf_dual_t_mutex', native: 'D' },
];

type Experiment = JournalExperiment | typeof v3Experiments[number];
const defaults: readonly Experiment[] = [...journalExperiments, ...v3Experiments];

export interface ReceivedFrame {
  v3Market?: FusionMarketContext;
  v3Ready?: boolean;
  previousCloseBar?: { tradeDate: string; price: number };
  quotes: ReadonlyMap<string, QuoteSnapshot>;
  closed: WeakSet<object>;
  evidence?: WeakMap<object, MinuteEvidence>;
  marketEvidence?: { symbol: string; proof?: MinuteEvidence }[];
  observedAt: number;
}

interface Checkpoint {
  summary: JournalSummary;
  date: string;
  row?: FusionPositionRow;
  v3?: V3State;
  basisPausedThrough?: { date: string; minute: number };
  open?: JournalPosition;
  keys: string[];
  lastQuote?: number;
  marketRetry?: string;
  resetAt?: number;
  coverage?: { minute: number; status: 'pending' | 'covered' | 'error' };
  joinedMinute?: number;
  resumedAt?: number;
  configId?: number;
}

export function closedMinuteAt(at: number): number | null {
  const minute = timestampToMinuteIndex(at);
  return minute === null ? null : minute - (getElapsedSecondsInMinute(at) === 60 ? 0 : 1);
}

export function resetRow(row: FusionPositionRow, now: number): FusionPositionRow {
  // clearPosition 的默认额度只适合旧手工入口。中止不是成交，沿用原交收和次数。
  const engine = new FusionStrategyEngine();
  engine.hydrate(row.settlementDate, [row], []);
  const minute = closedMinuteAt(now);
  const date = getShanghaiParts(now).dateStr;
  return {
    ...engine.clearPosition(row.symbol, now),
    availShares: row.availShares, frozenShares: row.frozenShares,
    lastEvalDate: minute === null ? row.lastEvalDate : date,
    lastEvalMinuteIndex: minute === null ? row.lastEvalMinuteIndex :
      Math.max(minute, row.lastEvalDate === date ? row.lastEvalMinuteIndex ?? -1 : -1),
  };
}

export function validReason(reason: unknown): reason is string {
  return typeof reason === 'string' && !!reason.trim() && reason.length <= 200;
}

function configFor(base: FusionStrategyConfig, experiment: JournalExperiment): FusionStrategyConfig {
  return sanitizeFusionStrategyConfig({
    ...(experiment.native === 'D' ? DEFAULT_FUSION_STRATEGY_CONFIG : base),
    ...experiment.parameters,
    enabled: true, popupWindowEnabled: false, etfReverseEnabled: base.etfReverseEnabled,
    stockStrategy: experiment.scope === 'fusion_high_avg_ref' ? experiment.native : 'stock',
    etfStrategy: experiment.scope === 'etf_dual_t_mutex' ? experiment.native : 'A',
    stockStrategySince: undefined, etfStrategySince: undefined,
  });
}

// 仅复用 B/S 展示协议，V3 的信号与执行分钟按原始 fill 独立保留。
function v3Event(fill: V3Fill, state: Checkpoint, at: number, market: FusionMarketContext): AlertEventInput {
  const entry = fill.kind === 'OPEN';
  const buy = entry === (fill.side === 'FWD');
  const { symbol, name, strategy, version } = state.summary;
  const reason = strategy + ' · ' + fill.source + ' · ' + fill.reason;
  return {
    symbol, name, tradeDate: state.date, minuteIndex: fill.minuteIndex, createdAt: at,
    eventType: buy ? 'FUSION_BUY' : 'FUSION_SELL', message: reason,
    direction: null, slope: null, windowMultiple: null, cumRatio: null,
    ruleKey: [strategy, version, fill.kind, fill.signalDate, fill.signalMinuteIndex, fill.minuteIndex].join(':'),
    fusionMeta: {
      action: buy ? 'BUY' : 'SELL', tradeSide: fill.side, isEntry: entry, triggerPrice: fill.price,
      preset: 'high_avg_ref', entryPrice: state.open?.entryPrice ?? null, stopLossPrice: fill.stopLossPrice,
      vwap: null, etfRoll5: null, mktProjJumpYi5: market.mktProjJumpYi5, spreadPct: market.spreadPct,
      limitBlocked: false, exitReason: null, unrealizedPct: null, ruleSummary: reason, invalidation: '仅模拟',
    },
  };
}

/** 与主提醒共用连接，独立表不参与行情滚动清理。每次从已提交的恢复点评估，异常不污染内存。 */
export class LiveJournalStore {
  // 写失败期间只保留时间、次数和报价水位，不缓存行情做事后重演。
  private readonly pending = new Map<string, {
    start: number; end: number; count: number; quotes: Map<string, number>;
  }>();

  private readonly openedAt = Date.now();
  private previousWatermark?: number;
  private subscriptionStart?: number;
  private latestQuotes?: ReadonlyMap<string, QuoteSnapshot>;

  constructor(private readonly db: DatabaseSync,
    private readonly experiments: readonly Experiment[] = defaults) {
    const identities = new Set<string>();
    for (const { id, version, displayName } of experiments) {
      const key = JSON.stringify([id, version]);
      if (!id.trim() || !version.trim() || !displayName.trim() || identities.has(key))
        throw new Error('前向实验 ID、版本和展示名不能为空，ID 与版本组合必须唯一');
      identities.add(key);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS journal_switches (
        revision INTEGER PRIMARY KEY, strategy TEXT NOT NULL, version TEXT NOT NULL,
        enabled INTEGER NOT NULL, changed_at INTEGER NOT NULL, trade_date TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS journal_switch_lookup ON journal_switches(strategy,version,revision);
      CREATE TABLE IF NOT EXISTS journal_runs (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, strategy TEXT NOT NULL, version TEXT NOT NULL,
        state TEXT NOT NULL, UNIQUE(symbol,strategy,version));
      CREATE TABLE IF NOT EXISTS journal_configs (id INTEGER PRIMARY KEY, config TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS journal_inputs (
        id INTEGER PRIMARY KEY, trade_date TEXT NOT NULL, observed_at INTEGER NOT NULL,
        symbol TEXT NOT NULL, input TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal_events (
        id INTEGER PRIMARY KEY, run TEXT NOT NULL, trade_date TEXT NOT NULL, recorded_at INTEGER NOT NULL,
        kind TEXT NOT NULL, input_id INTEGER, config_id INTEGER, rule TEXT, details TEXT NOT NULL,
        UNIQUE(run,trade_date,rule));
      CREATE INDEX IF NOT EXISTS journal_positions_with_basis ON journal_events(run,trade_date,id)
        WHERE kind IN ('OPEN','BLOCKED','CLOSED','RESET','BASIS');
      CREATE INDEX IF NOT EXISTS journal_daily ON journal_events(trade_date,kind);
    `);
    initJournalBars(db);
    const watermark = db.prepare(`SELECT max(json_extract(state,'$.summary.observedAt')) AS at FROM journal_runs`).get()?.at;
    if (typeof watermark === 'number') this.previousWatermark = watermark;
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private setting(experiment: Experiment, date: string) {
    const row = this.db.prepare(`SELECT revision,enabled,changed_at FROM journal_switches
      WHERE strategy=? AND version=? AND trade_date<=? ORDER BY revision DESC LIMIT 1`)
      .get(experiment.id, experiment.version, date);
    return { enabled: row ? row.enabled === 1 : experiment.defaultEnabled === true,
      revision: Number(row?.revision ?? 0), since: Number(row?.changed_at ?? 0) };
  }

  setEnabled(req: SetJournalEnabledRequest, now: number): ResetStrategyPositionResult {
    const date = getShanghaiParts(now).dateStr;
    const exp = this.experiments.find(e => e.id === req?.strategyId && e.version === req?.version);
    if (!exp || req.tradeDate !== date || typeof req.enabled !== 'boolean' || !Number.isSafeInteger(req.revision))
      return { ok: false, message: '策略版本或日期无效，请刷新' };
    return this.transaction(() => {
      const current = this.setting(exp, date);
      if (current.revision !== req.revision || current.since > now)
        return { ok: false, message: '配置已变化，请刷新后再操作' };
      if (current.enabled === req.enabled) return { ok: true, message: '设置未变化' };
      this.db.prepare(`INSERT INTO journal_switches(strategy,version,enabled,changed_at,trade_date)
        VALUES(?,?,?,?,?)`).run(exp.id, exp.version, Number(req.enabled), now, date);
      if (exp.native === 'V3' && !req.enabled) {
        for (const state of this.runs()) {
          if (state.summary.strategy !== exp.id || state.summary.version !== exp.version || !state.v3?.order) continue;
          this.append(state, date, now, 'CANCEL_ORDER', { order: state.v3.order, reason: '停止开仓' });
          state.v3 = cancelV3Order(state.v3);
          this.save(state);
        }
      }
      return { ok: true, message: req.enabled ? '已启用，等待新闭合分钟' : '已停止开仓，已有持仓继续跟踪' };
    });
  }

  private cancelReverseOrder(state: Checkpoint, at: number) {
    if (state.v3?.order?.side !== 'REV') return;
    this.append(state, getShanghaiParts(at).dateStr, at, 'CANCEL_ORDER',
      { order: state.v3.order, reason: '反 T 开仓已关' });
    state.v3 = cancelV3Order(state.v3);
    this.save(state);
  }

  private reverseCancellationAt?: number;

  revokeReverseEntries(at: number) {
    // 若写入失败，下一帧在任何行情去重、禁用或缺报判断之前重试。
    this.reverseCancellationAt = at;
    this.transaction(() => {
      for (const state of this.runs()) this.cancelReverseOrder(state, at);
    });
    this.reverseCancellationAt = undefined;
  }

  private runs(): Checkpoint[] {
    return this.db.prepare('SELECT state FROM journal_runs').all().map(r => JSON.parse(String(r.state)));
  }

  private save(state: Checkpoint) {
    const { runId, symbol, strategy, version } = state.summary;
    this.db.prepare(`INSERT INTO journal_runs VALUES(?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state`)
      .run(runId, symbol, strategy, version, JSON.stringify(state));
  }

  private append(state: Checkpoint, date: string, at: number, kind: string, details: object,
    inputId: number | null = null, rule: string | null = null) {
    this.db.prepare(`INSERT INTO journal_events
      (run,trade_date,recorded_at,kind,input_id,config_id,rule,details) VALUES(?,?,?,?,?,?,?,?)`)
      .run(state.summary.runId, date, at, kind, inputId, state.configId ?? null, rule, JSON.stringify(details));
  }

  /** 收盘行情凭据与决策、成交、恢复点分表。相同量价只留首次观察，结算修订追加。 */
  recordCloseQuote(date: string, minute: number, tickAt: number, receivedAt: number, q?: QuoteSnapshot) {
    this.db.exec(`CREATE TABLE IF NOT EXISTS journal_close_quotes (
      symbol TEXT NOT NULL, trade_date TEXT NOT NULL, minute INTEGER NOT NULL CHECK(minute IN (119,239)),
      tick_at INTEGER NOT NULL, received_at INTEGER NOT NULL, quote_at INTEGER, source TEXT,
      price REAL, volume REAL, turnover REAL, fingerprint TEXT NOT NULL,
      PRIMARY KEY(symbol,trade_date,minute,fingerprint)
    ) WITHOUT ROWID`);
    // 未核实时留空，绝不把请求时间、盘后回填或上一帧的估算值当作行情。
    this.db.prepare(`INSERT INTO journal_close_quotes
      (symbol,trade_date,minute,tick_at,received_at,quote_at,source,price,volume,turnover,fingerprint)
      VALUES('588000.SH',?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(date, minute, tickAt, receivedAt, q?.timestampMs ?? null, q?.source ?? null,
        q?.price ?? null, q?.volumeShares ?? null, q?.turnover ?? null,
        q ? JSON.stringify([q.price, q.volumeShares, q.turnover]) : 'unverified');
  }

  record(batch: FusionEvaluationBatchInput, base: FusionStrategyConfig, frame: ReceivedFrame) {
    const date = batch.tradeDate;
    const at = frame.observedAt;
    this.latestQuotes = frame.quotes;
    if (!date || batch.mode !== 'LIVE' || getShanghaiParts(at).dateStr !== date ||
        getShanghaiParts(batch.timestampMs).dateStr !== date ||
        !['MORNING_SESSION', 'AFTERNOON_SESSION'].includes(batch.phase)) return;
    try {
      // 使用调度器发起首轮请求的时间，不用收到响应的时间拦截本轮新鲜快照。
      this.subscriptionStart ??= batch.timestampMs;
      this.commitFrame(batch, base, frame, date);
      this.previousWatermark = undefined;
      this.reverseCancellationAt = undefined;
      this.pending.clear();
    } catch (error) {
      const gap = this.pending.get(date) ?? { start: at, end: at, count: 0, quotes: new Map<string, number>() };
      gap.end = at;
      gap.count++;
      for (const [symbol, quote] of frame.quotes) {
        if (quote.tradeDate === date && quote.timestampMs <= at)
          gap.quotes.set(symbol, Math.max(quote.timestampMs, gap.quotes.get(symbol) ?? 0));
      }
      this.pending.set(date, gap);
      throw error;
    }
  }

  private commitFrame(batch: FusionEvaluationBatchInput, base: FusionStrategyConfig, frame: ReceivedFrame, date: string) {
    const at = frame.observedAt;
    this.transaction(() => {
      if (this.previousWatermark && getShanghaiParts(this.previousWatermark).dateStr === date) {
        this.db.prepare(`INSERT INTO journal_events(run,trade_date,recorded_at,kind,details)
          VALUES('restart',?,?,'SKIP',?)`).run(date, at, JSON.stringify({
            lastSavedAt: this.previousWatermark, resumedAt: this.subscriptionStart,
          }));
      }
      for (const [day, { start, end, count }] of this.pending) {
        this.db.prepare(`INSERT INTO journal_events(run,trade_date,recorded_at,kind,details)
          VALUES('storage',?,?,'SKIP',?)`).run(day, end, JSON.stringify({ start, end, count, reason: '写入失败' }));
      }
      const runs = this.runs();
      if (this.reverseCancellationAt || base.etfReverseEnabled !== true) {
        for (const state of runs) this.cancelReverseOrder(state, this.reverseCancellationAt ?? at);
      }
      const settings = new Map(this.experiments.map(e => [e, this.setting(e, date)]));
      const active = new Set<string>();
      const configs = new Map<string, number>();
      for (const item of batch.symbols) {
        if (!item.enabled || !base.enabled) continue;
        const { symbol, name } = item;
        const quote = frame.quotes.get(symbol);
        const quoteAt = quote?.timestampMs ?? null;
        const bar = item.todayBars.at(-1);
        const liveBar = !!bar && frame.closed.has(bar) && bar.minuteIndex === closedMinuteAt(batch.timestampMs) &&
          bar.minuteIndex === closedMinuteAt(at);
        let inputId: number | undefined;
        // 同一观察只插入一次，与窗口版本、各策略事件及恢复点同事务。
        const input = () => {
          if (inputId !== undefined) return inputId;
          inputId = Number(this.db.prepare(
            'INSERT INTO journal_inputs(trade_date,observed_at,symbol,input) VALUES(?,?,?,?)'
          ).run(date, at, symbol, JSON.stringify({
            quote: quote && { timestampMs: quote.timestampMs, tradeDate: quote.tradeDate, source: quote.source,
              price: quote.price, open: quote.open, prevClose: quote.prevClose, volumeShares: quote.volumeShares, turnover: quote.turnover },
            v3: symbol === '588000.SH' ? { market: frame.v3Market, ready: frame.v3Ready,
              etfReverseEnabled: base.etfReverseEnabled === true, previousCloseBar: frame.previousCloseBar,
              indices: ['000852.SH', '000016.SH', '000001.SH', '399106.SZ'].map(code => {
                const q = frame.quotes.get(code);
                return q && { code, source: q.source, timestampMs: q.timestampMs, changePct: q.changePct };
              }) } : undefined,
            closed: bar, liveBar, evidence: bar && frame.evidence?.get(bar), marketEvidence: frame.marketEvidence,
            market: batch.marketContext, ready: batch.entryDataReady,
            stale: batch.globalStale, tickAt: batch.timestampMs,
          })).lastInsertRowid);
          recordJournalBars(this.db, inputId, liveBar ? item.todayBars : []);
          return inputId;
        };
        for (const experiment of this.experiments) {
          if (experiment.scope !== resolveFusionSymbolStrategy(symbol)) continue;
          const isV3 = experiment.native === 'V3';
          if (isV3 && symbol !== '588000.SH') continue;
          const { id: strategy, version, displayName } = experiment;
          const old = runs.find(r => r.summary.symbol === symbol && r.summary.strategy === strategy &&
            r.summary.version === version);
          const setting = settings.get(experiment)!;
          // 停用只阻止新开仓。保留原运行、原入场参数及快照止损。
          if (!old?.open && !setting.enabled) continue;
          const identity: JournalIdentity = { runId: old?.summary.runId ?? randomUUID(), strategy, version, displayName, symbol, name };
          active.add(identity.runId);
          const state: Checkpoint = old ?? { date, keys: [], summary: {
            ...identity, joinedAt: at, observedAt: at, minuteIndex: null, quoteAt: null,
            status: 'PAUSED', reason: null, gaps: 0,
          } };
          if (state.date > date || state.summary.observedAt > at || (state.resetAt ?? 0) > at) continue;
          const prev = state.summary;
          const newDay = state.date !== date;
          if (newDay) {
            state.date = date;
            state.keys = [];
            delete state.coverage;
            delete state.joinedMinute;
          }
          const cfg = isV3 ? undefined : configFor(base, experiment);
          const json = JSON.stringify(isV3 ? { experiment, parameters: parameters[experiment.id],
            market: DEFAULT_FUSION_STRATEGY_CONFIG, etfReverseEnabled: base.etfReverseEnabled === true } : state.row?.entryConfig ?? cfg);
          if (!configs.has(json)) {
            this.db.prepare('INSERT OR IGNORE INTO journal_configs(config) VALUES(?)').run(json);
            configs.set(json, Number(this.db.prepare('SELECT id FROM journal_configs WHERE config=?').get(json)!.id));
          }
          const changedConfig = state.configId !== configs.get(json);
          state.configId = configs.get(json);
          const minute = item.minuteIndex;
          if (prev.status === 'PAUSED' && minute !== null) {
            state.joinedMinute = minute;
            state.resumedAt = batch.timestampMs;
          }
          // 11:30 与 13:00 对应同一根 t119。按实际观察时的闭合分钟计数。
          const closed = closedMinuteAt(at);
          const gap = closed === null || prev.status === 'PAUSED' || newDay ? 0 :
            Math.max(0, closed - (closedMinuteAt(prev.observedAt) ?? closed) - 1);
          const lostThrough = this.pending.get(date)?.quotes.get(symbol);
          if (lostThrough) state.lastQuote = Math.max(state.lastQuote ?? 0, lostThrough);
          const invalid = !state.open && setting.since && (batch.timestampMs <= setting.since ||
              (quoteAt !== null && quoteAt <= setting.since)) ? '启用前的在途报价'
            : lostThrough && quoteAt && quoteAt <= lostThrough ? '存储中断，跳过已丢失的快照'
            : state.resetAt && batch.timestampMs < state.resetAt ? '已中止，忽略在途行情'
            : batch.globalStale ? '行情陈旧'
            : !quote || quote.symbol !== symbol || !item.snapshotValid || quote.tradeDate !== date || !quoteAt ||
              getShanghaiParts(quoteAt).dateStr !== date || minute === null ||
              timestampToMinuteIndex(at) !== minute || timestampToMinuteIndex(quoteAt) !== minute ||
              quoteAt > at || at - quoteAt > 60_000 || quote.price !== item.price || !(quote.price > 0)
              ? '本轮快照缺失或未对齐'
            : quoteAt < Math.max(this.subscriptionStart ?? 0, state.resumedAt ?? 0) ? '重启或重新加入前的旧报价'
            : state.lastQuote !== undefined && quoteAt < state.lastQuote ? '行情时间倒退' : null;
          const marketMissing = isV3 ? !frame.v3Ready : batch.entryDataReady === false;
          // 相同报价仅允许补齐此前缺的大盘。绑定原报价和闭合版本，已消费或持仓时不重跑。
          const unconsumed = liveBar && bar && (isV3 ? state.v3?.date !== date || state.v3.minute < bar.minuteIndex
              : state.row?.lastEvalDate !== date || (state.row.lastEvalMinuteIndex ?? -1) < bar.minuteIndex);
          const retry = !invalid && unconsumed && !state.open && quote && state.joinedMinute !== minute
            ? JSON.stringify([date, bar.minuteIndex, bar.price, bar.cumVolume, bar.cumTurnover, bar.barTurnover,
              quoteAt, quote.source, quote.price, quote.open, quote.prevClose, quote.volumeShares, quote.turnover])
            : undefined;
          const prior = frame.previousCloseBar;
          let basisSaved = false;
          // 同步仓仅折算计分基准，主 D 原始成本、保护价和引擎交收均保持原口径。
          const synced = state.open;
          if (synced?.syncBasis !== undefined && synced.basisDate !== date && !invalid) {
            const prev = quote?.prevClose;
            if (prior && prior.tradeDate === synced.basisDate &&
                prior.price > 0 && Number.isFinite(prior.price) && prev && prev > 0 && Number.isFinite(prev) &&
                prev === item.prevClose) {
              synced.syncBasis *= prev / prior.price;
              basisSaved = true;
              synced.basisDate = date;
              delete synced.basisUnknown;
              this.append(state, date, at, 'BASIS', { position: synced, prior, prev }, input());
            } else synced.basisUnknown = true; // 保持旧日期，下帧可重试。
          }
          if (!invalid && quoteAt === state.lastQuote && (marketMissing || !retry || state.marketRetry !== retry)) {
            // 相同时间戳可以补齐真实前收，绝不重复推进引擎。
            if (basisSaved) this.save(state);
            continue;
          }
          let result: ReturnType<LiveJournalStore['evaluate']> | undefined;
          let calculationFailed = false;
          let v3Reason: string | undefined;
          let consumedV3Bar = false;
          let fill: V3Fill | undefined;
          const previousV3Date = state.v3?.date;
          const missingBasis = state.open && previousV3Date && previousV3Date !== date &&
            (prior?.tradeDate !== previousV3Date || !(prior.price > 0) || !Number.isFinite(prior.price) ||
              !item.prevClose || item.prevClose <= 0 || !Number.isFinite(item.prevClose));
          if (!invalid && quoteAt) {
            state.marketRetry = marketMissing ? retry : undefined;
            state.lastQuote = quoteAt;
            try {
              const [hour, min] = bar ? minuteIndexToLabel(bar.minuteIndex).split(':').map(Number) : [0, 0];
              const canEnter = setting.enabled && (!setting.since ||
                shanghaiToTimestampMs(date, hour, min) + 60_000 > setting.since);
              if (cfg) {
                result = this.evaluate(state, batch, item, cfg, liveBar, at, canEnter);
              } else if (missingBasis) {
                // 不推进交收和退出状态。补齐依据后从下一根新闭合分钟开始，旧帧不重判。
                v3Reason = '跨日成本未核验，暂停跟踪';
                state.basisPausedThrough = { date, minute: closedMinuteAt(batch.timestampMs) ?? -1 };
              } else if (state.basisPausedThrough?.date === date && bar &&
                  bar.minuteIndex <= state.basisPausedThrough.minute) {
                v3Reason = '成本已核验，等待新闭合分钟';
              } else if (liveBar && frame.v3Market && bar && quote) {
                const closedMinute = closedMinuteAt(batch.timestampMs);
                const ready = canEnter && !marketMissing && state.joinedMinute !== minute &&
                  quote.open > 0 && Number.isFinite(quote.open) && (state.resetAt ?? 0) < batch.timestampMs;
                if (state.v3?.date === date && state.v3.minute === bar.minuteIndex) continue;
                if (!ready && !state.open) {
                  v3Reason = marketMissing ? 'V3 大盘输入缺失' : !(quote.open > 0) ? '缺开盘价' : '等待新闭合分钟';
                  if (state.v3) state.v3 = cancelV3Order(state.v3);
                } else {
                  const evaluated = evaluateV3({ id: strategy, item, tradeDate: date, marketContext: frame.v3Market,
                    enabled: ready, etfReverseEnabled: base.etfReverseEnabled === true, state: state.v3, openPrice: quote.open, closedMinute,
                    previousCloseBar: frame.previousCloseBar });
                  // 11:30、15:00 快照索引与前一帧相同，闭合分钟却继续推进。
                  consumedV3Bar = evaluated.state.date === date && evaluated.state.minute === bar.minuteIndex &&
                    (previousV3Date !== date || evaluated.state.minute > (state.v3?.minute ?? -1));
                  state.v3 = evaluated.state;
                  fill = evaluated.fill;
                  v3Reason = evaluated.reason;
                }
              }
            } catch {
              // 引擎实例与恢复点隔离。只跳过该策略；SQLite 异常仍向外抛出并整批回滚。
              calculationFailed = true;
            }
          }
          // 跨日折算单独追加，不回写原始 B/S。首根即平仓时也用相同的前收比例。
          if (state.open && previousV3Date && previousV3Date !== date && state.v3?.date === date) {
            const p = state.open;
            const prior = frame.previousCloseBar;
            const prev = item.prevClose;
            if (prior?.tradeDate === previousV3Date && prior.price > 0 && Number.isFinite(prior.price) &&
                prev && prev > 0 && !p.basisUnknown) {
              const scale = prev / prior.price;
              p.entryPrice = state.v3.position?.entryPrice ?? p.entryPrice * scale;
              if (p.stopLossPrice != null) p.stopLossPrice *= scale;
            } else {
              p.basisUnknown = true;
              p.stopLossPrice = null;
            }
            p.basisDate = date;
            this.append(state, date, at, 'BASIS', { position: p, prior, prev }, input());
          }
          const decision = result?.decisions[symbol];
          const event = fill ? v3Event(fill, state, at, frame.v3Market!) : result?.triggeredEvents[0];
          const reason = invalid ?? (calculationFailed ? '策略计算异常' : !liveBar ? (isV3 ? '缺本机实时闭合分钟' : '缺本机实时闭合分钟，仅检查快照退出')
            : v3Reason ? v3Reason
            : decision?.skipped ? decision.reason : null);
          const missingInput = (invalid && !invalid.includes('在途')) || calculationFailed ||
            (!liveBar && minute !== 0) || (marketMissing && minute !== 0) ||
            (isV3 && (!(quote && quote.open > 0) || (v3Reason && v3Reason !== '等待新闭合分钟')));
          // 同根后续快照的退出另记 CLOSED/BLOCKED，不重复计入分钟覆盖。
          const consumed = !reason && (consumedV3Bar || (unconsumed && decision && !decision.skipped));
          const priorCoverage = state.coverage?.minute === closed ? state.coverage.status : undefined;
          const missed = missingInput && closed !== null && closed >= 0 && !priorCoverage;
          let gaps = (newDay ? 0 : prev.gaps) + gap;
          if (closed !== null && closed >= 0 && priorCoverage !== 'error') {
            if (calculationFailed) {
              if (priorCoverage !== 'pending') gaps++;
              state.coverage = { minute: closed, status: 'error' };
            } else if (consumed) {
              if (priorCoverage === 'pending') gaps--;
              state.coverage = { minute: closed, status: 'covered' };
            } else if (missed) {
              gaps++;
              state.coverage = { minute: closed, status: 'pending' };
            }
          }
          state.summary = {
            ...identity, joinedAt: prev.joinedAt, observedAt: at, quoteAt, minuteIndex: minute,
            status: reason ? 'SKIPPED' : 'ACTIVE', reason, gaps,
          };
          if (missed || calculationFailed || newDay || changedConfig || prev.minuteIndex !== minute || prev.reason !== reason ||
              prev.status !== state.summary.status || event || consumedV3Bar || (decision && !decision.skipped)) {
            const checks = decision && { ...decision, config: undefined };
            this.append(state, date, at, consumed ? 'DECISION' : 'SKIP',
              { minute, gap, missed: !!missed, joined: !old, reason, checks, v3: state.v3, status: state.summary.status }, input(),
              calculationFailed ? 'ERROR:' + quoteAt : null);
          }
          if (event) {
            const meta = event.fusionMeta!;
            if (meta.isEntry) {
              state.open = { ...identity, positionId: randomUUID(), side: meta.tradeSide ?? 'FWD',
                entryAt: at, ...(isV3 ? { basisDate: date } : {}), entryPrice: meta.triggerPrice, stopLossPrice: meta.stopLossPrice, endAt: null, endPrice: null,
                status: 'OPEN', reason: null, blocked: false };
            }
            const position = state.open;
            if (!position || !event.ruleKey) throw new Error('静默信号缺少对应持仓或规则');
            if (!meta.isEntry) {
              position.blocked = meta.limitBlocked;
              position.reason = meta.exitReason ?? meta.ruleSummary;
              if (!meta.limitBlocked) {
                position.endAt = at;
                position.endPrice = meta.triggerPrice;
                position.status = 'CLOSED';
                delete state.open;
              }
            }
            const signal = { ...event, ...identity, quoteAt, execution: fill, positionId: position.positionId, isRead: true };
            state.keys.push(event.ruleKey);
            this.append(state, date, at, meta.isEntry ? 'OPEN' : meta.limitBlocked ? 'BLOCKED' : 'CLOSED',
              { signal, position, row: state.row, v3: state.v3 }, input(), event.ruleKey);
          }
          this.save(state);
        }
      }
      for (const state of runs) {
        if (active.has(state.summary.runId) || state.summary.status === 'PAUSED') continue;
        if (state.v3?.order) state.v3 = cancelV3Order(state.v3);
        state.summary.status = 'PAUSED';
        state.summary.observedAt = at;
        state.summary.reason = '已停用或不在当前做 T 范围';
        this.append(state, date, at, 'PAUSED', state.summary);
        this.save(state);
      }
    });
  }

  private evaluate(state: Checkpoint, batch: FusionEvaluationBatchInput, item: FusionSymbolEvaluationInput,
    cfg: FusionStrategyConfig, liveBar: boolean, at: number, canEnter: boolean) {
    const engine = new FusionStrategyEngine(cfg);
    engine.hydrate(state.date, state.row ? [state.row] : [], state.keys);
    const result = engine.evaluate({ ...batch, timestampMs: at, captureReview: true, symbols: [{
      ...item, etfStrategy: cfg.etfStrategy, entryAfterSwitchReady: canEnter && state.joinedMinute !== item.minuteIndex,
      todayBars: liveBar ? item.todayBars : [],
    }] });
    state.row = engine.getPositions()[0];
    return result;
  }

  dashboardSnapshot(date: string, now: number, status: CollectorStatus, watchlist: SymbolEnergySnapshot[]) {
    const marks = new Map<string, number>();
    if (!status.stale && !status.replay) {
      for (const item of watchlist) {
        const q = this.latestQuotes?.get(item.symbol);
        const bar = item.todaySeries.at(-1);
        if (status.mode === 'LIVE' && q?.tradeDate === date && q.volumeShares > 0 &&
            q.timestampMs >= (this.subscriptionStart ?? 0) && q.timestampMs <= now && now - q.timestampMs <= 60_000 &&
            timestampToMinuteIndex(q.timestampMs) === timestampToMinuteIndex(now)) {
          marks.set(item.symbol, q.price);
        } else if (status.mode !== 'LIVE' && bar?.tradeDate === date && bar.cumVolume > 0 &&
            bar.minuteIndex === (status.phase === 'LUNCH_BREAK' ? 119 : 239)) {
          marks.set(item.symbol, bar.price);
        }
      }
    }
    return this.snapshot(date, now, marks);
  }

  snapshot(tradeDate: string, now = Date.now(), marks: ReadonlyMap<string, number> = new Map()): LiveStrategyJournal {
    const runs = this.runs();
    // 截至所选交易日，每条策略最后一次仓位变动决定是否仍未平。禁止从最新恢复点倒推历史。
    const positions: JournalPosition[] = [];
    // 其他实验继续使用原有的仓位事件部分索引。
    const last = (sync: boolean) => this.db.prepare(`SELECT details FROM journal_events WHERE run=? AND trade_date<=?
      AND kind IN ('OPEN','BLOCKED','CLOSED','RESET','BASIS'${sync ? ",'SYNC'" : ''}) ORDER BY trade_date DESC,id DESC LIMIT 1`);
    const standard = last(false), withSync = last(true);
    for (const r of runs) {
      const { symbol, strategy, version, runId } = r.summary;
      const record = (symbol === '588000.SH' && strategy === 'D' && version === '1' ? withSync : standard).get(runId, tradeDate);
      if (record) {
        const { position } = JSON.parse(String(record.details));
        if (position.status === 'OPEN') {
          if (position.basisDate && position.basisDate !== tradeDate) {
            position.basisUnknown = true;
            if (position.syncBasis === undefined) position.stopLossPrice = null;
          }
          positions.push(position);
        }
      }
    }
    const signals: JournalSignal[] = [];
    const rows = this.db.prepare(`SELECT id,kind,details FROM journal_events WHERE trade_date=?
      AND kind IN ('OPEN','BLOCKED','CLOSED','RESET') ORDER BY id`).all(tradeDate);
    for (const row of rows) {
      const { signal, position } = JSON.parse(String(row.details));
      if (signal) signals.push({ ...signal, id: Number(row.id) });
      if (row.kind === 'CLOSED' || row.kind === 'RESET') positions.push(position);
    }
    const summaries = runs.filter(r => getShanghaiParts(r.summary.observedAt).dateStr === tradeDate)
      .map(r => r.summary);
    const warnings: string[] = [];
    if (positions.some(p => p.syncBasis !== undefined))
      warnings.push('588000.SH 前向 D 已同步主 D，原仓封存。仅计同步前收盘后增量，不计买入费');
    if (positions.some(p => p.basisUnknown && p.status !== 'RESET' && p.syncBasis === undefined))
      warnings.push('跨日成本尚未核验，相关持仓保护价和盈亏未知');
    if (positions.some(p => p.basisUnknown && p.status !== 'RESET' && p.syncBasis !== undefined))
      warnings.push('前向 D 前收待核，同步后成绩暂不可用');
    if (runs.some(r => getShanghaiParts(r.summary.observedAt).dateStr > tradeDate &&
        getShanghaiParts(r.summary.joinedAt).dateStr <= tradeDate)) {
      warnings.push('历史记录仅还原当时信号和持仓，部分运行摘要不可用');
    }
    const time = (ms: number) => {
      const { hour, minute, second } = getShanghaiParts(ms);
      return [hour, minute, second].map(n => String(n).padStart(2, '0')).join(':');
    };
    const boundaries = this.db.prepare(`SELECT details FROM journal_events WHERE trade_date=? AND run='restart'
      AND kind='SKIP' ORDER BY id`).all(tradeDate);
    for (const row of boundaries) {
      const { lastSavedAt, resumedAt } = JSON.parse(String(row.details));
      warnings.push(`上次持久化至 ${time(lastSavedAt)}，重启间隔未核验（${time(resumedAt)} 恢复）`);
    }
    if (this.previousWatermark && getShanghaiParts(this.previousWatermark).dateStr === tradeDate &&
        getShanghaiParts(this.subscriptionStart ?? this.openedAt).dateStr === tradeDate) {
      warnings.push(`上次持久化至 ${time(this.previousWatermark)}，重启间隔未核验`);
    }
    const gaps = this.db.prepare(`SELECT details FROM journal_events WHERE trade_date=? AND run='storage'
      AND kind='SKIP' ORDER BY id`).all(tradeDate);
    for (const row of gaps) {
      const { start, end, count } = JSON.parse(String(row.details));
      warnings.push(`静默记录缺口 ${time(start)}–${time(end)}，${count} 帧写入失败，未补算`);
    }
    const pending = this.pending.get(tradeDate);
    if (pending) warnings.push(`静默记录自 ${time(pending.start)} 起写入失败，共 ${pending.count} 帧`);
    const errors = this.db.prepare(`SELECT run, count(*) AS n FROM journal_events
      WHERE trade_date=? AND kind='SKIP' AND rule GLOB 'ERROR:*' GROUP BY run`).all(tradeDate);
    for (const row of errors) {
      const s = runs.find(r => r.summary.runId === row.run)?.summary;
      if (s) warnings.push(`${s.symbol} ${s.displayName ?? s.strategy} v${s.version} 计算异常，跳过 ${row.n} 帧`);
    }
    const readOnly = tradeDate !== getShanghaiParts(now).dateStr;
    const catalog: JournalCatalogItem[] = [];
    const definitions = [...this.experiments];
    // 失效版本仅保留证据与中止入口，不把其仓位转给同名新版本。
    for (const p of [...positions, ...summaries, ...signals]) {
      if (definitions.some(e => e.id === p.strategy && e.version === p.version)) continue;
      const common = { id: p.strategy, version: p.version, displayName: p.displayName ?? p.strategy, source: '已移除' };
      definitions.push(resolveFusionSymbolStrategy(p.symbol) === 'etf_dual_t_mutex'
        ? { ...common, scope: 'etf_dual_t_mutex', native: 'A' }
        : { ...common, scope: 'fusion_high_avg_ref', native: 'stock' });
    }
    for (const e of definitions) {
      const matches = (s: JournalIdentity) => s.strategy === e.id && s.version === e.version;
      const rows = positions.filter(matches);
      const open = rows.filter(p => p.status === 'OPEN');
      const closed = rows.filter(p => p.status === 'CLOSED');
      const samples = summaries.filter(matches);
      const available = this.experiments.includes(e);
      const setting = this.setting(e, tradeDate);
      const enabled = available && setting.enabled;
      const scope = e.scope === 'etf_dual_t_mutex' ? 'etf' : 'stock';
      const size = scope === 'stock' ? 100 : 10000;
      const gross = (items: JournalPosition[]) => {
        if (!items.length) return null;
        let total = 0;
        for (const p of items) {
          const price = p.status === 'OPEN' ? marks.get(p.symbol) : p.endPrice;
          if (p.basisUnknown || !price || price <= 0 || !Number.isFinite(price) || !(p.entryPrice > 0)) return null;
          total += (Math.round(price * 1000) - Math.round((p.syncBasis ?? p.entryPrice) * 1000)) * (p.side === 'REV' ? -1 : 1);
        }
        return total * size / 1000;
      };
      catalog.push({ strategyId: e.id, version: e.version, displayName: e.displayName, source: e.native === 'V3' ? e.source + ' · 仅 588000.SH' : e.source ?? '原生',
        ...(e.native === 'V3' ? { symbols: ['588000.SH'] } : {}),
        scope, enabled, revision: setting.revision, openCount: open.length,
        status: !available ? 'UNAVAILABLE' : enabled ? 'ENABLED' : open.length ? 'EXIT_ONLY' : 'DISABLED',
        score: { closedCount: closed.length, resetCount: rows.filter(p => p.status === 'RESET').length,
          realized: gross(closed), floating: readOnly ? null : gross(open),
          gaps: samples.length && !boundaries.length && !pending && !gaps.length && !readOnly
            ? samples.reduce((n, sample) => n + sample.gaps, 0) : null } });
    }
    return { tradeDate, summaries, positions, signals, warnings, catalog, readOnly };
  }

  reset(req: ResetStrategyPositionRequest, at: number): ResetStrategyPositionResult {
    if (!req || typeof req.runId !== 'string' || typeof req.positionId !== 'string' || !validReason(req.reason))
      return { ok: false, message: '请选择具体持仓并填写 1–200 字中止原因' };
    return this.transaction(() => {
      const state = this.runs().find(r => r.summary.runId === req.runId);
      const tracked = state?.v3?.position ?? state?.row;
      if (!state?.open || state.open.positionId !== req.positionId || state.open.runId !== req.runId ||
          !tracked || tracked.side !== state.open.side || tracked.entryDate !== getShanghaiParts(state.open.entryAt).dateStr ||
          (state.v3 ? state.v3.id !== state.summary.strategy || !state.v3.position :
            state.row?.status !== 'OPEN' || state.row.symbol !== state.open.symbol || tracked.entryPrice !== state.open.entryPrice) ||
          at < state.summary.observedAt) return { ok: false, message: '持仓已变化或已中止，请刷新' };
      const position = { ...state.open, status: 'RESET', endAt: at, reason: req.reason.trim(), blocked: false };
      const before = state.v3 ?? state.row;
      if (state.v3) state.v3 = resetV3(state.v3);
      else state.row = resetRow(state.row!, at);
      state.resetAt = at;
      delete state.open;
      this.append(state, getShanghaiParts(at).dateStr, at, 'RESET', { position, before, after: state.v3 ?? state.row },
        null, 'RESET:' + req.positionId);
      this.save(state);
      return { ok: true, message: '已中止该笔静默跟踪，未模拟成交' };
    });
  }
}
