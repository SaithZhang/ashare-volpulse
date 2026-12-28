import { useEffect, useRef, useState } from 'react';
import {
  formatFusionPrice,
  getFusionExitReasonLabel,
  getFusionSignalTitle,
} from '../../../core/fusionStrategyEngine';
import { DEFAULT_FUSION_POPUP_DURATION_MS } from '../../../shared/constants';
import type { AlertDispatchPayload } from '../../../shared/types';
import { formatClockTime, formatSignedPct } from '../utils/format';

/**
 * Fusion 做 T 实时置顶提醒弹窗（无边框透明、不抢键盘焦点，区分正 T 买卖与 ETF 反 T 卖开/买回）
 */
export function FusionPopupView() {
  const [alerts, setAlerts] = useState<AlertDispatchPayload[]>([]);
  const [hovered, setHovered] = useState(false);
  const [remainingSec, setRemainingSec] = useState(
    Math.ceil(DEFAULT_FUSION_POPUP_DURATION_MS / 1000)
  );
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const hoveredRef = useRef(false);
  hoveredRef.current = hovered;

  useEffect(() => {
    let active = true;
    void window.api
      .getFusionPopupQueue()
      .then((initial) => {
        if (active && initial.length > 0) {
          setAlerts(initial);
          setRemainingSec(Math.ceil(DEFAULT_FUSION_POPUP_DURATION_MS / 1000));
        }
      })
      .catch(() => {});

    const unsub = window.api.onFusionPopupUpdated((nextAlerts) => {
      setAlerts(nextAlerts);
      setRemainingSec(Math.ceil(DEFAULT_FUSION_POPUP_DURATION_MS / 1000));
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const current = alerts[0] ?? null;

  useEffect(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (!current) return;
    setRemainingSec(Math.ceil(DEFAULT_FUSION_POPUP_DURATION_MS / 1000));
    timerRef.current = setInterval(() => {
      if (hoveredRef.current) return;
      setRemainingSec((prev) => {
        if (prev <= 1) {
          void window.api.dismissFusionPopup(current.id);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => {
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [current?.id]);

  if (!current) {
    return null;
  }

  const meta = current.fusionMeta ?? null;
  const isBuy = current.eventType === 'FUSION_BUY';
  const isRev = meta?.tradeSide === 'REV';
  const isEntry =
    typeof meta?.isEntry === 'boolean' ? meta.isEntry : isRev ? !isBuy : isBuy;
  const toneClass = isBuy ? 'fusion-popup-buy' : 'fusion-popup-sell';
  const pillText = isRev ? (isEntry ? '反卖' : '反买') : isEntry ? '正买' : '正卖';
  const actionText = getFusionSignalTitle(meta, current.eventType ?? 'FUSION_SELL');
  const priceText = meta ? formatFusionPrice(meta.triggerPrice, current.symbol) : '—';
  const vwapText =
    meta && meta.vwap !== null ? formatFusionPrice(meta.vwap, current.symbol) : '—';
  const stopLossText =
    meta && meta.stopLossPrice !== null
      ? formatFusionPrice(meta.stopLossPrice, current.symbol)
      : '—';
  const rollText = meta && meta.etfRoll5 !== null ? `${meta.etfRoll5.toFixed(2)}x` : '—';
  const spreadText =
    meta && meta.spreadPct !== null ? formatSignedPct(meta.spreadPct, 2) : '—';
  const reasonLabel = meta ? getFusionExitReasonLabel(meta.exitReason) : '';

  const metricLabel = isEntry
    ? isRev
      ? '+2%防卖飞'
      : '-2%止损'
    : isRev
      ? '反T差价'
      : '参考浮盈';

  const confirmBtnLabel = isEntry
    ? isRev
      ? '忽略(未卖)'
      : '忽略(未买)'
    : meta?.limitBlocked
      ? isRev
        ? '手动已买回'
        : '手动已平仓'
      : isRev
        ? '确认已买回'
        : '确认已卖';

  const shouldClearOnAction = isEntry || Boolean(meta?.limitBlocked);

  const handleOpenChart = () => {
    void window.api.openDetail({ symbol: current.symbol, tab: 'chart' });
    void window.api.dismissFusionPopup(current.id);
  };

  const handlePrimaryConfirm = () => {
    if (shouldClearOnAction && !current.isSimulated) {
      void window.api.clearFusionPosition(current.symbol);
    }
    void window.api.dismissFusionPopup(current.id);
  };

  const handleClose = () => {
    void window.api.dismissFusionPopup(current.id);
  };

  return (
    <div
      className="fusion-popup-viewport"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <section className={`fusion-popup-card ${toneClass}`} role="alert">
        <header className="fusion-popup-header">
          <div className="fusion-popup-title-row">
            <span className={`fusion-popup-pill ${isBuy ? 'buy' : 'sell'}`}>
              {pillText}
            </span>
            <span className="fusion-popup-action">{actionText}</span>
            {current.isSimulated && <span className="fusion-popup-sim">模拟测试</span>}
            {meta?.limitBlocked && (
              <span className="fusion-popup-warn">{isBuy ? '涨停顺延' : '跌停顺延'}</span>
            )}
          </div>
          <div className="fusion-popup-meta-right">
            <span>{formatClockTime(current.createdAt)}</span>
            {alerts.length > 1 && <span className="fusion-popup-queue">1/{alerts.length}</span>}
            <button
              type="button"
              className="fusion-popup-close"
              title="关闭"
              onClick={handleClose}
            >
              ×
            </button>
          </div>
        </header>

        <div className="fusion-popup-body">
          <div className="fusion-popup-stock">
            <strong>{current.name}</strong>
            <span className="fusion-popup-symbol">{current.symbol}</span>
            <span className="fusion-popup-price">{priceText}</span>
          </div>

          <div className="fusion-popup-grid">
            <div>
              <span>均价线</span>
              <strong>{vwapText}</strong>
            </div>
            <div>
              <span>5m量比</span>
              <strong>{rollText}</strong>
            </div>
            <div>
              <span>黄白差</span>
              <strong>{spreadText}</strong>
            </div>
            <div>
              <span>{metricLabel}</span>
              <strong
                className={
                  isEntry
                    ? 'fusion-text-stop'
                    : meta && (meta.unrealizedPct ?? 0) >= 0
                      ? 'fusion-text-buy'
                      : 'fusion-text-sell'
                }
              >
                {isEntry
                  ? stopLossText
                  : meta && meta.unrealizedPct !== null
                    ? formatSignedPct(meta.unrealizedPct, 2)
                    : '—'}
              </strong>
            </div>
          </div>

          <p className="fusion-popup-summary">
            {isEntry
              ? meta?.ruleSummary ?? current.message
              : `${reasonLabel}${meta?.ruleSummary ? ` · ${meta.ruleSummary}` : ''}`}
          </p>
          {meta?.invalidation && (
            <p className="fusion-popup-invalidation">纪律：{meta.invalidation}</p>
          )}
        </div>

        <footer className="fusion-popup-footer">
          <span className="fusion-popup-countdown">
            {hovered ? '已暂停倒计时' : `${remainingSec}s 后自动收起`}
          </span>
          <div className="fusion-popup-actions">
            <button
              type="button"
              className="fusion-btn fusion-btn-ghost"
              onClick={handlePrimaryConfirm}
            >
              {confirmBtnLabel}
            </button>
            <button type="button" className="fusion-btn fusion-btn-primary" onClick={handleOpenChart}>
              查看图表
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
