import { getShanghaiParts, minuteIndexToLabel, type MarketPhase } from '../../core/tradingClock';
import type { LiveStrategyJournal, JournalIdentity } from '../../shared/liveStrategyJournal';
import type { AlertEventInput, FusionAlertMeta, FusionPositionRow } from '../../shared/types';
import { closedMinuteAt } from '../storage/liveStrategyJournal';

const PARITY_SYMBOL = '588000.SH';
const matches = (s: JournalIdentity) => s.symbol === PARITY_SYMBOL && s.strategy === 'D' && s.version === '1';
const ticks = (p: number) => Math.round(p * 1000);
const valid = (p: number | null | undefined): p is number => !!p && p > 0 && Number.isFinite(p);
const gross = (side: string, cost: number, price: number) =>
  (ticks(price) - ticks(cost)) * (side === 'REV' ? -10 : 10);

interface Frame {
  date: string;
  at: number;
  observedAt: number;
  phase: MarketPhase;
  live: boolean;
  enabled: boolean;
  mark: number | null;
  main?: FusionPositionRow;
  events: readonly AlertEventInput[];
  journal?: LiveStrategyJournal;
}
export interface ForwardCheckpoint {
  date: string;
  coverage?: { minute: number; status: string };
  row?: FusionPositionRow;
  lastQuote?: number;
}

function signal(meta: FusionAlertMeta) {
  if (!valid(meta.triggerPrice)) throw Error('信号价缺失');
  const side = meta.tradeSide ?? 'FWD';
  const action = meta.isEntry ? '开' : meta.limitBlocked ? '受阻' : '平';
  return side + action + meta.action + '@' + meta.triggerPrice.toFixed(3);
}

function position(p: Pick<FusionPositionRow, 'side' | 'entryPrice'> & { status: string } | undefined, mark: number | null) {
  if (p?.status !== 'OPEN') return '空仓';
  if (!valid(p.entryPrice)) throw Error('成本缺失');
  return p.side + '@' + p.entryPrice.toFixed(3) + (valid(mark) ? ' 浮盈' + gross(p.side, p.entryPrice, mark) : '');
}

interface Issue { key: string; detail: string; immediate?: boolean }
interface Slot {
  minute: number;
  start: number;
  initial: boolean;
  events: FusionAlertMeta[];
  pending?: Issue;
  since: number;
}

/** 只订阅完成两侧处理的采集帧。每分钟保留所有快照事件，不能只比较最终仓位。 */
export class ForwardDParity {
  private date = '';
  private slot?: Slot;
  private active?: Issue;
  private warning?: string;
  private healthy = false;

  constructor(private readonly read: () => ForwardCheckpoint | undefined,
    private readonly audit: (message: string) => void,
    private readonly notify: (message: string) => void) {}

  private record(minute: number, detail: string) {
    const label = minute < 0 ? '09:30 首帧' : minuteIndexToLabel(minute);
    const message = PARITY_SYMBOL + ' ' + this.date + ' ' + label + ' ' + detail;
    try { this.audit(message); } catch { console.warn('[双 D] 校验证据写入失败'); }
    return message;
  }

  private publish(minute: number, issue?: Issue) {
    if (issue?.key === this.active?.key) return;
    this.active = issue;
    const message = this.record(minute, issue?.detail ?? '双 D 恢复一致');
    this.warning = issue ? message : undefined;
    if (issue) {
      try { this.notify(message); } catch { console.warn('[双 D] 系统通知失败'); }
    }
  }

  check(f: Frame): string | undefined {
    try {
      if (getShanghaiParts(f.at).dateStr !== f.date || f.phase === 'CLOSED_DAY') return;
      if (this.date !== f.date) {
        this.date = f.date;
        this.healthy = false;
        this.slot = this.active = this.warning = undefined;
      }
      if (f.phase === 'LUNCH_BREAK' || f.phase === 'POST_MARKET') {
        // t119 在 13:00 仍可重试。终态补抓仅留行情凭据，双方均不运行 t239。
        const s = this.slot;
        if (s?.pending && (f.phase === 'POST_MARKET' || s.minute < 119)) {
          this.publish(s.minute, s.pending);
          s.pending = undefined;
        }
        if (s && f.phase === 'POST_MARKET' && s.minute < 238) this.publish(s.minute + 1, {
          key: 'gap', detail: '采集断流，主 D / 前向 D 均缺 ' + (238 - s.minute) + ' 分钟',
        });
        return this.warning;
      }
      if (!f.live || (f.phase !== 'MORNING_SESSION' && f.phase !== 'AFTERNOON_SESSION')) return;
      if (!f.enabled) {
        this.slot = this.active = this.warning = undefined;
        return;
      }
      const minute = closedMinuteAt(f.at);
      if (minute === null || (this.slot && minute < this.slot.minute)) return this.warning;
      const prev = this.slot;
      const advanced = prev && prev.minute !== minute;
      if (!prev || advanced) {
        this.slot = { minute, start: f.at, initial: !prev, events: [], since: f.at };
        if (prev?.pending) this.publish(prev.minute, prev.pending);
        if (prev && minute > prev.minute + 1) this.publish(prev.minute + 1, {
          key: 'gap', detail: '采集断流，主 D / 前向 D 均缺 ' + (minute - prev.minute - 1) + ' 分钟',
        });
      }
      const s = this.slot!;
      for (const e of f.events) {
        if (e.symbol === PARITY_SYMBOL && e.tradeDate === f.date && e.fusionMeta?.etfStrategy === 'D') {
          s.events.push(e.fusionMeta);
        }
      }
      const issue = this.compare(f, s);
      if (issue === null) return this.warning;
      if (!issue) {
        s.pending = undefined;
        // 跨分钟刚确认的缺口至少保留至下一轮 HUD 刷新。
        if (!advanced || (!prev.pending && minute === prev.minute + 1)) this.publish(minute);
      } else {
        // 午休时间不计入 t119 的重试等待。
        if (s.pending?.key !== issue.key || (minute === 119 && f.phase === 'AFTERNOON_SESSION' &&
          getShanghaiParts(s.since).hour < 13)) s.since = f.at;
        s.pending = issue;
        if (issue.immediate || f.at - s.since >= 15_000 || minute === 239) this.publish(minute, issue);
      }
    } catch {
      if (this.slot) this.publish(this.slot.minute, { key: 'error', detail: '主 D / 前向 D 无法核验，读取或计算异常' });
    }
    return this.warning;
  }

