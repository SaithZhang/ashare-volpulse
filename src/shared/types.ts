import type {
  CybScopeGroup,
} from '../core/baselineEngine';
import type {
  CoreIndexSymbol,
  IndexScopeBadge,
  ManagedDisplayIndexSymbol,
  OptionalIndexSymbol,
  ReplaySpeedMultiplier,
} from './constants';
import type { PluginAlertMeta, ReplayPluginSessionState } from './pluginTypes';

/**
 * 前后端共享数据类型与 SQLite 持久化行契约
 */

export type AlertDirection = 'SURGE' | 'SHRINK';

/** 阈值提醒规则细分类型 */
export type ThresholdAlertRuleType =
  | 'MARKET_MILESTONE'
  | 'MARKET_PREDICT_ABOVE'
  | 'MARKET_PREDICT_BELOW'
  | 'PRICE_ABOVE'
  | 'PRICE_BELOW'
  | 'CHANGE_PCT_ABOVE'
  | 'CHANGE_PCT_BELOW';

/** 多态告警事件类型：急放/急缩（VOLUME_SLOPE）、阈值提醒、Fusion 做 T 买卖信号与插件信号 */
export type AlertEventType = 'VOLUME_SLOPE' | ThresholdAlertRuleType | 'FUSION_BUY' | 'FUSION_SELL' | 'PLUGIN_SIGNAL';

/** Fusion 做 T 策略预设版本 */
export type FusionStrategyPreset = 'high_avg_ref' | 'same_freq';

/** 按标的类别自动分流的策略标识（ETF 双向互斥 / 个股纯正 T） */
export type FusionStrategyId = 'etf_dual_t_mutex' | 'fusion_high_avg_ref';

/** 做 T 交易方向（FWD=正T先买后卖，REV=反T先卖后买） */
export type FusionTradeSide = 'FWD' | 'REV';

/** Fusion 做 T 大盘量能过滤模式 */
export type FusionMarketFilterMode = 'proj_rising' | 'not_shrinking_hard' | 'none';

/** Fusion 做 T 尾盘隔夜闸门 */
export type FusionOvernightGate = 'always' | 'above_vwap';

/** Fusion 做 T 出场原因枚举 */
export type FusionExitReason =
  | 'RETEST_45'
  | 'TRAILING_DRAWDOWN'
  | 'SHRINK_BREAKOUT'
  | 'REV_DEEP_REBOUND'
  | 'STOP_LOSS'
  | 'ACT15_T2_VWAP_BREAK'
  | 'ACT15_T1_NO_NEW_HIGH'
  | 'ACT15_T3_VOL_STALL'
  | 'NEXT_DAY_FORCE_T1'
  | 'EOD_FORCE_T0'
  | 'EOD_GATE_EXIT'
  | 'REV_STOP_LOSS'
  | 'REV_RECLAIM_VWAP'
  | 'REV_T1_NO_NEW_LOW'
  | 'REV_T3_VOL_RECOVER'
  | 'REV_NEXT_DAY_FORCE_T1'
  | 'REV_EOD_FORCE_T0';

export type EtfStrategy = 'A' | 'D';
export type StockStrategy = 'stock' | 'stock-trail';

/** Fusion 做 T 策略全局配置（对齐 fusion_high_avg_ref.py 与 etf_dual_t_mutex.py） */
export interface FusionStrategyConfig {
  stockStrategy?: StockStrategy;
  stockStrategySince?: number;
  etfStrategy?: EtfStrategy;
  etfStrategySince?: number;
  enabled: boolean;
  popupWindowEnabled: boolean;
  preset: FusionStrategyPreset;
  etfW: number;
  etfShrinkL: number;
  etfShrinkTh: number;
  etfExpandTh: number;
  etfTurnDelta: number;
  etfSpikeCap: number;
  mktFilterMode: FusionMarketFilterMode;
  mktFilterTh: number;
  vwapProx: number;
  maxVwapDist: number;
  antiKnife: boolean;
  sessionStartBar: number;
  sessionEndBar: number;
  rl2: boolean;
  rl2Band: number;
  rl2Shrink: number;
  maxEntriesPerDay: number;
  d1Grace: number;
  d2Grace: number;
  vwapBuf: number;
  vwapConfirm: number;
  tWait: number;
  pbPct: number;
  nearHighPct: number;
  brkEps: number;
  shrinkExitThresh: number;
  enableR1D2: boolean;
  r1D2Slope: number;
  stopLoss: number;
  maxHoldDays: number;
  overnightGate: FusionOvernightGate;
  enforceLimits: boolean;
  /** ETF 专用：是否开启反 T 卖开（默认 true 常开互斥；单边高弹性主题 ETF 可按需关闭） */
  etfReverseEnabled: boolean;
  revShrinkTh: number;
  revExpandTh: number;
  revTurnDelta: number;
  revSpikeCap: number;
  revMktTh: number;
  revVwapProx: number;
  revMaxVwapDist: number;
  revRl2BullBand: number;
  revRl2BullExpand: number;
  revStopLoss: number;
  revD1Grace: number;
  revD2Grace: number;
  revVwapBuf: number;
  revVwapConfirm: number;
  revTWait: number;
  revPbPct: number;
  revNearLowPct: number;
  revBrkEps: number;
  revShrinkExitThresh: number;
  revT3Slope: number;
  revMaxHoldDays: number;
}

