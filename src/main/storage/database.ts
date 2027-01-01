import { closedMinuteAt, LiveJournalStore, resetRow, validReason } from './liveStrategyJournal';
import type { ResetMainStrategyPositionRequest, ResetStrategyPositionResult } from '../../shared/liveStrategyJournal';
import { readIntradayEvents } from './intradayEvents';
import { buildIntradayBook } from '../../shared/intradayTrades';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import { MonitorSettingsStore } from './monitorSettingsStore';
import {
  DEFAULT_RETENTION_TRADING_DAYS,
  PLUGIN_RULE_KEY_PREFIX,
  isExchangeFundSymbol,
} from '../../shared/constants';
import type {
  InstalledPluginRecord,
  PluginAlertMeta,
  PluginModuleFormat,
} from '../../shared/pluginTypes';
import type {
  AlertDirection,
  AlertEventInput,
  AlertEventRow,
  AlertEventType,
  AuctionSnapshotRow,
  DatabaseRetentionStats,
  FusionAlertMeta,
  FusionExitReason,
  FusionPositionRow,
  FusionTradeSide,
  IntradayBarRow,
  PruneResult,
  ThresholdAlertMeta,
  TradingDayRow,
  WatchlistItemRow,
} from '../../shared/types';

/**
 * 基于 Electron / Node 内置 node:sqlite (DatabaseSync) 的本地 SQLite 持久层。
 * 零 MSVC / node-gyp 编译依赖，支持 WAL 模式与事务读写。
 */
export class AppDatabase {
  private readonly db: DatabaseSync;
  private closed = false;
  private journalStore?: LiveJournalStore;

  /** 只读已提交的分钟覆盖，ACTIVE 也可能只是一次重复报价。 */
  readForwardDCheckpoint(): import('../scheduler/forwardDParity').ForwardCheckpoint | undefined {
    const row = this.db.prepare(`SELECT state FROM journal_runs
      WHERE symbol='588000.SH' AND strategy='D' AND version='1'`).get();
    return row && JSON.parse(String(row.state));
  }

  get journal(): LiveJournalStore {
    return this.journalStore ??= new LiveJournalStore(this.db);
  }

  /** 仅供主进程的只读成绩线程使用，不向渲染进程暴露路径。 */
  getDatabasePath(): string | null {
    return this.db.location();
  }

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');

