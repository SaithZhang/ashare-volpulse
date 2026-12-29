import type { DatabaseSync } from 'node:sqlite';
import type { AlertEventRow } from '../../shared/types';
import type { ManualChange } from '../../shared/intradayTrades';

// 只取留存期内策略事件，不受普通告警分页上限影响。仅读手工操作种类，忽略配置和持仓详情。
export function readIntradayEvents(db: DatabaseSync, date: string, until: number) {
  const alerts = db.prepare(`
    SELECT id, symbol, name, trade_date AS tradeDate, minute_index AS minuteIndex,
      event_type AS eventType, rule_key AS ruleKey, fusion_meta_json AS meta, message, created_at AS createdAt
    FROM alert_events WHERE event_type IN ('FUSION_BUY','FUSION_SELL')
      AND trade_date <= ? AND created_at <= ? ORDER BY created_at, id
  `).all(date, until) as unknown as (AlertEventRow & { meta: string })[];
  const changes = db.prepare(`
    SELECT symbol, recorded_at AS createdAt, kind FROM fusion_review_events
    WHERE kind IN ('CLEAR','EDIT_PRICE','MANUAL_ENTRY') AND trade_date <= ? AND recorded_at <= ?
    ORDER BY recorded_at, id
  `).all(date, until) as unknown as ManualChange[];
  return [...alerts.map(({ meta, ...row }): AlertEventRow => {
    let fusionMeta = null;
    try { fusionMeta = JSON.parse(meta); } catch { /* 缺口由配对层显示 */ }
    return { ...row, fusionMeta, isRead: false, direction: null, slope: null, windowMultiple: null, cumRatio: null };
  }), ...changes];
}