/** Fusion 做 T 信号结构化元信息（序列化存入 alert_events.fusion_meta_json） */
export interface FusionAlertMeta {
  stockStrategy?: StockStrategy;
  etfStrategy?: EtfStrategy;
  action: 'BUY' | 'SELL';
  preset: FusionStrategyPreset;
  /** 触发策略标识（兼容历史未写入该字段的落库记录） */
  strategyId?: FusionStrategyId;
  /** 交易方向：FWD=正T，REV=ETF反T（缺省视为 FWD） */
  tradeSide?: FusionTradeSide;
  /** 是否为开仓信号（正T买入=true，反T卖开=true；平仓=false） */
  isEntry?: boolean;
  triggerPrice: number;
  vwap: number | null;
  etfRoll5: number | null;
  mktProjJumpYi5: number | null;
  spreadPct: number | null;
  exitReason: FusionExitReason | null;
  entryPrice: number | null;
  unrealizedPct: number | null;
  stopLossPrice: number | null;
  limitBlocked: boolean;
  ruleSummary: string;
  invalidation: string;
}

export interface FusionRetest {
  wait: 45 | 60;
  reference: number;
  other: number | null;
  armed: boolean;
  start: number | null;
  extreme: number;
  total: number;
  count: number;
}

/** 分方向持久化。峰值时钟按交易分钟计，跨日不包含午休和隔夜。 */
export interface FusionTracking {
  peak?: number;
  peakAt?: number;
  shrinkAt?: number;
  retraces?: number;
  probes?: FusionRetest[];
}

/** fusion_positions 表记录（跨重启与隔夜 T+1 实盘单户互斥持仓状态跟踪） */
export interface FusionPositionRow {
  /** 从开仓到退出沿用同一份策略及参数，跟踪总开关仍按实时设置。 */
  entryConfig?: FusionStrategyConfig;
  tracking?: FusionTracking;
  symbol: string;
  name: string;
  status: 'OPEN' | 'CLOSED';
  side: FusionTradeSide;
  /** 单户 1 份底仓 + 1 份现金口径下当前可卖份额（ETF 互斥交收用） */
  availShares: number;
  /** 当日新买处于 T+1 冻结态份额 */
  frozenShares: number;
  /** 最近一次完成 T+1 开盘交收的交易日 */
  settlementDate: string | null;
  entryDate: string | null;
  entryMinuteIndex: number | null;
  entryPrice: number | null;
  entryDayMaxPrice: number | null;
  entryDayMinPrice: number | null;
  holdTradingDays: number;
  lastEvalDate: string | null;
  lastEvalMinuteIndex: number | null;
  refHigh: number | null;
  seenPullback: boolean;
  troughSinceHigh: number | null;
  inSurge: boolean;
  surgeStartMinuteIndex: number | null;
  surgeMaxPrice: number | null;
  surgeVolSum: number;
  surgeVolCount: number;
  seenAboveVwap: boolean;
  belowVwapCount: number;
  refLow: number | null;
  seenBounce: boolean;
  peakSinceLow: number | null;
  inDipRetest: boolean;
  retestStartMinuteIndex: number | null;
  retestMinPrice: number | null;
  retestVolSum: number;
  retestVolCount: number;
  seenBelowVwap: boolean;
  aboveVwapCount: number;
  pendingExitReason: FusionExitReason | null;
  entriesTodayDate: string | null;
  entriesTodayCount: number;
  revEntriesTodayCount: number;
  updatedAt: number;
}

/** 单只自选股实时 Fusion 做 T 状态视图（供 HUD 与自选股列表展示） */
export interface FusionSymbolLiveState {
  nextEtfStrategy?: EtfStrategy;
  etfStrategy?: EtfStrategy;
  enabled: boolean;
  strategyId: FusionStrategyId | null;
  inPosition: boolean;
  positionSide: FusionTradeSide | null;
  availShares: number | null;
  frozenShares: number | null;
  entryDate: string | null;
  entryPrice: number | null;
  holdTradingDays: number;
  unrealizedPct: number | null;
  stopLossPrice: number | null;
  vwap: number | null;
  etfRoll5: number | null;
  entriesToday: number;
  revEntriesToday: number;
  lastSignalAction: 'BUY' | 'SELL' | null;
  lastSignalReason: string | null;
  pendingExitReason: FusionExitReason | null;
  statusHint: string;
}

/** 看板推送的 Fusion 做 T 全局汇总状态 */
export interface FusionDashboardState {
  enabled: boolean;
  popupWindowEnabled: boolean;
  preset: FusionStrategyPreset;
  spreadPct: number | null;
  rl2Blocked: boolean;
  revRl2BullBlocked: boolean;
  mktProjJumpYi5: number | null;
  mktCumSlope5d: number | null;
  marketFilterSource: '10d_profile' | 'prev_day_fallback' | 'unavailable';
  positions: FusionPositionRow[];
  symbolStates: Record<string, FusionSymbolLiveState>;
}

/** 阈值提醒视觉方向（up=暖红/琥珀高亮，down=绿色高亮） */
export type ThresholdAlertTone = 'up' | 'down';

