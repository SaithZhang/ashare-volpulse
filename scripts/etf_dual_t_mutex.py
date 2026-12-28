#!/usr/bin/env python3
"""etf_dual_t_mutex 策略独立实现与纯单利回测脚本（A 股 1 分钟级严格因果互斥联合引擎）。

定位与特点：
- 专为免印花税宽基/行业低费率 ETF（如 588000.SH、159915.SZ）设计，在同一个
  「50% 底仓（1 份）+ 50% 现金（1 份）」真实 A 股账户内互斥运行：
    * 正 T 端：fusion_high_avg_ref（缩转放 + 大盘预测增量 ≥ 0 + RL2 避险 + 卖点呼吸空间）
    * 反 T 端：rev_mirror_t1（放量砸盘下破均价线 + 大盘预测走弱 + ≤ T+1 接回）
- 严格模拟 A 股 T+1 交收（avail_shares / frozen_shares）与持仓互斥（pos_state ∈ {0, +1, -1}），
  杜绝独立双账本反向自相抵消与同日卖完再卖的违规成交。
- 严格因果：特征截至分钟 t，统一在 t+1 分钟成交，绝无未来函数。
- 连续交易时段严格折叠 11:30–13:00 午休（索引 0..239 对应 09:30–11:30 与 13:00–15:00）。
- 默认双边关闭近 3 分钟贴均价线条件（use_prox3=False，保留 ±1.5% 乖离上限与原版出场）；
  可用 --prox3 恢复旧版双边贴线。
- 支持可选严格因果 MA60 开关（--ma60-switch）：昨收 > MA60 仅运行正 T，否则放开正反 T。
- 仅依赖 Python 3.10+ 标准库与 NumPy，复用同目录 fusion_high_avg_ref.py。
- 全程仅计算固定本金纯单利收益（sum(net_ret)，不计复利）。

用法示例：
  python3 scripts/etf_dual_t_mutex.py --self-test
  python3 scripts/etf_dual_t_mutex.py --npz dataset.npz --asset-key kc --asset-type cyb_etf --cost-mode fixed --cost-rt 0.0004
  python3 scripts/etf_dual_t_mutex.py --npz dataset.npz --asset-key kc --asset-type cyb_etf --prox3
  python3 scripts/etf_dual_t_mutex.py --npz dataset.npz --asset-key cyb --asset-type cyb_etf --ma60-switch --export-csv trades.csv
"""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import json
import math
from pathlib import Path
import sys
from typing import Any

import numpy as np

# 复用同目录正 T 主干模块（零外部路径硬编码）
_SCRIPTS_DIR = Path(__file__).resolve().parent
if str(_SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPTS_DIR))

from fusion_high_avg_ref import (  # noqa: E402
    FusionHighAvgRefConfig,
    MarketFeatureCache,
    _rolling_min_past,
    _round_half_up,
    compute_entry_matrix,
    export_trades_csv,
    get_cost_for_date,
    load_cache_from_npz,
    summarize_simple_performance,
)


def _rolling_max_past(arr: np.ndarray, w: int) -> np.ndarray:
    out = arr.copy()
    for k in range(1, w):
        out[:, k:] = np.maximum(out[:, k:], arr[:, :-k])
    return out


@dataclass(frozen=True)
class EtfDualTMutexConfig:
    """etf_dual_t_mutex 联合互斥策略参数（默认常开互斥，专为低费率 ETF 标定）。"""

    name: str = "etf_dual_t_mutex"

    # === 正 T 端参数（与 fusion_high_avg_ref 默认值严格一致） ===
    etf_w: int = 5
    etf_shrink_L: int = 10
    etf_shrink_th: float = 0.95
    etf_expand_th: float = 1.35
    etf_turn_delta: float = 0.25
    etf_spike_cap: float = 3.5
    mkt_filter_mode: str = "proj_rising"
    mkt_filter_th: float = 0.0
    vwap_prox: float = 0.002
    use_prox3: bool = False       # 双边去 3 分钟贴线（ETF 默认）；True 恢复旧版双边贴线
    max_vwap_dist: float = 0.015
    anti_knife: bool = True
    session_start_bar: int = 14   # 09:45
    session_end_bar: int = 210    # 14:30（不含）
    rl2: bool = True
    rl2_band: float = 0.25
    rl2_shrink: float = -0.10
    d1_grace: int = 15
    d2_grace: int = 10
    vwap_buf: float = 0.002
    vwap_confirm: int = 5
    t_wait: int = 60
    pb_pct: float = 0.005
    near_high_pct: float = 0.002
    brk_eps: float = 0.001
    shrink_exit_thresh: float = 1.0
    enable_r1_d2: bool = True
    r1_d2_slope: float = -0.01
    stop_loss: float | None = -0.02
    max_hold_days: int = 1
    overnight_gate: str = "always"

    # === 反 T 端参数（与 rev_mirror_t1 默认值严格一致） ===
    rev_shrink_th: float = 0.95
    rev_expand_th: float = 1.35
    rev_turn_delta: float = 0.25
    rev_spike_cap: float = 3.5
    rev_mkt_th: float = 0.0
    rev_vwap_prox: float = 0.002
    rev_max_vwap_dist: float = 0.015
    rev_rl2_bull_band: float = 0.25
    rev_rl2_bull_expand: float = 0.10
    rev_stop_loss: float = -0.02
    rev_d1_grace: int = 15
    rev_d2_grace: int = 10
    rev_vwap_buf: float = 0.002
    rev_vwap_confirm: int = 5
    rev_t_wait: int = 60
    rev_pb_pct: float = 0.005
    rev_near_low_pct: float = 0.002
    rev_brk_eps: float = 0.001
    rev_shrink_exit_thresh: float = 1.0
    rev_t3_slope: float = 0.01
    rev_max_hold_days: int = 1

    # === 联合运行与撮合成本参数 ===
    enable_ma60_switch: bool = False  # True: 昨收 > MA60 时关闭反 T，仅运行正 T
    ma60_window: int = 60
    exec_delay: int = 1
    enforce_limits: bool = True
    cost_mode: str = "fixed"          # "fixed" | "stock_real_hist"
    cost_rt: float = 0.0004           # 免印花税 ETF 默认双边 0.04%

    def to_fwd_config(self) -> FusionHighAvgRefConfig:
        return FusionHighAvgRefConfig(
            name=f"{self.name}_fwd",
            etf_w=self.etf_w,
            etf_shrink_L=self.etf_shrink_L,
            etf_shrink_th=self.etf_shrink_th,
            etf_expand_th=self.etf_expand_th,
            etf_turn_delta=self.etf_turn_delta,
            etf_spike_cap=self.etf_spike_cap,
            mkt_filter_mode=self.mkt_filter_mode,
            mkt_filter_th=self.mkt_filter_th,
            vwap_prox=self.vwap_prox,
            use_prox3=self.use_prox3,
            max_vwap_dist=self.max_vwap_dist,
            anti_knife=self.anti_knife,
            session_start_bar=self.session_start_bar,
            session_end_bar=self.session_end_bar,
            rl2=self.rl2,
            rl2_band=self.rl2_band,
            rl2_shrink=self.rl2_shrink,
            max_entries_per_day=1,
            reentry_only_after_loss=True,
            cooldown_bars=30,
            d1_grace=self.d1_grace,
            d2_grace=self.d2_grace,
            vwap_buf=self.vwap_buf,
            vwap_confirm=self.vwap_confirm,
            t_wait=self.t_wait,
            pb_pct=self.pb_pct,
            near_high_pct=self.near_high_pct,
            brk_eps=self.brk_eps,
            shrink_exit_thresh=self.shrink_exit_thresh,
            enable_r1_d2=self.enable_r1_d2,
            r1_d2_slope=self.r1_d2_slope,
            stop_loss=self.stop_loss,
            max_hold_days=self.max_hold_days,
            overnight_gate=self.overnight_gate,
            exec_delay=self.exec_delay,
            enforce_limits=self.enforce_limits,
            cost_mode=self.cost_mode,
            cost_rt=self.cost_rt,
        )

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class ReverseFeatureExtension:
    """镜像反 T 所需的附加严格因果日内特征（全部 <= t 与 < d）。"""

    def __init__(self, fc: MarketFeatureCache, w: int = 5, shrink_L: int = 10) -> None:
        p = fc.adj_price
        r = fc.etf_roll5

        self.day_running_low = np.minimum.accumulate(p, axis=1)
        self.am_low_119 = self.day_running_low.copy()
        self.am_low_119[:, 120:] = self.day_running_low[:, 119:120]

        self.p_max3_prev = np.full_like(p, np.nan)
        pm3 = _rolling_max_past(p, 3)
        self.p_max3_prev[:, 1:] = pm3[:, :-1]

        self.r_prev_w = np.full_like(r, np.nan)
        self.r_prev_w[:, w:] = r[:, :-w]

        r_shift1 = np.full_like(r, np.nan)
        r_shift1[:, 1:] = r[:, :-1]
        self.min_prior_r = _rolling_min_past(np.where(np.isfinite(r_shift1), r_shift1, 1e9), shrink_L)


