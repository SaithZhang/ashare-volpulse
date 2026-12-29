import { useState } from 'react';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  getFusionPresetConfig,
} from '../../../../core/fusionStrategyEngine';
import type {
  FusionStrategyConfig,
  FusionStrategyPreset,
  FusionTradeSide,
  MonitorConfig,
} from '../../../../shared/types';

export interface FusionStrategySectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor: boolean;
  onApplyMonitorPatch: (patch: Partial<MonitorConfig>) => Promise<void>;
}

export function StockStrategySelector({
  monitorConfig, savingMonitor, onApplyMonitorPatch,
}: FusionStrategySectionProps) {
  const cfg = monitorConfig?.fusionStrategy;
  const selected = cfg?.stockStrategy ?? 'stock';
  return <section className="panel-card">
    <div className="setting-row">
      <div>
        <div className="setting-label">个股主提醒策略</div>
        <div className="setting-desc">选中即保存。下一根收完的分钟线起，新开仓用所选策略，已在跟踪的按原策略退出。
          <br/>A+#4249 只增加高点回落止盈，买点和其余卖出规则不变。ETF 与静默对照独立。
        </div>
      </div>
      <div className="segmented-group" role="group" aria-label="个股主提醒策略" style={{ flexShrink: 0 }}>
        {(['stock', 'stock-trail'] as const).map(choice =>
          <button key={choice} type="button" disabled={savingMonitor || !cfg}
            aria-pressed={selected === choice} className={selected === choice ? 'seg-btn active' : 'seg-btn'}
            onClick={() => {
              if (cfg && selected !== choice) void onApplyMonitorPatch({ fusionStrategy: { ...cfg, stockStrategy: choice } });
            }}>{choice === 'stock' ? 'A 原版' : 'A+#4249'}</button>
        )}
      </div>
    </div>
    {monitorConfig && (!monitorConfig.alertsEnabled || !cfg?.enabled) &&
      <span className="badge badge-warn">提醒暂停，请检查告警总开关和做 T 实时监控</span>}
  </section>;
}

/** 设置页：ETF 双 T 互斥 & 个股纯正 T 实时策略与置顶弹窗配置 */
export function FusionStrategySection({
  monitorConfig,
  savingMonitor,
  onApplyMonitorPatch,
}: FusionStrategySectionProps) {
  const cfg: FusionStrategyConfig =
    monitorConfig?.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const [simFeedback, setSimFeedback] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const patchFusion = async (patch: Partial<FusionStrategyConfig>) => {
    const base =
      patch.preset && patch.preset !== cfg.preset
        ? {
            ...getFusionPresetConfig(patch.preset),
            stockStrategy: cfg.stockStrategy,
            etfStrategy: cfg.etfStrategy,
            enabled: cfg.enabled,
            popupWindowEnabled: cfg.popupWindowEnabled,
            etfReverseEnabled: cfg.etfReverseEnabled,
          }
        : cfg;
    await onApplyMonitorPatch({
      fusionStrategy: {
        ...base,
        ...patch,
      },
    });
  };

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
          <div className="setting-label">启用自选标的做 T 实时监控</div>
          <div className="setting-desc">
            场内 ETF 的正反 T 互斥，共用同一份可卖底仓。个股只做正 T。开启后默认监控全部适用自选，补采上证50和中证1000。
            <br />信号按触发价自动记录模拟仓位，不读取券商账户、不下单。请自行核对可卖底仓与资金，未成交可在自选股中清除记录。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={savingMonitor}
            onChange={(e) => void patchFusion({ enabled: e.target.checked })}
          />
          <span>{cfg.enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">ETF 启用反 T 卖开（常开互斥）</div>
          <div className="setting-desc">
            仅对场内 ETF 生效（需持有底仓，严禁用于个股）：放量砸破均价线提示先卖后买，与正 T 共享单户 T+1 份额互不打架。单边暴涨主题 ETF 可按需关闭。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.etfReverseEnabled}
            disabled={savingMonitor || !cfg.enabled}
            onChange={(e) => void patchFusion({ etfReverseEnabled: e.target.checked })}
          />
          <span>{cfg.etfReverseEnabled ? '已开启' : '已关闭'}</span>
        </label>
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
            onChange={(e) => void patchFusion({ popupWindowEnabled: e.target.checked })}
          />
          <span>{cfg.popupWindowEnabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">ETF 默认策略</div>
          <div className="setting-desc">
            可在自选股逐只指定。切换从下一根收完的分钟线生效，已开的 T 始终按原策略和参数退出。
            <br />A 要求近 3 分钟贴近均价线。D 取消这项要求，使用 12.28 互斥版固定参数，
            增加正 T 45 分钟二冲、缩量回落及高点回撤退出，反 T 增加深跌反弹买回。
          </div>
        </div>
        <div className="segmented-group">
          {(['A', 'D'] as const).map((choice) => (
            <button key={choice} type="button" disabled={savingMonitor}
              className={`seg-btn ${(cfg.etfStrategy ?? 'A') === choice ? 'active' : ''}`}
              onClick={() => void patchFusion({ etfStrategy: choice })}
            >
              {choice === 'A' ? 'A 经典' : 'D 12.28'}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">A 与个股参数预设</div>
          <div className="setting-desc">
            标准版的均价线缓冲为 0.2%，二次试探等待 60 分钟。另一套参数分别为 0.1% 和 45 分钟。
          </div>
        </div>
        <div className="segmented-group">
          {(
            [
              ['high_avg_ref', '标准版'],
              ['same_freq', '0.1% 缓冲'],
            ] as readonly [FusionStrategyPreset, string][]
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={`seg-btn ${cfg.preset === val ? 'active' : ''}`}
              disabled={savingMonitor}
              onClick={() => void patchFusion({ preset: val })}
            >
              {label}
            </button>
          ))}
        </div>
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