/** 阈值提醒结构化元信息（序列化存入 alert_events.threshold_meta_json） */
export interface ThresholdAlertMeta {
  ruleType: ThresholdAlertRuleType;
  /** 设定阈值（金额统一人民币元、价格为元/点、涨跌幅为百分比数值如 3.5 / -3.5） */
  thresholdValue: number;
  /** 触发时刻的实际观测值（单位同 thresholdValue） */
  actualValue: number;
  unit: 'CNY' | 'PRICE' | 'PCT';
  tone: ThresholdAlertTone;
}

/** 两市总成交额阈值提醒规则（界面亿元输入、内部换算人民币元比较） */
export interface MarketThresholdRules {
  /** 累计成交额里程碑档位（亿元，自动去重升序，最多 20 档，单档 (0, 1_000_000]） */
  turnoverMilestonesYi: number[];
  /** 全天预测成交额高于 X 亿（留空/null 表示不启用） */
  predictedAboveYi: number | null;
  /** 全天预测成交额低于 Y 亿（留空/null 表示不启用） */
  predictedBelowYi: number | null;
}

/** 单标的（受管指数 / 自选股）价格与涨跌幅阈值提醒规则 */
export interface SymbolThresholdRules {
  /** 价格上破（元/点，保留最多 4 位小数） */
  priceAbove?: number;
  /** 价格下破（元/点，保留最多 4 位小数） */
  priceBelow?: number;
  /** 涨幅达到 +X%（正数，(0, 100]） */
  changePctAbove?: number;
  /** 跌幅达到 -Y%（负数，[-100, 0)） */
  changePctBelow?: number;
}

/** 受管指数独立阈值提醒规则（存储在 MonitorConfig.indexThresholds） */
export interface ManagedIndexThresholdRule extends SymbolThresholdRules {
  /** 单指数阈值提醒开关（缺省为 true；留空所有阈值时等价停用） */
  enabled?: boolean;
}

export type ManagedIndexThresholdMap = Partial<
  Record<ManagedDisplayIndexSymbol, ManagedIndexThresholdRule>
>;

export type ProviderId = 'tencent' | 'sina' | 'eastmoney' | 'hithink' | 'custom';

export type CalendarSource = 'sqlite_cache' | 'custom' | 'hithink' | 'inferred_degraded';

/** 自定义 HTTP 数据源能力声明 */
export interface CustomProviderCapabilities {
  snapshots: boolean;
  intraday: boolean;
  calendar: boolean;
  search: boolean;
}

/** 自定义 HTTP 数据源持久化配置（不含任何凭据明文） */
export interface CustomHttpProviderConfig {
  enabled: boolean;
  displayName: string;
  baseUrl: string;
  timeoutMs: number;
  capabilities: CustomProviderCapabilities;
  cybScopeGroup: CybScopeGroup;
}

/** 脱敏后的自定义 HTTP 数据源认证令牌状态（严禁包含明文或片段） */
export interface CustomProviderTokenStatus {
  configured: boolean;
  encryptionAvailable: boolean;
}

/** 自定义 HTTP 数据源连接测试请求入参（支持草稿参数即时探测） */
export interface CustomProviderTestInput {
  baseUrl: string;
  timeoutMs?: number;
  /** 仅用于本次测试的临时输入令牌（留空且 useStoredToken=true 时复用已加密保存的令牌） */
  token?: string | null;
  useStoredToken?: boolean;
}

export type CollectorMode = 'LIVE' | 'REPLAY' | 'IDLE';

export type MarketPhaseType =
  | 'PRE_MARKET'
  | 'OPEN_AUCTION'
  | 'AUCTION_GAP'
  | 'MORNING_SESSION'
  | 'LUNCH_BREAK'
  | 'AFTERNOON_SESSION'
  | 'POST_MARKET'
  | 'CLOSED_DAY';

export type VolumeStateType = 'EXPANDING' | 'FLAT' | 'SHRINKING' | 'UNAVAILABLE';

export type VolumePriceQuadrantType =
  | 'EXPANDING_UP'
  | 'EXPANDING_DOWN'
  | 'SHRINKING_UP'
  | 'SHRINKING_DOWN';

/** 能量对比基线模式：上一交易日（默认）或近 5 日同期均值 */
export type BaselineMode = 'prev_day' | 'avg_5d';

/** 独立对比基线分钟点（仅承载成交额均值序列，绝不覆盖 prevSeries 中的昨日真实价格） */
export interface BaselineBarPoint {
  minuteIndex: number;
  cumTurnover: number;
  barTurnover: number | null;
}

/** 标的/两市当前实际生效对比基线元信息 */
export interface BaselineMeta {
  requestedMode: BaselineMode;
  effectiveMode: BaselineMode;
  targetDays: number;
  sampleDays: number;
  fallbackToPrevDay: boolean;
  sampleDates: readonly string[];
}

/** 标准化单标的实时快照（金额统一为人民币元，成交量统一为股） */
export interface QuoteSnapshot {
  symbol: string;
  name: string;
  price: number;
  prevClose: number;
  open: number;
  high: number;
  low: number;
  changeAmt: number;
  /** 涨跌幅百分比数值（如 1.46 表示 +1.46%） */
  changePct: number;
  /** 累计成交量（股） */
  volumeShares: number;
  /** 累计成交额（人民币元） */
  turnover: number;
  /** 行情交易日 YYYY-MM-DD */
  tradeDate: string;
  /** 行情时间戳（按北京时间解析的 Unix 毫秒） */
  timestampMs: number;
  source: ProviderId;
}