def compute_reverse_sell_matrix(
    fc: MarketFeatureCache,
    rfe: ReverseFeatureExtension,
    cfg: EtfDualTMutexConfig,
) -> np.ndarray:
    """生成 (n_days, 240) 镜像反 T 卖开信号矩阵（严格因果）。"""
    p, vw, r = fc.adj_price, fc.adj_vwap, fc.etf_roll5
    r_diff = r - rfe.r_prev_w

    etf_drop_expand = (
        np.isfinite(r)
        & np.isfinite(rfe.r_prev_w)
        & (rfe.min_prior_r <= cfg.rev_shrink_th)
        & (r >= cfg.rev_expand_th)
        & (r_diff >= cfg.rev_turn_delta)
        & (r <= cfg.rev_spike_cap)
    )
    mkt_weak = np.isfinite(fc.proj_jump_yi5) & (fc.proj_jump_yi5 <= cfg.rev_mkt_th)
    vwap_break_prox = (p < vw) & (p >= vw * (1.0 - cfg.rev_max_vwap_dist))
    if cfg.use_prox3:
        vwap_break_prox &= rfe.p_max3_prev >= vw * (1.0 - cfg.rev_vwap_prox)
    mom_dn = np.isfinite(fc.p_ret5) & (fc.p_ret5 < 0.0)
    not_bull_squeeze = ~(
        (np.abs(fc.spread) <= cfg.rev_rl2_bull_band)
        & np.isfinite(fc.mkt_cum_pct_prev)
        & (fc.mkt_cum_pct_prev >= cfg.rev_rl2_bull_expand)
    )

    sig = etf_drop_expand & mkt_weak & vwap_break_prox & mom_dn & not_bull_squeeze

    mask_t = np.zeros(fc.n_bars, dtype=bool)
    mask_t[cfg.session_start_bar : cfg.session_end_bar] = True
    sig &= mask_t[None, :]
    sig &= fc.tradable[:, None]
    return sig


def compute_causal_ma60_bull_mask(fc: MarketFeatureCache, window: int = 60) -> np.ndarray:
    """计算严格因果均线状态：评估日 d 仅比较昨日收盘 close[d-1] 与前 window 日均值。"""
    closes = fc.adj_price[:, -1]
    d_start = fc.eval_start_idx
    n_eval = fc.n_days - d_start
    out = np.zeros(n_eval, dtype=bool)
    for i, d in enumerate(range(d_start, fc.n_days)):
        lo = max(0, d - window)
        hist = closes[lo:d]
        valid = hist[np.isfinite(hist)]
        if len(valid) > 0 and math.isfinite(float(closes[d - 1])):
            out[i] = bool(float(closes[d - 1]) > float(np.mean(valid)))
    return out


def load_dual_cache_from_npz(npz_path: Path, asset_key: str, asset_type: str) -> MarketFeatureCache:
    """从标准 .npz 加载特征缓存（支持 cyb_etf、sh_main 及创业板个股 cyb_stock）。"""
    base_type = "cyb_etf" if asset_type == "cyb_stock" else asset_type
    fc = load_cache_from_npz(npz_path, asset_key, base_type)
    if asset_type == "cyb_stock":
        # 创业板注册制个股涨跌停为 ±20% 且保留 2 位小数 ROUND_HALF_UP
        for d in range(fc.n_days):
            if fc.tradable[d] and math.isfinite(float(fc.tdx_prev_close[d])) and float(fc.tdx_prev_close[d]) > 0:
                pc = _round_half_up(float(fc.tdx_prev_close[d]), 2)
                pct = 0.20 if fc.dates[d] >= "2020-08-24" else 0.10
                fc.limit_up[d] = _round_half_up(pc * (1.0 + pct), 2)
                fc.limit_dn[d] = _round_half_up(pc * (1.0 - pct), 2)
    return fc


