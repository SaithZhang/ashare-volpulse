import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  getFusionPresetConfig,
  sanitizeFusionStrategyConfig,
} from '../../core/fusionStrategyEngine';
import {
  ALLOWED_BASELINE_MODES,
  ALLOWED_SLOPE_WINDOWS,
  CORE_INDEX_SYMBOLS,
  DEFAULT_BASELINE_MODE,
  DEFAULT_POLLING_INTERVAL_SEC,
  DEFAULT_RETENTION_TRADING_DAYS,
  MAX_POLLING_INTERVAL_SEC,
  MAX_RETENTION_TRADING_DAYS,
  MIN_POLLING_INTERVAL_SEC,
  MIN_RETENTION_TRADING_DAYS,
  SETTING_MONITOR_CONFIG,
  normalizeEnabledCoreIndices,
  normalizeEnabledOptionalIndices,
} from '../../shared/constants';
import {
  DEFAULT_MARKET_THRESHOLD_RULES,
  sanitizeIndexThresholdRules,
  sanitizeMarketThresholdRules,
} from '../../shared/thresholdRules';
import type {
  AlertMatchModeType,
  MonitorPatch,
  BaselineMode,
  MonitorConfig,
  SlopeWindowOption,
} from '../../shared/types';
import type { AppDatabase } from './database';

export const DEFAULT_MONITOR_CONFIG: MonitorConfig = {
  pollingIntervalSec: DEFAULT_POLLING_INTERVAL_SEC,
  baselineMode: DEFAULT_BASELINE_MODE,
  expandThresholdPct: 5,
  shrinkThresholdPct: -5,
  slopeWindow: 5,
  alertsEnabled: true,
  surgeSlopeThreshold: 3.0,
  surgeMultipleThreshold: 1.5,
  shrinkSlopeThreshold: -3.0,
  shrinkMultipleThreshold: 0.65,
  matchMode: 'AND',
  cooldownMinutes: 5,
  enabledCoreIndices: [...CORE_INDEX_SYMBOLS],
  enabledOptionalIndices: [],
  retentionTradingDays: DEFAULT_RETENTION_TRADING_DAYS,
  marketThresholds: {
    turnoverMilestonesYi: [],
    predictedAboveYi: null,
    predictedBelowYi: null,
  },
  indexThresholds: {},
  fusionStrategy: { ...DEFAULT_FUSION_STRATEGY_CONFIG },
};

function clampNumber(value: unknown, min: number, max: number, fallback: number, digits = 2): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(min, Math.min(max, value));
  const factor = 10 ** digits;
  return Math.round(clamped * factor) / factor;
}

function clampNegative(value: unknown, min: number, max: number, fallback: number, digits = 2): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const negativeVal = value > 0 ? -value : value;
  return clampNumber(negativeVal, min, max, fallback, digits);
}

function normalizeSlopeWindow(value: unknown, fallback: SlopeWindowOption): SlopeWindowOption {
  if (typeof value === 'number' && (ALLOWED_SLOPE_WINDOWS as readonly number[]).includes(value)) {
    return value as SlopeWindowOption;
  }
  return fallback;
}

function normalizeMatchMode(value: unknown, fallback: AlertMatchModeType): AlertMatchModeType {
  return value === 'AND' || value === 'OR' ? value : fallback;
}

function normalizeBaselineMode(value: unknown, fallback: BaselineMode): BaselineMode {
  if (typeof value === 'string' && (ALLOWED_BASELINE_MODES as readonly string[]).includes(value)) {
    return value as BaselineMode;
  }
  return fallback;
}

export function normalizeRetentionTradingDays(
  value: unknown,
  fallback: number | null = DEFAULT_RETENTION_TRADING_DAYS
): number | null {
  if (value === null) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value);
    return Math.max(MIN_RETENTION_TRADING_DAYS, Math.min(MAX_RETENTION_TRADING_DAYS, rounded));
  }
  if (fallback === null) return null;
  if (typeof fallback === 'number' && Number.isFinite(fallback)) {
    const rounded = Math.round(fallback);
    return Math.max(MIN_RETENTION_TRADING_DAYS, Math.min(MAX_RETENTION_TRADING_DAYS, rounded));
  }
  return DEFAULT_RETENTION_TRADING_DAYS;
}