/** 标准化单日 1 分钟分时基线数据 */
export interface IntradayDayData {
  symbol: string;
  tradeDate: string;
  prevClose: number | null;
  auction: {
    openPrice: number;
    auctionTurnover: number;
  } | null;
  bars: IntradayBarRow[];
  source: ProviderId;
}

/** 标准化标的搜索结果 */
export interface TickerSearchResult {
  symbol: string;
  ticker: string;
  name: string;
  exchange: 'SH' | 'SZ';
  assetType: 'STOCK' | 'INDEX' | 'FUND';
  source: ProviderId;
}

/** 单数据源健康检查结果 */
export interface ProviderHealthStatus {
  provider: ProviderId;
  ok: boolean;
  latencyMs: number;
  error: string | null;
}

/** 自定义 HTTP 数据源 /v1/health 探测详情 */
export interface CustomProviderHealthDetail extends ProviderHealthStatus {
  protocolVersion: string | null;
  serverName: string | null;
  capabilities: CustomProviderCapabilities | null;
  cybScopeGroup: CybScopeGroup | null;
}

/** 能量计算指标快照（与 src/core/energyEngine.ts EnergyMetrics 结构同构） */
export interface SymbolEnergyMetricsView {
  minuteIndex: number;
  elapsedSeconds: number;
  todayCumTurnover: number | null;
  prevAlignedCumTurnover: number | null;
  cumDiff: number | null;
  cumRatio: number | null;
  cumRatioPct: number | null;
  predictedFullDayTurnover: number | null;
  volumeState: VolumeStateType;
  slope: number | null;
  windowMultiple: number | null;
  windowDeviationPct: number | null;
  slopeWindow: number;
}

/** 单标的（四大核心指数 / 自选股）看板状态 */
export interface SymbolEnergySnapshot {
  symbol: string;
  name: string;
  isIndex: boolean;
  scope?: IndexScopeBadge;
  scopeDetail?: string;
  quote: QuoteSnapshot | null;
  metrics: SymbolEnergyMetricsView | null;
  auctionTurnover: number | null;
  prevAuctionTurnover: number | null;
  prevFullDayTurnover: number | null;
  todaySeries: IntradayBarRow[];
  prevSeries: IntradayBarRow[];
  /** 当前生效均值基线分钟序列（仅当 effectiveMode='avg_5d' 时有值，严禁覆盖 prevSeries 价格语义） */
  baselineSeries?: BaselineBarPoint[] | null;
  /** 当前生效均值基线的 09:25 竞价锚点（任一样本日缺竞价时为 null） */
  baselineAuctionTurnover?: number | null;
  /** 当前对比基线元信息（缺省等价于默认 prev_day） */
  baselineMeta?: BaselineMeta | null;
  degraded: boolean;
  degradedReason: string | null;
}

/** 沪深两市聚合分时点 */
export interface MarketTotalBarPoint {
  minuteIndex: number;
  cumTurnover: number;
  barTurnover: number | null;
}

/** 沪深两市总成交额看板状态 */
export interface MarketTotalState {
  symbol: 'MARKET_TOTAL';
  name: string;
  tradeDate: string | null;
  prevTradeDate: string | null;
  cumTurnover: number | null;
  shTurnover: number | null;
  szTurnover: number | null;
  auctionTurnover: number | null;
  prevAuctionTurnover: number | null;
  prevFullDayTurnover: number | null;
  metrics: SymbolEnergyMetricsView | null;
  todaySeries: MarketTotalBarPoint[];
  prevSeries: MarketTotalBarPoint[];
  /** 当前生效均值基线分钟序列（仅当 effectiveMode='avg_5d' 时有值） */
  baselineSeries?: BaselineBarPoint[] | null;
  /** 当前生效均值基线的 09:25 竞价锚点（任一样本日缺竞价时为 null） */
  baselineAuctionTurnover?: number | null;
  /** 当前对比基线元信息（缺省等价于默认 prev_day） */
  baselineMeta?: BaselineMeta | null;
  /** 上证指数点位参考（用于当上证指数卡片被隐藏时，沪深两市分时图右轴仍可叠加「上证点位」） */
  shReference?: {
    todaySeries: IntradayBarRow[];
    minuteIndex: number | null;
    livePrice: number | null;
  } | null;
  degraded: boolean;
  degradedReason: string | null;
}

/** 开发态全天历史回放进度元信息 */
export interface ReplayStatusInfo {
  active: boolean;
  tradeDate: string;
  prevTradeDate: string | null;
  /** 当前帧序号（0 = 09:25 集合竞价，1..240 = minuteIndex 0..239） */
  stepIndex: number;
  totalSteps: number;
  currentTimeLabel: string;
  stepIntervalMs: number;
  finished: boolean;
}

