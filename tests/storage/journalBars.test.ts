import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FusionBarPoint } from '../../src/core/fusionRuleTypes';
import { initJournalBars, readJournalBars, recordJournalBars } from '../../src/main/storage/journalBars';

function open(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS journal_inputs (
    id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, trade_date TEXT NOT NULL
  )`);
  initJournalBars(db);
  return db;
}

function input(db: DatabaseSync, symbol = '588000.SH', day = '2026-12-30') {
  return Number(db.prepare('INSERT INTO journal_inputs(symbol,trade_date) VALUES(?,?)')
    .run(symbol, day).lastInsertRowid);
}

function bar(minuteIndex: number): FusionBarPoint {
  return { minuteIndex, price: 1.234, cumVolume: 100 + minuteIndex,
    cumTurnover: 123.45678901234567 + minuteIndex, barTurnover: null };
}

describe('策略日志闭合分钟窗口', () => {
  let db: DatabaseSync;
  let dir: string | undefined;
  afterEach(() => {
    if (db.isOpen) db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('重启后逐帧还原补点、独立修订、撤点、空窗及恢复，旧输入不借用相邻窗口', () => {
    dir = mkdtempSync(join(tmpdir(), 'journal-bars-'));
    const path = join(dir, 'test.sqlite');
    db = open(path);
    const initial = bar(0);
    const revised = { ...initial, price: 1.235 };
    const frames = [
      [initial, bar(119)], [initial, bar(1), bar(119), bar(120)],
      [revised, bar(1), bar(119), bar(120)],
      [{ ...revised, cumVolume: 111 }, bar(1), bar(119), bar(120)],
      [{ ...revised, cumVolume: 111, cumTurnover: 137 }, bar(1), bar(119), bar(120)],
      [{ ...revised, cumVolume: 111, cumTurnover: 137, barTurnover: 0 }, bar(1), bar(119), bar(120)],
      [initial, bar(120)], [], [], [initial, bar(239)],
    ];
    const ids = frames.map(frame => {
      const id = input(db);
      recordJournalBars(db, id, frame);
      return id;
    });
    const missing = input(db);
    db.close();
    db = open(path);
    recordJournalBars(db, input(db), [revised]);
    expect(readJournalBars(db, missing)).toBeNull();
    expect(readJournalBars(db, 999)).toBeNull();
    frames.forEach((frame, i) => expect(readJournalBars(db, ids[i])).toStrictEqual(frame));
  });

  it('按标的、交易日隔离，拒绝覆盖、逆序插入及不存在的输入', () => {
    db = open();
    const old = input(db);
    const a = input(db);
    const b = input(db, '510300.SH');
    const c = input(db, '588000.SH', '2026-12-31');
    recordJournalBars(db, a, [bar(0)]);
    recordJournalBars(db, b, [bar(1)]);
    recordJournalBars(db, c, []);
    expect(() => recordJournalBars(db, old, [])).toThrow();
    expect(() => recordJournalBars(db, a, [])).toThrow();
    expect(() => recordJournalBars(db, 999, [])).toThrow();
    expect(readJournalBars(db, old)).toBeNull();
    expect(readJournalBars(db, a)).toEqual([bar(0)]);
    expect(readJournalBars(db, b)).toEqual([bar(1)]);
    expect(readJournalBars(db, c)).toEqual([]);
  });

  it('外层回滚后复用 ID，旧版本仍有效，未提交的修订不会泄漏', () => {
    db = open();
    recordJournalBars(db, input(db), [bar(0), bar(1)]);
    db.exec('BEGIN');
    const id = input(db);
    recordJournalBars(db, id, [{ ...bar(0), price: 2 }, bar(2)]);
    expect(readJournalBars(db, id)).toEqual([{ ...bar(0), price: 2 }, bar(2)]);
    db.exec('ROLLBACK');
    expect(readJournalBars(db, id)).toBeNull();
    expect(input(db)).toBe(id);
    recordJournalBars(db, id, [bar(0), bar(1)]);
    expect(readJournalBars(db, id)).toEqual([bar(0), bar(1)]);
  });

  it('非法分钟及非有限数值不会静默变成空值或留下标记', () => {
    db = open();
    const id = input(db);
    for (const frame of [[bar(-1)], [bar(240)], [bar(1), bar(1)], [bar(2), bar(0)],
      [{ ...bar(1), price: NaN }], [{ ...bar(1), barTurnover: Infinity }]]) {
      expect(() => recordJournalBars(db, id, frame)).toThrow();
      expect(readJournalBars(db, id)).toBeNull();
    }
  });

  it('240 根重复 100 帧只存 240 个版本，整窗修订也只需固定次数的 SQL', () => {
    db = open();
    const bars = Array.from({ length: 240 }, (_, i) => bar(i));
    for (let i = 0; i < 100; i++) recordJournalBars(db, input(db), bars);
    const count = () => db.prepare('SELECT count(*) AS n FROM journal_bar_versions').get()?.n;
    expect(count()).toBe(240);
    recordJournalBars(db, input(db), [{ ...bar(0), price: 2 }, ...bars.slice(1)]);
    expect(count()).toBe(241);
    const id = input(db);
    const revised = bars.map(b => ({ ...b, cumVolume: b.cumVolume + 1 }));
    const prepare = vi.spyOn(db, 'prepare');
    recordJournalBars(db, id, revised);
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(5);
    prepare.mockRestore();
    expect(count()).toBe(481);
    expect(readJournalBars(db, id)).toEqual(revised);
    expect(readJournalBars(db, 1)).toEqual(bars);
  });
});