/** 校验并规范化监控与告警全局配置 */
export function sanitizeMonitorConfig(
  raw: MonitorPatch | null | undefined,
  base: MonitorConfig = DEFAULT_MONITOR_CONFIG
): MonitorConfig {
  const src = raw ?? {};
  const baseFusion = base.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const fusionBase =
    src.fusionStrategy?.preset && src.fusionStrategy.preset !== baseFusion.preset
      ? {
          ...getFusionPresetConfig(src.fusionStrategy.preset),
          stockStrategy: baseFusion.stockStrategy,
          stockStrategySince: baseFusion.stockStrategySince,
          etfStrategy: baseFusion.etfStrategy,
          etfStrategySince: baseFusion.etfStrategySince,
          enabled: baseFusion.enabled,
          popupWindowEnabled: baseFusion.popupWindowEnabled,
          etfReverseEnabled: baseFusion.etfReverseEnabled,
        }
      : baseFusion;

  return {
    pollingIntervalSec: Math.round(
      clampNumber(
        src.pollingIntervalSec,
        MIN_POLLING_INTERVAL_SEC,
        MAX_POLLING_INTERVAL_SEC,
        base.pollingIntervalSec,
        0
      )
    ),
    baselineMode: normalizeBaselineMode(src.baselineMode, base.baselineMode),
    expandThresholdPct: clampNumber(src.expandThresholdPct, 0.5, 100, base.expandThresholdPct, 1),
    shrinkThresholdPct: clampNegative(src.shrinkThresholdPct, -100, -0.5, base.shrinkThresholdPct, 1),
    slopeWindow: normalizeSlopeWindow(src.slopeWindow, base.slopeWindow),
    alertsEnabled: typeof src.alertsEnabled === 'boolean' ? src.alertsEnabled : base.alertsEnabled,
    surgeSlopeThreshold: clampNumber(
      src.surgeSlopeThreshold,
      0.1,
      50,
      base.surgeSlopeThreshold,
      2
    ),
    surgeMultipleThreshold: clampNumber(
      src.surgeMultipleThreshold,
      1.05,
      20,
      base.surgeMultipleThreshold,
      2
    ),
    shrinkSlopeThreshold: clampNegative(
      src.shrinkSlopeThreshold,
      -50,
      -0.1,
      base.shrinkSlopeThreshold,
      2
    ),
    shrinkMultipleThreshold: clampNumber(
      src.shrinkMultipleThreshold,
      0.05,
      0.95,
      base.shrinkMultipleThreshold,
      2
    ),
    matchMode: normalizeMatchMode(src.matchMode, base.matchMode),
    cooldownMinutes: Math.round(clampNumber(src.cooldownMinutes, 1, 120, base.cooldownMinutes, 0)),
    enabledCoreIndices: Array.isArray(src.enabledCoreIndices)
      ? normalizeEnabledCoreIndices(src.enabledCoreIndices)
      : normalizeEnabledCoreIndices(base.enabledCoreIndices),
    enabledOptionalIndices: Array.isArray(src.enabledOptionalIndices)
      ? normalizeEnabledOptionalIndices(src.enabledOptionalIndices)
      : normalizeEnabledOptionalIndices(base.enabledOptionalIndices),
    retentionTradingDays:
      'retentionTradingDays' in src
        ? normalizeRetentionTradingDays(src.retentionTradingDays, base.retentionTradingDays)
        : normalizeRetentionTradingDays(base.retentionTradingDays, DEFAULT_RETENTION_TRADING_DAYS),
    marketThresholds: sanitizeMarketThresholdRules(
      src.marketThresholds,
      base.marketThresholds ?? DEFAULT_MARKET_THRESHOLD_RULES
    ),
    indexThresholds: sanitizeIndexThresholdRules(src.indexThresholds, base.indexThresholds ?? {}),
    fusionStrategy: sanitizeFusionStrategyConfig(src.fusionStrategy, fusionBase),
  };
}

/**
 * 监控与告警参数持久化仓库（存入 SQLite app_settings 表）。
 */
export class MonitorSettingsStore {
  private readonly db: AppDatabase;

  constructor(db: AppDatabase) {
    this.db = db;
  }

  load(): MonitorConfig {
    const stored = this.db.getSetting<Partial<MonitorConfig>>(SETTING_MONITOR_CONFIG);
    return sanitizeMonitorConfig(stored, DEFAULT_MONITOR_CONFIG);
  }

  update(patch: MonitorPatch): MonitorConfig {
    const current = this.load();
    const next = sanitizeMonitorConfig(patch, current);
    if (next.fusionStrategy) {
      next.fusionStrategy.stockStrategySince =
        next.fusionStrategy.stockStrategy !== current.fusionStrategy?.stockStrategy
          ? Date.now() : current.fusionStrategy?.stockStrategySince;
      next.fusionStrategy.etfStrategySince =
        next.fusionStrategy.etfStrategy !== current.fusionStrategy?.etfStrategy
          ? Date.now() : current.fusionStrategy?.etfStrategySince;
    }
    this.db.setSetting(SETTING_MONITOR_CONFIG, next);
    const pick = (config: MonitorConfig) => ({
      alertsEnabled: config.alertsEnabled, fusionStrategy: config.fusionStrategy,
    });
    const before = pick(current);
    const after = pick(next);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      this.db.recordFusionReview({
        kind: 'SETTINGS', symbol: '*', recordedAt: Date.now(), details: { before, after },
      });
    }
    return next;
  }
}
