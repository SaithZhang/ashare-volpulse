import type { DatabaseSync } from 'node:sqlite';
import { isExchangeFundSymbol } from '../../shared/constants';
import { getShanghaiParts, timestampToMinuteIndex, getElapsedSecondsInMinute } from '../../core/tradingClock';
import type { JournalPosition } from '../../shared/liveStrategyJournal';
import {
  isPerformanceDate, isStrategyPerformanceQuery, type StrategyPerformanceQuery,
  type StrategyPerformanceReport, type PerformanceRow, type PerformanceVersion,
  type PerformanceTrade, type PerformanceDay,
} from '../../shared/strategyPerformance';

type Amount = number | null;
const positive = (x: number | undefined | null): x is number => Number.isFinite(x) && x! > 0;
const money = (x: number) => Math.round(x * 1e8) / 1e8;
const sum = (xs: Amount[]) => xs.length && xs.every(x => x !== null)
  ? money((xs as number[]).reduce((a, b) => a + b, 0)) : null;
const key = (v: PerformanceVersion) => JSON.stringify([v.strategyId, v.version]);
const dateAt = (ms: number) => getShanghaiParts(ms).dateStr;
function closedAt(at: number) {
  const minute = timestampToMinuteIndex(at);
  return minute === null ? -1 : minute - (getElapsedSecondsInMinute(at) === 60 ? 0 : 1);
}
interface Mark { at: number; price: number; quote: number; prev: number; prior?: { tradeDate: string; price: number } }
interface Lot {
  entry: JournalPosition;
  start: number;
  end?: JournalPosition;
  stop?: number;
  bases: Map<number, number>;
  invalid?: string;
  incomplete: boolean;
  archivedDay?: number;
}
function history(v: PerformanceVersion) {
  return { v, v3: v.strategyId.startsWith('V3'), marks: new Map<number, Mark>(),
    quotes: new Map<number, Mark[]>(), lots: new Map<string, Lot>(), breaks: new Set<number>(),
    skipped: new Set<number>(), sessions: new Set<number>(), holding: false, warnings: new Set<string>(), resets: new Map<number, number>() };
}
type History = ReturnType<typeof history>;
interface Details {
  position?: JournalPosition;
  before?: { open?: JournalPosition };
  prior?: Mark['prior'];
  prev?: number;
  start?: number;
  end?: number;
  lastSavedAt?: number;
  resumedAt?: number;
  missed?: boolean;
  signal?: { execution?: unknown };
}
interface Input {
  liveBar: boolean;
  stale: boolean;
  closed?: { minuteIndex: number; price: number };
  quote?: { timestampMs: number; tradeDate: string; price: number; prevClose: number };
  v3?: { previousCloseBar?: Mark['prior'] };
}
function parse<T>(s: unknown): T | undefined {
  try { return JSON.parse(String(s)) ?? undefined; } catch { return undefined; }
}

