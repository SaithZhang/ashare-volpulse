import { describe, expect, it, vi } from 'vitest';
import { shanghaiToTimestampMs } from '../../src/core/tradingClock';
import { ForwardDParity, type ForwardCheckpoint } from '../../src/main/scheduler/forwardDParity';
import { closedMinuteAt } from '../../src/main/storage/liveStrategyJournal';
import type { JournalPosition, JournalSignal, JournalSummary } from '../../src/shared/liveStrategyJournal';
import type { AlertEventInput, FusionPositionRow } from '../../src/shared/types';

const date = '2027-01-04', symbol = '588000.SH';
const time = (h: number, m: number, s = 0) => shanghaiToTimestampMs(date, h, m, s);
const start = time(9, 31);
const identity = { symbol, strategy: 'D', version: '1', runId: 'independent', name: 'ETF' };
function frame(at = start): Parameters<ForwardDParity['check']>[0] {
  const minute = closedMinuteAt(at);
  return { date, at, observedAt: at + 500, phase: at >= time(13, 0) ? 'AFTERNOON_SESSION' : 'MORNING_SESSION',
    live: true, enabled: true, mark: 1.3, events: [],
    main: { symbol, status: 'CLOSED', lastEvalDate: date, lastEvalMinuteIndex: minute } as FusionPositionRow,
    journal: { tradeDate: date, warnings: [], positions: [], signals: [],
      summaries: [{ ...identity, status: 'ACTIVE', observedAt: at + 500 } as JournalSummary] } };
}
function fixture() {
  const notify = vi.fn(), audit = vi.fn();
  let cp: ForwardCheckpoint | undefined;
  const parity = new ForwardDParity(() => cp, audit, notify);
  function tick(f: ReturnType<typeof frame>, status = 'covered') {
    const open = f.journal?.positions.find(p => p.status === 'OPEN');
    cp = status === 'absent' ? undefined : { date: f.date, lastQuote: f.at,
      coverage: { minute: closedMinuteAt(f.at)!, status },
      row: open ? { ...f.main, status: 'OPEN', side: open.side, entryPrice: open.entryPrice } as FusionPositionRow : f.main };
    return parity.check(f);
  }
  return { tick, notify, audit };
}
function event(price: number, entry = true, at = start) {
  return { symbol, tradeDate: date, createdAt: at,
    fusionMeta: { triggerPrice: price, isEntry: entry, action: entry ? 'BUY' : 'SELL',
      entryPrice: 1.294, tradeSide: 'FWD', etfStrategy: 'D' } } as AlertEventInput;
}
function forward(e: AlertEventInput) {
  return { ...e, ...identity, id: 999, createdAt: e.createdAt + 123 } as JournalSignal;
}
function holding(price: number) {
  return { ...identity, status: 'OPEN', side: 'FWD', entryPrice: price } as JournalPosition;
}