    this.initSchema();
  }

  /**
   * 幂等初始化 6 张核心表与查询索引（严格对齐 docs/PLAN.md Phase 1 任务 2）。
   * 重复调用不会破坏已有数据。
   */
  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trading_days (
        date TEXT PRIMARY KEY,
        is_open INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS intraday_bars (
        symbol TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        minute_index INTEGER NOT NULL,
        minute_str TEXT NOT NULL,
        price REAL NOT NULL,
        cum_volume REAL NOT NULL,
        cum_turnover REAL NOT NULL,
        bar_turnover REAL,
        source TEXT NOT NULL,
        PRIMARY KEY (symbol, trade_date, minute_index)
      );

      CREATE INDEX IF NOT EXISTS idx_intraday_bars_trade_date
        ON intraday_bars (trade_date);

      CREATE TABLE IF NOT EXISTS auction_snapshots (
        symbol TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        open_price REAL NOT NULL,
        auction_turnover REAL NOT NULL,
        captured_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, trade_date)
      );

      CREATE INDEX IF NOT EXISTS idx_auction_snapshots_trade_date
        ON auction_snapshots (trade_date);

      CREATE TABLE IF NOT EXISTS watchlist (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL,
        alert_enabled INTEGER NOT NULL,
        custom_thresholds_json TEXT
      );

      CREATE TABLE IF NOT EXISTS alert_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        minute_index INTEGER NOT NULL,
        event_type TEXT NOT NULL DEFAULT 'VOLUME_SLOPE',
        direction TEXT,
        slope REAL,
        window_multiple REAL,
        cum_ratio REAL,
        rule_key TEXT,
        threshold_meta_json TEXT,
        fusion_meta_json TEXT,
        plugin_meta_json TEXT,
        message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        is_read INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date
        ON alert_events (trade_date);

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );

      -- 盘中观察与手动操作按发生顺序追加，不混入告警、持仓和回放。
      CREATE TABLE IF NOT EXISTS fusion_review_events (
        id INTEGER PRIMARY KEY,
        trade_date TEXT NOT NULL,
        symbol TEXT NOT NULL,
        minute_index INTEGER,
        recorded_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        dedup_key TEXT,
        details_json TEXT NOT NULL,
        UNIQUE (trade_date, symbol, dedup_key)
      );

      CREATE TABLE IF NOT EXISTS fusion_positions (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'CLOSED',
        side TEXT NOT NULL DEFAULT 'FWD',
        avail_shares INTEGER NOT NULL DEFAULT 1,
        frozen_shares INTEGER NOT NULL DEFAULT 0,
        settlement_date TEXT,
        entry_date TEXT,
        entry_minute_index INTEGER,
        entry_price REAL,
        entry_day_max_price REAL,
        entry_day_min_price REAL,
        hold_trading_days INTEGER NOT NULL DEFAULT 0,
        last_eval_date TEXT,
        last_eval_minute_index INTEGER,
        ref_high REAL,
        seen_pullback INTEGER NOT NULL DEFAULT 0,
        trough_since_high REAL,
        in_surge INTEGER NOT NULL DEFAULT 0,
        surge_start_minute_index INTEGER,
        surge_max_price REAL,
        surge_vol_sum REAL NOT NULL DEFAULT 0,
        surge_vol_count INTEGER NOT NULL DEFAULT 0,
        seen_above_vwap INTEGER NOT NULL DEFAULT 0,
        below_vwap_count INTEGER NOT NULL DEFAULT 0,
        ref_low REAL,
        seen_bounce INTEGER NOT NULL DEFAULT 0,
        peak_since_low REAL,
        in_dip_retest INTEGER NOT NULL DEFAULT 0,
        retest_start_minute_index INTEGER,
        retest_min_price REAL,
        retest_vol_sum REAL NOT NULL DEFAULT 0,
        retest_vol_count INTEGER NOT NULL DEFAULT 0,
        seen_below_vwap INTEGER NOT NULL DEFAULT 0,
        above_vwap_count INTEGER NOT NULL DEFAULT 0,
        pending_exit_reason TEXT,
        entries_today_date TEXT,
        entries_today_count INTEGER NOT NULL DEFAULT 0,
        rev_entries_today_count INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS installed_plugins (
        id TEXT PRIMARY KEY,
        file_name TEXT NOT NULL,
        module_format TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        replay_enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL DEFAULT '{}',
        manifest_json TEXT,
        sha256 TEXT NOT NULL,
        installed_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const pluginColumns = this.db.prepare('PRAGMA table_info(installed_plugins)').all() as Array<{
      name: string;
    }>;
    if (!pluginColumns.some((col) => col.name === 'manifest_json')) {
      this.db.exec('ALTER TABLE installed_plugins ADD COLUMN manifest_json TEXT');
    }

    // 兼容旧版数据库平滑幂等迁移：
    // 放宽 alert_events.direction / slope / window_multiple / cum_ratio 为可空，
    // 补充 event_type（历史记录回填 VOLUME_SLOPE）、rule_key、threshold_meta_json、fusion_meta_json、plugin_meta_json 与 is_read，
    // 事务内重建表并严格保留原 id 与全部历史记录。
    const alertColumns = this.db.prepare('PRAGMA table_info(alert_events)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const alertColMap = new Map(alertColumns.map((col) => [col.name, col]));
    const needsAlertMigration =
      !alertColMap.has('is_read') ||
      !alertColMap.has('event_type') ||
      !alertColMap.has('rule_key') ||
      !alertColMap.has('threshold_meta_json') ||
      alertColMap.get('direction')?.notnull === 1 ||
      alertColMap.get('slope')?.notnull === 1 ||
      alertColMap.get('window_multiple')?.notnull === 1 ||
      alertColMap.get('cum_ratio')?.notnull === 1;

    if (needsAlertMigration) {
      const selectEventType = alertColMap.has('event_type')
        ? "COALESCE(event_type, 'VOLUME_SLOPE')"
        : "'VOLUME_SLOPE'";
      const selectRuleKey = alertColMap.has('rule_key') ? 'rule_key' : 'NULL';
      const selectThresholdMeta = alertColMap.has('threshold_meta_json')
        ? 'threshold_meta_json'
        : 'NULL';
      const selectFusionMeta = alertColMap.has('fusion_meta_json') ? 'fusion_meta_json' : 'NULL';
      const selectPluginMeta = alertColMap.has('plugin_meta_json')
        ? 'plugin_meta_json'
        : 'NULL';
      const selectIsRead = alertColMap.has('is_read') ? 'COALESCE(is_read, 0)' : '0';

      this.runInTransaction(() => {
        // 保留原 sqlite_sequence 高水位，防止尾部记录曾被 30 日清理/删除或空表迁移后复用历史 ID
        let prevSeq = 0;
        const hasSeqTable = Boolean(
          this.db
            .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'")
            .get()
        );
        if (hasSeqTable) {
          const seqRow = this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'alert_events'")
            .get() as { seq: number } | undefined;
          if (seqRow && Number.isFinite(seqRow.seq) && seqRow.seq > 0) {
            prevSeq = Math.floor(seqRow.seq);
          }
        }

        this.db.exec(`
          CREATE TABLE alert_events_migrated (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            symbol TEXT NOT NULL,
            name TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            minute_index INTEGER NOT NULL,
            event_type TEXT NOT NULL DEFAULT 'VOLUME_SLOPE',
            direction TEXT,
            slope REAL,
            window_multiple REAL,
            cum_ratio REAL,
            rule_key TEXT,
            threshold_meta_json TEXT,
            fusion_meta_json TEXT,
            plugin_meta_json TEXT,
            message TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            is_read INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO alert_events_migrated (
            id, symbol, name, trade_date, minute_index, event_type,
            direction, slope, window_multiple, cum_ratio,
            rule_key, threshold_meta_json, fusion_meta_json, plugin_meta_json, message, created_at, is_read
          )
          SELECT
            id, symbol, name, trade_date, minute_index, ${selectEventType},
            direction, slope, window_multiple, cum_ratio,
            ${selectRuleKey}, ${selectThresholdMeta}, ${selectFusionMeta}, ${selectPluginMeta}, message, created_at, ${selectIsRead}
          FROM alert_events;
          DROP TABLE alert_events;
          ALTER TABLE alert_events_migrated RENAME TO alert_events;
          CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date
            ON alert_events (trade_date);
          CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date_rule_key
            ON alert_events (trade_date, rule_key);
        `);

        if (prevSeq > 0) {
          const curSeqRow = this.db
            .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'alert_events'")
            .get() as { seq: number } | undefined;
          if (!curSeqRow) {
            this.db
              .prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('alert_events', ?)")
              .run(prevSeq);
          } else if (curSeqRow.seq < prevSeq) {
            this.db
              .prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'alert_events'")
              .run(prevSeq);
          }
        }
      });
    } else {
      if (!alertColMap.has('fusion_meta_json')) {
        this.db.exec('ALTER TABLE alert_events ADD COLUMN fusion_meta_json TEXT;');
      }
      if (!alertColMap.has('plugin_meta_json')) {
        this.db.exec('ALTER TABLE alert_events ADD COLUMN plugin_meta_json TEXT;');
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS idx_alert_events_trade_date_rule_key
          ON alert_events (trade_date, rule_key);
      `);
    }

    // 兼容旧版 fusion_positions 表平滑幂等补列（ETF 双 T 互斥与 T+1 交收字段）
    const fusionColumns = this.db.prepare('PRAGMA table_info(fusion_positions)').all() as Array<{
      name: string;
    }>;
    const fusionColNames = new Set(fusionColumns.map((col) => col.name));
    const fusionExtraColumns: ReadonlyArray<readonly [string, string]> = [
      ['entry_config_json', 'TEXT'],
      ['tracking_json', 'TEXT'],
      ['side', "TEXT NOT NULL DEFAULT 'FWD'"],
      ['avail_shares', 'INTEGER NOT NULL DEFAULT 1'],
      ['frozen_shares', 'INTEGER NOT NULL DEFAULT 0'],
      ['settlement_date', 'TEXT'],
      ['entry_day_min_price', 'REAL'],
      ['ref_low', 'REAL'],
      ['seen_bounce', 'INTEGER NOT NULL DEFAULT 0'],
      ['peak_since_low', 'REAL'],
      ['in_dip_retest', 'INTEGER NOT NULL DEFAULT 0'],
      ['retest_start_minute_index', 'INTEGER'],
      ['retest_min_price', 'REAL'],
      ['retest_vol_sum', 'REAL NOT NULL DEFAULT 0'],
      ['retest_vol_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['seen_below_vwap', 'INTEGER NOT NULL DEFAULT 0'],
      ['above_vwap_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['rev_entries_today_count', 'INTEGER NOT NULL DEFAULT 0'],
    ];
    for (const [colName, colDef] of fusionExtraColumns) {
      if (!fusionColNames.has(colName)) {
        this.db.exec(`ALTER TABLE fusion_positions ADD COLUMN ${colName} ${colDef};`);
      }
    }

    // 旧版只有 A，升级时即锁定当前预设，包含已暂停监控或已移出自选的在跟踪 ETF。
    const legacy = this.db.prepare(
      "SELECT symbol FROM fusion_positions WHERE status = 'OPEN' AND entry_config_json IS NULL"
    ).all() as { symbol: string }[];
    if (legacy.length) {
      const config = new MonitorSettingsStore(this).load().fusionStrategy;
      const pin = this.db.prepare('UPDATE fusion_positions SET entry_config_json = ? WHERE symbol = ?');
      for (const { symbol } of legacy) {
        if (isExchangeFundSymbol(symbol)) pin.run(JSON.stringify({ ...config, etfStrategy: 'A' }), symbol);
      }
    }

    // 兼容旧版数据库平滑迁移：允许 intraday_bars.bar_turnover 为 NULL（跨缺口未知增量不补零、不伪造）
    const barColumns = this.db.prepare('PRAGMA table_info(intraday_bars)').all() as Array<{
      name: string;
      notnull: number;
    }>;
    const barTurnoverCol = barColumns.find((col) => col.name === 'bar_turnover');
    if (barTurnoverCol && barTurnoverCol.notnull === 1) {
      this.runInTransaction(() => {
        this.db.exec(`
          CREATE TABLE intraday_bars_migrated (
            symbol TEXT NOT NULL,
            trade_date TEXT NOT NULL,
            minute_index INTEGER NOT NULL,
            minute_str TEXT NOT NULL,
            price REAL NOT NULL,
            cum_volume REAL NOT NULL,
            cum_turnover REAL NOT NULL,
            bar_turnover REAL,
            source TEXT NOT NULL,
            PRIMARY KEY (symbol, trade_date, minute_index)
          );
          INSERT INTO intraday_bars_migrated (
            symbol, trade_date, minute_index, minute_str,
            price, cum_volume, cum_turnover, bar_turnover, source
          )
          SELECT
            symbol, trade_date, minute_index, minute_str,
            price, cum_volume, cum_turnover, bar_turnover, source
          FROM intraday_bars;
          DROP TABLE intraday_bars;
          ALTER TABLE intraday_bars_migrated RENAME TO intraday_bars;
          CREATE INDEX IF NOT EXISTS idx_intraday_bars_trade_date
            ON intraday_bars (trade_date);
        `);
      });
    }
  }

  /** 在单个 SQLite 事务中执行操作，异常时自动回滚 */
  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // 1. trading_days
  // ---------------------------------------------------------------------------

  upsertTradingDays(days: readonly TradingDayRow[]): void {
    if (days.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO trading_days (date, is_open)
      VALUES (?, ?)
      ON CONFLICT(date) DO UPDATE SET is_open = excluded.is_open
    `);
    this.runInTransaction(() => {
      for (const day of days) {
        stmt.run(day.date, day.isOpen ? 1 : 0);
      }
    });
  }

  getTradingDays(openOnly = false): TradingDayRow[] {
    const sql = openOnly
      ? 'SELECT date, is_open FROM trading_days WHERE is_open = 1 ORDER BY date ASC'
      : 'SELECT date, is_open FROM trading_days ORDER BY date ASC';
    const rows = this.db.prepare(sql).all() as Array<{ date: string; is_open: number }>;
    return rows.map((r) => ({
      date: r.date,
      isOpen: r.is_open === 1,
    }));
  }

  getRecentOpenTradingDays(limit: number, asOfDate?: string): string[] {
    if (asOfDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) {
      throw new RangeError(`Invalid asOfDate (expected YYYY-MM-DD): ${asOfDate}`);
    }
    const rows = (
      asOfDate !== undefined
        ? this.db
            .prepare(
              'SELECT date FROM trading_days WHERE is_open = 1 AND date <= ? ORDER BY date DESC LIMIT ?'
            )
            .all(asOfDate, limit)
        : this.db
            .prepare('SELECT date FROM trading_days WHERE is_open = 1 ORDER BY date DESC LIMIT ?')
            .all(limit)
    ) as Array<{ date: string }>;
    return rows.map((r) => r.date);
  }

  // ---------------------------------------------------------------------------
  // 2. intraday_bars
  // ---------------------------------------------------------------------------

  // 观察视图按落库版本复用计算，盘中同一分钟的迟到和回补也需要刷新。
  private barRevision = 0;
  get intradayRevision(): number { return this.barRevision; }

  upsertIntradayBars(bars: readonly IntradayBarRow[]): void {
    if (bars.length === 0) return;
    const stmt = this.db.prepare(`
      INSERT INTO intraday_bars (
        symbol, trade_date, minute_index, minute_str,
        price, cum_volume, cum_turnover, bar_turnover, source
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, trade_date, minute_index) DO UPDATE SET
        minute_str = excluded.minute_str,
        price = excluded.price,
        cum_volume = excluded.cum_volume,
        cum_turnover = excluded.cum_turnover,
        bar_turnover = excluded.bar_turnover,
        source = excluded.source
    `);
    this.runInTransaction(() => {
      for (const b of bars) {
        stmt.run(
          b.symbol,
          b.tradeDate,
          b.minuteIndex,
          b.minuteStr,
          b.price,
          b.cumVolume,
          b.cumTurnover,
          b.barTurnover ?? null,
          b.source
        );
      }
    });
    this.barRevision++;
  }

  getIntradayBars(symbol: string, tradeDate: string): IntradayBarRow[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, trade_date, minute_index, minute_str,
                price, cum_volume, cum_turnover, bar_turnover, source
         FROM intraday_bars
         WHERE symbol = ? AND trade_date = ?
         ORDER BY minute_index ASC`
      )
      .all(symbol, tradeDate) as Array<{
      symbol: string;
      trade_date: string;
      minute_index: number;
      minute_str: string;
      price: number;
      cum_volume: number;
      cum_turnover: number;
      bar_turnover: number | null;
      source: string;
    }>;

    return rows.map((r) => ({
      symbol: r.symbol,
      tradeDate: r.trade_date,
      minuteIndex: r.minute_index,
      minuteStr: r.minute_str,
      price: r.price,
      cumVolume: r.cum_volume,
      cumTurnover: r.cum_turnover,
      barTurnover: r.bar_turnover,
      source: r.source,
    }));
  }

  /** 查询本地已录制分钟线涵盖的交易日列表（降序，用于全天回放选择） */
  getRecordedBarDates(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT trade_date FROM intraday_bars ORDER BY trade_date DESC')
      .all() as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询本地已录制交易日及其沪深两市核心成分分钟条数摘要（降序） */
  getRecordedDateSummaries(): Array<{
    tradeDate: string;
    shBarCount: number;
    szBarCount: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT
           trade_date,
           SUM(CASE WHEN symbol = '000001.SH' THEN 1 ELSE 0 END) AS sh_bar_count,
           SUM(CASE WHEN symbol = '399106.SZ' THEN 1 ELSE 0 END) AS sz_bar_count
         FROM intraday_bars
         GROUP BY trade_date
         ORDER BY trade_date DESC`
      )
      .all() as Array<{
      trade_date: string;
      sh_bar_count: number;
      sz_bar_count: number;
    }>;

    return rows.map((r) => ({
      tradeDate: r.trade_date,
      shBarCount: Number(r.sh_bar_count ?? 0),
      szBarCount: Number(r.sz_bar_count ?? 0),
    }));
  }

  /** 查询早于指定交易日的最近 limit 个已录制交易日（降序） */
  getRecentRecordedBarDatesBefore(beforeDate: string, limit = 10): string[] {
    const rows = this.db
      .prepare(
        'SELECT DISTINCT trade_date FROM intraday_bars WHERE trade_date < ? ORDER BY trade_date DESC LIMIT ?'
      )
      .all(beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 按指定标的查询早于 beforeDate 的最近 limit 个完整 240 分钟历史交易日（降序，防残缺日/他股挤占样本名额） */
  getRecentCompleteBarDatesForSymbol(symbol: string, beforeDate: string, limit = 10): string[] {
    const rows = this.db
      .prepare(
        `SELECT trade_date
         FROM intraday_bars
         WHERE symbol = ? AND trade_date < ?
         GROUP BY trade_date
         HAVING COUNT(*) >= 240
         ORDER BY trade_date DESC
         LIMIT ?`
      )
      .all(symbol, beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询沪深两市成分标的（shSymbol 与 szSymbol）同时具备完整 240 分钟的历史交易日（降序） */
  getRecentCompletePairBarDates(
    shSymbol: string,
    szSymbol: string,
    beforeDate: string,
    limit = 10
  ): string[] {
    const rows = this.db
      .prepare(
        `SELECT a.trade_date
         FROM (
           SELECT trade_date FROM intraday_bars
           WHERE symbol = ? AND trade_date < ?
           GROUP BY trade_date
           HAVING COUNT(*) >= 240
         ) a
         INNER JOIN (
           SELECT trade_date FROM intraday_bars
           WHERE symbol = ? AND trade_date < ?
           GROUP BY trade_date
           HAVING COUNT(*) >= 240
         ) b ON a.trade_date = b.trade_date
         ORDER BY a.trade_date DESC
         LIMIT ?`
      )
      .all(shSymbol, beforeDate, szSymbol, beforeDate, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  /** 查询指定交易日在本地已录制分钟线中的所有标的 */
  getRecordedSymbolsForDate(tradeDate: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT symbol FROM intraday_bars WHERE trade_date = ? ORDER BY symbol ASC')
      .all(tradeDate) as Array<{ symbol: string }>;
    return rows.map((r) => r.symbol);
  }

  // ---------------------------------------------------------------------------
  // 3. auction_snapshots
  // ---------------------------------------------------------------------------

  upsertAuctionSnapshot(snapshot: AuctionSnapshotRow): void {
    this.db
      .prepare(
        `INSERT INTO auction_snapshots (
           symbol, trade_date, open_price, auction_turnover, captured_at
         )
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(symbol, trade_date) DO UPDATE SET
           open_price = excluded.open_price,
           auction_turnover = excluded.auction_turnover,
           captured_at = excluded.captured_at`
      )
      .run(
        snapshot.symbol,
        snapshot.tradeDate,
        snapshot.openPrice,
        snapshot.auctionTurnover,
        snapshot.capturedAt
      );
  }

  getAuctionSnapshot(symbol: string, tradeDate: string): AuctionSnapshotRow | null {
    const row = this.db
      .prepare(
        `SELECT symbol, trade_date, open_price, auction_turnover, captured_at
         FROM auction_snapshots
         WHERE symbol = ? AND trade_date = ?`
      )
      .get(symbol, tradeDate) as
      | {
          symbol: string;
          trade_date: string;
          open_price: number;
          auction_turnover: number;
          captured_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      symbol: row.symbol,
      tradeDate: row.trade_date,
      openPrice: row.open_price,
      auctionTurnover: row.auction_turnover,
      capturedAt: row.captured_at,
    };
  }

  // ---------------------------------------------------------------------------
  // 4. watchlist
  // ---------------------------------------------------------------------------

  upsertWatchlistItem(item: WatchlistItemRow): void {
    this.db
      .prepare(
        `INSERT INTO watchlist (
           symbol, name, sort_order, alert_enabled, custom_thresholds_json
         )
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET
           name = excluded.name,
           sort_order = excluded.sort_order,
           alert_enabled = excluded.alert_enabled,
           custom_thresholds_json = excluded.custom_thresholds_json`
      )
      .run(
        item.symbol,
        item.name,
        item.sortOrder,
        item.alertEnabled ? 1 : 0,
        item.customThresholdsJson
      );
  }

  getWatchlist(): WatchlistItemRow[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, name, sort_order, alert_enabled, custom_thresholds_json
         FROM watchlist
         ORDER BY sort_order ASC, symbol ASC`
      )
      .all() as Array<{
      symbol: string;
      name: string;
      sort_order: number;
      alert_enabled: number;
      custom_thresholds_json: string | null;
    }>;

    return rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      sortOrder: r.sort_order,
      alertEnabled: r.alert_enabled === 1,
      customThresholdsJson: r.custom_thresholds_json,
    }));
  }

  removeWatchlistItem(symbol: string): boolean {
    const result = this.db.prepare('DELETE FROM watchlist WHERE symbol = ?').run(symbol);
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // 5. alert_events
  // ---------------------------------------------------------------------------

  private bookCache?: { date: string; until: number; next: number; book: ReturnType<typeof buildIntradayBook> };

  getIntradayBook(date: string, until: number) {
    if (!this.bookCache || this.bookCache.date !== date || until < this.bookCache.until || until >= this.bookCache.next) {
      const events = readIntradayEvents(this.db, date, Number.MAX_SAFE_INTEGER);
      const book = buildIntradayBook(date, until, events);
      // 时钟回拨后只在下一个已存事件到达时重建，正常轮询由写入主动失效。
      const next = events.reduce((n, e) => e.createdAt > until ? Math.min(n, e.createdAt) : n, Infinity);
      this.bookCache = { date, until, next, book };
    }
    return this.bookCache.book;
  }

  insertAlertEvent(event: AlertEventInput): number {
    const eventType: AlertEventType = event.eventType ?? 'VOLUME_SLOPE';
    if (eventType.startsWith('FUSION_')) this.bookCache = undefined;
    const thresholdMetaJson = event.thresholdMeta ? JSON.stringify(event.thresholdMeta) : null;
    const fusionMetaJson = event.fusionMeta ? JSON.stringify(event.fusionMeta) : null;
    const pluginMetaJson = event.pluginMeta ? JSON.stringify(event.pluginMeta) : null;
    const result = this.db
      .prepare(
        `INSERT INTO alert_events (
           symbol, name, trade_date, minute_index, event_type, direction,
           slope, window_multiple, cum_ratio, rule_key, threshold_meta_json, fusion_meta_json, plugin_meta_json,
           message, created_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.symbol,
        event.name,
        event.tradeDate,
        event.minuteIndex,
        eventType,
        event.direction ?? null,
        event.slope ?? null,
        event.windowMultiple ?? null,
        event.cumRatio ?? null,
        event.ruleKey ?? null,
        thresholdMetaJson,
        fusionMetaJson,
        pluginMetaJson,
        event.message,
        event.createdAt
      );
    return Number(result.lastInsertRowid);
  }

  getAlertEvents(tradeDate?: string, limit = 200): AlertEventRow[] {
    const rows = (
      tradeDate
        ? this.db
            .prepare(
              `SELECT id, symbol, name, trade_date, minute_index, event_type, direction,
                      slope, window_multiple, cum_ratio, rule_key, threshold_meta_json,
                      fusion_meta_json, plugin_meta_json, message, created_at, is_read
               FROM alert_events
               WHERE trade_date = ?
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(tradeDate, limit)
        : this.db
            .prepare(
              `SELECT id, symbol, name, trade_date, minute_index, event_type, direction,
                      slope, window_multiple, cum_ratio, rule_key, threshold_meta_json,
                      fusion_meta_json, plugin_meta_json, message, created_at, is_read
               FROM alert_events
               ORDER BY created_at DESC, id DESC
               LIMIT ?`
            )
            .all(limit)
    ) as Array<{
      id: number;
      symbol: string;
      name: string;
      trade_date: string;
      minute_index: number;
      event_type: string | null;
      direction: string | null;
      slope: number | null;
      window_multiple: number | null;
      cum_ratio: number | null;
      rule_key: string | null;
      threshold_meta_json: string | null;
      fusion_meta_json: string | null;
      plugin_meta_json: string | null;
      message: string;
      created_at: number;
      is_read: number;
    }>;

    return rows.map((r) => {
      let thresholdMeta: ThresholdAlertMeta | null = null;
      if (r.threshold_meta_json) {
        try {
          thresholdMeta = JSON.parse(r.threshold_meta_json) as ThresholdAlertMeta;
        } catch {
          thresholdMeta = null;
        }
      }
      let fusionMeta: FusionAlertMeta | null = null;
      if (r.fusion_meta_json) {
        try {
          fusionMeta = JSON.parse(r.fusion_meta_json) as FusionAlertMeta;
        } catch {
          fusionMeta = null;
        }
      }
      let pluginMeta: PluginAlertMeta | null = null;
      if (r.plugin_meta_json) {
        try {
          pluginMeta = JSON.parse(r.plugin_meta_json) as PluginAlertMeta;
        } catch {
          pluginMeta = null;
        }
      }
      return {
        id: r.id,
        symbol: r.symbol,
        name: r.name,
        tradeDate: r.trade_date,
        minuteIndex: r.minute_index,
        eventType: (r.event_type ?? 'VOLUME_SLOPE') as AlertEventType,
        direction: (r.direction ?? null) as AlertDirection | null,
        slope: r.slope,
        windowMultiple: r.window_multiple,
        cumRatio: r.cum_ratio,
        ruleKey: r.rule_key,
        thresholdMeta,
        fusionMeta,
        pluginMeta,
        message: r.message,
        createdAt: r.created_at,
        isRead: r.is_read === 1,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // 5b. fusion_positions（Fusion 做 T 实盘持仓与日内状态跟踪）
  // ---------------------------------------------------------------------------

  /** 仅存业务白名单字段。写入失败不能中断行情或阻止正常告警。 */
  recordFusionReview(event: {
    kind: 'DECISION' | 'SKIP' | 'SIGNAL' | 'SETTINGS' | 'SELECTION' | 'MANUAL_ENTRY' | 'EDIT_PRICE' | 'CLEAR';
    symbol: string;
    details: Record<string, unknown>;
    recordedAt: number;
    tradeDate?: string;
    dedupKey?: string;
  }): boolean {
    try {
      if (['CLEAR', 'EDIT_PRICE', 'MANUAL_ENTRY'].includes(event.kind)) this.bookCache = undefined;
      this.db.prepare(
        `INSERT INTO fusion_review_events
          (trade_date, symbol, minute_index, recorded_at, kind, dedup_key, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(trade_date, symbol, dedup_key) DO NOTHING`
      ).run(
        event.tradeDate ?? getShanghaiParts(event.recordedAt).dateStr,
        event.symbol, timestampToMinuteIndex(event.recordedAt), event.recordedAt,
        event.kind, event.dedupKey ?? null, JSON.stringify(event.details)
      );
      return true;
    } catch {
      console.warn('[fusion] 本地复盘记录未写入');
      return false;
    }
  }

  /** 以原始入场事件匹配当前唯一未平笔。校验和写入共享同一个写事务。 */
  resetMainPosition(req: ResetMainStrategyPositionRequest, current: FusionPositionRow | undefined,
    now: number): ResetStrategyPositionResult & { row?: FusionPositionRow } {
    const reject = { ok: false, message: '原始入场与当前跟踪不一致、已修改或已中止，请刷新' };
    if (!req || !Number.isSafeInteger(req.entryId) || req.entryId <= 0 || !Number.isSafeInteger(req.entryAt) ||
        !validReason(req.reason) || !current || current.status !== 'OPEN' || req.symbol !== current.symbol ||
        req.entryAt > now || now < current.updatedAt) return reject;
    const { symbol, entryId, entryAt } = req;
    const date = getShanghaiParts(now).dateStr;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const stored = this.getFusionPositions().find(r => r.symbol === symbol);
      const book = buildIntradayBook(date, now, readIntradayEvents(this.db, date, now));
      const open = book.trades.filter(t => t.entry.symbol === symbol && !t.exit && !t.canceled);
      const trade = open[0];
      const entry = trade?.entry;
      const meta = entry?.fusionMeta;
      const minute = timestampToMinuteIndex(entryAt);
      const original = this.db.prepare('SELECT minute_index FROM alert_events WHERE id=?').get(entryId);
      if (!stored || stored.status !== 'OPEN' || open.length !== 1 || trade.edited ||
          entry.id !== entryId || entry.createdAt !== entryAt || original?.minute_index !== minute ||
          !meta.isEntry || meta.limitBlocked ||
          entry.tradeDate !== current.entryDate || minute === null || current.entryMinuteIndex !== closedMinuteAt(entryAt) ||
          meta.triggerPrice !== current.entryPrice || (meta.tradeSide ?? 'FWD') !== current.side ||
          stored.pendingExitReason !== current.pendingExitReason ||
          stored.entriesTodayDate !== current.entriesTodayDate || stored.lastEvalDate !== current.lastEvalDate ||
          stored.lastEvalMinuteIndex !== current.lastEvalMinuteIndex || stored.side !== current.side || stored.entryDate !== current.entryDate ||
          stored.entryMinuteIndex !== current.entryMinuteIndex || stored.entryPrice !== current.entryPrice ||
          stored.settlementDate !== current.settlementDate || stored.availShares !== current.availShares ||
          stored.frozenShares !== current.frozenShares || stored.entriesTodayCount !== current.entriesTodayCount ||
          stored.revEntriesTodayCount !== current.revEntriesTodayCount || stored.updatedAt !== current.updatedAt ||
          JSON.stringify(stored.entryConfig) !== JSON.stringify(current.entryConfig) ||
          (meta.stockStrategy && meta.stockStrategy !== current.entryConfig?.stockStrategy) ||
          (meta.etfStrategy && meta.etfStrategy !== current.entryConfig?.etfStrategy) ||
          this.db.prepare(`SELECT 1 FROM fusion_review_events WHERE symbol=? AND recorded_at>=?
            AND kind IN ('EDIT_PRICE','CLEAR','MANUAL_ENTRY') LIMIT 1`).get(symbol, entryAt)) {
        this.db.exec('ROLLBACK');
        return reject;
      }
      const row = resetRow(current, now);
      const details = { entryId, entryAt, reason: req.reason.trim(), before: current, after: row };
      this.db.exec(`CREATE TABLE IF NOT EXISTS main_position_resets (
        entry_id INTEGER NOT NULL, entry_at INTEGER NOT NULL, symbol TEXT NOT NULL, reset_at INTEGER NOT NULL,
        details TEXT NOT NULL, PRIMARY KEY(entry_id,entry_at,symbol))`);
      this.db.prepare('INSERT INTO main_position_resets VALUES(?,?,?,?,?)')
        .run(entryId, entryAt, symbol, now, JSON.stringify(details));
      this.upsertFusionPosition(row);
      if (!this.recordFusionReview({ kind: 'CLEAR', symbol, recordedAt: now, details,
        dedupKey: 'MAIN_RESET:' + entryId + ':' + entryAt })) throw new Error('中止记录未保存');
      this.db.exec('COMMIT');
      return { ok: true, message: '已中止该笔主提醒跟踪，保留原信号和交收状态', row };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 保存手工操作的前后状态。清除仅表示终止跟踪，不推定用户成交。 */
  saveManualFusionPosition(symbol: string, next: FusionPositionRow | null, recordedAt: number): void {
    const previous = this.getFusionPositions().find((p) => p.symbol === symbol);
    if (next) this.upsertFusionPosition(next);
    else this.deleteFusionPosition(symbol);
    const snapshot = (row: FusionPositionRow | null | undefined) => row && ({
      status: row.status, side: row.side, entryDate: row.entryDate, entryMinuteIndex: row.entryMinuteIndex,
      price: row.entryPrice, config: row.entryConfig, pendingExit: row.pendingExitReason,
      availShares: row.availShares, frozenShares: row.frozenShares,
      entries: row.entriesTodayCount, reverseEntries: row.revEntriesTodayCount,
    });
    this.recordFusionReview({
      kind: next?.status !== 'OPEN' ? 'CLEAR' : previous?.status === 'OPEN' ? 'EDIT_PRICE' : 'MANUAL_ENTRY',
      symbol, recordedAt, details: { before: snapshot(previous) ?? null, after: snapshot(next) },
    });
  }

  getFusionPositions(): FusionPositionRow[] {
    const rows = this.db
      .prepare(
        `SELECT symbol, name, status, side, avail_shares, frozen_shares, settlement_date,
                entry_date, entry_minute_index, entry_price, entry_day_max_price, entry_day_min_price,
                hold_trading_days, last_eval_date, last_eval_minute_index,
                ref_high, seen_pullback, trough_since_high, in_surge, surge_start_minute_index,
                surge_max_price, surge_vol_sum, surge_vol_count, seen_above_vwap, below_vwap_count,
                ref_low, seen_bounce, peak_since_low, in_dip_retest, retest_start_minute_index,
                retest_min_price, retest_vol_sum, retest_vol_count, seen_below_vwap, above_vwap_count,
                pending_exit_reason, entries_today_date, entries_today_count, rev_entries_today_count,
                entry_config_json, tracking_json, updated_at
         FROM fusion_positions
         ORDER BY updated_at DESC, symbol ASC`
      )
      .all() as Array<{
      symbol: string;
      name: string;
      status: string;
      side: string | null;
      avail_shares: number | null;
      frozen_shares: number | null;
      settlement_date: string | null;
      entry_date: string | null;
      entry_minute_index: number | null;
      entry_price: number | null;
      entry_day_max_price: number | null;
      entry_day_min_price: number | null;
      hold_trading_days: number;
      last_eval_date: string | null;
      last_eval_minute_index: number | null;
      ref_high: number | null;
      seen_pullback: number;
      trough_since_high: number | null;
      in_surge: number;
      surge_start_minute_index: number | null;
      surge_max_price: number | null;
      surge_vol_sum: number;
      surge_vol_count: number;
      seen_above_vwap: number;
      below_vwap_count: number;
      ref_low: number | null;
      seen_bounce: number | null;
      peak_since_low: number | null;
      in_dip_retest: number | null;
      retest_start_minute_index: number | null;
      retest_min_price: number | null;
      retest_vol_sum: number | null;
      retest_vol_count: number | null;
      seen_below_vwap: number | null;
      above_vwap_count: number | null;
      pending_exit_reason: string | null;
      entries_today_date: string | null;
      entries_today_count: number;
      rev_entries_today_count: number | null;
      entry_config_json: string | null;
      tracking_json: string | null;
      updated_at: number;
    }>;

    return rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      status: r.status === 'OPEN' ? 'OPEN' : 'CLOSED',
      side: (r.side === 'REV' ? 'REV' : 'FWD') as FusionTradeSide,
      availShares: typeof r.avail_shares === 'number' && Number.isFinite(r.avail_shares) ? r.avail_shares : 1,
      frozenShares: typeof r.frozen_shares === 'number' && Number.isFinite(r.frozen_shares) ? r.frozen_shares : 0,
      settlementDate: r.settlement_date ?? null,
      entryDate: r.entry_date,
      entryMinuteIndex: r.entry_minute_index,
      entryPrice: r.entry_price,
      entryDayMaxPrice: r.entry_day_max_price,
      entryDayMinPrice: r.entry_day_min_price ?? null,
      holdTradingDays: r.hold_trading_days,
      lastEvalDate: r.last_eval_date,
      lastEvalMinuteIndex: r.last_eval_minute_index,
      refHigh: r.ref_high,
      seenPullback: r.seen_pullback === 1,
      troughSinceHigh: r.trough_since_high,
      inSurge: r.in_surge === 1,
      surgeStartMinuteIndex: r.surge_start_minute_index,
      surgeMaxPrice: r.surge_max_price,
      surgeVolSum: r.surge_vol_sum,
      surgeVolCount: r.surge_vol_count,
      seenAboveVwap: r.seen_above_vwap === 1,
      belowVwapCount: r.below_vwap_count,
      refLow: r.ref_low ?? null,
      seenBounce: r.seen_bounce === 1,
      peakSinceLow: r.peak_since_low ?? null,
      inDipRetest: r.in_dip_retest === 1,
      retestStartMinuteIndex: r.retest_start_minute_index ?? null,
      retestMinPrice: r.retest_min_price ?? null,
      retestVolSum: r.retest_vol_sum ?? 0,
      retestVolCount: r.retest_vol_count ?? 0,
      seenBelowVwap: r.seen_below_vwap === 1,
      aboveVwapCount: r.above_vwap_count ?? 0,
      pendingExitReason: (r.pending_exit_reason ?? null) as FusionExitReason | null,
      entriesTodayDate: r.entries_today_date,
      entriesTodayCount: r.entries_today_count,
      revEntriesTodayCount: r.rev_entries_today_count ?? 0,
      ...(r.entry_config_json ? { entryConfig: JSON.parse(r.entry_config_json) } : {}),
      ...(r.tracking_json ? { tracking: JSON.parse(r.tracking_json) } : {}),
      updatedAt: r.updated_at,
    }));
  }

  upsertFusionPosition(row: FusionPositionRow): void {
    const finiteOrNull = (val: number | null | undefined): number | null =>
      typeof val === 'number' && Number.isFinite(val) ? val : null;

    this.db
      .prepare(
        `INSERT INTO fusion_positions (
           symbol, name, status, side, avail_shares, frozen_shares, settlement_date,
           entry_date, entry_minute_index, entry_price, entry_day_max_price, entry_day_min_price,
           hold_trading_days, last_eval_date, last_eval_minute_index,
           ref_high, seen_pullback, trough_since_high, in_surge, surge_start_minute_index,
           surge_max_price, surge_vol_sum, surge_vol_count, seen_above_vwap, below_vwap_count,
           ref_low, seen_bounce, peak_since_low, in_dip_retest, retest_start_minute_index,
           retest_min_price, retest_vol_sum, retest_vol_count, seen_below_vwap, above_vwap_count,
           pending_exit_reason, entries_today_date, entries_today_count, rev_entries_today_count,
           entry_config_json, tracking_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET
           name = excluded.name,
           status = excluded.status,
           side = excluded.side,
           avail_shares = excluded.avail_shares,
           frozen_shares = excluded.frozen_shares,
           settlement_date = excluded.settlement_date,
           entry_date = excluded.entry_date,
           entry_minute_index = excluded.entry_minute_index,
           entry_price = excluded.entry_price,
           entry_day_max_price = excluded.entry_day_max_price,
           entry_day_min_price = excluded.entry_day_min_price,
           hold_trading_days = excluded.hold_trading_days,
           last_eval_date = excluded.last_eval_date,
           last_eval_minute_index = excluded.last_eval_minute_index,
           ref_high = excluded.ref_high,
           seen_pullback = excluded.seen_pullback,
           trough_since_high = excluded.trough_since_high,
           in_surge = excluded.in_surge,
           surge_start_minute_index = excluded.surge_start_minute_index,
           surge_max_price = excluded.surge_max_price,
           surge_vol_sum = excluded.surge_vol_sum,
           surge_vol_count = excluded.surge_vol_count,
           seen_above_vwap = excluded.seen_above_vwap,
           below_vwap_count = excluded.below_vwap_count,
           ref_low = excluded.ref_low,
           seen_bounce = excluded.seen_bounce,
           peak_since_low = excluded.peak_since_low,
           in_dip_retest = excluded.in_dip_retest,
           retest_start_minute_index = excluded.retest_start_minute_index,
           retest_min_price = excluded.retest_min_price,
           retest_vol_sum = excluded.retest_vol_sum,
           retest_vol_count = excluded.retest_vol_count,
           seen_below_vwap = excluded.seen_below_vwap,
           above_vwap_count = excluded.above_vwap_count,
           pending_exit_reason = excluded.pending_exit_reason,
           entries_today_date = excluded.entries_today_date,
           entries_today_count = excluded.entries_today_count,
           rev_entries_today_count = excluded.rev_entries_today_count,
           entry_config_json = excluded.entry_config_json,
           tracking_json = excluded.tracking_json,
           updated_at = excluded.updated_at`
      )
      .run(
        row.symbol,
        row.name,
        row.status,
        row.side === 'REV' ? 'REV' : 'FWD',
        Math.max(0, Math.floor(Number.isFinite(row.availShares) ? row.availShares : 1)),
        Math.max(0, Math.floor(Number.isFinite(row.frozenShares) ? row.frozenShares : 0)),
        row.settlementDate ?? null,
        row.entryDate,
        row.entryMinuteIndex,
        finiteOrNull(row.entryPrice),
        finiteOrNull(row.entryDayMaxPrice),
        finiteOrNull(row.entryDayMinPrice),
        row.holdTradingDays,
        row.lastEvalDate,
        row.lastEvalMinuteIndex,
        finiteOrNull(row.refHigh),
        row.seenPullback ? 1 : 0,
        finiteOrNull(row.troughSinceHigh),
        row.inSurge ? 1 : 0,
        row.surgeStartMinuteIndex,
        finiteOrNull(row.surgeMaxPrice),
        Number.isFinite(row.surgeVolSum) ? row.surgeVolSum : 0,
        row.surgeVolCount,
        row.seenAboveVwap ? 1 : 0,
        row.belowVwapCount,
        finiteOrNull(row.refLow),
        row.seenBounce ? 1 : 0,
        finiteOrNull(row.peakSinceLow),
        row.inDipRetest ? 1 : 0,
        row.retestStartMinuteIndex,
        finiteOrNull(row.retestMinPrice),
        Number.isFinite(row.retestVolSum) ? row.retestVolSum : 0,
        row.retestVolCount,
        row.seenBelowVwap ? 1 : 0,
        row.aboveVwapCount,
        row.pendingExitReason,
        row.entriesTodayDate,
        row.entriesTodayCount,
        row.revEntriesTodayCount,
        row.entryConfig ? JSON.stringify(row.entryConfig) : null,
        row.tracking ? JSON.stringify(row.tracking) : null,
        row.updatedAt
      );
  }

  deleteFusionPosition(symbol: string): boolean {
    const result = this.db
      .prepare('DELETE FROM fusion_positions WHERE symbol = ?')
      .run(symbol.trim().toUpperCase());
    return Number(result.changes) > 0;
  }

  /**
   * 内置阈值与做 T 引擎共用的当日去重键，插件单独恢复。
   */
  getTriggeredRuleKeys(tradeDate: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT rule_key
         FROM alert_events
         WHERE trade_date = ?
           AND rule_key IS NOT NULL
           AND rule_key != ''
           AND rule_key NOT LIKE ?`
      )
      .all(tradeDate, `${PLUGIN_RULE_KEY_PREFIX}%`) as Array<{ rule_key: string }>;
    return rows.map((r) => r.rule_key);
  }

  /** 查询指定交易日已落盘触发的插件规则键集合（仅返回 PLUGIN: 前缀键，供 PluginSignalGate 水合） */
  getTriggeredPluginRuleKeys(tradeDate: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT rule_key
         FROM alert_events
         WHERE trade_date = ?
           AND rule_key LIKE ?`
      )
      .all(tradeDate, `${PLUGIN_RULE_KEY_PREFIX}%`) as Array<{ rule_key: string }>;
    return rows.map((r) => r.rule_key);
  }

  /** 统计指定交易日各插件已触发的 PLUGIN_SIGNAL 数量（用于重启后恢复每日 100 条硬限流计数） */
  getPluginDailyAlertCounts(tradeDate: string): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT plugin_meta_json, rule_key
         FROM alert_events
         WHERE trade_date = ? AND event_type = 'PLUGIN_SIGNAL'`
      )
      .all(tradeDate) as Array<{ plugin_meta_json: string | null; rule_key: string | null }>;

    const counts: Record<string, number> = {};
    for (const row of rows) {
      let pluginId: string | null = null;
      if (row.plugin_meta_json) {
        try {
          const parsed = JSON.parse(row.plugin_meta_json) as { pluginId?: unknown };
          if (typeof parsed.pluginId === 'string' && parsed.pluginId) {
            pluginId = parsed.pluginId;
          }
        } catch {
          pluginId = null;
        }
      }
      if (!pluginId && row.rule_key && row.rule_key.startsWith(PLUGIN_RULE_KEY_PREFIX)) {
        const rest = row.rule_key.slice(PLUGIN_RULE_KEY_PREFIX.length);
        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0) {
          pluginId = rest.slice(0, colonIdx);
        }
      }
      if (pluginId) {
        counts[pluginId] = (counts[pluginId] ?? 0) + 1;
      }
    }
    return counts;
  }

  /** 将指定 ID 的异动事件标记为已读 */
  markAlertEventRead(id: number): boolean {
    if (!Number.isInteger(id)) return false;
    const result = this.db
      .prepare('UPDATE alert_events SET is_read = 1 WHERE id = ? AND is_read = 0')
      .run(id);
    return Number(result.changes) > 0;
  }

  /** 将指定交易日（省略时为全部历史）的所有未读异动事件标记为已读，返回更新条数 */
  markAllAlertEventsRead(tradeDate?: string): number {
    const result = tradeDate
      ? this.db
          .prepare('UPDATE alert_events SET is_read = 1 WHERE trade_date = ? AND is_read = 0')
          .run(tradeDate)
      : this.db.prepare('UPDATE alert_events SET is_read = 1 WHERE is_read = 0').run();
    return Number(result.changes);
  }

  // ---------------------------------------------------------------------------
  // 6. app_settings
  // ---------------------------------------------------------------------------

  setSetting<T>(key: string, value: T): void {
    const json = JSON.stringify(value);
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(key, json);
  }

  getSetting<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value_json) as T;
  }

  getAllSettings(): Record<string, unknown> {
    const rows = this.db
      .prepare('SELECT key, value_json FROM app_settings ORDER BY key ASC')
      .all() as Array<{ key: string; value_json: string }>;
    const result: Record<string, unknown> = {};
    for (const r of rows) {
      result[r.key] = JSON.parse(r.value_json);
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // 7. installed_plugins
  // ---------------------------------------------------------------------------

  upsertInstalledPlugin(record: InstalledPluginRecord): void {
    this.db
      .prepare(
        `INSERT INTO installed_plugins (
           id, file_name, module_format, enabled, replay_enabled,
           config_json, manifest_json, sha256, installed_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           file_name = excluded.file_name,
           module_format = excluded.module_format,
           enabled = excluded.enabled,
           replay_enabled = excluded.replay_enabled,
           config_json = excluded.config_json,
           manifest_json = COALESCE(excluded.manifest_json, installed_plugins.manifest_json),
           sha256 = excluded.sha256,
           updated_at = excluded.updated_at`
      )
      .run(
        record.id,
        record.fileName,
        record.moduleFormat,
        record.enabled ? 1 : 0,
        record.replayEnabled ? 1 : 0,
        record.configJson,
        record.manifestJson ?? null,
        record.sha256,
        record.installedAt,
        record.updatedAt
      );
  }

  getInstalledPlugins(): InstalledPluginRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, file_name, module_format, enabled, replay_enabled,
                config_json, manifest_json, sha256, installed_at, updated_at
         FROM installed_plugins
         ORDER BY installed_at ASC, id ASC`
      )
      .all() as Array<{
      id: string;
      file_name: string;
      module_format: string;
      enabled: number;
      replay_enabled: number;
      config_json: string;
      manifest_json: string | null;
      sha256: string;
      installed_at: number;
      updated_at: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      fileName: r.file_name,
      moduleFormat: (r.module_format === 'cjs' ? 'cjs' : 'esm') as PluginModuleFormat,
      enabled: r.enabled === 1,
      replayEnabled: r.replay_enabled === 1,
      configJson: r.config_json,
      manifestJson: r.manifest_json ?? null,
      sha256: r.sha256,
      installedAt: r.installed_at,
      updatedAt: r.updated_at,
    }));
  }

  getInstalledPlugin(id: string): InstalledPluginRecord | null {
    const row = this.db
      .prepare(
        `SELECT id, file_name, module_format, enabled, replay_enabled,
                config_json, manifest_json, sha256, installed_at, updated_at
         FROM installed_plugins
         WHERE id = ?`
      )
      .get(id) as
      | {
          id: string;
          file_name: string;
          module_format: string;
          enabled: number;
          replay_enabled: number;
          config_json: string;
          manifest_json: string | null;
          sha256: string;
          installed_at: number;
          updated_at: number;
        }
      | undefined;

    if (!row) return null;
    return {
      id: row.id,
      fileName: row.file_name,
      moduleFormat: (row.module_format === 'cjs' ? 'cjs' : 'esm') as PluginModuleFormat,
      enabled: row.enabled === 1,
      replayEnabled: row.replay_enabled === 1,
      configJson: row.config_json,
      manifestJson: row.manifest_json ?? null,
      sha256: row.sha256,
      installedAt: row.installed_at,
      updatedAt: row.updated_at,
    };
  }

  updateInstalledPlugin(
    id: string,
    patch: {
      fileName?: string;
      moduleFormat?: PluginModuleFormat;
      enabled?: boolean;
      replayEnabled?: boolean;
      configJson?: string;
      manifestJson?: string | null;
      sha256?: string;
      updatedAt?: number;
    }
  ): boolean {
    const existing = this.getInstalledPlugin(id);
    if (!existing) return false;

    const result = this.db
      .prepare(
        `UPDATE installed_plugins
         SET file_name = ?,
             module_format = ?,
             enabled = ?,
             replay_enabled = ?,
             config_json = ?,
             manifest_json = ?,
             sha256 = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.fileName ?? existing.fileName,
        patch.moduleFormat ?? existing.moduleFormat,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        (patch.replayEnabled ?? existing.replayEnabled) ? 1 : 0,
        patch.configJson ?? existing.configJson,
        patch.manifestJson !== undefined ? patch.manifestJson : (existing.manifestJson ?? null),
        patch.sha256 ?? existing.sha256,
        patch.updatedAt ?? Date.now(),
        id
      );
    return Number(result.changes) > 0;
  }

  removeInstalledPlugin(id: string): boolean {
    const result = this.db.prepare('DELETE FROM installed_plugins WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // ---------------------------------------------------------------------------
  // 30 交易日滚动清理与留存统计
  // ---------------------------------------------------------------------------

  /**
   * 依据 trading_days 中最近 keepDays 个开市日，清理更早的日内行情、竞价与告警记录。
   * - 不触碰 watchlist、app_settings、trading_days
   * - trading_days 为空或开市日不足 keepDays 时不删除任何数据
   * - 传入 asOfDate（YYYY-MM-DD）时仅统计 date <= asOfDate 的开市日，防止日历含未来日期时误删当日/近期数据
   */
  pruneOlderThanTradingDays(
    keepDays = DEFAULT_RETENTION_TRADING_DAYS,
    asOfDate?: string
  ): PruneResult {
    if (!Number.isInteger(keepDays) || keepDays <= 0) {
      throw new Error(`Invalid keepDays: ${keepDays}`);
    }

    const recentOpenDays = this.getRecentOpenTradingDays(keepDays, asOfDate);
    if (recentOpenDays.length < keepDays) {
      return {
        pruned: false,
        keepDays,
        openTradingDaysCount: recentOpenDays.length,
        cutoffDate: null,
        deleted: {
          intradayBars: 0,
          auctionSnapshots: 0,
          alertEvents: 0,
        },
      };
    }

    const cutoffDate = recentOpenDays[recentOpenDays.length - 1];
    this.bookCache = undefined;
    const deleted = this.runInTransaction(() => {
      const barsRes = this.db
        .prepare('DELETE FROM intraday_bars WHERE trade_date < ?')
        .run(cutoffDate);
      const auctionRes = this.db
        .prepare('DELETE FROM auction_snapshots WHERE trade_date < ?')
        .run(cutoffDate);
      this.db.prepare('DELETE FROM fusion_review_events WHERE trade_date < ?').run(cutoffDate);
      const alertRes = this.db
        .prepare('DELETE FROM alert_events WHERE trade_date < ?')
        .run(cutoffDate);

      return {
        intradayBars: Number(barsRes.changes),
        auctionSnapshots: Number(auctionRes.changes),
        alertEvents: Number(alertRes.changes),
      };
    });

    if (deleted.intradayBars) this.barRevision++;
    return {
      pruned: true,
      keepDays,
      openTradingDaysCount: recentOpenDays.length,
      cutoffDate,
      deleted,
    };
  }

  getRetentionStats(): DatabaseRetentionStats {
    const countOf = (sql: string): number => {
      const row = this.db.prepare(sql).get() as { cnt: number };
      return Number(row?.cnt ?? 0);
    };

    return {
      tradingDaysCount: countOf('SELECT COUNT(*) AS cnt FROM trading_days WHERE is_open = 1'),
      intradayBarsCount: countOf('SELECT COUNT(*) AS cnt FROM intraday_bars'),
      auctionSnapshotsCount: countOf('SELECT COUNT(*) AS cnt FROM auction_snapshots'),
      watchlistCount: countOf('SELECT COUNT(*) AS cnt FROM watchlist'),
      alertEventsCount: countOf('SELECT COUNT(*) AS cnt FROM alert_events'),
      distinctBarDatesCount: countOf('SELECT COUNT(DISTINCT trade_date) AS cnt FROM intraday_bars'),
    };
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