/** 采集调度器与数据源运行态（向渲染进程暴露） */
export interface CollectorStatus {
  mode: CollectorMode;
  phase: MarketPhaseType;
  tradeDate: string | null;
  prevTradeDate: string | null;
  activeSnapshotProvider: ProviderId | null;
  activeIntradayProvider: ProviderId | null;
  calendarSource: CalendarSource;
  calendarDegraded: boolean;
  pollingIntervalSec: number;
  configuredIntervalSec: number;
  lastUpdatedAt: number | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  stale: boolean;
  degraded: boolean;
  degradedReasons: string[];
  /** 当前配置的全局对比基线模式（缺省等价于 prev_day） */
  baselineMode?: BaselineMode;
  /** 自定义 HTTP 数据源简称（启用时传递，用于 HUD 与详情页状态条展示，不含 URL/Token） */
  customProviderDisplayName?: string | null;
  /** 仅在 --replay 全天回放模式下存在 */
  replay?: ReplayStatusInfo | null;
}

/** 推送给渲染进程的完整看板状态 */
export interface MarketDashboardState {
  parityWarning?: string;
  liveStrategyJournal?: import('./liveStrategyJournal').LiveStrategyJournal;
  status: CollectorStatus;
  marketTotal: MarketTotalState;
  indices: SymbolEnergySnapshot[];
  watchlist: SymbolEnergySnapshot[];
  recentAlerts: AlertEventInput[];
  /** Fusion 做 T 策略全局与单标的实时状态（可选，向后兼容旧状态） */
  fusion?: FusionDashboardState;
  intradayBook?: import('./intradayTrades').IntradayBook;
}

export type SecretSource = 'safeStorage' | 'env' | 'credentialsFile' | 'none';

/** 脱敏后的同花顺 API Key 配置状态（严禁包含任何明文或片段） */
export interface SecretStatus {
  configured: boolean;
  source: SecretSource;
  encryptionAvailable: boolean;
}

/** trading_days 表记录（date 统一采用 YYYY-MM-DD 格式） */
export interface TradingDayRow {
  date: string;
  isOpen: boolean;
}

/** intraday_bars 表记录 */
export interface IntradayBarRow {
  symbol: string;
  tradeDate: string;
  minuteIndex: number;
  minuteStr: string;
  price: number;
  cumVolume: number;
  cumTurnover: number;
  /** 单分钟净增量成交额；跨缺口或首分钟缺失竞价锚点无法确定时为 null，绝不补零或伪造 */
  barTurnover: number | null;
  source: string;
}

/** auction_snapshots 表记录 */
export interface AuctionSnapshotRow {
  symbol: string;
  tradeDate: string;
  openPrice: number;
  auctionTurnover: number;
  capturedAt: number;
}

/** watchlist 表记录 */
export interface WatchlistItemRow {
  symbol: string;
  name: string;
  sortOrder: number;
  alertEnabled: boolean;
  customThresholdsJson: string | null;
}

/** alert_events 表记录（写入时不含 id，读取时包含自增 id；支持多态急缩放、阈值提醒与插件信号事件） */
export interface AlertEventInput {
  symbol: string;
  name: string;
  tradeDate: string;
  /** 连续交易分钟索引 0..239；-1 专用于 09:25 集合竞价插件信号 */
  minuteIndex: number;
  /** 事件类型（缺省视为 VOLUME_SLOPE，以兼容历史构造方） */
  eventType?: AlertEventType;
  /** 仅急放/急缩事件具备方向；阈值提醒与插件信号事件为 null */
  direction: AlertDirection | null;
  /** 仅急放/急缩事件具备斜率；阈值提醒与插件信号事件为 null */
  slope: number | null;
  /** 仅急放/急缩事件具备区间倍数；阈值提醒与插件信号事件为 null */
  windowMultiple: number | null;
  /** 仅急放/急缩事件具备累计同比；阈值提醒与插件信号事件为 null */
  cumRatio: number | null;
  /** 阈值提醒、做 T 或插件信号的确定性规则键（插件信号格式 PLUGIN:<pluginId>:<symbol>:<signalKey>）；急缩放事件为 null */
  ruleKey?: string | null;
  /** 阈值提醒结构化元信息；非阈值事件为 null */
  thresholdMeta?: ThresholdAlertMeta | null;
  /** Fusion 做 T 信号结构化元信息；非做 T 事件为 null */
  fusionMeta?: FusionAlertMeta | null;
  /** 插件信号结构化元信息（序列化存入 alert_events.plugin_meta_json）；非插件事件为 null */
  pluginMeta?: PluginAlertMeta | null;
  message: string;
  createdAt: number;
}

export interface AlertEventRow extends AlertEventInput {
  id: number;
  /** 是否已读（新产生告警默认为 false） */
  isRead: boolean;
}

/** 经主进程告警通道广播给渲染进程的完整告警载荷 */
export interface AlertDispatchPayload extends AlertEventRow {
  /** 是否为开发态模拟测试事件 */
  isSimulated: boolean;
  /** 是否为 --replay 全天历史回放事件（不写入实盘 alert_events、不弹系统通知） */
  isReplay?: boolean;
  /** 派发瞬间应用是否处于静音状态（静音时渲染进程不播放提示音） */
  muted: boolean;
}

/** 窗口左上角屏幕坐标 */
export interface WindowPosition {
  x: number;
  y: number;
}