def run_dual_t_mutex_backtest(
    fc: MarketFeatureCache,
    cfg: EtfDualTMutexConfig,
    ma60_bull_mask: np.ndarray | None = None,
    return_trades: bool = True,
) -> dict[str, Any]:
    """执行真实单户 A 股 T+1 互斥联合 1 分钟回测（50% 底仓 1 份 + 50% 现金 1 份）。

    pos_state:
       0 = 中性（持 1 份底仓）
      +1 = 正 T 多头（持 2 份）
      -1 = 反 T 空底仓（持 0 份）
    严格不变量：每日开盘结算 frozen -> avail；任意时刻 avail_shares >= 0 且
    avail_shares + frozen_shares == 1 + pos_state。
    """
    fwd_cfg = cfg.to_fwd_config()
    rfe = ReverseFeatureExtension(fc, w=cfg.etf_w, shrink_L=cfg.etf_shrink_L)

    fwd_sig = compute_entry_matrix(fc, fwd_cfg)
    rev_sig = compute_reverse_sell_matrix(fc, rfe, cfg)
    # 数学上正 T 要求 p > vw、反 T 要求 p < vw，绝不同分钟共存
    assert not bool((fwd_sig & rev_sig).any()), "正反 T 信号不应在同一分钟同时触发"

    d_start = fc.eval_start_idx
    d_end = fc.n_days
    n_eval = d_end - d_start

    if cfg.enable_ma60_switch:
        eff_ma60 = ma60_bull_mask if ma60_bull_mask is not None else compute_causal_ma60_bull_mask(fc, cfg.ma60_window)
        if len(eff_ma60) != n_eval:
            raise ValueError(f"ma60_bull_mask 长度 {len(eff_ma60)} != 评估日数 {n_eval}")
    else:
        eff_ma60 = None

    prices = fc.adj_price
    raw_prices = fc.raw_price
    vwaps = fc.adj_vwap
    am_highs = fc.am_high_119
    am_lows = rfe.am_low_119
    ratio_w = fc.etf_roll5
    mkt_slope_5d = fc.mkt_cum_slope_5d
    lim_up = fc.limit_up
    lim_dn = fc.limit_dn
    tradable = fc.tradable
    delay = cfg.exec_delay
    r1_d2_mat = (mkt_slope_5d <= cfg.r1_d2_slope) if cfg.enable_r1_d2 else None

    vwap_buf_m = 1.0 - cfg.vwap_buf
    nh_m = 1.0 - cfg.near_high_pct
    brk_p = 1.0 + cfg.brk_eps

    vwap_reclaim_m = 1.0 + cfg.rev_vwap_buf
    nl_p = 1.0 + cfg.rev_near_low_pct
    brk_m = 1.0 - cfg.rev_brk_eps

    daily_pnl = np.zeros(n_eval, dtype=np.float64)
    daily_pnl_fwd = np.zeros(n_eval, dtype=np.float64)
    daily_pnl_rev = np.zeros(n_eval, dtype=np.float64)
    trades: list[dict[str, Any]] = []

    counters: dict[str, int] = {
        "blocked_fwd_by_pos": 0,
        "blocked_fwd_by_t1_avail": 0,
        "blocked_rev_by_pos": 0,
        "blocked_rev_by_t1_avail": 0,
        "blocked_rev_by_ma60": 0,
        "blocked_limit_up": 0,
        "blocked_limit_dn": 0,
        "delayed_limit_dn_bars": 0,
        "delayed_limit_dn_trades": 0,
        "delayed_limit_up_bars": 0,
        "delayed_limit_up_trades": 0,
        "suspended_hold_trades": 0,
        "t1_violations": 0,
    }

    avail_shares = 1
    frozen_shares = 0
    pos_state = 0

    open_d = -1
    open_t = -1
    open_fill_t = -1
    open_p = 0.0
    pending_exit_reason: str | None = None
    cur_lim_del = False
    cur_susp_del = False

    # 正 T 状态机
    ref_high = 0.0
    seen_pullback = False
    trough_since_high = 1e18
    in_surge = False
    surge_start_t = -1
    surge_max_p = 0.0
    surge_vol_sum = 0.0
    surge_vol_cnt = 0
    seen_above_vwap = False
    below_vwap_cnt = 0

    # 反 T 状态机
    ref_low = 1e18
    seen_bounce = False
    peak_since_low = 0.0
    in_dip_retest = False
    retest_start_t = -1
    retest_min_p = 1e18
    retest_vol_sum = 0.0
    retest_vol_cnt = 0
    seen_below_vwap = False
    above_vwap_cnt = 0

    for d in range(d_start, d_end):
        ev_i = d - d_start
        # 开盘完成 A 股 T+1 交收
        avail_shares += frozen_shares
        frozen_shares = 0
        assert avail_shares + frozen_shares == (1 + pos_state), f"交收不变量破坏: {fc.dates[d]}"
        assert avail_shares >= 0, f"可用份额为负: {fc.dates[d]}"

        if not tradable[d]:
            if pos_state != 0:
                cur_susp_del = True
            continue

        rev_enabled_today = True if eff_ma60 is None else (not bool(eff_ma60[ev_i]))
        fwd_any_d = bool(fwd_sig[d].any())
        rev_any_d = bool(rev_sig[d].any())

        if pos_state == 0 and not fwd_any_d and not (rev_any_d and rev_enabled_today):
            if rev_any_d and not rev_enabled_today:
                counters["blocked_rev_by_ma60"] += 1
            continue

        fwd_entries_today = 0
        rev_entries_today = 0
        counted_blk_fwd_t1 = False
        counted_blk_rev_t1 = False
        counted_blk_fwd_pos = False
        counted_blk_rev_pos = False
        counted_blk_rev_ma60 = False

        below_vwap_cnt = 0
        above_vwap_cnt = 0

        if pos_state == 1:
            if d - open_d == 1 and tradable[open_d]:
                ref_high = float(prices[open_d, open_t:].max())
            seen_pullback = False
            trough_since_high = 1e18
            in_surge = False
            surge_start_t = -1
            surge_max_p = 0.0
            surge_vol_sum = 0.0
            surge_vol_cnt = 0
            seen_above_vwap = False
        elif pos_state == -1:
            if d - open_d == 1 and tradable[open_d]:
                ref_low = float(prices[open_d, open_t:].min())
            seen_bounce = False
            peak_since_low = 0.0
            in_dip_retest = False
            retest_start_t = -1
            retest_min_p = 1e18
            retest_vol_sum = 0.0
            retest_vol_cnt = 0
            seen_below_vwap = False

        is_last = (d == d_end - 1)
        lu_d = float(lim_up[d])
        ld_d = float(lim_dn[d])
        has_lu = cfg.enforce_limits and math.isfinite(lu_d)
        has_ld = cfg.enforce_limits and math.isfinite(ld_d)
        cost_d = get_cost_for_date(fwd_cfg, fc.dates[d])

        for t in range(240):
            pv = float(prices[d, t])
            vw = float(vwaps[d, t])

            if pos_state == 0:
                if fwd_sig[d, t] and fwd_entries_today == 0:
                    if avail_shares < 1:
                        if not counted_blk_fwd_t1:
                            counters["blocked_fwd_by_t1_avail"] += 1
                            counted_blk_fwd_t1 = True
                    else:
                        fill_t = min(t + delay, 239)
                        if has_lu and float(raw_prices[d, fill_t]) >= lu_d - 1e-6:
                            counters["blocked_limit_up"] += 1
                        else:
                            fill_p = float(prices[d, fill_t])
                            frozen_shares += 1
                            pos_state = 1
                            fwd_entries_today += 1
                            open_d, open_t, open_fill_t, open_p = d, t, fill_t, fill_p
                            pending_exit_reason = None
                            cur_lim_del = False
                            cur_susp_del = False
                            ref_high = float(prices[d, : fill_t + 1].max())
                            seen_pullback = False
                            trough_since_high = fill_p
                            in_surge = False
                            surge_start_t = -1
                            surge_max_p = 0.0
                            surge_vol_sum = 0.0
                            surge_vol_cnt = 0
                            seen_above_vwap = (pv >= vw)
                            below_vwap_cnt = 0
                            assert avail_shares + frozen_shares == (1 + pos_state)
                            continue

                if rev_sig[d, t]:
                    if not rev_enabled_today:
                        if not counted_blk_rev_ma60:
                            counters["blocked_rev_by_ma60"] += 1
                            counted_blk_rev_ma60 = True
                    elif rev_entries_today == 0:
                        if avail_shares < 1:
                            if not counted_blk_rev_t1:
                                counters["blocked_rev_by_t1_avail"] += 1
                                counted_blk_rev_t1 = True
                        else:
                            fill_t = min(t + delay, 239)
                            if has_ld and float(raw_prices[d, fill_t]) <= ld_d + 1e-6:
                                counters["blocked_limit_dn"] += 1
                            else:
                                fill_p = float(prices[d, fill_t])
                                avail_shares -= 1
                                pos_state = -1
                                rev_entries_today += 1
                                open_d, open_t, open_fill_t, open_p = d, t, fill_t, fill_p
                                pending_exit_reason = None
                                cur_lim_del = False
                                cur_susp_del = False
                                ref_low = float(prices[d, : fill_t + 1].min())
                                seen_bounce = False
                                peak_since_low = fill_p
                                in_dip_retest = False
                                retest_start_t = -1
                                retest_min_p = 1e18
                                retest_vol_sum = 0.0
                                retest_vol_cnt = 0
                                seen_below_vwap = (pv <= vw)
                                above_vwap_cnt = 0
                                assert avail_shares >= 0 and avail_shares + frozen_shares == (1 + pos_state)
                                continue
                continue

            # 统计持仓互斥拦截（每个交易日每方向最多计 1 次）
            if pos_state == 1 and rev_sig[d, t] and rev_enabled_today and not counted_blk_rev_pos:
                counters["blocked_rev_by_pos"] += 1
                counted_blk_rev_pos = True
            elif pos_state == -1 and fwd_sig[d, t] and not counted_blk_fwd_pos:
                counters["blocked_fwd_by_pos"] += 1
                counted_blk_fwd_pos = True

            if d == open_d and t <= open_fill_t:
                continue

            # === 正 T 持仓出场 ===
            if pos_state == 1:
                if pv >= vw:
                    seen_above_vwap = True
                below_vwap_cnt = (below_vwap_cnt + 1) if pv < vw * vwap_buf_m else 0

                if not in_surge:
                    if pv >= ref_high:
                        ref_high = pv
                        trough_since_high = pv
                        seen_pullback = False
                    else:
                        if pv < trough_since_high:
                            trough_since_high = pv
                        if ref_high > 0 and (ref_high - trough_since_high) / ref_high >= cfg.pb_pct:
                            seen_pullback = True
                        if seen_pullback and (
                            pv >= ref_high * nh_m
                            or (trough_since_high > 0 and (pv - trough_since_high) / trough_since_high >= 0.003 and pv >= vw)
                        ):
                            in_surge = True
                            surge_start_t = t
                            surge_max_p = pv
                            rv = float(ratio_w[d, t])
                            surge_vol_sum = rv if math.isfinite(rv) else 1.0
                            surge_vol_cnt = 1
                else:
                    if pv > surge_max_p:
                        surge_max_p = pv
                    rv = float(ratio_w[d, t])
                    if math.isfinite(rv):
                        surge_vol_sum += rv
                        surge_vol_cnt += 1

                exit_reason = pending_exit_reason
                ret_now = pv / open_p - 1.0

                if exit_reason is None and cfg.stop_loss is not None and ret_now <= cfg.stop_loss:
                    exit_reason = "STOP_LOSS"
                if exit_reason is None and below_vwap_cnt >= cfg.vwap_confirm:
                    if d == open_d:
                        if seen_above_vwap and t >= open_fill_t + cfg.d1_grace:
                            exit_reason = "ACT15_T2_VWAP_BREAK"
                    else:
                        if t >= cfg.d2_grace:
                            exit_reason = "ACT15_T2_VWAP_BREAK"
                if exit_reason is None and in_surge and (t - surge_start_t) >= cfg.t_wait:
                    if surge_max_p <= ref_high * brk_p:
                        avg_rv = surge_vol_sum / max(surge_vol_cnt, 1)
                        if avg_rv <= cfg.shrink_exit_thresh:
                            exit_reason = "ACT15_T1_NO_NEW_HIGH"
                        else:
                            if surge_max_p > ref_high:
                                ref_high = surge_max_p
                            in_surge = False
                            seen_pullback = False
                            trough_since_high = pv
                    else:
                        ref_high = surge_max_p
                        in_surge = False
                        seen_pullback = False
                        trough_since_high = pv
                if (
                    exit_reason is None
                    and r1_d2_mat is not None
                    and t > 119
                    and pv >= float(am_highs[d, t]) * 0.999
                    and bool(r1_d2_mat[d, t])
                ):
                    exit_reason = "ACT15_T3_VOL_STALL"
                if exit_reason is None and t >= 234:
                    day_age = d - open_d
                    if day_age >= cfg.max_hold_days or is_last:
                        exit_reason = "EOD_FORCE_T0" if day_age == 0 else "NEXT_DAY_FORCE_T1"

                if exit_reason is not None:
                    exit_fill_t = min(t + delay, 239)
                    if has_ld and float(raw_prices[d, exit_fill_t]) <= ld_d + 1e-6:
                        pending_exit_reason = exit_reason
                        cur_lim_del = True
                        counters["delayed_limit_dn_bars"] += 1
                        continue
                    if avail_shares < 1:
                        counters["t1_violations"] += 1
                        raise AssertionError(f"正 T 出场违反 A 股 T+1: {fc.dates[d]} bar={exit_fill_t}")
                    avail_shares -= 1
                    pos_state = 0
                    exit_p = float(prices[d, exit_fill_t])
                    gross_ret = exit_p / open_p - 1.0
                    net_ret = gross_ret - cost_d
                    daily_pnl[ev_i] += net_ret
                    daily_pnl_fwd[ev_i] += net_ret
                    if cur_lim_del:
                        counters["delayed_limit_dn_trades"] += 1
                    if cur_susp_del:
                        counters["suspended_hold_trades"] += 1
                    if return_trades:
                        trades.append({
                            "side": "FWD",
                            "entry_date": fc.dates[open_d],
                            "entry_bar": int(open_fill_t),
                            "entry_price": round(open_p, 5),
                            "exit_date": fc.dates[d],
                            "exit_bar": int(exit_fill_t),
                            "exit_price": round(exit_p, 5),
                            "hold_days": int(d - open_d),
                            "gross_ret": round(gross_ret, 6),
                            "cost_used": round(cost_d, 6),
                            "net_ret": round(net_ret, 6),
                            "exit_reason": exit_reason,
                            "lim_delayed": bool(cur_lim_del),
                            "susp_delayed": bool(cur_susp_del),
                        })
                    pending_exit_reason = None
                    cur_lim_del = False
                    cur_susp_del = False
                    assert avail_shares >= 0 and avail_shares + frozen_shares == (1 + pos_state)
                    if d == open_d:
                        # 同日正 T 平仓后 avail_shares==0，自然阻断当日后续卖出
                        break

            # === 反 T 持仓买回 ===
            elif pos_state == -1:
                if pv <= vw:
                    seen_below_vwap = True
                above_vwap_cnt = (above_vwap_cnt + 1) if pv > vw * vwap_reclaim_m else 0

                if not in_dip_retest:
                    if pv <= ref_low:
                        ref_low = pv
                        peak_since_low = pv
                        seen_bounce = False
                    else:
                        if pv > peak_since_low:
                            peak_since_low = pv
                        if ref_low > 0 and (pv - ref_low) / ref_low >= cfg.rev_pb_pct:
                            seen_bounce = True
                        if seen_bounce and (
                            pv <= ref_low * nl_p
                            or (peak_since_low > 0 and (peak_since_low - pv) / peak_since_low >= 0.003 and pv <= vw)
                        ):
                            in_dip_retest = True
                            retest_start_t = t
                            retest_min_p = pv
                            rv = float(ratio_w[d, t])
                            retest_vol_sum = rv if math.isfinite(rv) else 1.0
                            retest_vol_cnt = 1
                else:
                    if pv < retest_min_p:
                        retest_min_p = pv
                    rv = float(ratio_w[d, t])
                    if math.isfinite(rv):
                        retest_vol_sum += rv
                        retest_vol_cnt += 1

                exit_reason = pending_exit_reason
                ret_now = 1.0 - pv / open_p

                if exit_reason is None and ret_now <= cfg.rev_stop_loss:
                    exit_reason = "REV_STOP_LOSS"
                if exit_reason is None and above_vwap_cnt >= cfg.rev_vwap_confirm:
                    if d == open_d:
                        if seen_below_vwap and t >= open_fill_t + cfg.rev_d1_grace:
                            exit_reason = "REV_RECLAIM_VWAP"
                    else:
                        if t >= cfg.rev_d2_grace:
                            exit_reason = "REV_RECLAIM_VWAP"
                if exit_reason is None and in_dip_retest and (t - retest_start_t) >= cfg.rev_t_wait:
                    if retest_min_p >= ref_low * brk_m:
                        avg_rv = retest_vol_sum / max(retest_vol_cnt, 1)
                        if avg_rv <= cfg.rev_shrink_exit_thresh:
                            exit_reason = "REV_T1_NO_NEW_LOW"
                        else:
                            if retest_min_p < ref_low:
                                ref_low = retest_min_p
                            in_dip_retest = False
                            seen_bounce = False
                            peak_since_low = pv
                    else:
                        ref_low = retest_min_p
                        in_dip_retest = False
                        seen_bounce = False
                        peak_since_low = pv
                if (
                    exit_reason is None
                    and t > 119
                    and pv <= float(am_lows[d, t]) * 1.001
                    and math.isfinite(float(mkt_slope_5d[d, t]))
                    and float(mkt_slope_5d[d, t]) >= cfg.rev_t3_slope
                ):
                    exit_reason = "REV_T3_VOL_RECOVER"
                if exit_reason is None and t >= 234:
                    day_age = d - open_d
                    if day_age >= cfg.rev_max_hold_days or is_last:
                        exit_reason = "REV_EOD_FORCE_T0" if day_age == 0 else "REV_NEXT_DAY_FORCE_T1"

                if exit_reason is not None:
                    buy_fill_t = min(t + delay, 239)
                    if has_lu and float(raw_prices[d, buy_fill_t]) >= lu_d - 1e-6:
                        pending_exit_reason = exit_reason
                        cur_lim_del = True
                        counters["delayed_limit_up_bars"] += 1
                        continue
                    frozen_shares += 1
                    pos_state = 0
                    buy_p = float(prices[d, buy_fill_t])
                    gross_ret = 1.0 - buy_p / open_p
                    net_ret = gross_ret - cost_d
                    daily_pnl[ev_i] += net_ret
                    daily_pnl_rev[ev_i] += net_ret
                    if cur_lim_del:
                        counters["delayed_limit_up_trades"] += 1
                    if cur_susp_del:
                        counters["suspended_hold_trades"] += 1
                    if return_trades:
                        trades.append({
                            "side": "REV",
                            "entry_date": fc.dates[open_d],
                            "entry_bar": int(open_fill_t),
                            "entry_price": round(open_p, 5),
                            "exit_date": fc.dates[d],
                            "exit_bar": int(buy_fill_t),
                            "exit_price": round(buy_p, 5),
                            "hold_days": int(d - open_d),
                            "gross_ret": round(gross_ret, 6),
                            "cost_used": round(cost_d, 6),
                            "net_ret": round(net_ret, 6),
                            "exit_reason": exit_reason,
                            "lim_delayed": bool(cur_lim_del),
                            "susp_delayed": bool(cur_susp_del),
                        })
                    pending_exit_reason = None
                    cur_lim_del = False
                    cur_susp_del = False
                    assert avail_shares >= 0 and avail_shares + frozen_shares == (1 + pos_state)
                    if d == open_d:
                        # 同日反 T 买回后 avail_shares==0，自然阻断当日后续卖出
                        break

    return {
        "daily_pnl": daily_pnl,
        "daily_pnl_fwd": daily_pnl_fwd,
        "daily_pnl_rev": daily_pnl_rev,
        "dates_eval": fc.dates[d_start:d_end],
        "trades": trades,
        "frictions": counters,
    }