  private compare(f: Frame, s: Slot): Issue | null | undefined {
    const { minute, events } = s;
    const j = f.journal;
    const cp = this.read();
    const summary = j?.summaries.find(matches);
    const mainDone = f.main?.lastEvalDate === f.date && f.main.lastEvalMinuteIndex === minute;
    const covered = cp?.date === f.date && cp.coverage?.minute === minute && cp.coverage.status === 'covered';
    const forward = j?.signals.filter(e => matches(e) && e.tradeDate === f.date &&
      e.createdAt >= s.start && e.createdAt <= f.observedAt && closedMinuteAt(e.createdAt) === minute) ?? [];
    const left = events.map(signal).join(',') || '无';
    const right = forward.map(e => signal(e.fusionMeta)).join(',') || '无';
    const diffs: string[] = [];
    if (left !== right) diffs.push('信号 主 D ' + left + ' / 前向 D ' + right);
    // 仅比较本轮起实际平仓的整笔毛额，排除受阻、重置及同步以前的历史成绩。
    const realized = events.filter(e => !e.isEntry && !e.limitBlocked).map(e => {
      if (!valid(e.entryPrice)) throw Error('平仓成本缺失');
      return gross(e.tradeSide ?? 'FWD', e.entryPrice, e.triggerPrice);
    });
    const settled = j?.positions.filter(p => matches(p) && p.status === 'CLOSED' && p.endAt != null &&
      p.endAt >= s.start && p.endAt <= f.observedAt && closedMinuteAt(p.endAt) === minute).map(p => {
      if (!valid(p.endPrice) || !valid(p.entryPrice) || p.basisUnknown) throw Error('前向结算缺失');
      return gross(p.side, p.entryPrice, p.endPrice);
    }) ?? [];
    if (realized.join() !== settled.join()) diffs.push('万份毛盈亏 主 D ' + (realized.join() || '无') +
      ' / 前向 D ' + (settled.join() || '无'));
    const fresh = j?.tradeDate === f.date && cp?.date === f.date && summary && summary.status !== 'PAUSED' &&
      cp.lastQuote && cp.lastQuote <= f.observedAt && closedMinuteAt(cp.lastQuote) === minute &&
      getShanghaiParts(cp.lastQuote).dateStr === f.date &&
      !j.warnings.some(w => w.includes('本轮未保存'));
    const open = j?.positions.find(p => matches(p) && p.status === 'OPEN');
    if (fresh) {
      if (open?.basisUnknown) throw Error('成本未知');
      const a = position(f.main, f.mark);
      const b = position(open, f.mark);
      const engine = position(cp.row, f.mark);
      if (a !== b || b !== engine) diffs.push('持仓 主 D ' + a + ' / 前向 D ' + b +
        (b !== engine ? ' 引擎 ' + engine : '') + (valid(f.mark) ? ' 标记' + f.mark.toFixed(3) : ''));
    }
    const complete = fresh && valid(f.mark) && (minute < 0 || (mainDone && covered));
    if (diffs.length) return {
      immediate: !!complete || (events.length > 0 && forward.length > 0),
      key: left !== right ? 'signal:' + left + '/' + right :
        realized.join() !== settled.join() ? 'settled:' + realized + '/' + settled :
        'position:' + [f.main, open, cp?.row].map(p => position(p, null)).join('/'),
      detail: diffs.join('；'),
    };
    if (complete) {
      if (!this.healthy && minute >= 0) {
        this.record(minute, '首次配对 标记' + f.mark!.toFixed(3) + ' 主 D ' + left + ' ' + position(f.main, f.mark) +
          ' / 前向 D ' + right + ' ' + position(open, f.mark) + ' 万份毛盈亏 ' +
          (realized.join() || '无') + '/' + (settled.join() || '无'));
        this.healthy = true;
      }
      return;
    }
    // 盘中启动时，前一根回补 K 线没有本机实时凭据。只豁免覆盖，仍校验新信号和持仓。
    if ((s.initial && fresh && valid(f.mark) && !covered && !events.length &&
      summary.reason?.includes('缺本机实时闭合分钟')) || (minute === 239 && !mainDone && !covered)) return null;
    return { key: 'missing:' + !!mainDone + '/' + !!covered, detail: '无法核验 主 D ' + (!valid(f.mark) ? '无报价' : mainDone ? '已判' : '未判') +
      ' / 前向 D ' + (!fresh ? '无有效帧' : covered ? '已判' : summary.reason ?? '未判') };
  }
}