/** 窗口宽高尺寸（像素） */
export interface WindowSize {
  width: number;
  height: number;
}

/** 详情浮层页签 */
export type DetailTab = 'strategy' | 'chart' | 'replay' | 'watchlist' | 'alerts' | 'settings';

/** 打开详情浮层的可选参数 */
export interface OpenDetailOptions {
  symbol?: string;
  tab?: DetailTab;
  /** 是否在打开设置页后立即弹出全量卸载清理二次确认框 */
  openCleanupConfirm?: boolean;
}

/** 悬浮窗展示模式 */
export type HudMode = 'standard' | 'minimal';

/** 窗口内快捷键触发的界面缩放动作 */
export type UiZoomShortcutAction = 'in' | 'out' | 'reset';

/** 快捷键缩放后向当前聚焦窗口推送的轻提示载荷 */
export interface UiZoomToastPayload {
  zoomFactor: number;
  action: UiZoomShortcutAction;
}

/** 持久化在 app_settings 中的桌面外壳设置 */
export interface DesktopShellSettings {
  hudPosition: WindowPosition | null;
  /** 标准模式下用户自定义的 HUD 宽高（像素）；极简模式不读取也不覆盖该值 */
  hudSize: WindowSize | null;
  hudOpacity: number;
  /** 全局界面缩放因子（0.85–1.50，步进 0.05，默认 1.0） */
  uiZoomFactor: number;
  alwaysOnTop: boolean;
  muted: boolean;
  bossKey: string;
  autoLaunch: boolean;
  hudMode: HudMode;
}

/** 全局老板键注册状态 */
export interface BossKeyStatus {
  accelerator: string;
  registered: boolean;
  conflictMessage: string | null;
}

/** 系统托盘健康状态 */
export type TrayHealthState = 'ready' | 'retrying' | 'unverified' | 'failed';

/** 系统托盘运行状态（用于无托盘兜底提示与手动重建） */
export interface TrayStatus {
  state: TrayHealthState;
  /** 托盘是否已确认可用（ready 为 true；retrying / unverified / failed 为 false） */
  available: boolean;
  /** 已尝试创建/重建次数 */
  attempts: number;
  /** 不可用或未检测到时的可读说明（ready 时为 null） */
  message: string | null;
}

/** 桌面外壳运行态（同步给 HUD 与详情浮层） */
export interface DesktopShellState {
  settings: DesktopShellSettings;
  bossKeyStatus: BossKeyStatus;
  trayStatus: TrayStatus;
  hudVisible: boolean;
  detailVisible: boolean;
  activeDetailSymbol: string;
  activeDetailTab: DetailTab;
  /** 每次主进程主动打开/导航详情浮层时递增，避免普通设置同步覆盖用户当前页签 */
  detailFocusSeq: number;
  /** 每次托盘右键触发「卸载清理…」时递增，驱动设置页弹出二次确认弹窗 */
  cleanupPromptSeq: number;
  isDev: boolean;
}

export type SlopeWindowOption = 3 | 5 | 10;

export type AlertMatchModeType = 'AND' | 'OR';

/** 监控与告警全局配置（存入 SQLite app_settings，修改后即时作用于调度与告警引擎） */
export interface MonitorConfig {
  /** 盘中快照轮询周期（3–15 秒） */
  pollingIntervalSec: number;
  /** 能量对比基线模式（默认 prev_day：上一交易日；可选 avg_5d：近 5 日同期均值） */
  baselineMode: BaselineMode;
  /** 放量判定阈值（百分比，如 5 表示 +5%） */
  expandThresholdPct: number;
  /** 缩量判定阈值（百分比，如 -5 表示 -5%） */
  shrinkThresholdPct: number;
  /** 滚动斜率与区间倍数窗口（3 / 5 / 10 分钟） */
  slopeWindow: SlopeWindowOption;
  /** 全局告警总开关 */
  alertsEnabled: boolean;
  /** 快速放量斜率阈值（百分点/分钟，正数） */
  surgeSlopeThreshold: number;
  /** 快速放量区间增量倍数阈值（> 1） */
  surgeMultipleThreshold: number;
  /** 快速缩量斜率阈值（百分点/分钟，负数） */
  shrinkSlopeThreshold: number;
  /** 快速缩量区间增量倍数阈值（0 < x < 1） */
  shrinkMultipleThreshold: number;
  /** 双指标触发组合模式（AND=且，OR=或） */
  matchMode: AlertMatchModeType;
  /** 同标的同方向冷却时长（分钟） */
  cooldownMinutes: number;
  /** 设置中开启展示的主要板块指数（上证 / 深证成指 / 创业板指 / 科创综指），默认全部开启，可逐项关闭 */
  enabledCoreIndices: CoreIndexSymbol[];
  /** 设置中开启展示的可选扩展指数（上证50 / 沪深300 / 中证1000 / 科创50），默认为空（全部关闭） */
  enabledOptionalIndices: OptionalIndexSymbol[];
  /** 本地 SQLite 滚动保留的开市交易日数（默认 30，支持自定义 5–3650，null 表示无限保留不自动清理） */
  retentionTradingDays: number | null;
  /** 两市总成交额里程碑与全天预测阈值提醒规则（不纳入复盘回放参数） */
  marketThresholds?: MarketThresholdRules;
  /** 受管核心/可选扩展指数的价格与涨跌幅阈值提醒规则（不纳入复盘回放参数） */
  indexThresholds?: ManagedIndexThresholdMap;
  /** Fusion 做 T 实时策略与弹窗配置（不纳入复盘回放参数） */
  fusionStrategy?: FusionStrategyConfig;
}

