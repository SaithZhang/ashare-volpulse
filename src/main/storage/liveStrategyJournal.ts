import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG, FusionStrategyEngine, resolveFusionSymbolStrategy, sanitizeFusionStrategyConfig,
  type FusionEvaluationBatchInput, type FusionSymbolEvaluationInput,
} from '../../core/fusionStrategyEngine';
import { getElapsedSecondsInMinute, getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import type { FusionPositionRow, FusionStrategyConfig, StockStrategy, QuoteSnapshot } from '../../shared/types';
import type {
  JournalIdentity, JournalPosition, JournalSignal, JournalSummary, LiveStrategyJournal,
  ResetStrategyPositionRequest, ResetStrategyPositionResult,
} from '../../shared/liveStrategyJournal';

type Parameters = Partial<Omit<FusionStrategyConfig, 'stockStrategy' | 'etfStrategy' |
  'stockStrategySince' | 'etfStrategySince' | 'enabled' | 'popupWindowEnabled' | 'etfReverseEnabled' | 'preset'>>;

export type JournalExperiment = {
  readonly id: string;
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
  { id: 'stock', displayName: 'A 原版', version: '1', scope: 'fusion_high_avg_ref', native: 'stock' },
  { id: 'stock-trail', displayName: 'A+#4249', version: '1', scope: 'fusion_high_avg_ref', native: 'stock-trail' },
  { id: 'A', displayName: 'ETF A', version: '1', scope: 'etf_dual_t_mutex', native: 'A' },
  { id: 'D', displayName: 'ETF D', version: '1', scope: 'etf_dual_t_mutex', native: 'D' },
];

export interface ReceivedFrame {
  quotes: ReadonlyMap<string, QuoteSnapshot>;
  closed: WeakSet<object>;
  observedAt: number;
}

interface Checkpoint {
  summary: JournalSummary;
  date: string;
  row?: FusionPositionRow;
  open?: JournalPosition;
  keys: string[];
  lastQuote?: number;
  resetAt?: number;
  lastGapMinute?: number;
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

/** 与主提醒共用连接，独立表不参与行情滚动清理。每次从已提交的恢复点评估，异常不污染内存。 */
export class LiveJournalStore {
  // 写失败期间只保留时间、次数和报价水位，不缓存行情做事后重演。
  private readonly pending = new Map<string, {
    start: number; end: number; count: number; quotes: Map<string, number>;
  }>();

  private readonly openedAt = Date.now();
  private previousWatermark?: number;
  private subscriptionStart?: number;

  constructor(private readonly db: DatabaseSync,
    private readonly experiments: readonly JournalExperiment[] = journalExperiments) {
    const identities = new Set<string>();
    for (const { id, version, displayName } of experiments) {
      const key = JSON.stringify([id, version]);
      if (!id.trim() || !version.trim() || !displayName.trim() || identities.has(key))
        throw new Error('前向实验 ID、版本和展示名不能为空，ID 与版本组合必须唯一');
      identities.add(key);
    }
    db.exec(`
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
      CREATE INDEX IF NOT EXISTS journal_position_history ON journal_events(run,trade_date,id)
        WHERE kind IN ('OPEN','BLOCKED','CLOSED','RESET');
      CREATE INDEX IF NOT EXISTS journal_daily ON journal_events(trade_date,kind);
    `);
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

  record(batch: FusionEvaluationBatchInput, base: FusionStrategyConfig, frame: ReceivedFrame) {
    const date = batch.tradeDate;
    const at = frame.observedAt;
    if (!date || batch.mode !== 'LIVE' || getShanghaiParts(at).dateStr !== date ||
        getShanghaiParts(batch.timestampMs).dateStr !== date ||
        !['MORNING_SESSION', 'AFTERNOON_SESSION'].includes(batch.phase)) return;
    try {
      // 使用调度器发起首轮请求的时间，不用收到响应的时间拦截本轮新鲜快照。
      this.subscriptionStart ??= batch.timestampMs;
      this.commitFrame(batch, base, frame, date);
      this.previousWatermark = undefined;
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
      const active = new Set<string>();
      const configs = new Map<string, number>();
      for (const item of batch.symbols) {
        if (!item.enabled || !base.enabled) continue;
        const { symbol, name } = item;
        const quote = frame.quotes.get(symbol);
        const quoteAt = quote?.timestampMs ?? null;
        const bar = item.todayBars.at(-1);
        const liveBar = !!bar && frame.closed.has(bar);
        let inputId: number | undefined;
        // 同标的同一观察只存一次快照和闭合点，不复制全日序列。
        const input = () => inputId ??= Number(this.db.prepare(
          'INSERT INTO journal_inputs(trade_date,observed_at,symbol,input) VALUES(?,?,?,?)'
        ).run(date, at, symbol, JSON.stringify({
          quote: quote && { timestampMs: quote.timestampMs, tradeDate: quote.tradeDate, source: quote.source,
            price: quote.price, prevClose: quote.prevClose, volumeShares: quote.volumeShares, turnover: quote.turnover },
          closed: bar, liveBar, market: batch.marketContext, ready: batch.entryDataReady,
          stale: batch.globalStale, tickAt: batch.timestampMs,
        })).lastInsertRowid);
        for (const experiment of this.experiments) {
          if (experiment.scope !== resolveFusionSymbolStrategy(symbol)) continue;
          const { id: strategy, version, displayName } = experiment;
          const old = runs.find(r => r.summary.symbol === symbol && r.summary.strategy === strategy &&
            r.summary.version === version);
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
            delete state.lastGapMinute;
            delete state.joinedMinute;
          }
          const cfg = configFor(base, experiment);
          const json = JSON.stringify(state.row?.entryConfig ?? cfg);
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
          const gap = minute === null ? 0 : Math.max(0, minute - (newDay ? -1 : prev.minuteIndex ?? -1) - 1);
          const lostThrough = this.pending.get(date)?.quotes.get(symbol);
          if (lostThrough) state.lastQuote = Math.max(state.lastQuote ?? 0, lostThrough);
          const invalid = lostThrough && quoteAt && quoteAt <= lostThrough ? '存储中断，跳过已丢失的快照'
            : state.resetAt && batch.timestampMs < state.resetAt ? '已中止，忽略在途行情'
            : batch.globalStale ? '行情陈旧'
            : !quote || quote.symbol !== symbol || !item.snapshotValid || quote.tradeDate !== date || !quoteAt ||
              getShanghaiParts(quoteAt).dateStr !== date || minute === null ||
              timestampToMinuteIndex(at) !== minute || timestampToMinuteIndex(quoteAt) !== minute ||
              quoteAt > at || at - quoteAt > 60_000 || quote.price !== item.price || !(quote.price > 0)
              ? '本轮快照缺失或未对齐'
            : quoteAt < Math.max(this.subscriptionStart ?? 0, state.resumedAt ?? 0) ? '重启或重新加入前的旧报价'
            : state.lastQuote !== undefined && quoteAt < state.lastQuote ? '行情时间倒退' : null;
          if (!invalid && quoteAt === state.lastQuote) continue;
          let result: ReturnType<LiveJournalStore['evaluate']> | undefined;
          let calculationFailed = false;
          if (!invalid && quoteAt) {
            state.lastQuote = quoteAt;
            try {
              result = this.evaluate(state, batch, item, cfg, liveBar, at);
            } catch {
              // 引擎实例与恢复点隔离。只跳过该策略；SQLite 异常仍向外抛出并整批回滚。
              calculationFailed = true;
            }
          }
          const decision = result?.decisions[symbol];
          const event = result?.triggeredEvents[0];
          const reason = invalid ?? (calculationFailed ? '策略计算异常' : !liveBar ? '缺本机实时闭合分钟，仅检查快照退出'
            : decision?.skipped ? decision.reason : null);
          const missed = (invalid || calculationFailed || !liveBar) && minute !== null && minute !== state.lastGapMinute;
          if (missed) state.lastGapMinute = minute;
          state.summary = {
            ...identity, joinedAt: prev.joinedAt, observedAt: at, quoteAt, minuteIndex: minute,
            status: reason ? 'SKIPPED' : 'ACTIVE', reason, gaps: (newDay ? 0 : prev.gaps) + gap + (missed ? 1 : 0),
          };
          if (calculationFailed || newDay || changedConfig || prev.minuteIndex !== minute || prev.reason !== reason ||
              prev.status !== state.summary.status || event || (decision && !decision.skipped)) {
            const checks = decision && { ...decision, config: undefined };
            this.append(state, date, at, reason ? 'SKIP' : 'DECISION',
              { minute, gap, joined: !old, reason, checks, status: state.summary.status }, input(),
              calculationFailed ? 'ERROR:' + quoteAt : null);
          }
          if (event) {
            const meta = event.fusionMeta!;
            if (meta.isEntry) {
              state.open = { ...identity, positionId: randomUUID(), side: meta.tradeSide ?? 'FWD',
                entryAt: at, entryPrice: meta.triggerPrice, stopLossPrice: meta.stopLossPrice, endAt: null, endPrice: null,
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
            const signal = { ...event, ...identity, quoteAt, positionId: position.positionId, isRead: true };
            state.keys.push(event.ruleKey);
            this.append(state, date, at, meta.isEntry ? 'OPEN' : meta.limitBlocked ? 'BLOCKED' : 'CLOSED',
              { signal, position, row: state.row }, input(), event.ruleKey);
          }
          this.save(state);
        }
      }
      for (const state of runs) {
        if (active.has(state.summary.runId) || state.summary.status === 'PAUSED') continue;
        state.summary.status = 'PAUSED';
        state.summary.observedAt = at;
        state.summary.reason = '已停用或不在当前做 T 范围';
        this.append(state, date, at, 'PAUSED', state.summary);
        this.save(state);
      }
    });
  }

  private evaluate(state: Checkpoint, batch: FusionEvaluationBatchInput, item: FusionSymbolEvaluationInput,
    cfg: FusionStrategyConfig, liveBar: boolean, at: number) {
    const engine = new FusionStrategyEngine(cfg);
    engine.hydrate(state.date, state.row ? [state.row] : [], state.keys);
    const result = engine.evaluate({ ...batch, timestampMs: at, captureReview: true, symbols: [{
      ...item, etfStrategy: cfg.etfStrategy, entryAfterSwitchReady: state.joinedMinute !== item.minuteIndex,
      todayBars: liveBar ? item.todayBars : [],
    }] });
    state.row = engine.getPositions()[0];
    return result;
  }

  snapshot(tradeDate: string): LiveStrategyJournal {
    const runs = this.runs();
    // 截至所选交易日，每条策略最后一次仓位变动决定是否仍未平。禁止从最新恢复点倒推历史。
    const positions: JournalPosition[] = [];
    const last = this.db.prepare(`SELECT details FROM journal_events WHERE run=? AND trade_date<=?
      AND kind IN ('OPEN','BLOCKED','CLOSED','RESET') ORDER BY trade_date DESC,id DESC LIMIT 1`);
    for (const r of runs) {
      const record = last.get(r.summary.runId, tradeDate);
      if (record) {
        const { position } = JSON.parse(String(record.details));
        if (position.status === 'OPEN') positions.push(position);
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
    return { tradeDate, summaries, positions, signals, warnings };
  }

  reset(req: ResetStrategyPositionRequest, at: number): ResetStrategyPositionResult {
    if (!req || typeof req.runId !== 'string' || typeof req.positionId !== 'string' || !validReason(req.reason))
      return { ok: false, message: '请选择具体持仓并填写 1–200 字中止原因' };
    return this.transaction(() => {
      const state = this.runs().find(r => r.summary.runId === req.runId);
      if (!state?.open || state.open.positionId !== req.positionId || state.row?.status !== 'OPEN' ||
          state.open.runId !== req.runId || state.row.symbol !== state.open.symbol ||
          state.row.side !== state.open.side || state.row.entryPrice !== state.open.entryPrice ||
          state.row.entryDate !== getShanghaiParts(state.open.entryAt).dateStr ||
          at < state.summary.observedAt) return { ok: false, message: '持仓已变化或已中止，请刷新' };
      const position = { ...state.open, status: 'RESET', endAt: at, reason: req.reason.trim(), blocked: false };
      const before = state.row;
      state.row = resetRow(before, at);
      state.resetAt = at;
      delete state.open;
      this.append(state, getShanghaiParts(at).dateStr, at, 'RESET', { position, before, after: state.row },
        null, 'RESET:' + req.positionId);
      this.save(state);
      return { ok: true, message: '已中止该笔静默跟踪，未模拟成交' };
    });
  }
}