describe('仅实时 588000 双 D 旁路', () => {
  it('节前历史、集合竞价、回放和首个报价前的结转不报警；首个完整分钟只记一次健康', () => {
    const { tick, audit, notify } = fixture();
    tick({ ...frame(), date: '2026-12-31' });
    tick({ ...frame(), phase: 'CLOSED_DAY' });
    tick({ ...frame(time(9, 25)), phase: 'OPEN_AUCTION' });
    tick({ ...frame(), live: false });
    tick({ ...frame(time(9, 30)), mark: null }, 'absent');
    tick(frame(time(9, 30, 5)));
    const f = frame();
    f.journal!.signals = [forward(event(1.2, true, start - 60000)),
      { ...forward(event(1.3)), strategy: 'V3' }, { ...forward(event(1.4)), strategy: 'A' },
      { ...forward(event(1.3)), symbol: '159915.SZ' }];
    tick(f);
    tick(frame(start + 3000));
    expect(audit).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('2027-01-04 09:30 首次配对 标记1.300'));
    expect(notify).not.toHaveBeenCalled();
  });

  it('同分钟先跳过再补齐，单边长缺去重，恢复后可再报，主侧缺失方向另报', () => {
    const { tick, notify, audit } = fixture();
    tick(frame(), 'pending');
    tick(frame(start + 12000));
    expect(notify).not.toHaveBeenCalled();
    tick(frame(start + 14000), 'absent');
    expect(tick(frame(start + 30000), 'absent')).toContain('主 D 已判 / 前向 D 无有效帧');
    tick(frame(start + 33000), 'absent');
    expect(notify).toHaveBeenCalledTimes(1);
    tick(frame(start + 35000));
    expect(audit).toHaveBeenLastCalledWith(expect.stringContaining('恢复一致'));
    tick(frame(start + 37000), 'absent');
    tick(frame(start + 53000), 'absent');
    expect(notify).toHaveBeenCalledTimes(2);
    tick({ ...frame(start + 54000), main: undefined });
    tick(frame(start + 60000));
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining('主 D 未判 / 前向 D 已判'));
  });

  it('独立 ID 与采集时间不同仍配对，后续快照止损相差一跳且整笔毛额不同', () => {
    const { tick, notify } = fixture();
    const f = frame();
    f.events = [event(1.294)];
    f.journal!.signals = [forward(f.events[0])];
    tick(f);
    expect(notify).not.toHaveBeenCalled();
    const stop = frame(start + 3000);
    stop.events = [event(1.280, false, stop.at)];
    stop.journal!.signals = [...f.journal!.signals, forward(event(1.281, false, stop.at))];
    stop.journal!.positions = [{ ...holding(1.294), status: 'CLOSED', endAt: stop.at + 123, endPrice: 1.281 }];
    const warning = tick(stop);
    expect(warning).toContain('平SELL@1.280');
    expect(warning).toContain('平SELL@1.281');
    expect(warning).toContain('万份毛盈亏 主 D -140 / 前向 D -130');
  });

  it('同轮进出最终都空仓，仍核对前向平仓成本，受阻不计成交', () => {
    const { tick } = fixture();
    const f = frame();
    const blocked = event(1.28, false);
    blocked.fusionMeta!.limitBlocked = true;
    f.events = [event(1.294), blocked, event(1.29, false)];
    f.journal!.signals = f.events.map(forward);
    f.journal!.positions = [{ ...holding(1.293), status: 'CLOSED', endAt: start + 123, endPrice: 1.29 }];
    expect(tick(f)).toContain('万份毛盈亏 主 D -40 / 前向 D -30');
  });

  it('同标记万份浮盈与成本，持续差异不随报价刷屏，新单边信号另报', () => {
    const { tick, notify } = fixture();
    const f = frame();
    Object.assign(f.main!, { status: 'OPEN', side: 'FWD', entryPrice: 1.294 });
    f.journal!.positions = [holding(1.293)];
    expect(tick(f)).toContain('主 D FWD@1.294 浮盈60 / 前向 D FWD@1.293 浮盈70');
    tick({ ...f, mark: 1.301 });
    expect(notify).toHaveBeenCalledTimes(1);
    f.journal!.signals = [forward(event(1.293))];
    expect(tick(f)).toContain('主 D 无 / 前向 D FWD开BUY@1.293');
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('t119 午休后可补，t238 单边未完成收盘留证，t239 双边无决策不报', () => {
    const { tick, notify, audit } = fixture();
    tick(frame(time(11, 30)), 'pending');
    tick({ ...frame(time(11, 31)), phase: 'LUNCH_BREAK', live: false });
    tick(frame(time(13, 0)));
    expect(notify).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.stringContaining('11:29 首次配对'));
    const pm = fixture();
    pm.tick(frame(time(14, 59, 57)), 'pending');
    pm.tick({ ...frame(time(15, 0, 3)), phase: 'POST_MARKET', live: false });
    expect(pm.audit).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('14:58 无法核验'));
    const end = fixture();
    end.tick({ ...frame(time(15, 0)), main: undefined }, 'absent');
    end.tick({ ...frame(time(15, 1)), phase: 'POST_MARKET', live: false });
    expect(end.notify).not.toHaveBeenCalled();
  });

  it('跨分钟断流、节后换日清空，读库及通知异常不外抛', () => {
    const { tick, notify } = fixture();
    tick(frame());
    expect(tick(frame(start + 180000))).toContain('均缺 2 分钟');
    const next = { ...frame(start + 86400000), date: '2027-01-05' };
    expect(tick(next, 'absent')).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
    const fail = () => { throw Error('fake'); };
    const parity = new ForwardDParity(fail, fail, fail);
    expect(parity.check(frame())).toContain('无法核验');
  });
});

it('Mac 通知仅走系统校验且写私有旁路日志，使用替身隔离系统', async () => {
  const show = vi.fn();
  const messages: unknown[] = [];
  vi.doMock('electron', () => ({
    Notification: class {
      static isSupported() { return true; }
      constructor(options: unknown) { messages.push(options); }
      on() {}
      show = show;
    },
  }));
  const { mkdtempSync, rmSync, readFileSync, statSync } = await import('node:fs');
  const dir = mkdtempSync('.parity-test-');
  try {
    const { createForwardDParity } = await import('../../src/main/alerts/forwardDNotice');
    const { AppDatabase } = await import('../../src/main/storage/database');
    const db = new AppDatabase(':memory:');
    try {
      void db.journal;
      const parity = createForwardDParity(db, dir);
      parity.check(frame());
      const body = parity.check(frame(start + 16000));
      expect(body).toContain('588000.SH 2027-01-04 09:30');
      expect(messages).toEqual([{ title: expect.stringContaining('系统校验'), body, silent: true }]);
      expect(show).toHaveBeenCalledOnce();
      const file = dir + '/forward-d-parity.jsonl';
      await vi.waitFor(() => expect(JSON.parse(readFileSync(file, 'utf8')).message).toEqual(body));
      expect(statSync(file).mode & 0o077).toBe(0);
    } finally { db.close(); }
  } finally { vi.doUnmock('electron'); rmSync(dir, { recursive: true, force: true }); }
});