export type MonitorPatch = Omit<Partial<MonitorConfig>, 'fusionStrategy'> & {
  fusionStrategy?: Partial<FusionStrategyConfig>;
};

/** 单只自选股自定义告警阈值覆写（序列化存入 watchlist.custom_thresholds_json） */
export interface WatchlistThresholdOverride extends SymbolThresholdRules {
  etfStrategy?: EtfStrategy;
  etfStrategySince?: number;
  slopeWindow?: SlopeWindowOption;
  surgeSlopeThreshold?: number;
  surgeMultipleThreshold?: number;
  shrinkSlopeThreshold?: number;
  shrinkMultipleThreshold?: number;
  matchMode?: AlertMatchModeType;
  cooldownMinutes?: number;
  /** 是否对该自选股启用 Fusion 做 T 实时监控与弹窗（缺省为 true） */
  fusionEnabled?: boolean;
}

export interface WatchlistAddInput {
  symbol: string;
  name: string;
}

export interface WatchlistUpdateInput {
  etfStrategy?: EtfStrategy | null;
  symbol: string;
  alertEnabled?: boolean;
  /** 传入 null 表示清除自定义阈值，恢复跟随全局默认 */
  customThresholds?: WatchlistThresholdOverride | null;
}

/** 30 交易日滚动清理执行结果 */
export interface PruneResult {
  pruned: boolean;
  keepDays: number;
  openTradingDaysCount: number;
  cutoffDate: string | null;
  deleted: {
    intradayBars: number;
    auctionSnapshots: number;
    alertEvents: number;
  };
}

/** 数据库留存统计 */
export interface DatabaseRetentionStats {
  tradingDaysCount: number;
  intradayBarsCount: number;
  auctionSnapshotsCount: number;
  watchlistCount: number;
  alertEventsCount: number;
  distinctBarDatesCount: number;
}

/** Phase 1 最小启动状态（供空窗体验证主进程/预加载桥接） */
export interface BootstrapState {
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  dbReady: boolean;
  retention: DatabaseRetentionStats;
  secretStatus: SecretStatus;
}

/** 本地已录制可回放交易日摘要 */
export interface ReplayAvailableDateInfo {
  tradeDate: string;
  prevTradeDate: string | null;
  hasPrevBaseline: boolean;
  shBarCount: number;
  szBarCount: number;
}

/** 独立回放控制台可调临时参数（默认继承当前实盘 MonitorConfig） */
export type ReplayMonitorParams = Pick<
  MonitorConfig,
  | 'baselineMode'
  | 'expandThresholdPct'
  | 'shrinkThresholdPct'
  | 'slopeWindow'
  | 'alertsEnabled'
  | 'surgeSlopeThreshold'
  | 'surgeMultipleThreshold'
  | 'shrinkSlopeThreshold'
  | 'shrinkMultipleThreshold'
  | 'matchMode'
  | 'cooldownMinutes'
>;

export type ReplayTriggerReason = 'init' | 'load' | 'play' | 'seek' | 'step' | 'recompute';

/** 仅在回放会话中生效。current 沿用自选分配及插件回放勾选，单选时只运行相应规则。 */
export type ObservationStrategy = StockStrategy | EtfStrategy;
export type ReplayNativeStrategy = 'current' | ObservationStrategy;
export type ReplayStrategyChoice = ReplayNativeStrategy | 'recorded' | `plugin:${string}`;
export type ComparisonChoice = Exclude<ReplayStrategyChoice, 'recorded'>;

/** 仅供详情页画点，不进入回放告警队列或实盘事件流。 */
export interface StrategyComparison {
  tradeDate: string;
  step: number;
  native: Partial<Record<ReplayNativeStrategy, ReplayStrategyState>>;
  plugins: { id: string; name: string }[];
  markers: import('./pluginTypes').ReplayPluginTriggeredSignal[];
  warnings: string[];
}

/** 做 T 标记。策略重演与盘中提醒分开传输，均不参与回放告警派发。 */
export type ReplayFusionSignal = AlertEventRow & {
  eventType: 'FUSION_BUY' | 'FUSION_SELL';
  fusionMeta: FusionAlertMeta;
};

export interface ReplayStrategyState {
  /** 进入本交易日时仍未配对的开仓，不能画在当日图上。 */
  carried: ReplayFusionSignal[];
  /** 仅截至当前回放分钟，按触发顺序排列。 */
  signals: ReplayFusionSignal[];
  warnings: string[];
}

