import { useState } from 'react';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
} from '../../../../core/fusionStrategyEngine';
import type {
  FusionStrategyConfig,
  FusionTradeSide,
  MonitorConfig, MonitorPatch, ObservationStrategy,
} from '../../../../shared/types';

export interface FusionStrategySectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor: boolean;
  onStrategy?: (choice?: ObservationStrategy) => void;
  onApplyMonitorPatch: (patch: MonitorPatch) => Promise<void>;
}

/** 设置页：ETF 双 T 互斥 & 个股纯正 T 实时策略与置顶弹窗配置 */
export function FusionStrategySection({
  monitorConfig,
  savingMonitor,
  onApplyMonitorPatch, onStrategy,
}: FusionStrategySectionProps) {
  const cfg: FusionStrategyConfig =
    monitorConfig?.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const [simFeedback, setSimFeedback] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const handleSimulate = async (
    action: 'BUY' | 'SELL',
    side: FusionTradeSide,
    label: string
  ) => {
    setSimBusy(true);
    setSimFeedback(null);
    try {
      await window.api.simulateFusionAlert(action, undefined, side);
      setSimFeedback(`已触发「${label}」模拟做 T 置顶弹窗`);
    } catch (err: unknown) {
      setSimFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSimBusy(false);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>做 T 实时策略与置顶弹窗（ETF 双 T 互斥 / 个股纯正 T）</span>
        <span className="badge badge-compact badge-flat">
          {cfg.preset === 'same_freq' ? '0.1% 缓冲' : '标准版 high_avg_ref'}
        </span>
      </h2>

      {cfg.enabled && monitorConfig?.alertsEnabled === false && (
        <span className="badge badge-warn">告警总开关已关闭，做 T 提醒暂停</span>
      )}
      <div className="setting-row">
        <div>
          <div className="setting-label">主提醒 · 做 T {cfg.enabled ? '开' : '关'} · ETF 反 T {cfg.etfReverseEnabled ? '开' : '关'}</div>
          <div className="setting-desc">
            股票默认 {cfg.stockStrategy === 'stock-trail' ? 'A+#4249' : 'A 原版'} · ETF 默认 {cfg.etfStrategy ?? 'A'}。
            在策略配置中调整版本、开关和预设。已开仓按原规则退出，关闭做 T 会暂停旧仓判断。
          </div>
        </div>
        <button type="button" className="btn btn-sm" disabled={savingMonitor || !onStrategy}
          onClick={() => onStrategy?.()}>策略配置 ›</button>
      </div>
      <div className="setting-row">
        <div>
          <div className="setting-label">触发后立刻弹出独立置顶提醒窗</div>
          <div className="setting-desc">
            屏幕右下角置顶弹出且不抢键盘焦点，即使主悬浮窗已隐藏也会立刻弹出提醒并播报专属提示音。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.popupWindowEnabled}
            disabled={savingMonitor || !cfg.enabled}
            onChange={(e) => void onApplyMonitorPatch({ fusionStrategy: { popupWindowEnabled: e.target.checked } })}
          />
          <span>{cfg.popupWindowEnabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row setting-row-stack">
        <div className="setting-label">A 与个股当前参数</div>
        <div className="setting-desc">
          开仓窗 <code>09:45–14:30</code> · 滚动量比 <code>{cfg.etfShrinkTh} → {cfg.etfExpandTh}x</code>（跃升 ≥ {cfg.etfTurnDelta}，上限 {cfg.etfSpikeCap}x）·
          正 T 硬止损 <strong>{(cfg.stopLoss * 100).toFixed(1)}%</strong> / ETF 反 T 防卖飞 <strong>+{Math.abs(cfg.revStopLoss * 100).toFixed(1)}%</strong> ·
          宽限 <code>D1 {cfg.d1Grace}m / D2 {cfg.d2Grace}m</code> · 缓冲 <code>{(cfg.vwapBuf * 100).toFixed(2)}% × {cfg.vwapConfirm}m</code> ·
          二次试探 <code>{cfg.tWait}m</code> · 最晚次日 <code>14:54</code> 强平 · 同日平仓后按 T+1 冻结禁再开。
        </div>
      </div>

      <div className="setting-row" style={{ flexWrap: 'wrap', gap: '8px' }}>
        <div>
          <div className="setting-label">即时测试弹窗与提示音</div>
          <div className="setting-desc">
            仅做模拟演练（明确标注「模拟测试」），不会修改实盘持仓跟踪状态。
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY', 'FWD', '正T买入')}
          >
            测正T买入
          </button>
          <button
            type="button"
            className="btn btn-shrink"
            disabled={simBusy}
            onClick={() => void handleSimulate('SELL', 'FWD', '正T卖出')}
          >
            测正T卖出
          </button>
          <button
            type="button"
            className="btn btn-shrink"
            disabled={simBusy}
            onClick={() => void handleSimulate('SELL', 'REV', 'ETF反T卖开')}
          >
            测ETF反T卖开
          </button>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY', 'REV', 'ETF反T买回')}
          >
            测ETF反T买回
          </button>
        </div>
      </div>
      {simFeedback && (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '6px' }}>
          {simFeedback}
        </div>
      )}
    </section>
  );
}
