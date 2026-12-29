import { useEffect, useRef, useState } from 'react';
import { DEFAULT_ALERT_CONFIG } from '../../../core/alertEngine';
import { resolveFusionSymbolStrategy } from '../../../core/fusionStrategyEngine';
import { MONITORED_INDEX_SYMBOLS, OPTIONAL_INDEX_SYMBOLS } from '../../../shared/constants';
import {
  parseOptionalChangePctAboveInput,
  parseOptionalChangePctBelowInput,
  parseOptionalPriceInput,
} from '../../../shared/thresholdRules';
import type {
  AlertMatchModeType,
  FusionTradeSide,
  MarketDashboardState,
  MonitorConfig,
  SlopeWindowOption,
  TickerSearchResult,
  WatchlistItemRow,
  WatchlistThresholdOverride,
} from '../../../shared/types';
import {
  formatPrice,
  formatSignedPct,
  formatTurnover,
  formatVolumeState,
  getSignedToneClass,
  resolveSymbolChangePct,
  resolveSymbolPrice,
  resolveSymbolTurnover,
} from '../utils/format';

const CORE_INDEX_SYMBOL_SET = new Set<string>(MONITORED_INDEX_SYMBOLS);
const OPTIONAL_INDEX_SYMBOL_SET = new Set<string>(OPTIONAL_INDEX_SYMBOLS);

export interface WatchlistPanelProps {
  watchlistRows: readonly WatchlistItemRow[];
  market: MarketDashboardState | null;
  globalConfig: MonitorConfig | null;
  onWatchlistChanged: (rows: WatchlistItemRow[]) => void;
  onJumpToChart: (symbol: string) => void;
  onModalOpenChange?: (open: boolean) => void;
}

