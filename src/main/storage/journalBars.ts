import type { DatabaseSync } from 'node:sqlite';
import type { FusionBarPoint } from '../../core/fusionRuleTypes';

export function initJournalBars(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS journal_bar_windows (
      input_id INTEGER PRIMARY KEY REFERENCES journal_inputs(id),
      symbol TEXT NOT NULL, trade_date TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS journal_bar_latest
      ON journal_bar_windows(symbol, trade_date, input_id);
    CREATE TABLE IF NOT EXISTS journal_bar_versions (
      symbol TEXT NOT NULL, trade_date TEXT NOT NULL, minute INTEGER NOT NULL,
      first_id INTEGER NOT NULL, end_id INTEGER, point TEXT NOT NULL,
      PRIMARY KEY(symbol, trade_date, minute, first_id)
    ) WITHOUT ROWID;
    CREATE UNIQUE INDEX IF NOT EXISTS journal_bar_open
      ON journal_bar_versions(symbol, trade_date, minute) WHERE end_id IS NULL;
  `);
}

// 调用方在插入 journal_inputs 的同一事务内按 ID 递增记录。当前版本也从库里取，回滚无需清缓存。
export function recordJournalBars(db: DatabaseSync, inputId: number, bars: readonly FusionBarPoint[]): void {
  const input = db.prepare(`
    SELECT symbol, trade_date, (
      SELECT max(input_id) FROM journal_bar_windows w
      WHERE w.symbol=i.symbol AND w.trade_date=i.trade_date
    ) AS latest FROM journal_inputs i WHERE id=?
  `).get(inputId);
  if (!input) throw new Error(`找不到 journal_inputs 记录 ${inputId}`);
  if (input.latest !== null && Number(input.latest) >= inputId) {
    throw new Error(`分钟窗口必须按输入 ID 递增写入 ${inputId}`);
  }
  const { symbol, trade_date: date } = input;
  const current = new Map(db.prepare(`
    SELECT minute, point FROM journal_bar_versions
    WHERE symbol=? AND trade_date=? AND end_id IS NULL
  `).all(symbol, date).map(row => [Number(row.minute), row.point]));

  // 只保存引擎契约字段。JSON 数字由 JS 往返，避免 SQL 提取浮点值时再次舍入。
  const changed: string[] = [];
  let previous = -1;
  for (const { minuteIndex, price, cumVolume, cumTurnover, barTurnover } of bars) {
    if (!Number.isInteger(minuteIndex) || minuteIndex <= previous || minuteIndex > 239 ||
        ![price, cumVolume, cumTurnover].every(Number.isFinite) ||
        (barTurnover !== null && !Number.isFinite(barTurnover))) {
      throw new Error(`分钟窗口数据无效或顺序异常 ${inputId}/${minuteIndex}`);
    }
    previous = minuteIndex;
    const point = JSON.stringify({ minuteIndex, price, cumVolume, cumTurnover, barTurnover });
    if (current.get(minuteIndex) === point) current.delete(minuteIndex);
    else changed.push(point);
  }

  db.prepare('INSERT INTO journal_bar_windows(input_id,symbol,trade_date) VALUES(?,?,?)')
    .run(inputId, symbol, date);
  // 剩余旧版本包含被修订及消失的分钟。有效区间为 [first_id, end_id)。
  if (current.size) db.prepare(`
    UPDATE journal_bar_versions SET end_id=?
    WHERE symbol=? AND trade_date=? AND end_id IS NULL AND minute IN (SELECT value FROM json_each(?))
  `).run(inputId, symbol, date, JSON.stringify([...current.keys()]));
  if (changed.length) db.prepare(`
    INSERT INTO journal_bar_versions(symbol,trade_date,minute,first_id,point)
    SELECT ?, ?, json_extract(value,'$.minuteIndex'), ?, value FROM json_each(?)
  `).run(symbol, date, inputId, JSON.stringify(changed));
}

export function readJournalBars(db: DatabaseSync, inputId: number): FusionBarPoint[] | null {
  const window = db.prepare('SELECT symbol, trade_date FROM journal_bar_windows WHERE input_id=?').get(inputId);
  if (!window) return null;
  return db.prepare(`
    SELECT point FROM journal_bar_versions
    WHERE symbol=? AND trade_date=? AND first_id<=? AND (end_id IS NULL OR end_id>?)
    ORDER BY minute
  `).all(window.symbol, window.trade_date, inputId, inputId)
    .map(row => JSON.parse(String(row.point)) as FusionBarPoint);
}