/** 独立复盘回放控制台会话态（与实盘运行态完全隔离） */
export interface ReplaySessionState {
  availableDates: ReplayAvailableDateInfo[];
  tradeDate: string | null;
  prevTradeDate: string | null;
  stepIndex: number;
  totalSteps: number;
  currentTimeLabel: string;
  playing: boolean;
  speed: ReplaySpeedMultiplier;
  stepIntervalMs: number;
  finished: boolean;
  triggerReason: ReplayTriggerReason;
  params: ReplayMonitorParams;
  isCustomParams: boolean;
  marketState: MarketDashboardState | null;
  /** 截至当前 stepIndex 的已触发回放告警（按时间倒序） */
  alerts: AlertDispatchPayload[];
  /** 截至当前分钟的盘中做 T 信号，倒序，只读且不参与通知或持仓更新。 */
  recordedFusionSignals: ReplayFusionSignal[];
  strategyChoice: ReplayStrategyChoice;
  strategyReplay: ReplayStrategyState;
  /** 仅动态播放单步推进新触发的告警（load/seek/step/recompute 时为空，防误发声） */
  newlyTriggeredAlerts: AlertDispatchPayload[];
  /** 当前交易日全天（0..240）累计触发回放告警总数 */
  totalDayAlertCount: number;
  /** 各标的截至当前 stepIndex 的已触发告警数映射 */
  alertCountBySymbol: Record<string, number>;
  /** 独立复盘回放插件状态（缺省或未启用插件时可为 null） */
  replayPlugins?: ReplayPluginSessionState | null;
  error: string | null;
}

/** 将回放临时参数应用为实盘配置后的聚合返回 */
export interface ReplayApplyParamsResult {
  replayState: ReplaySessionState;
  monitorConfig: MonitorConfig;
}

export type UninstallCleanupCategory =
  | 'shortcut'
  | 'registry'
  | 'autoLaunch'
  | 'database'
  | 'userData';

/** 单条待清理目标摘要（用于二次确认弹窗展示） */
export interface UninstallCleanupItem {
  category: UninstallCleanupCategory;
  label: string;
  target: string;
  exists: boolean;
}

/** 全量卸载清理实时预检清单 */
export interface UninstallCleanupPreview {
  platform: NodeJS.Platform;
  isDev: boolean;
  userDataDir: string;
  items: UninstallCleanupItem[];
  protectedNotes: string[];
}

/** 全量卸载清理执行结果 */
export interface UninstallCleanupResult {
  ok: boolean;
  willQuit: boolean;
  /** 是否已进入不可逆关库阶段（若为 true 且失败，界面仅允许重试或退出，不回到受损界面） */
  irreversible: boolean;
  removedTargets: string[];
  scheduledDeferredUserDataCleanup: boolean;
  errors: string[];
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'ready'
  | 'extracting'
  | 'installing'
  | 'error';

export type UpdatePlatformStrategy = 'win-auto-replace' | 'mac-dmg-open' | 'unsupported';

export type UpdateMirrorPreference = 'auto' | 'cloudflare' | 'github';

export type UpdateMirrorId = 'cloudflare' | 'github';

export type UpdateDeliveryMode = 'win-app-incremental' | 'win-full-replace' | 'mac-dmg-open';

export interface UpdateMirrorCandidate {
  id: UpdateMirrorId;
  label: string;
  url: string;
}

/** 匹配到的当前平台/架构安装包信息 */
export interface UpdateAssetInfo {
  name: string;
  downloadUrl: string;
  size: number;
  sha256: string | null;
  sha256SumsUrl?: string | null;
  deliveryMode?: UpdateDeliveryMode;
  mirrors?: readonly UpdateMirrorCandidate[];
}

/** 新版本元信息（asset 永远表示当前选中的唯一目标资产） */
export interface ReleaseUpdateInfo {
  version: string;
  tagName: string;
  name: string;
  body: string;
  publishedAt: string | null;
  htmlUrl: string;
  asset: UpdateAssetInfo | null;
  /** 仅当前选中为增量包且存在对应全量包时非空，供一键兜底切换 */
  fallbackFullAsset?: UpdateAssetInfo | null;
  /** 若本次自动回退为全量包，记录可读原因 */
  incrementalFallbackReason?: string | null;
  /** 拉取清单实际命中的镜像源 */
  manifestSource?: UpdateMirrorId | null;
}

/** 断点续传下载进度 */
export interface UpdateDownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  bytesPerSecond: number;
  resumedFromBytes: number;
  activeMirrorId?: UpdateMirrorId | null;
  activeMirrorLabel?: string | null;
  fallbackNotice?: string | null;
}

/** 应用更新全局运行态（主进程同步给渲染进程） */
export interface UpdateState {
  currentVersion: string;
  platform: NodeJS.Platform;
  arch: string;
  isDev: boolean;
  strategy: UpdatePlatformStrategy;
  autoCheckOnStartup: boolean;
  mirrorPreference: UpdateMirrorPreference;
  cloudflareMirrorConfigured: boolean;
  activeMirror: UpdateMirrorId | null;
  incrementalFallbackReason: string | null;
  fallbackNotice: string | null;
  phase: UpdatePhase;
  hasUpdate: boolean;
  release: ReleaseUpdateInfo | null;
  progress: UpdateDownloadProgress | null;
  downloadedFilePath: string | null;
  lastCheckedAt: number | null;
  error: string | null;
  canInstall: boolean;
  installBlockedReason: string | null;
  macInstallGuidance: string | null;
  /** 上一次 Windows 退出替换若失败并回滚，下次启动读取展示 */
  lastApplyFailureMessage: string | null;
}