def summarize_dual_t_performance(res: dict[str, Any], fc: MarketFeatureCache) -> dict[str, Any]:
    """统计固定本金纯单利联合表现及真实 20 万整户（10 万底仓 + 10 万现金）表现。"""
    base = summarize_simple_performance(res["daily_pnl"], res["trades"], res["dates_eval"])
    trades = res["trades"]
    n_fwd = sum(1 for t in trades if t["side"] == "FWD")
    n_rev = sum(1 for t in trades if t["side"] == "REV")
    base.update({
        "n_fwd": n_fwd,
        "n_rev": n_rev,
        "fwd_simple_pct": round(float(res["daily_pnl_fwd"].sum()) * 100.0, 2),
        "rev_simple_pct": round(float(res["daily_pnl_rev"].sum()) * 100.0, 2),
    })

    # 20 万整户（10 万固定底仓 + 10 万现金做 T，无复利）
    d_s = fc.eval_start_idx
    p0 = float(fc.adj_prev_close[d_s])
    closes = fc.adj_price[d_s:, -1]
    if math.isfinite(p0) and p0 > 0 and np.all(np.isfinite(closes)):
        acct_val = 10.0 * (closes / p0) + 10.0 + 10.0 * np.cumsum(res["daily_pnl"])
        pk = np.maximum.accumulate(np.concatenate([[20.0], acct_val]))[1:]
        base_only = 10.0 * (closes / p0) + 10.0
        base["whole_account_20w"] = {
            "final_wan": round(float(acct_val[-1]), 2),
            "return_pct_of_20w": round((float(acct_val[-1]) / 20.0 - 1.0) * 100.0, 2),
            "max_dd_pct_of_peak": round(float(((acct_val - pk) / pk).min()) * 100.0, 2),
            "base_50_only_final_wan": round(float(base_only[-1]), 2),
            "base_50_only_ret_pct": round((float(base_only[-1]) / 20.0 - 1.0) * 100.0, 2),
            "underlying_pct": round((float(closes[-1]) / p0 - 1.0) * 100.0, 2),
        }
    return base