// 日期序号乘 240 加真实闭合分钟，午休不产生空槽。只读身份列，绝不从最新 state 倒推历史。
function load(db: DatabaseSync, runs: Map<string, History>, calendar: string[], from: string,
  until: string, symbol: string, warnings: string[]) {
  const index = new Map(calendar.map((d, i) => [d, i]));
  const ids = [...runs.keys(), 'storage', 'restart'];
  const rows = db.prepare(`SELECT e.run,e.kind,e.trade_date,e.recorded_at,e.details,e.rule,i.input
    FROM journal_events e LEFT JOIN journal_inputs i ON i.id=e.input_id AND i.symbol=?
      AND i.trade_date=e.trade_date AND i.observed_at=e.recorded_at
    WHERE e.run IN (${ids.map(() => '?')}) AND e.trade_date BETWEEN ? AND ?
    ORDER BY e.trade_date,e.id`).iterate(symbol, ...ids, from, until);
  let lastInput: unknown;
  let input: Input | undefined;
  for (const row of rows) {
    const date = String(row.trade_date), at = Number(row.recorded_at), day = index.get(date);
    // SYNC 的日期是实际操作日，可能休市。旧仓只在原日估值，新仓从下一交易日开始计分。
    if (row.kind === 'SYNC') {
      const h = runs.get(String(row.run)), d = parse<Details>(row.details), p = d?.position;
      const origin = p && index.get(dateAt(p.entryAt));
      if (!h || !p || p.strategy !== h.v.strategyId || p.version !== h.v.version ||
          !Number.isSafeInteger(at) || dateAt(at) !== date || origin === undefined || origin + 1 >= calendar.length ||
          p.runId !== row.run || p.symbol !== symbol || !positive(p.syncBasis)) continue;
      const old = h.lots.get(d?.before?.open?.positionId ?? '');
      if (old) old.archivedDay = origin;
      h.lots.set(p.positionId, { entry: p, start: (origin + 1) * 240, bases: new Map(), incomplete: false });
      h.holding = true;
      h.warnings.add('同步主 D，原仓封存。同步仓从前收折算计分，仅扣退出费用');
      continue;
    }
    if (day === undefined || !Number.isSafeInteger(at) || dateAt(at) !== date) continue;
    const d = parse<Details>(row.details);
    const run = String(row.run);
    if (run === 'storage' || run === 'restart') {
      const a = closedAt(d?.start ?? d?.lastSavedAt ?? at), b = closedAt(d?.end ?? d?.resumedAt ?? at);
      for (const h of runs.values()) {
        for (let m = Math.max(0, a); m <= Math.max(0, b); m++) h.breaks.add(day * 240 + m);
      }
      warnings.push(date + (run === 'restart' ? ' 重启间隔未核验' : ' 存储写入缺口'));
      continue;
    }
    const h = runs.get(run)!;
    const minute = closedAt(at), k = day * 240 + Math.max(0, minute);
    // 按真实观察时段归属。13:00 首帧的闭合分钟仍可能为上午的 119。
    const current = timestampToMinuteIndex(at);
    if (current !== null && (row.kind === 'DECISION' || row.kind === 'SKIP'))
      h.sessions.add(day * 240 + (current < 120 ? 119 : 239));
    if (!d) { h.breaks.add(k); h.warnings.add('事件内容损坏'); continue; }
    if (row.input !== lastInput) { input = parse<Input>(row.input); lastInput = row.input; }
    const q = input?.quote, bar = input?.closed;
    const valid = q && q.tradeDate === date && positive(q.price) && q.timestampMs <= at &&
      at - q.timestampMs <= 60000 && !input?.stale && dateAt(q.timestampMs) === date &&
      timestampToMinuteIndex(q.timestampMs) === timestampToMinuteIndex(at);
    const aligned = valid && input?.liveBar && minute >= 0 && bar?.minuteIndex === minute && positive(bar.price);
    if (row.kind === 'DECISION' && aligned) {
      const mark = { at, price: bar.price, quote: q.price, prev: q.prevClose, prior: input?.v3?.previousCloseBar };
      if (h.marks.has(k) && h.marks.get(k)!.price !== mark.price) {
        h.breaks.add(k);
        h.warnings.add('同一分钟闭合价发生修订，严格样本剔除');
      }
      if (!h.marks.has(k)) h.marks.set(k, mark);
      if (!h.v3 && h.holding) {
        const points = h.quotes.get(k) ?? [];
        points.push(mark);
        h.quotes.set(k, points);
      }
    } else if (row.kind === 'PAUSED' || row.kind === 'RESET' || row.kind === 'DECISION' ||
        (row.kind === 'SKIP' && String(row.rule).startsWith('ERROR:'))) {
      h.breaks.add(k);
    } else if (row.kind === 'SKIP' && d.missed && minute >= 0) {
      h.skipped.add(k);
    }
    if (row.kind === 'RESET') h.resets.set(day, (h.resets.get(day) ?? 0) + 1);
    const p = d.position;
    if (!p || p.runId !== run || p.symbol !== symbol || p.strategy !== h.v.strategyId ||
        p.version !== h.v.version || !p.positionId) continue;
    if (d.signal?.execution) h.v3 = true;
    if (row.kind === 'OPEN' && p.entryAt === at && positive(p.entryPrice)) {
      h.holding = true;
      h.lots.set(p.positionId, { entry: p, start: k, bases: new Map(), incomplete: !aligned,
        invalid: valid ? undefined : '开仓快照依据缺失' });
      continue;
    }
    const lot = h.lots.get(p.positionId);
    if (!lot) {
      if (row.kind === 'CLOSED') h.warnings.add('缺少原始开仓，不能归因');
      continue;
    }
    if (row.kind === 'BASIS') {
      const prior = d.prior;
      const synced = lot.entry.syncBasis !== undefined;
      const old = lot.bases.get(day - 1) ?? lot.entry.syncBasis ?? lot.entry.entryPrice;
      const price = synced ? p.syncBasis : p.entryPrice;
      if (valid && !p.basisUnknown && prior?.tradeDate === calendar[day - 1] && positive(prior.price) &&
          positive(d.prev) && positive(price) && d.prev === q.prevClose &&
          Math.abs(price - old * d.prev / prior.price) < 1e-7) lot.bases.set(day, price);
      else lot.invalid = '跨日 BASIS 缺失或无效';
    }
    if (row.kind === 'CLOSED' || row.kind === 'RESET') {
      h.holding = false;
      lot.end = p;
      lot.stop = k;
      if (!aligned) lot.incomplete = true;
      if (p.endAt !== at || (row.kind === 'CLOSED' && (!positive(p.endPrice) || !valid)))
        lot.invalid = '平仓时间或快照依据缺失';
    }
  }
  // 跳过帧只在该分钟始终没有有效决策时形成缺口。硬断点永远不由后续报价消除。
  for (const h of runs.values()) {
    for (const k of h.skipped) if (!h.marks.has(k)) h.breaks.add(k);
  }
}

