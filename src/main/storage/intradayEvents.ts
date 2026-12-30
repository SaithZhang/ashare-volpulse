import type { DatabaseSync } from 'node:sqlite';
import type { AlertEventRow } from '../../shared/types';
import type { ManualChange } from '../../shared/intradayTrades';

// 只取留存期内策略事件，不受普通告警分页上限影响。改价仅提取核对入场所需的前后字段。
export function readIntradayEvents(db: DatabaseSync, date: string, until: number) {
  const alerts = db.prepare(`
    SELECT id, symbol, name, trade_date AS tradeDate, minute_index AS minuteIndex,
      event_type AS eventType, rule_key AS ruleKey, fusion_meta_json AS meta, message, created_at AS createdAt
    FROM alert_events WHERE event_type IN ('FUSION_BUY','FUSION_SELL')
      AND trade_date <= ? AND created_at <= ? ORDER BY created_at, id
  `).all(date, until) as unknown as (AlertEventRow & { meta: string })[];
  const changes = db.prepare(`
    SELECT symbol, recorded_at AS createdAt, kind,
      json_extract(reset, '$.reason') AS resetReason,
      json_extract(edit, '$.before.side') AS beforeSide, json_extract(edit, '$.after.side') AS afterSide,
      json_extract(edit, '$.before.entryDate') AS beforeDate, json_extract(edit, '$.after.entryDate') AS afterDate,
      json_extract(edit, '$.before.price') AS beforePrice, json_extract(edit, '$.after.price') AS afterPrice
    FROM (
      SELECT id, symbol, recorded_at, kind,
        CASE WHEN kind = 'CLEAR' AND dedup_key LIKE 'MAIN_RESET:%' AND json_valid(details_json)
          THEN details_json END AS reset,
        CASE WHEN kind = 'EDIT_PRICE' AND json_valid(details_json) THEN details_json END AS edit
      FROM fusion_review_events
      -- 操作日可能晚于展示交易日（周末或次日盘前），只按操作时间截断。
      WHERE kind IN ('CLEAR','EDIT_PRICE','MANUAL_ENTRY') AND recorded_at <= ?
    ) ORDER BY recorded_at, id
  `).all(until) as unknown as ManualChange[];
  return [...alerts.map(({ meta, ...row }): AlertEventRow => {
    let fusionMeta = null;
    try { fusionMeta = JSON.parse(meta); } catch { /* 缺口由配对层显示 */ }
    return { ...row, fusionMeta, isRead: false, direction: null, slope: null, windowMultiple: null, cumRatio: null };
  }), ...changes];
}