def _make_base_raw(n_days: int = 16) -> dict[str, Any]:
    price = np.full((n_days, 240), 1.000, dtype=np.float64)
    return {
        "dates": [f"2026-01-{i + 1:02d}" for i in range(n_days)],
        "eval_start_idx": 12,
        "mkt_amt": np.full((n_days, 240), 5e9, dtype=np.float64),
        "csi1000_price": np.full((n_days, 240), 100.0, dtype=np.float64),
        "csi1000_prev_close": np.full(n_days, 100.0, dtype=np.float64),
        "sse50_price": np.full((n_days, 240), 100.0, dtype=np.float64),
        "sse50_prev_close": np.full(n_days, 100.0, dtype=np.float64),
        "tradable": np.ones(n_days, dtype=bool),
        "raw_price": price.copy(),
        "tdx_prev_close": np.full(n_days, 1.000, dtype=np.float64),
        "adj_price": price,
        "adj_vwap": np.full((n_days, 240), 1.000, dtype=np.float64),
        "adj_prev_close": np.full(n_days, 1.000, dtype=np.float64),
        "amt": np.full((n_days, 240), 1e7, dtype=np.float64),
        "asset_type": "cyb_etf",
    }


def _inject_fwd_raw(raw: dict[str, Any], d: int, bar: int = 30) -> None:
    raw["amt"][d, 15 : bar - 2] = 0.5e7
    raw["amt"][d, bar - 4 : bar + 1] = 2.0e7
    raw["adj_vwap"][d, :] = 1.003
    raw["adj_price"][d, bar - 2 : bar] = 1.001
    raw["adj_price"][d, bar] = 1.006
    raw["adj_price"][d, bar + 1 :] = 1.010
    raw["raw_price"][d, :] = raw["adj_price"][d, :]
    raw["mkt_amt"][d, bar - 4 : bar + 1] = 9e9


