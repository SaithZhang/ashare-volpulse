// Node 24，离线、显式路径。绝不初始化应用、迁移表或启动调度。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const symbol = '588000.SH', date = '2026-12-31', rule = 'SYNC:588000.SH:D:20261231';
const mainAt = Date.parse(date + 'T10:16:05.704+08:00');
const forwardAt = Date.parse(date + 'T13:56:04.348+08:00');

export function synchronize(db: DatabaseSync, confirm?: string, now = Date.now()) {
  db.exec(confirm ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const run = db.prepare("SELECT id,state FROM journal_runs WHERE symbol=? AND strategy='D' AND version='1'").get(symbol);
    assert(run && typeof run.id === 'string');
    const prior = db.prepare("SELECT id FROM journal_events WHERE run=? AND (rule=? OR kind='SYNC')").get(run.id, rule);
    if (prior) {
      db.exec('ROLLBACK');
      return { status: 'already-synced', digest: undefined, event: prior.id };
    }
    const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
    assert(day > date && now < Date.parse('2027-01-04T09:15:00+08:00'), '仅限元旦休市至首日竞价前');
    const before = JSON.parse(String(run.state)), { open, row, summary } = before;
    assert(before.date === date && !before.v3 && !before.marketRetry && !before.basisPausedThrough);
    for (const p of [summary, open]) assert(p.runId === run.id && p.symbol === symbol && p.strategy === 'D' && p.version === '1');
    assert(open.status === 'OPEN' && open.entryAt === forwardAt && open.entryPrice === 1.309 &&
      open.side === 'FWD' && !open.blocked && open.endAt === null && open.endPrice === null && !open.basisDate);
    assert(row.symbol === symbol && row.status === 'OPEN' && row.side === 'FWD' && row.entryDate === date &&
      row.entryMinuteIndex === 175 && row.entryPrice === 1.309 && row.lastEvalDate === date && !row.pendingExitReason);
    assert(!db.prepare('SELECT 1 FROM journal_events WHERE run=? AND trade_date>?').get(run.id, date));
    const original = db.prepare("SELECT id,kind,rule,details FROM journal_events WHERE run=? AND kind IN ('OPEN','BLOCKED','RESET','CLOSED','BASIS') ORDER BY id DESC LIMIT 1").get(run.id);
    assert(original?.kind === 'OPEN');
    assert.deepEqual(JSON.parse(String(original.details)).position, open);
    const alerts = db.prepare('SELECT id,created_at,rule_key,fusion_meta_json FROM alert_events WHERE symbol=? AND trade_date>=? AND fusion_meta_json IS NOT NULL').all(symbol, date);
    assert(alerts.length === 1 && alerts[0].created_at === mainAt && alerts[0].rule_key === original.rule);
    assert.deepEqual(before.keys, [original.rule]);
    const meta = JSON.parse(String(alerts[0].fusion_meta_json));
    assert(meta.isEntry && meta.action === 'BUY' && meta.etfStrategy === 'D' && meta.tradeSide === 'FWD' &&
      meta.triggerPrice === 1.294 && meta.stopLossPrice === 1.268 && !meta.limitBlocked);
    const source = db.prepare('SELECT * FROM fusion_positions WHERE symbol=?').get(symbol);
    assert(source && source.status === 'OPEN' && source.side === 'FWD' && source.entry_price === meta.triggerPrice &&
      source.entry_date === date && source.entry_minute_index === 45 && source.last_eval_date === date &&
      source.last_eval_minute_index === 238 && source.settlement_date === date && source.hold_trading_days === 0 &&
      source.pending_exit_reason === null && source.avail_shares === 1 && source.frozen_shares === 1);
    const config = JSON.parse(String(source.entry_config_json));
    assert(config.etfStrategy === 'D' && row.entryConfig.popupWindowEnabled === false);
    assert.deepEqual({ ...config, popupWindowEnabled: false }, row.entryConfig);
    // 与 AppDatabase.getFusionPositions 一致。拒绝未知列或缺字段，保留前向自己的静默配置。
    const next: Record<string, unknown> = { entryConfig: row.entryConfig };
    for (const [column, value] of Object.entries(source)) {
      if (column === 'entry_config_json') continue;
      if (column === 'tracking_json') {
        const tracking = JSON.parse(String(value));
        assert(tracking.probes.length === 2 && tracking.peak > 0);
        next.tracking = tracking;
        continue;
      }
      const key = column.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      assert(Object.hasOwn(row, key), column);
      next[key] = typeof row[key] === 'boolean' ? value === 1 : value;
    }
    assert.deepEqual(Object.keys(next).sort(), Object.keys(row).sort());
    const close = db.prepare('SELECT price,quote_at FROM journal_close_quotes WHERE symbol=? AND trade_date=? AND minute=239 AND quote_at IS NOT NULL ORDER BY quote_at DESC,received_at DESC LIMIT 1').get(symbol, date);
    assert(close?.price === 1.311 && Number(close.quote_at) >= Date.parse(date + 'T15:00:00+08:00'));
    const position = { ...open, positionId: rule, entryAt: mainAt, entryPrice: next.entryPrice,
      stopLossPrice: meta.stopLossPrice, syncBasis: close.price, basisDate: date };
    const after = { ...before, row: next, open: position };
    const details = { reason: '休市期间同步主 D 模拟持仓，旧仓封存，不成交、不计入场费用，后续仅计收盘后增量',
      source: { table: 'fusion_positions', alertId: alerts[0].id, mainAt, source, close },
      originalEventId: original.id, before, after, position };
    const json = JSON.stringify(details);
    const digest = createHash('sha256').update(json).digest('hex');
    const result = { digest, before: { open, row }, after: { open: position, row: next } };
    if (!confirm) {
      db.exec('ROLLBACK');
      return { status: 'dry-run', ...result };
    }
    assert(confirm === digest, '快照已变化，请重新核对');
    const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()?.n);
    const start = changes();
    const event = db.prepare("INSERT INTO journal_events(run,trade_date,recorded_at,kind,rule,details) VALUES(?,?,?,'SYNC',?,?)")
      .run(run.id, day, now, rule, json);
    assert(db.prepare('UPDATE journal_runs SET state=? WHERE id=? AND state=?').run(JSON.stringify(after), run.id, run.state).changes === 1);
    assert(changes() - start === 2, '意外的额外写入');
    db.exec('COMMIT');
    return { status: 'synced', event: event.lastInsertRowid, ...result };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

if (import.meta.main) {
  const [path, mode, digest, ...extra] = process.argv.slice(2);
  assert(path && !extra.length && ((mode === '--dry-run' && digest === undefined) ||
    (mode === '--apply' && digest && /^[a-f0-9]{64}$/.test(digest))),
    'node scripts/forward-d-baseline.mts DB --dry-run | --apply DIGEST');
  assert(statSync(path).isFile());
  const db = new DatabaseSync(path, { readOnly: !digest });
  try { console.log(JSON.stringify(synchronize(db, digest), null, 2)); }
  finally { db.close(); }
}