export function readStrategyPerformance(db: DatabaseSync, query: StrategyPerformanceQuery, asOf: string): StrategyPerformanceReport {
  if (!isStrategyPerformanceQuery(query) || !isPerformanceDate(asOf)) throw new Error('无效成绩查询');
  const { symbol, mode, period } = query, etf = isExchangeFundSymbol(symbol);
  const baseline = query.baseline ?? { strategyId: etf ? 'D' : 'stock', version: '1' };
  const versions = new Map([...query.versions, baseline].map(v => [key(v), history(v)]));
  const costs = { quantity: etf ? 10000 : 100, commissionRate: .00025, minimumCommission: 5,
    sellRate: etf ? 0 : .0005, slippageTicks: 0 as const, ...query.costs };
  const report: StrategyPerformanceReport = { symbol, asOf, mode, baseline, costs, tickSize: etf ? .001 : .01,
    dates: [], rows: [], warnings: [], commonMinutes: 0 };
  const until = period === 'custom' && query.endDate! < asOf ? query.endDate! : asOf;
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
  if (!['journal_runs','journal_events','journal_inputs'].every(t => exists.get(t))) {
    report.warnings.push('尚无前向日志表');
    return report;
  }
  const runs = new Map<string, History>();
  for (const r of db.prepare('SELECT id,strategy,version FROM journal_runs WHERE symbol=?').all(symbol)) {
    const h = versions.get(key({ strategyId: String(r.strategy), version: String(r.version) }));
    if (h) runs.set(String(r.id), h);
  }
  const calendar = exists.get('trading_days') ? db.prepare(
    'SELECT date FROM trading_days WHERE is_open=1 AND date<=? ORDER BY date').all(until).map(r => String(r.date)) : [];
  const lower = period === 'today' ? asOf : period === 'custom' ? query.startDate! :
    period === 'all' ? '' : calendar.slice(period === '5d' ? -5 : -20)[0] ?? '';
  const observed = db.prepare(`SELECT DISTINCT trade_date FROM journal_events e JOIN journal_runs r ON r.id=e.run
    WHERE r.symbol=? AND e.kind!='SYNC' AND trade_date BETWEEN ? AND ? ORDER BY trade_date`).all(symbol, lower, until).map(r => String(r.trade_date));
  const known = new Set(calendar);
  if (!calendar.length || observed.some(d => !known.has(d))) {
    report.warnings.push('交易日历不全，缺失日期仅展示有日志的样本，跨日不可推算');
    if (period === '5d' || period === '20d') {
      if (!calendar.length || observed.some(d => !known.has(d) && d >= calendar.slice(period === '5d' ? -5 : -20)[0]))
        return report;
    }
  }
  const axis = [...new Set([...calendar, ...observed])].sort();
  const dates = report.dates = period === 'today' ? axis.filter(d => d === asOf) :
    period === 'custom' ? axis.filter(d => d >= query.startDate!) :
    period === 'all' ? axis.filter(d => d >= observed[0]) : calendar.slice(period === '5d' ? -5 : -20);
  if (!dates.length || !axis.includes(dates[0])) {
    report.warnings.push('所选区间无可核验交易日或前向样本');
    return report;
  }
  if ((period === '5d' && dates.length < 5) || (period === '20d' && dates.length < 20))
    report.warnings.push('交易日历长度不足，展示可用部分');
  let from = dates[0];
  const previous = db.prepare(`SELECT kind,details FROM journal_events WHERE run=? AND trade_date<?
    AND kind IN ('OPEN','BLOCKED','CLOSED','RESET','BASIS','SYNC') ORDER BY trade_date DESC,id DESC LIMIT 1`);
  for (const id of runs.keys()) {
    const last = previous.get(id, dates[0]);
    const p = parse<Details>(last?.details)?.position;
    if (p?.status === 'OPEN' && dateAt(p.entryAt) < from) from = dateAt(p.entryAt);
  }
  if (from < dates[0] && !known.has(from)) {
    const earlier = db.prepare(`SELECT DISTINCT trade_date FROM journal_events
      WHERE kind!='SYNC' AND trade_date>=? AND trade_date<?`).all(from, dates[0]);
    axis.unshift(...earlier.map(r => String(r.trade_date)).filter(d => !known.has(d)));
    axis.sort();
  }
  const first = axis.indexOf(dates[0]);
  load(db, runs, axis, from, until, symbol, report.warnings);
  // 只在检查完全部决策后提示。后续正常消费的 119 不误报，不补 marks 或改动收益。
  if (symbol === '588000.SH' && exists.get('journal_close_quotes')) {
    const days = new Map(dates.map((date, i) => [date, first + i]));
    for (const row of db.prepare(`SELECT trade_date,minute,max(quote_at) AS stamp FROM journal_close_quotes
        WHERE symbol=? AND trade_date BETWEEN ? AND ? GROUP BY trade_date,minute`).all(symbol, dates[0], until)) {
      const day = days.get(String(row.trade_date));
      if (day === undefined) continue;
      const k = day * 240 + Number(row.minute);
      for (const h of runs.values()) {
        if (!h.sessions.has(k)) continue;
        const label = `${row.trade_date} ${row.minute === 119 ? '11:30' : '15:00'}`;
        if (!row.stamp) h.warnings.add(label + ' 缺可核验收盘快照，全天行情完整性未确认');
        else if (!h.marks.has(k)) h.warnings.add(label + ' 收盘快照已到但无策略决策');
      }
    }
  }
  const histories = [...versions.values()];
  const ordered = [...histories].sort((a, b) => key(a.v).localeCompare(key(b.v)));
  let conflicts = 0;
  const common = new Map<number, Mark>();
  for (const [k, m] of ordered[0].marks) {
    if (histories.every(h => h.marks.has(k) && !h.breaks.has(k))) {
      if (ordered.some(h => h.marks.get(k)!.price !== m.price || h.marks.get(k)!.prev !== m.prev)) {
        conflicts++;
        continue;
      }
      common.set(k, m);
      if (k >= first * 240) report.commonMinutes++;
    }
  }
  if (conflicts) report.warnings.push(`共同分钟闭合价冲突，剔除 ${conflicts} 分钟`);
  if (!report.commonMinutes) report.warnings.push('没有共同有效闭合分钟');
  if (mode === 'native') report.warnings.push('原口径各用自身窗口，不能直接排名');
  report.rows = histories.map(h => score(report, h, common, axis, known, first));
  const base = report.rows.find(r => key(r) === key(baseline))!;
  for (const r of report.rows) {
    if (mode === 'common' && r.incrementalNet !== null && base.incrementalNet !== null)
      r.vsBaseline = money(r.incrementalNet - base.incrementalNet);
    else r.warnings.push('缺共同完整区间收益，无法比较基准');
  }
  return report;
}