function parseOverride(json: string | null): WatchlistThresholdOverride {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as WatchlistThresholdOverride;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function formatSourceLabel(source: string): string {
  switch (source) {
    case 'custom':
      return '自定义源';
    case 'hithink':
      return '同花顺';
    case 'eastmoney':
      return '东财';
    case 'tencent':
      return '腾讯';
    default:
      return source;
  }
}

export interface ThresholdDraft {
  symbol: string;
  name: string;
  slopeWindow: '' | '3' | '5' | '10';
  surgeSlopeThreshold: string;
  surgeMultipleThreshold: string;
  shrinkSlopeThreshold: string;
  shrinkMultipleThreshold: string;
  matchMode: '' | AlertMatchModeType;
  cooldownMinutes: string;
  priceAbove: string;
  priceBelow: string;
  changePctAbove: string;
  changePctBelow: string;
}

export type WatchlistDraftValidationResult =
  | { ok: true; payload: WatchlistThresholdOverride | null }
  | { ok: false; error: string };

/** 校验单股自定义阈值弹窗输入并构造持久化覆写载荷（非法价格/涨跌幅/非数字一律拒绝） */
export function validateAndBuildWatchlistThresholdPayload(
  draft: ThresholdDraft
): WatchlistDraftValidationResult {
  const override: WatchlistThresholdOverride = {};

  if (draft.slopeWindow) {
    override.slopeWindow = Number(draft.slopeWindow) as SlopeWindowOption;
  }

  const parseSlopeNum = (raw: string): number | undefined | 'INVALID' => {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : 'INVALID';
  };

  const surgeSlope = parseSlopeNum(draft.surgeSlopeThreshold);
  if (surgeSlope === 'INVALID') return { ok: false, error: '急放斜率阈值须为有效数字' };
  if (surgeSlope !== undefined) override.surgeSlopeThreshold = surgeSlope;

  const surgeMult = parseSlopeNum(draft.surgeMultipleThreshold);
  if (surgeMult === 'INVALID') return { ok: false, error: '急放区间倍数须为有效数字' };
  if (surgeMult !== undefined) override.surgeMultipleThreshold = surgeMult;

  const shrinkSlope = parseSlopeNum(draft.shrinkSlopeThreshold);
  if (shrinkSlope === 'INVALID') return { ok: false, error: '急缩斜率阈值须为有效数字' };
  if (shrinkSlope !== undefined) override.shrinkSlopeThreshold = shrinkSlope;

  const shrinkMult = parseSlopeNum(draft.shrinkMultipleThreshold);
  if (shrinkMult === 'INVALID') return { ok: false, error: '急缩区间倍数须为有效数字' };
  if (shrinkMult !== undefined) override.shrinkMultipleThreshold = shrinkMult;

  if (draft.matchMode) {
    override.matchMode = draft.matchMode;
  }

  const cooldown = parseSlopeNum(draft.cooldownMinutes);
  if (cooldown === 'INVALID') return { ok: false, error: '冷却时长须为有效数字' };
  if (cooldown !== undefined) override.cooldownMinutes = cooldown;

  // 价格与涨跌幅阈值提醒（价格保留最多 4 位小数兼容 ETF/LOF，严格拒绝 0 / 负数 / 非数字 / 越界）
  const pAbove = parseOptionalPriceInput(draft.priceAbove, '价格上破');
  if (!pAbove.ok) return { ok: false, error: pAbove.error! };
  if (pAbove.value !== undefined) override.priceAbove = pAbove.value;

  const pBelow = parseOptionalPriceInput(draft.priceBelow, '价格下破');
  if (!pBelow.ok) return { ok: false, error: pBelow.error! };
  if (pBelow.value !== undefined) override.priceBelow = pBelow.value;

  const pctAbove = parseOptionalChangePctAboveInput(draft.changePctAbove, '涨幅达到');
  if (!pctAbove.ok) return { ok: false, error: pctAbove.error! };
  if (pctAbove.value !== undefined) override.changePctAbove = pctAbove.value;

  const pctBelow = parseOptionalChangePctBelowInput(draft.changePctBelow, '跌幅达到');
  if (!pctBelow.ok) return { ok: false, error: pctBelow.error! };
  if (pctBelow.value !== undefined) override.changePctBelow = pctBelow.value;

  return {
    ok: true,
    payload: Object.keys(override).length > 0 ? override : null,
  };
}

export function WatchlistPanel({
  watchlistRows,
  market,
  globalConfig,
  onWatchlistChanged,
  onJumpToChart,
  onModalOpenChange,
}: WatchlistPanelProps) {
  const [keyword, setKeyword] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchedKeyword, setSearchedKeyword] = useState('');
  const [results, setResults] = useState<TickerSearchResult[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [draggingSymbol, setDraggingSymbol] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState<ThresholdDraft | null>(null);
  const [entryDraft, setEntryDraft] = useState<{
    symbol: string;
    side: FusionTradeSide;
    price: string;
  } | null>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [savingModal, setSavingModal] = useState(false);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchReqIdRef = useRef<number>(0);

  const existingSymbols = new Set(watchlistRows.map((w) => w.symbol));
  const defaultChoice = globalConfig?.fusionStrategy?.etfStrategy ?? 'A';
  const openStrategy = (symbol: string) => {
    const open = market?.fusion?.positions.find((p) => p.symbol === symbol && p.status === 'OPEN');
    return open ? open.entryConfig?.etfStrategy ?? 'A' : null;
  };
  const entryStrategy = entryDraft && resolveFusionSymbolStrategy(entryDraft.symbol) === 'etf_dual_t_mutex'
    ? openStrategy(entryDraft.symbol) ?? parseOverride(
        watchlistRows.find((r) => r.symbol === entryDraft.symbol)?.customThresholdsJson ?? null
      ).etfStrategy ?? defaultChoice
    : null;

  // 同步模态框开关状态至主进程，并在弹窗打开时用 Esc 仅关闭弹窗而不隐藏整个详情窗口
  useEffect(() => {
    const isOpen = editingDraft !== null || entryDraft !== null;
    onModalOpenChange?.(isOpen);
    if (!isOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!savingModal) {
          setEditingDraft(null);
          setEntryDraft(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [editingDraft, entryDraft, savingModal, onModalOpenChange]);

  useEffect(() => {
    return () => {
      onModalOpenChange?.(false);
    };
  }, [onModalOpenChange]);

  useEffect(() => {
    const trimmed = keyword.trim();
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchReqIdRef.current += 1;
    const reqId = searchReqIdRef.current;

    if (!trimmed) {
      setResults([]);
      setSearchedKeyword('');
      setSearching(false);
      return;
    }

    searchTimerRef.current = setTimeout(() => {
      setSearching(true);
      setErrorMsg(null);
      void window.api
        .searchTickers(trimmed, 10)
        .then((list) => {
          if (reqId !== searchReqIdRef.current) return;
          setResults(list);
          setSearchedKeyword(trimmed);
        })
        .catch((err: unknown) => {
          if (reqId !== searchReqIdRef.current) return;
          setResults([]);
          setSearchedKeyword(trimmed);
          setErrorMsg(err instanceof Error ? err.message : String(err));
        })
        .finally(() => {
          if (reqId !== searchReqIdRef.current) return;
          setSearching(false);
        });
    }, 280);

    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [keyword]);

  const handleAdd = async (item: TickerSearchResult) => {
    setErrorMsg(null);
    try {
      const next = await window.api.addWatchlistItem({ symbol: item.symbol, name: item.name });
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRemove = async (symbol: string) => {
    setErrorMsg(null);
    try {
      const next = await window.api.removeWatchlistItem(symbol);
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= watchlistRows.length) return;
    setErrorMsg(null);
    try {
      const symbols = watchlistRows.map((w) => w.symbol);
      const [moved] = symbols.splice(index, 1);
      symbols.splice(targetIdx, 0, moved);
      const next = await window.api.reorderWatchlist(symbols);
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDropOn = async (targetSymbol: string) => {
    if (!draggingSymbol || draggingSymbol === targetSymbol) {
      setDraggingSymbol(null);
      return;
    }
    const symbols = watchlistRows.map((w) => w.symbol);
    const fromIdx = symbols.indexOf(draggingSymbol);
    const toIdx = symbols.indexOf(targetSymbol);
    if (fromIdx < 0 || toIdx < 0) {
      setDraggingSymbol(null);
      return;
    }
    const [moved] = symbols.splice(fromIdx, 1);
    symbols.splice(toIdx, 0, moved);
    setDraggingSymbol(null);
    setErrorMsg(null);
    try {
      const next = await window.api.reorderWatchlist(symbols);
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleAlert = async (symbol: string, alertEnabled: boolean) => {
    setErrorMsg(null);
    try {
      const next = await window.api.updateWatchlistItem({ symbol, alertEnabled });
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEtfStrategy = async (symbol: string, value: string) => {
    setErrorMsg(null);
    try {
      const etfStrategy = value === 'A' || value === 'D' ? value : null;
      onWatchlistChanged(await window.api.updateWatchlistItem({ symbol, etfStrategy }));
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleFusion = async (row: WatchlistItemRow, fusionEnabled: boolean) => {
    setErrorMsg(null);
    try {
      const current = parseOverride(row.customThresholdsJson);
      const next = await window.api.updateWatchlistItem({
        symbol: row.symbol,
        customThresholds: { ...current, fusionEnabled },
      });
      onWatchlistChanged(next);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearFusionPos = async (symbol: string) => {
    setErrorMsg(null);
    try {
      await window.api.clearFusionPosition(symbol);
      void window.api.refreshMarketNow().catch(() => {});
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const openEntryModal = (symbol: string, price: number | null, side: FusionTradeSide) => {
    setModalError(null);
    setEntryDraft({ symbol, side, price: price && price > 0 ? String(price) : '' });
  };

  const saveEntry = async () => {
    if (!entryDraft || savingModal) return;
    const { symbol, side, price } = entryDraft;
    const parsed = parseOptionalPriceInput(price, '成交价');
    if (!parsed.ok || parsed.value === undefined) {
      setModalError(parsed.error ?? '请输入成交价');
      return;
    }
    setSavingModal(true);
    setModalError(null);
    try {
      await window.api.recordManualFusionEntry(symbol, parsed.value, side);
      setEntryDraft(null);
    } catch (err: unknown) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingModal(false);
    }
  };

  const openThresholdModal = (row: WatchlistItemRow) => {
    const ov = parseOverride(row.customThresholdsJson);
    setModalError(null);
    setEditingDraft({
      symbol: row.symbol,
      name: row.name,
      slopeWindow: ov.slopeWindow ? (String(ov.slopeWindow) as '3' | '5' | '10') : '',
      surgeSlopeThreshold:
        ov.surgeSlopeThreshold !== undefined ? String(ov.surgeSlopeThreshold) : '',
      surgeMultipleThreshold:
        ov.surgeMultipleThreshold !== undefined ? String(ov.surgeMultipleThreshold) : '',
      shrinkSlopeThreshold:
        ov.shrinkSlopeThreshold !== undefined ? String(ov.shrinkSlopeThreshold) : '',
      shrinkMultipleThreshold:
        ov.shrinkMultipleThreshold !== undefined ? String(ov.shrinkMultipleThreshold) : '',
      matchMode: ov.matchMode ?? '',
      cooldownMinutes: ov.cooldownMinutes !== undefined ? String(ov.cooldownMinutes) : '',
      priceAbove: ov.priceAbove !== undefined ? String(ov.priceAbove) : '',
      priceBelow: ov.priceBelow !== undefined ? String(ov.priceBelow) : '',
      changePctAbove: ov.changePctAbove !== undefined ? String(ov.changePctAbove) : '',
      changePctBelow: ov.changePctBelow !== undefined ? String(ov.changePctBelow) : '',
    });
  };

  const saveThresholdModal = async () => {
    if (!editingDraft || savingModal) return;
    const validated = validateAndBuildWatchlistThresholdPayload(editingDraft);
    if (!validated.ok) {
      setModalError(validated.error);
      return;
    }

    const currentRow = watchlistRows.find((r) => r.symbol === editingDraft.symbol);
    const existingOv = currentRow ? parseOverride(currentRow.customThresholdsJson) : {};
    const mergedPayload =
      typeof existingOv.fusionEnabled === 'boolean'
        ? { ...(validated.payload ?? {}), fusionEnabled: existingOv.fusionEnabled }
        : validated.payload;

    setSavingModal(true);
    setModalError(null);
    setErrorMsg(null);
    try {
      const next = await window.api.updateWatchlistItem({
        symbol: editingDraft.symbol,
        customThresholds: mergedPayload,
      });
      onWatchlistChanged(next);
      setEditingDraft(null);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingModal(false);
    }
  };

  const resetThresholdsToGlobal = async () => {
    if (!editingDraft || savingModal) return;
    setSavingModal(true);
    setModalError(null);
    setErrorMsg(null);
    try {
      const next = await window.api.updateWatchlistItem({
        symbol: editingDraft.symbol,
        customThresholds: parseOverride(
          watchlistRows.find((r) => r.symbol === editingDraft.symbol)?.customThresholdsJson ?? null
        ).fusionEnabled === false ? { fusionEnabled: false } : null,
      });
      onWatchlistChanged(next);
      setEditingDraft(null);
    } catch (err: unknown) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingModal(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* 搜索添加区 */}
      <section className="panel-card">
        <h2 className="panel-title">
          <span>搜索并添加自选股 / 场内 ETF（同花顺优先，公开源兜底）</span>
          <span style={{ fontSize: '11px', color: 'var(--text-secondary)', fontWeight: 400 }}>
            支持 6 位代码或中文简称
          </span>
        </h2>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <input
            type="text"
            className="text-input"
            style={{ flex: 1 }}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="输入代码或名称，例如 600519、588170、宁德时代、科创半导体ETF…"
          />
          {keyword && (
            <button type="button" className="btn" onClick={() => setKeyword('')}>
              清空
            </button>
          )}
        </div>

        {errorMsg && (
          <div className="tone-warn" style={{ marginTop: '8px', fontSize: '12px' }}>
            ⚠ {errorMsg}
          </div>
        )}

        {searching && (
          <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
            正在检索标的…
          </div>
        )}

        {!searching && !errorMsg && searchedKeyword === keyword.trim() && searchedKeyword && results.length === 0 && (
          <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-secondary)' }}>
            未找到匹配的沪深股票、场内 ETF/LOF 或指数
          </div>
        )}

        {!searching && results.length > 0 && (
          <div className="search-result-list">
            {results.map((item) => {
              const upperSym = item.symbol.toUpperCase();
              const added = existingSymbols.has(item.symbol);
              const isCoreIndex = CORE_INDEX_SYMBOL_SET.has(upperSym);
              const isOptionalIndex = OPTIONAL_INDEX_SYMBOL_SET.has(upperSym);
              return (
                <div key={item.symbol} className="search-result-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <strong>{item.name}</strong>
                    <span className="muted-mono">{item.symbol}</span>
                    {item.assetType === 'FUND' && <span className="scope-tag">场内基金</span>}
                    <span className="scope-tag">{formatSourceLabel(item.source)}</span>
                  </div>
                  <button
                    type="button"
                    className="btn"
                    disabled={added || isCoreIndex || isOptionalIndex}
                    onClick={() => void handleAdd(item)}
                  >
                    {isCoreIndex
                      ? '请在设置中配置'
                      : isOptionalIndex
                        ? '请在设置中开启'
                        : added
                          ? '已添加'
                          : '+ 加入自选'}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 自选股管理表 */}
      <section className="panel-card">
        <h2 className="panel-title">
          <span>已监控自选股（共 {watchlistRows.length} 只 · 支持拖拽或按钮排序）</span>
        </h2>

        {watchlistRows.length === 0 ? (
          <div style={{ color: 'var(--text-secondary)', fontSize: '12px', padding: '12px 0' }}>
            尚未添加自选股。添加后将在 HUD 中同步展示，并在下一轮轮询中自动补齐今/昨 1 分钟分时基线。
          </div>
        ) : (
          <div className="watchlist-manage-list">
            {watchlistRows.map((row, idx) => {
              const snap = market?.watchlist.find((w) => w.symbol === row.symbol) ?? null;
              const price = resolveSymbolPrice(snap);
              const pct = resolveSymbolChangePct(snap);
              const turnover = resolveSymbolTurnover(snap);
              const badge = formatVolumeState(snap?.metrics?.volumeState);
              const parsedOv = parseOverride(row.customThresholdsJson);
              const hasCustom = Object.keys(parsedOv).some(
                (key) => !['fusionEnabled', 'etfStrategy', 'etfStrategySince'].includes(key)
              );
              const fusionRowEnabled =
                typeof parsedOv.fusionEnabled === 'boolean' ? parsedOv.fusionEnabled : true;
              const fState = market?.fusion?.symbolStates[row.symbol.toUpperCase()] ?? null;
              const strategy = resolveFusionSymbolStrategy(row.symbol);
              const symStrategy = globalConfig?.fusionStrategy?.enabled ? strategy : null;
              const isEtfSym = strategy === 'etf_dual_t_mutex';
              const selected = parsedOv.etfStrategy ?? defaultChoice;
              const current = isEtfSym ? openStrategy(row.symbol) : null;
              const toneClass = getSignedToneClass(pct);

              return (
                <div
                  key={row.symbol}
                  className={`watchlist-manage-row ${draggingSymbol === row.symbol ? 'dragging' : ''}`}
                  draggable
                  onDragStart={() => setDraggingSymbol(row.symbol)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => void handleDropOn(row.symbol)}
                  onDragEnd={() => setDraggingSymbol(null)}
                >
                  <div className="wl-col-drag" title="按住拖拽排序">
                    ⋮⋮
                  </div>
                  <div
                    className="wl-col-name"
                    onClick={() => onJumpToChart(row.symbol)}
                    title="点击查看该股分时能量图"
                  >
                    <strong>{row.name}</strong>
                    <span className="muted-mono">{row.symbol}</span>
                  </div>
                  <div className="wl-col-quote">
                    <span>{formatPrice(price, row.symbol)}</span>
                    <span className={toneClass}>{formatSignedPct(pct, 2)}</span>
                    <span style={{ color: 'var(--text-secondary)' }}>
                      {turnover !== null ? formatTurnover(turnover) : '待拉取/降级'}
                    </span>
                    <span className={`badge badge-compact badge-${badge.tone}`}>{badge.label}</span>
                    {isEtfSym ? (
                      <>
                        <select
                          className="wl-etf-strategy"
                          aria-label={row.symbol + ' 做 T 策略'}
                          title="下一笔使用所选策略。A 要求近三分钟贴线，D 采用 12.28 互斥版。"
                          value={parsedOv.etfStrategy ?? ''}
                          onChange={(e) => void handleEtfStrategy(row.symbol, e.target.value)}
                        >
                          <option value="">默认 · {defaultChoice}</option>
                          <option value="A">A 经典</option>
                          <option value="D">D 12.28</option>
                        </select>
                        {current && current !== selected && (
                          <span className="badge badge-compact badge-warn">
                            本笔 {current} → 下笔 {selected}
                          </span>
                        )}
                      </>
                    ) : symStrategy && (
                      <span className="scope-tag">个股正T</span>
                    )}
                    {fState && fState.enabled && (
                      <span
                        className={`badge badge-compact ${
                          fState.inPosition ? 'fusion-badge-hold' : 'badge-flat'
                        }`}
                        title={`做T状态：${fState.statusHint}${
                          fState.vwap !== null ? ` · 均价 ${formatPrice(fState.vwap, row.symbol)}` : ''
                        }${
                          fState.etfRoll5 !== null ? ` · 5m量比 ${fState.etfRoll5.toFixed(2)}x` : ''
                        }${
                          fState.inPosition && fState.stopLossPrice !== null
                            ? ` · ${fState.positionSide === 'REV' ? '防卖飞' : '止损'} ${formatPrice(fState.stopLossPrice, row.symbol)}`
                            : ''
                        }`}
                      >
                        {fState.inPosition
                          ? `${fState.positionSide === 'REV' ? '反T空底仓' : '正T持仓'} ${fState.unrealizedPct !== null ? formatSignedPct(fState.unrealizedPct, 2) : ''}`
                          : isEtfSym && fState.availShares === 0
                            ? 'T+1已冻'
                            : fState.vwap !== null
                              ? `均${formatPrice(fState.vwap, row.symbol)}${fState.etfRoll5 !== null ? `/${fState.etfRoll5.toFixed(1)}x` : ''}`
                              : 'T待机'}
                      </span>
                    )}
                  </div>
                  <div className="wl-col-actions">
                    {symStrategy !== null && (
                      <label
                        className="inline-check"
                        title={
                          isEtfSym
                            ? '单只 ETF 正反 T 互斥实时监控开关'
                            : '单只个股 Fusion 正 T 实时监控开关'
                        }
                      >
                        <input
                          type="checkbox"
                          checked={fusionRowEnabled}
                          onChange={(e) => void handleToggleFusion(row, e.target.checked)}
                        />
                        <span>做T</span>
                      </label>
                    )}
                    <label className="inline-check" title="单股急放/急缩与价格/涨跌幅提醒开关">
                      <input
                        type="checkbox"
                        checked={row.alertEnabled}
                        onChange={(e) => void handleToggleAlert(row.symbol, e.target.checked)}
                      />
                      <span>提醒</span>
                    </label>
                    {fState?.inPosition && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="清除该标的做 T 持仓跟踪（已平仓或未开仓）"
                        onClick={() => void handleClearFusionPos(row.symbol)}
                      >
                        清除记录
                      </button>
                    )}
                    {symStrategy !== null && fState?.inPosition && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="手动修正当前做 T 持仓开仓均价"
                        onClick={() =>
                          openEntryModal(
                            row.symbol,
                            fState.entryPrice ?? price,
                            fState.positionSide ?? 'FWD'
                          )
                        }
                      >
                        改成本
                      </button>
                    )}
                    {symStrategy !== null && fusionRowEnabled && !fState?.inPosition && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="手动登记实际正 T 买入价"
                          onClick={() => openEntryModal(row.symbol, price, 'FWD')}
                        >
                          {isEtfSym ? '记正买' : '记买入'}
                        </button>
                        {isEtfSym && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            title="手动登记实际 ETF 反 T 卖开价"
                            onClick={() => openEntryModal(row.symbol, price, 'REV')}
                          >
                            记反卖
                          </button>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      className={`btn btn-sm ${hasCustom ? 'btn-accent' : ''}`}
                      onClick={() => openThresholdModal(row)}
                    >
                      {hasCustom ? '已自定义阈值' : '阈值'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={idx === 0}
                      title="上移"
                      onClick={() => void handleMove(idx, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={idx === watchlistRows.length - 1}
                      title="下移"
                      onClick={() => void handleMove(idx, 1)}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger"
                      onClick={() => void handleRemove(row.symbol)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {entryDraft && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            role="dialog"
            aria-modal="true"
            aria-labelledby="entry-title"
            onSubmit={(e) => {
              e.preventDefault();
              void saveEntry();
            }}
          >
            <h3 id="entry-title" className="panel-title">
              {entryDraft.symbol} · {entryStrategy && entryStrategy + ' · '}
              {entryDraft.side === 'REV' ? '登记反 T 卖出' : '登记正 T 买入'}
            </h3>
            <label className="form-field">
              <span>实际成交价（仅用于跟踪提醒，不会下单）</span>
              <input
                autoFocus
                className="text-input"
                inputMode="decimal"
                disabled={savingModal}
                value={entryDraft.price}
                onChange={(e) => {
                  setModalError(null);
                  setEntryDraft({ ...entryDraft, price: e.target.value });
                }}
              />
            </label>
            {modalError && <div role="alert" className="modal-error-banner">{modalError}</div>}
            <div className="modal-footer">
              <button type="button" className="btn" disabled={savingModal} onClick={() => setEntryDraft(null)}>
                取消
              </button>
              <button type="submit" className="btn btn-accent" disabled={savingModal}>
                保存记录
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 单股自定义阈值弹窗 */}
      {editingDraft && (
        <div className="modal-backdrop" onClick={() => setEditingDraft(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="panel-title">
              <span>
                单股提醒阈值配置 · {editingDraft.name} ({editingDraft.symbol})
              </span>
              <button type="button" className="icon-btn" onClick={() => setEditingDraft(null)}>
                ×
              </button>
            </h3>
            {modalError && (
              <div className="modal-error-banner" role="alert" style={{ marginBottom: '10px' }}>
                ⚠ {modalError}
              </div>
            )}

            <div className="modal-section-title">价格与涨跌幅提醒（留空不启用，当日每条规则最多触发一次）</div>
            <div className="modal-form-grid" style={{ marginBottom: '12px' }}>
              <label className="form-field">
                <span>价格上破（最多 4 位小数）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="价格上破"
                  className="text-input"
                  placeholder="留空不启用（ETF 支持 3 位如 3.856）"
                  value={editingDraft.priceAbove}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, priceAbove: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>价格下破（最多 4 位小数）</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="价格下破"
                  className="text-input"
                  placeholder="留空不启用（如 1480 或 0.622）"
                  value={editingDraft.priceBelow}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, priceBelow: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>涨幅达到 (+X%)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="涨幅达到"
                  className="text-input"
                  placeholder="正数，如 3.5（留空不启用）"
                  value={editingDraft.changePctAbove}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, changePctAbove: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>跌幅达到 (-Y%)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="跌幅达到"
                  className="text-input"
                  placeholder="负数，如 -3.5（留空不启用）"
                  value={editingDraft.changePctBelow}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, changePctBelow: e.target.value });
                  }}
                />
              </label>
            </div>

            <div className="modal-section-title">急放 / 急缩量能参数覆写</div>
            <div className="setting-desc" style={{ marginBottom: '10px' }}>
              留空表示沿用全局默认设置（当前全局：窗口 {globalConfig?.slopeWindow ?? 5} 分钟，急放{' '}
              +{globalConfig?.surgeSlopeThreshold ?? 3.0}%/分 & {globalConfig?.surgeMultipleThreshold ?? 1.5}x，急缩{' '}
              {globalConfig?.shrinkSlopeThreshold ?? -3.0}%/分 & {globalConfig?.shrinkMultipleThreshold ?? 0.65}x，模式{' '}
              {globalConfig?.matchMode ?? 'AND'}）。
            </div>

            <div className="modal-form-grid">
              <label className="form-field">
                <span>斜率窗口（分钟）</span>
                <select
                  className="text-input"
                  value={editingDraft.slopeWindow}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({
                      ...editingDraft,
                      slopeWindow: e.target.value as '' | '3' | '5' | '10',
                    });
                  }}
                >
                  <option value="">跟随全局 ({globalConfig?.slopeWindow ?? 5}m)</option>
                  <option value="3">3 分钟</option>
                  <option value="5">5 分钟</option>
                  <option value="10">10 分钟</option>
                </select>
              </label>

              <label className="form-field">
                <span>触发组合模式</span>
                <select
                  className="text-input"
                  value={editingDraft.matchMode}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({
                      ...editingDraft,
                      matchMode: e.target.value as '' | AlertMatchModeType,
                    });
                  }}
                >
                  <option value="">跟随全局 ({globalConfig?.matchMode ?? 'AND'})</option>
                  <option value="AND">且 (AND) — 双指标同时满足</option>
                  <option value="OR">或 (OR) — 任一指标满足</option>
                </select>
              </label>

              <label className="form-field">
                <span>急放斜率阈值 (%/分)</span>
                <input
                  type="number"
                  step="0.1"
                  className="text-input"
                  placeholder={String(
                    globalConfig?.surgeSlopeThreshold ?? DEFAULT_ALERT_CONFIG.surgeSlopeThreshold
                  )}
                  value={editingDraft.surgeSlopeThreshold}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, surgeSlopeThreshold: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>急放区间倍数 (x)</span>
                <input
                  type="number"
                  step="0.05"
                  className="text-input"
                  placeholder={String(globalConfig?.surgeMultipleThreshold ?? 1.5)}
                  value={editingDraft.surgeMultipleThreshold}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, surgeMultipleThreshold: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>急缩斜率阈值 (%/分)</span>
                <input
                  type="number"
                  step="0.1"
                  className="text-input"
                  placeholder={String(
                    globalConfig?.shrinkSlopeThreshold ?? DEFAULT_ALERT_CONFIG.shrinkSlopeThreshold
                  )}
                  value={editingDraft.shrinkSlopeThreshold}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, shrinkSlopeThreshold: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>急缩区间倍数 (x)</span>
                <input
                  type="number"
                  step="0.05"
                  className="text-input"
                  placeholder={String(globalConfig?.shrinkMultipleThreshold ?? 0.65)}
                  value={editingDraft.shrinkMultipleThreshold}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, shrinkMultipleThreshold: e.target.value });
                  }}
                />
              </label>

              <label className="form-field">
                <span>冷却时长（分钟）</span>
                <input
                  type="number"
                  step="1"
                  min={1}
                  max={120}
                  className="text-input"
                  placeholder={String(globalConfig?.cooldownMinutes ?? 5)}
                  value={editingDraft.cooldownMinutes}
                  onChange={(e) => {
                    setModalError(null);
                    setEditingDraft({ ...editingDraft, cooldownMinutes: e.target.value });
                  }}
                />
              </label>
            </div>

            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                disabled={savingModal}
                title="清空全部单股价格/涨跌幅阈值并将急缩放参数恢复为跟随全局默认"
                onClick={() => void resetThresholdsToGlobal()}
              >
                清空单股阈值
              </button>
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  className="btn"
                  disabled={savingModal}
                  onClick={() => setEditingDraft(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-accent"
                  disabled={savingModal}
                  onClick={() => void saveThresholdModal()}
                >
                  {savingModal ? '保存中…' : '保存覆写'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