def _inject_rev_raw(raw: dict[str, Any], d: int, bar: int = 30) -> None:
    raw["amt"][d, 15 : bar - 2] = 0.5e7
    raw["amt"][d, bar - 4 : bar + 1] = 2.0e7
    raw["adj_vwap"][d, :] = 1.000
    raw["adj_price"][d, bar - 2 : bar] = 1.002
    raw["adj_price"][d, bar] = 0.996
    raw["adj_price"][d, bar + 1 :] = 0.990
    raw["raw_price"][d, :] = raw["adj_price"][d, :]
    raw["mkt_amt"][d, bar - 4 : bar + 1] = 2e9


def run_self_test() -> None:
    """运行 9 项内置合成数据确定性自检。"""
    cfg = EtfDualTMutexConfig()
    d = 12

    # 1) 正 T 因果 t+1 成交 + d1_grace=15 免疫洗盘 + 隔夜持有
    w1 = _make_base_raw()
    _inject_fwd_raw(w1, d, 30)
    w1["adj_price"][d, 32:39] = 0.999
    w1["raw_price"][d, 32:39] = 0.999
    w1["adj_price"][d, 39:] = 1.020
    w1["raw_price"][d, 39:] = 1.020
    fc1 = MarketFeatureCache(**w1)
    r1 = run_dual_t_mutex_backtest(fc1, cfg)
    assert len(r1["trades"]) == 1, f"预期 1 笔正T，实际 {r1['trades']}"
    assert r1["trades"][0]["side"] == "FWD" and r1["trades"][0]["entry_bar"] == 31 and r1["trades"][0]["hold_days"] == 1

    # 2) 反 T 因果 t+1 卖开 + 下跌后站回均价线买回 + 净收益公式核验
    w2 = _make_base_raw()
    _inject_rev_raw(w2, d, 30)
    w2["adj_price"][d, 32:55] = 0.980
    w2["raw_price"][d, 32:55] = 0.980
    w2["adj_price"][d, 55:] = 1.005
    w2["raw_price"][d, 55:] = 1.005
    fc2 = MarketFeatureCache(**w2)
    r2 = run_dual_t_mutex_backtest(fc2, cfg)
    assert len(r2["trades"]) == 1, f"预期 1 笔反T，实际 {r2['trades']}"
    tr2 = r2["trades"][0]
    assert tr2["side"] == "REV" and tr2["entry_bar"] == 31 and tr2["exit_reason"] == "REV_RECLAIM_VWAP", tr2
    exp_net2 = (1.0 - tr2["exit_price"] / tr2["entry_price"]) - cfg.cost_rt
    assert abs(tr2["net_ret"] - exp_net2) < 1e-5

    # 3) 反 T -2% 硬止损防卖飞不受 d1_grace 屏蔽
    w3 = _make_base_raw()
    _inject_rev_raw(w3, d, 30)
    w3["adj_price"][d, 33:] = 1.015
    w3["raw_price"][d, 33:] = 1.015
    r3 = run_dual_t_mutex_backtest(MarketFeatureCache(**w3), cfg)
    assert len(r3["trades"]) == 1 and r3["trades"][0]["exit_reason"] == "REV_STOP_LOSS", r3["trades"]

    # 4a) 同日正 T 平仓后 avail_shares==0，自然阻断同日后续反 T
    # 注意：用 1 份正 T 止损平仓后在 bar 90 构造反 T 卖开信号（此时 avail==0）
    w4a = _make_base_raw()
    _inject_fwd_raw(w4a, d, 30)
    w4a["adj_price"][d, 33:75] = 0.985
    w4a["raw_price"][d, 33:75] = 0.985
    w4a["amt"][d, 65:88] = 0.5e7
    w4a["amt"][d, 86:91] = 2.5e7
    w4a["adj_vwap"][d, 80:] = 1.000
    w4a["adj_price"][d, 88:90] = 1.002
    w4a["adj_price"][d, 90] = 0.996
    w4a["adj_price"][d, 91:] = 0.990
    w4a["raw_price"][d, 80:] = w4a["adj_price"][d, 80:]
    w4a["mkt_amt"][d, 86:91] = 1e9
    r4a = run_dual_t_mutex_backtest(MarketFeatureCache(**w4a), cfg)
    assert len(r4a["trades"]) == 1 and all(t["side"] == "FWD" for t in r4a["trades"]), r4a["trades"]
    assert r4a["frictions"]["t1_violations"] == 0

    # 4b) 同日反 T 买回后 avail_shares==0，自然阻断同日后续正 T
    w4b = _make_base_raw()
    _inject_rev_raw(w4b, d, 30)
    w4b["adj_price"][d, 33:75] = 1.015
    w4b["raw_price"][d, 33:75] = 1.015
    w4b["amt"][d, 65:88] = 0.5e7
    w4b["amt"][d, 86:91] = 2.5e7
    w4b["adj_vwap"][d, 80:] = 1.003
    w4b["adj_price"][d, 88:90] = 1.001
    w4b["adj_price"][d, 90] = 1.006
    w4b["adj_price"][d, 91:] = 1.010
    w4b["raw_price"][d, 80:] = w4b["adj_price"][d, 80:]
    w4b["mkt_amt"][d, 86:91] = 9e9
    r4b = run_dual_t_mutex_backtest(MarketFeatureCache(**w4b), cfg)
    assert len(r4b["trades"]) == 1 and all(t["side"] == "REV" for t in r4b["trades"]), r4b["trades"]
    assert r4b["frictions"]["t1_violations"] == 0

    # 5) 持仓互斥：隔夜持有正 T 期间，次日反向反 T 信号被拦截
    w5 = _make_base_raw()
    _inject_fwd_raw(w5, d, 30)
    w5["adj_price"][d, 31:] = 1.015
    w5["raw_price"][d, 31:] = 1.015
    _inject_rev_raw(w5, d + 1, 30)
    w5["adj_price"][d + 1, :30] = 1.015
    w5["adj_price"][d + 1, 28:30] = 1.018
    w5["adj_vwap"][d + 1, :] = 1.016
    w5["adj_price"][d + 1, 30] = 1.012
    w5["adj_price"][d + 1, 31:] = 1.010
    w5["raw_price"][d + 1, :] = w5["adj_price"][d + 1, :]
    r5 = run_dual_t_mutex_backtest(MarketFeatureCache(**w5), cfg)
    assert all(t["side"] == "FWD" for t in r5["trades"])
    assert r5["frictions"]["blocked_rev_by_pos"] >= 1, r5["frictions"]

    # 6) 反 T 涨跌停约束：跌停禁卖开 + 涨停顺延买回
    w6_ld = _make_base_raw()
    _inject_rev_raw(w6_ld, d, 30)
    fc6_ld = MarketFeatureCache(**w6_ld)
    fc6_ld.limit_dn[d] = 0.990
    fc6_ld.raw_price[d, 31] = 0.990
    r6_ld = run_dual_t_mutex_backtest(fc6_ld, cfg)
    assert r6_ld["frictions"]["blocked_limit_dn"] >= 1
    assert all(t["entry_bar"] != 31 for t in r6_ld["trades"])

    w6_lu = _make_base_raw()
    _inject_rev_raw(w6_lu, d, 30)
    w6_lu["adj_price"][d + 1, 234:238] = 1.200
    w6_lu["raw_price"][d + 1, 234:238] = 1.200
    w6_lu["adj_price"][d + 1, 238:] = 1.150
    w6_lu["raw_price"][d + 1, 238:] = 1.150
    fc6_lu = MarketFeatureCache(**w6_lu)
    fc6_lu.limit_up[d + 1] = 1.200
    r6_lu = run_dual_t_mutex_backtest(fc6_lu, cfg)
    assert r6_lu["frictions"]["delayed_limit_up_trades"] == 1 and r6_lu["trades"][0]["exit_bar"] == 238, r6_lu

    # 7) 因果 MA60 开关：牛市态拦截反 T，仍允许正 T
    cfg_ma = EtfDualTMutexConfig(enable_ma60_switch=True)
    bull_mask = np.ones(fc2.n_days - fc2.eval_start_idx, dtype=bool)
    r7_rev = run_dual_t_mutex_backtest(fc2, cfg_ma, ma60_bull_mask=bull_mask)
    assert len(r7_rev["trades"]) == 0 and r7_rev["frictions"]["blocked_rev_by_ma60"] >= 1
    r7_fwd = run_dual_t_mutex_backtest(fc1, cfg_ma, ma60_bull_mask=np.ones(fc1.n_days - fc1.eval_start_idx, dtype=bool))
    assert len(r7_fwd["trades"]) == 1 and r7_fwd["trades"][0]["side"] == "FWD"

    # 8) 纯单利恒等式与分腿加和校验
    assert np.allclose(r2["daily_pnl"], r2["daily_pnl_fwd"] + r2["daily_pnl_rev"], atol=1e-12)
    st2 = summarize_dual_t_performance(r2, fc2)
    assert st2["cum_simple_pct"] == round(float(r2["daily_pnl"].sum()) * 100.0, 2)
    assert st2["n_fwd"] == 0 and st2["n_rev"] == 1

    # 9) 双边去贴线默认行为、--prox3 旧版切换与 ±1.5% 乖离上限
    def _make_noprox_raw(side: str, bar30_price: float) -> dict[str, Any]:
        raw = _make_base_raw()
        raw["amt"][d, 15:28] = 0.5e7
        raw["amt"][d, 26:31] = 2.0e7
        raw["adj_vwap"][d, :] = 1.000
        if side == "FWD":
            raw["mkt_amt"][d, 26:31] = 9e9
            raw["adj_price"][d, 20:30] = 1.006  # t=27..29 动量为 0 不抢跑，t=30 时 p_min3_prev > 1.002 * vwap
            raw["adj_price"][d, 30:] = bar30_price
        else:
            raw["mkt_amt"][d, 26:31] = 2e9
            raw["adj_price"][d, 20:30] = 0.994  # t=27..29 动量为 0 不抢跑，t=30 时 p_max3_prev < 0.998 * vwap
            raw["adj_price"][d, 30:] = bar30_price
        raw["raw_price"][d, :] = raw["adj_price"][d, :]
        return raw

    fc9_fwd = MarketFeatureCache(**_make_noprox_raw("FWD", 1.010))
    r9_fwd_def = run_dual_t_mutex_backtest(fc9_fwd, EtfDualTMutexConfig())
    assert len(r9_fwd_def["trades"]) == 1 and r9_fwd_def["trades"][0]["side"] == "FWD" and r9_fwd_def["trades"][0]["entry_bar"] == 31, r9_fwd_def["trades"]
    r9_fwd_prox = run_dual_t_mutex_backtest(fc9_fwd, EtfDualTMutexConfig(use_prox3=True))
    assert len(r9_fwd_prox["trades"]) == 0, f"正T开启 --prox3 应拦截未贴线信号，实际 {r9_fwd_prox['trades']}"

    fc9_rev = MarketFeatureCache(**_make_noprox_raw("REV", 0.990))
    r9_rev_def = run_dual_t_mutex_backtest(fc9_rev, EtfDualTMutexConfig())
    assert len(r9_rev_def["trades"]) == 1 and r9_rev_def["trades"][0]["side"] == "REV" and r9_rev_def["trades"][0]["entry_bar"] == 31, r9_rev_def["trades"]
    r9_rev_prox = run_dual_t_mutex_backtest(fc9_rev, EtfDualTMutexConfig(use_prox3=True))
    assert len(r9_rev_prox["trades"]) == 0, f"反T开启 --prox3 应拦截未贴线信号，实际 {r9_rev_prox['trades']}"

    fc9_fwd_far = MarketFeatureCache(**_make_noprox_raw("FWD", 1.020))
    fc9_rev_far = MarketFeatureCache(**_make_noprox_raw("REV", 0.980))
    assert len(run_dual_t_mutex_backtest(fc9_fwd_far, EtfDualTMutexConfig())["trades"]) == 0, "正T超 +1.5% 乖离上限应拦截"
    assert len(run_dual_t_mutex_backtest(fc9_rev_far, EtfDualTMutexConfig())["trades"]) == 0, "反T超 -1.5% 乖离上限应拦截"

    print(
        "[SELF-TEST PASSED] 正T因果/d1_grace、反T收益与止损、双向T+1交收阻断、"
        "持仓互斥、涨跌停约束、MA60开关、纯单利恒等式与双边去贴线/--prox3切换全部通过。"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="etf_dual_t_mutex 正反 T 互斥联合回测脚本（纯单利）")
    parser.add_argument("--self-test", action="store_true", help="运行内置合成数据确定性自检")
    parser.add_argument("--npz", type=Path, help="标准 1 分钟 .npz 数据集路径")
    parser.add_argument("--asset-key", type=str, help="标的数组前缀（如 kc、cyb、gd）")
    parser.add_argument(
        "--asset-type",
        choices=("cyb_etf", "sh_main", "cyb_stock"),
        default="cyb_etf",
        help="涨跌停板制度（cyb_etf=±20% 3位小数，sh_main=±10% 2位小数，cyb_stock=±20% 2位小数）",
    )
    parser.add_argument("--cost-mode", choices=("fixed", "stock_real_hist"), default="fixed", help="成本口径")
    parser.add_argument("--cost-rt", type=float, default=0.0004, help="固定双边成本比例（ETF 默认 0.0004）")
    parser.add_argument("--ma60-switch", action="store_true", help="开启因果 MA60 开关（昨收 > MA60 时关闭反 T）")
    parser.add_argument("--prox3", action="store_true", help="恢复旧版双边 3 分钟贴线条件（默认已去除）")
    parser.add_argument("--export-csv", type=Path, help="可选：导出成交明细 CSV 路径")
    parser.add_argument("--json", action="store_true", help="以 JSON 格式输出摘要")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    if not args.npz or not args.asset_key:
        parser.error("未指定 --self-test 时必须同时提供 --npz 与 --asset-key")

    cfg = EtfDualTMutexConfig(
        cost_mode=args.cost_mode,
        cost_rt=args.cost_rt,
        enable_ma60_switch=bool(args.ma60_switch),
        use_prox3=bool(args.prox3),
    )
    fc = load_dual_cache_from_npz(args.npz, args.asset_key, args.asset_type)
    res = run_dual_t_mutex_backtest(fc, cfg, return_trades=True)
    stats = summarize_dual_t_performance(res, fc)
    stats["frictions"] = res["frictions"]
    stats["config"] = cfg.to_dict()

    if args.export_csv:
        export_trades_csv(res["trades"], args.export_csv)

    if args.json:
        print(json.dumps(stats, ensure_ascii=False, indent=2))
        return

    mode_label = "MA60开关互斥" if cfg.enable_ma60_switch else "常开互斥"
    prox_label = "双边贴线(--prox3)" if cfg.use_prox3 else "双边去贴线"
    print(f"=== {cfg.name}（{mode_label} / {prox_label}）回测摘要（固定本金纯单利，{args.asset_key}） ===")
    print(f"区间：{stats['eval_start']} ~ {stats['eval_end']}（{stats['eval_days']} 个交易日）")
    print(f"单利累计收益：{stats['cum_simple_pct']:+.2f}%（正T {stats['fwd_simple_pct']:+.2f}% + 反T {stats['rev_simple_pct']:+.2f}%）")
    print(f"折合年化单利：{stats['ann_simple_pct']:+.2f}% | 单利最大回撤：{stats['max_dd_simple_pct']:+.2f}%")
    print(
        f"总次数：{stats['n_trades']} 笔（正T {stats['n_fwd']} / 反T {stats['n_rev']}，"
        f"年均 {stats['trades_per_year']:.1f} 笔，每 {stats['days_per_trade']} 日 1 笔）"
    )
    print(f"单笔平均净收益：{stats['avg_trade_pct']:+.4f}% | 胜率：{stats['win_rate_pct']:.1f}% | 盈亏比 PF：{stats['profit_factor']:.2f}")
    if "whole_account_20w" in stats:
        wa = stats["whole_account_20w"]
        print(
            f"20万整户（10万底仓+10万现金）：终值 {wa['final_wan']:.2f} 万（{wa['return_pct_of_20w']:+.2f}%，"
            f"整户回撤 {wa['max_dd_pct_of_peak']:.2f}%）| 死拿50%底仓：{wa['base_50_only_final_wan']:.2f} 万"
        )
    print(f"撮合与T+1拦截：{res['frictions']}")
    if args.export_csv:
        print(f"已导出成交明细：{args.export_csv}")


if __name__ == "__main__":
    main()