function score(report: StrategyPerformanceReport, h: History, common: Map<number, Mark>,
  axis: string[], known: Set<string>, first: number): PerformanceRow {
  const { costs: c, tickSize, dates } = report;
  const strict = report.mode === 'common';
  const marks = strict ? common : h.marks;
  const fee = (price: number, sell: boolean) => {
    const slip = c.slippageTicks * tickSize;
    const value = (price + (sell ? -slip : slip)) * c.quantity;
    return Math.max(c.minimumCommission, c.commissionRate * value) +
      (sell ? c.sellRate * value : 0) + slip * c.quantity;
  };
  const warnings = h.warnings;
  const trades: PerformanceTrade[] = [];
  const days: PerformanceDay[] = [];
  const last = new Map<number, number>();
  let startKey = Infinity, endKey = -1, minutes = 0, gaps = 0, resets = 0;
  const count = (map: Map<number, Mark>, k: number) => Number(map.has(k));
  for (let i = 0; i < dates.length; i++) {
    const day = first + i;
    let n = 0, shared = 0, holes = 0, lo = 240, hi = -1;
    for (let k = day * 240; k < (day + 1) * 240; k++) {
      n += count(h.marks, k);
      shared += count(common, k);
      if (marks.has(k)) {
        startKey = Math.min(startKey, k);
        endKey = k;
        last.set(day, k);
      }
      if (h.marks.has(k) || h.breaks.has(k)) { lo = Math.min(lo, k % 240); hi = k % 240; }
    }
    for (let m = lo; m <= hi; m++) {
      const k = day * 240 + m;
      if (!h.marks.has(k) || h.breaks.has(k)) holes++;
    }

    const reset = h.resets.get(day) ?? 0;
    days.push({ date: dates[i], minutes: n, commonMinutes: shared, gaps: holes, resets: reset,
      closedCount: 0, realizedNet: null, floating: null, incrementalNet: null });
    minutes += n;
    gaps += holes;
    resets += reset;
  }
  const empty = days.filter(d => !d.minutes).length;
  if (empty) warnings.add(`${empty}/${days.length} 日无有效闭合分钟，详见逐日`);
  const continuous = (a: number, b: number) => {
    if (a > b) return false;
    for (let k = a; k <= b; k++) if (!marks.has(k) || h.breaks.has(k)) return false;
    return true;
  };
  const complete = continuous(startKey, endKey) && last.size === dates.length && !resets;
  if (!complete) warnings.add('窗口不连续、日缺报或重置，区间对照和完整路径不可用');
  // 同一标的各版本使用同一闭合价做敏感性，原始成交与费用仍按各自机制计算。
  function factor(day: number): Amount {
    if (!known.has(axis[day]) || !known.has(axis[day - 1])) return null;
    const m = marks.get(day * 240) ?? marks.get(last.get(day) ?? -1);
    const prior = m?.prior?.tradeDate === axis[day - 1] ? m.prior.price : marks.get(day * 240 - 1)?.price;
    return positive(prior) && positive(m?.prev) ? m.prev / prior : null;
  }
  let hold: Amount = null;
  if (complete) {
    let origin: Amount = marks.get(startKey)!.price;
    for (let day = first + 1; day < first + dates.length; day++) {
      const f = factor(day);
      if (!f) { origin = null; break; }
      origin *= f;
    }
    if (origin !== null) hold = money((marks.get(endKey)!.price - origin) * c.quantity);
  }
  if (hold === null) warnings.add('持有对照缺完整窗口或跨日收盘依据');
  const invalidDays = new Set<number>();
  for (const [i, d] of days.entries()) {
    const day = first + i, n = strict ? d.commonMinutes : d.minutes;
    const end = last.get(day);
    if (d.resets || end === undefined || !continuous(end - n + 1, end)) invalidDays.add(day);
  }
  let earlyCount = 0, givebackCount = 0, pathCount = 0;
  let equity = 0, peak = 0, drawdown = 0, loss = 0, early: Amount = null, giveback: Amount = null;
  let openCount = 0, pathValid = complete;
  const lastDay = first + dates.length - 1;
  let lastBreak = -1;
  for (const k of h.breaks) lastBreak = Math.max(lastBreak, k);
  for (const lot of h.lots.values()) {
    const p = lot.entry, end = lot.end, startDay = Math.floor(lot.start / 240);
    const synced = p.syncBasis !== undefined;
    const stopDay = lot.archivedDay ?? (lot.stop === undefined ? lastDay : Math.floor(lot.stop / 240));
    if (stopDay < first) continue;
    const stop = lot.stop ?? last.get(stopDay);
    const status = end?.status ?? 'OPEN';
    const archived = lot.archivedDay !== undefined;
    if (!end && !archived) openCount++;
    // 封存仓沿用原日估值与增量算法，不进入现仓、成交或跨段净值。
    if (archived) pathValid = false;
    const brokenEnd = archived
      ? [...h.breaks].some(k => k >= (stop ?? Infinity) && k < (stopDay + 1) * 240)
      : lastBreak >= (stop ?? Infinity);
    const rev = p.side === 'REV', multiplier = c.quantity * (rev ? -1 : 1);
    const entryFee = synced ? 0 : fee(p.entryPrice, rev);
    const basis = new Map<number, number>(synced ? [] : [[startDay, p.entryPrice]]);
    let reason = lot.invalid ?? null;
    if (status === 'RESET') reason = '重置中止，不产生模拟成交';
    else if (stop === undefined || stop < lot.start || (!end && brokenEnd)) reason = '未平缺区间末有效估值';
    else if (strict && (lot.incomplete || !continuous(lot.start, stop))) reason = '开平或未平路径跨共同分钟缺口';
    for (let day = synced ? startDay : startDay + 1; day <= stopDay; day++) {
      const f = factor(day);
      const adjusted = h.v3 || synced ? lot.bases.get(day) : f && basis.get(day - 1)! * f;
      if (!positive(adjusted) || !known.has(axis[day]) || !known.has(axis[day - 1])) {
        reason = '跨日缺交易日历、BASIS 或前收折算依据';
        break;
      }
      basis.set(day, adjusted);
    }
    const adjustedEntry = basis.get(stopDay) ?? null;
    // 快照开仓时，该帧附带的闭合价在开仓之前。未到下一根时只用开仓后的真实快照。
    const openMark = !h.v3 && stop !== undefined && ((!synced && stop === lot.start) || !strict)
      ? h.quotes.get(stop)?.at(-1)?.quote ?? (stop === lot.start && !synced ? p.entryPrice : marks.get(stop)?.price)
      : marks.get(stop ?? -1)?.price;
    const price = end ? end.endPrice : openMark ?? null;
    if (!positive(price) && !reason) reason = '缺成交价或估值';
    const included = !reason && adjustedEntry !== null && positive(price);
    const gross = included ? money((price! - adjustedEntry!) * multiplier) : null;
    const cost = included ? money(entryFee + (end ? fee(price!, !rev) : 0)) : null;
    const net = gross !== null && cost !== null ? money(gross - cost) : null;
    const a = common.get(lot.start)?.price, b = common.get(stop ?? -1)?.price;
    const minuteNet = !synced && included && !lot.incomplete && end && a && b
      ? money((b - a * adjustedEntry! / p.entryPrice) * multiplier - fee(a, rev) - fee(b, !rev)) : null;
    const audit: PerformanceTrade = { positionId: p.positionId, side: p.side, status, entryAt: p.entryAt,
      endAt: end?.endAt ?? null, entryPrice: p.entryPrice, adjustedEntry, endPrice: price,
      overnightCount: adjustedEntry === null ? null : stopDay - startDay + Number(synced), gross, cost, net, minuteNet,
      included, reason: reason ?? end?.reason ?? null, ...(synced ? { syncBasis: p.syncBasis } : {}) };
    if (!archived) trades.push(audit);
    audit.maxFloatingLoss = audit.maxDrawdown = audit.giveback = audit.soldEarly = null;
    if (!included || stop === undefined || net === null) {
      if (reason) warnings.add(reason);
      for (let day = Math.max(first, startDay); day <= stopDay; day++) invalidDays.add(day);
      pathValid = false;
      continue;
    }
    if (end) {
      const day = days[stopDay - first];
      day.closedCount++;
      day.realizedNet = money((day.realizedNet ?? 0) + net);
    }
    let previous: Amount = 0;
    if (startDay < first) {
      const close = marks.get(first * 240 - 1);
      previous = close ? (close.price - basis.get(first - 1)!) * multiplier - entryFee : null;
      if (!close) warnings.add('缺区间前一交易日收盘估值，不能拆分跨期增量');
    }
    let best = -Infinity, lotPeak = 0, lotDrawdown = 0, lotLoss = 0;
    let lotValid = !lot.incomplete, lotEquity = 0;
    if (lot.incomplete) pathValid = false;
    for (let day = Math.max(first, startDay); day <= stopDay; day++) {
      const daily = days[day - first], k0 = Math.max(day * 240, lot.start);
      const k1 = day === stopDay ? stop : day * 240 + 239;
      const entry = basis.get(day)!;
      const value = (x: number) => money((x - entry) * multiplier - entryFee);
      const final = day === stopDay && end;
      const mark = marks.get(k1);
      const current = day === stopDay ? net : mark ? value(mark.price) : null;
      if (!final) daily.floating = current;
      if (current === null || previous === null || !continuous(k0, k1)) {
        invalidDays.add(day);
        pathValid = lotValid = false;
      } else {
        daily.incrementalNet = money((daily.incrementalNet ?? 0) + current - previous);
        const record = (x: number) => {
          const e = equity + x - previous!;
          peak = Math.max(peak, e);
          drawdown = Math.max(drawdown, peak - e);
          lotPeak = Math.max(lotPeak, x - previous! + lotEquity);
          lotDrawdown = Math.max(lotDrawdown, lotPeak - (x - previous! + lotEquity));
          lotLoss = Math.max(lotLoss, -x);
          best = Math.max(best, x);
        };
        if (startDay === day) record(-entryFee);
        for (let k = k0; k <= k1; k++) {
          const m = marks.get(k)!;
          if (k > lot.start || h.v3 || synced) record(value(m.price));
          if (!h.v3) for (const q of h.quotes.get(k) ?? []) {
            if (!end && strict && k === stop && k > lot.start) continue;
            if (q.at >= p.entryAt && (!end || q.at < end.endAt!)) record(value(q.quote));
          }
        }
        record(current);
        equity += current - previous;
        lotEquity += current - previous;
      }
      previous = current;
    }
    if (archived) continue;
    if (lotValid) {
      pathCount++;
      loss = Math.max(loss, lotLoss);
      audit.maxFloatingLoss = money(lotLoss);
      audit.maxDrawdown = money(lotDrawdown);
    }
    if (end) {
      if (lotValid && Number.isFinite(best)) {
        givebackCount++;
        audit.giveback = money(Math.max(0, best - net - fee(price!, !rev)));
        giveback = money((giveback ?? 0) + audit.giveback);
      }
      // 平仓后至同日最后一根的最大有利价差，只看已观察到的后续分钟。
      const tail = last.get(stopDay);
      if (tail !== undefined && tail > stop && continuous(stop, tail)) {
        let missed = 0;
        for (let k = stop + 1; k <= tail; k++) missed = Math.max(missed, (marks.get(k)!.price - price!) * multiplier);
        earlyCount++;
        audit.soldEarly = money(missed);
        early = money((early ?? 0) + missed);
      }
    }
  }
  for (const day of invalidDays) days[day - first].incrementalNet = null;
  const valid = trades.filter(t => t.included);
  const closed = valid.filter(t => t.status === 'CLOSED');
  const wins = closed.filter(t => t.net! > 0), losses = closed.filter(t => t.net! < 0);
  const mean = (xs: PerformanceTrade[]) => sum(xs.map(t => t.net))! / xs.length;
  const incrementalNet = pathValid && valid.length ? money(equity) : null;
  const minuteNet = sum(closed.map(t => t.minuteNet));
  const floating = sum(valid.filter(t => t.status === 'OPEN').map(t => t.net));
  if (!pathCount) warnings.add('缺完整持仓路径，最大浮亏不可用');
  if (!closed.length) warnings.add('无可计入平仓，整笔收益、成本和胜率不可用');
  if (!wins.length || !losses.length) warnings.add('缺净盈利或净亏损样本，盈亏比不可用');
  if (minuteNet === null) warnings.add('缺共同执行分钟价或平仓样本');
  if (floating === null) warnings.add(openCount ? '未平估值不可用' : '无未平仓');
  if (earlyCount) warnings.add(`卖飞仅至当日最后有效观察，覆盖 ${earlyCount}/${closed.length} 笔`);
  if (givebackCount && givebackCount < closed.length) warnings.add(`回吐仅覆盖 ${givebackCount}/${closed.length} 笔`);
  if (pathCount && !pathValid) warnings.add(`浮亏仅含连续持仓路径 ${pathCount}/${trades.length} 笔，非完整区间`);
  if (early === null) warnings.add('缺平仓后连续观察，卖飞不可用');
  if (giveback === null) warnings.add('缺完整平仓路径，回吐不可用');
  if (incrementalNet === null) warnings.add('无有效交易或路径不完整，区间增量和完整回撤不可用');
  return { ...h.v, execution: h.v3 ? 'V3 信号后次根闭合价' : '实时快照触发价',
    minutes, gaps, resets, openCount, closedCount: closed.length, days, trades, warnings: [...warnings],
    overnightCount: sum(valid.map(t => t.overnightCount)), gross: sum(closed.map(t => t.gross)),
    net: sum(closed.map(t => t.net)), cost: sum(closed.map(t => t.cost)), minuteNet, floating,
    winRate: closed.length ? wins.length / closed.length : null,
    profitLossRatio: wins.length && losses.length ? -mean(wins) / mean(losses) : null,
    incrementalNet, hold, vsHold: hold === null ? null : incrementalNet, vsBaseline: null,
    soldEarly: early, giveback, maxFloatingLoss: pathCount ? money(loss) : null,
    maxDrawdown: incrementalNet === null ? null : money(drawdown) };
}
