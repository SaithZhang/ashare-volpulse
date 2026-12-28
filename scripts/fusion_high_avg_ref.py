#!/usr/bin/env python3
"""fusion_high_avg_ref 策略独立实现与纯单利回测脚本（A 股 1 分钟级严格因果引擎）。

特点与硬约束：
- 仅依赖 Python 3.10+ 标准库与 NumPy，零外部框架、零硬编码本地路径。
- 严格因果：特征截至分钟 t，统一在 t+1 分钟成交，绝无未来函数。
- 连续交易时段严格折叠 11:30–13:00 午休（索引 0..239 对应 09:30–11:30 与 13:00–15:00）。
- 沪深两市总成交额固定按 上证指数(000001.SH) + 深市全市场(399106.SZ) 计算。
- 强制包含涨跌停封板不可成交约束（±20%/±10%，ROUND_HALF_UP）、停牌顺延与 ≤ 隔日 T+1 持仓。
- 全程仅计算固定本金纯单利收益（sum(net_ret)，不计复利）。

用法示例：
  python scripts/fusion_high_avg_ref.py --self-test
  python scripts/fusion_high_avg_ref.py --npz dataset.npz --asset-key kc --asset-type cyb_etf --cost-mode fixed --cost-rt 0.0004
  python scripts/fusion_high_avg_ref.py --npz dataset.npz --asset-key gd --asset-type sh_main --cost-mode stock_real_hist --export-csv trades.csv
"""

from __future__ import annotations

import argparse
import csv
from dataclasses import asdict, dataclass
from decimal import Decimal, ROUND_HALF_UP
import json
import math
from pathlib import Path
from typing import Any, Sequence

import numpy as np


def _round_half_up(val: float, decimals: int) -> float:
    q = Decimal("1." + "0" * decimals) if decimals > 0 else Decimal("1")
    return float(Decimal(str(val)).quantize(q, rounding=ROUND_HALF_UP))


def _rolling_sum_1d(arr: np.ndarray, w: int) -> np.ndarray:
    cs = np.cumsum(arr, axis=1)
    out = cs.copy()
    if w < arr.shape[1]:
        out[:, w:] = cs[:, w:] - cs[:, :-w]
    return out


def _rolling_mean_1d(arr: np.ndarray, w: int) -> np.ndarray:
    _, n_bars = arr.shape
    s = _rolling_sum_1d(arr, w)
    denom = np.minimum(np.arange(1, n_bars + 1, dtype=np.float64), float(w))
    return s / denom[None, :]


def _rolling_min_past(arr: np.ndarray, w: int) -> np.ndarray:
    out = arr.copy()
    for k in range(1, w):
        out[:, k:] = np.minimum(out[:, k:], arr[:, :-k])
    return out


def _same_minute_prev(mat: np.ndarray) -> np.ndarray:
    out = np.full_like(mat, np.nan)
    out[1:] = mat[:-1]
    return out


def _same_minute_5d(mat: np.ndarray) -> np.ndarray:
    n_days = mat.shape[0]
    out = np.full_like(mat, np.nan)
    cs = np.cumsum(mat, axis=0)
    if n_days > 5:
        out[5] = cs[4] / 5.0
    if n_days > 6:
        out[6:] = (cs[5:-1] - cs[:-6]) / 5.0
    return out


def compute_limit_prices(
    dates: Sequence[str],
    tdx_prev_close: np.ndarray,
    tradable: np.ndarray,
    asset_type: str,  # "cyb_etf" | "sh_main"
) -> tuple[np.ndarray, np.ndarray]:
    """计算每日涨跌停价（创业板/科创板注册制后 ±20%，之前及沪市主板 ±10%）。"""
    n = len(dates)
    lim_up = np.full(n, np.nan, dtype=np.float64)
    lim_dn = np.full(n, np.nan, dtype=np.float64)
    decimals = 3 if asset_type == "cyb_etf" else 2
    for d in range(n):
        if not tradable[d] or not math.isfinite(float(tdx_prev_close[d])) or float(tdx_prev_close[d]) <= 0:
            continue
        pc = _round_half_up(float(tdx_prev_close[d]), decimals)
        if asset_type == "cyb_etf":
            pct = 0.20 if dates[d] >= "2020-08-24" else 0.10
        else:
            pct = 0.10
        lim_up[d] = _round_half_up(pc * (1.0 + pct), decimals)
        lim_dn[d] = _round_half_up(pc * (1.0 - pct), decimals)
    return lim_up, lim_dn


@dataclass(frozen=True)
class FusionHighAvgRefConfig:
    """fusion_high_avg_ref 策略参数（默认值即为经样本外与参数高原验证的冠军配置）。"""

    name: str = "fusion_high_avg_ref"
    # 入场：自身缩转放 + 大盘预测增量 + 均价线回踩确认 + 黄白红线 RL2
    etf_w: int = 5
    etf_shrink_L: int = 10
    etf_shrink_th: float = 0.95
    etf_expand_th: float = 1.35
    etf_turn_delta: float = 0.25
    etf_spike_cap: float = 3.5
    mkt_filter_mode: str = "proj_rising"  # "proj_rising" | "not_shrinking_hard" | "none"
    mkt_filter_th: float = 0.0
    vwap_prox: float = 0.002
    use_prox3: bool = True        # True: 要求近 3 分钟最低价贴近均价线（原版；个股推荐保留）；False: 去贴线
    max_vwap_dist: float = 0.015
    anti_knife: bool = True
    session_start_bar: int = 14  # 09:45
    session_end_bar: int = 210   # 14:30（不含）
    rl2: bool = True
    rl2_band: float = 0.25
    rl2_shrink: float = -0.10
    max_entries_per_day: int = 1
    reentry_only_after_loss: bool = True
    cooldown_bars: int = 30

    # 出场与风控：给真突破足够的抗洗盘呼吸空间（保留硬止损与 T3 失速逃顶）
    d1_grace: int = 15             # 当日买入后前 15 分钟免疫 T2 破均价线卖出
    d2_grace: int = 10             # 次日 09:30–09:40 免疫 T2 破均价线卖出
    vwap_buf: float = 0.002        # 跌破 VWAP 缓冲幅度（0.2%）
    vwap_confirm: int = 5          # 连续 5 分钟处于 VWAP 下方才触发 T2
    t_wait: int = 60               # 二次冲高未创新高观察窗（60 分钟）
    pb_pct: float = 0.005          # 判定有效回撤幅度（0.5%）
    near_high_pct: float = 0.002   # 接近前高触发二次冲高状态（0.2%）
    brk_eps: float = 0.001         # 突破前高容忍阈值（0.1%）
    shrink_exit_thresh: float = 1.0
    enable_r1_d2: bool = True      # 午后逼近上午高点且大盘 5 日量能斜率失速时止盈
    r1_d2_slope: float = -0.01
    stop_loss: float | None = -0.02
    max_hold_days: int = 1         # 严格不超过隔日 T+1
    overnight_gate: str = "always" # 尾盘不因跌破 VWAP 强平，正常持有至次日
    exec_delay: int = 1            # 信号触发后 t+1 分钟成交
    enforce_limits: bool = True

    # 交易成本口径
    cost_mode: str = "fixed"       # "fixed" | "stock_real_hist"
    cost_rt: float = 0.0004        # 免印花税 ETF 默认双边 0.04%

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def get_cost_for_date(cfg: FusionHighAvgRefConfig, exit_date: str) -> float:
    """按出场日计算双边交易成本（个股历史真实分段：2023-08-28 印花税减半）。"""
    if cfg.cost_mode == "stock_real_hist":
        return 0.0015 if exit_date < "2023-08-28" else 0.0010
    return float(cfg.cost_rt)


class MarketFeatureCache:
    """单标的因果特征缓存（全部特征严格只依赖 <= t 与 < d 的历史数据）。"""

    def __init__(
        self,
        dates: Sequence[str] | np.ndarray,
        eval_start_idx: int,
        mkt_amt: np.ndarray,
        csi1000_price: np.ndarray,
        csi1000_prev_close: np.ndarray,
        sse50_price: np.ndarray,
        sse50_prev_close: np.ndarray,
        tradable: np.ndarray,
        raw_price: np.ndarray,
        tdx_prev_close: np.ndarray,
        adj_price: np.ndarray,
        adj_vwap: np.ndarray,
        adj_prev_close: np.ndarray,
        amt: np.ndarray,
        asset_type: str,
    ) -> None:
        self.dates: list[str] = [str(x) for x in dates]
        self.eval_start_idx = int(eval_start_idx)
        self.n_days, self.n_bars = adj_price.shape
        if self.n_bars != 240:
            raise ValueError(f"每个交易日必须为 240 分钟（午休已折叠），当前为 {self.n_bars}")
        eps = 1e-9

        self.tradable = tradable.astype(bool)
        self.raw_price = raw_price.astype(np.float64)
        self.tdx_prev_close = tdx_prev_close.astype(np.float64)
        self.adj_price = adj_price.astype(np.float64)
        self.adj_vwap = adj_vwap.astype(np.float64)
        self.adj_prev_close = adj_prev_close.astype(np.float64)
        self.amt = amt.astype(np.float64)
        self.asset_type = asset_type

        self.limit_up, self.limit_dn = compute_limit_prices(
            self.dates, self.tdx_prev_close, self.tradable, asset_type
        )

        # 日内价格辅助特征
        self.day_running_high = np.maximum.accumulate(self.adj_price, axis=1)
        self.am_high_119 = self.day_running_high.copy()
        self.am_high_119[:, 120:] = self.day_running_high[:, 119:120]
        self.p_min3_prev = np.full_like(self.adj_price, np.nan)
        pm3 = _rolling_min_past(self.adj_price, 3)
        self.p_min3_prev[:, 1:] = pm3[:, :-1]

        # 标的自有 w=5 滚动量比与 5m 动量（单日内计算，绝不跨日/跨停牌）
        w = 5
        e_mean = _rolling_sum_1d(self.amt, w) / float(w)
        rm3w = _rolling_mean_1d(self.amt, 3 * w)
        e_base = np.full_like(e_mean, np.nan)
        e_base[:, 4 * w - 1 :] = rm3w[:, 3 * w - 1 : -w]
        self.etf_roll5 = e_mean / np.where(e_base > eps, e_base, np.nan)
        self.etf_roll5[~self.tradable] = np.nan

        self.p_ret5 = np.full_like(self.adj_price, np.nan)
        self.p_ret5[:, w:] = self.adj_price[:, w:] / self.adj_price[:, :-w] - 1.0
        self.p_ret5[~self.tradable] = np.nan

        # 沪深两市总成交额因果特征（000001.SH + 399106.SZ）
        mkt_cum = np.cumsum(mkt_amt.astype(np.float64), axis=1)
        mkt_cum_prev = _same_minute_prev(mkt_cum)
        mkt_cum_5d = _same_minute_5d(mkt_cum)
        mkt_prev_full = np.full(self.n_days, np.nan, dtype=np.float64)
        mkt_prev_full[1:] = mkt_cum[:-1, -1]

        self.mkt_cum_pct_prev = (mkt_cum - mkt_cum_prev) / np.where(
            mkt_cum_prev > eps, mkt_cum_prev, np.nan
        )
        self.mkt_cum_ratio_5d = mkt_cum / np.where(mkt_cum_5d > eps, mkt_cum_5d, np.nan)
        self.mkt_cum_slope_5d = np.full_like(self.mkt_cum_ratio_5d, np.nan)
        self.mkt_cum_slope_5d[:, w:] = self.mkt_cum_ratio_5d[:, w:] - self.mkt_cum_ratio_5d[:, :-w]

        # 全天成交额预测较昨增量（前 10 日分时模板 + 贝叶斯收缩 λ=0.12）
        full_totals = mkt_cum[:, -1]
        cum_weights = mkt_cum / np.where(full_totals[:, None] > eps, full_totals[:, None], np.nan)
        w_bar = np.full_like(mkt_cum, np.nan)
        a_full_bar = np.full(self.n_days, np.nan, dtype=np.float64)
        for d in range(1, self.n_days):
            lo = max(0, d - 10)
            w_bar[d] = np.nanmean(cum_weights[lo:d], axis=0)
            a_full_bar[d] = np.nanmean(full_totals[lo:d])
        lam = 0.12
        r_t = mkt_cum / np.where(a_full_bar[:, None] * w_bar > eps, a_full_bar[:, None] * w_bar, np.nan)
        alpha = w_bar / (w_bar + lam)
        proj_full = mkt_cum + (alpha * r_t + (1.0 - alpha)) * a_full_bar[:, None] * (1.0 - w_bar)
        self.mkt_proj_delta_yi = (proj_full - mkt_prev_full[:, None]) / 1e8
        self.proj_jump_yi5 = np.full_like(self.mkt_proj_delta_yi, np.nan)
        self.proj_jump_yi5[:, w:] = self.mkt_proj_delta_yi[:, w:] - self.mkt_proj_delta_yi[:, :-w]

        # 黄白线剪刀差代理（中证1000 涨跌幅 - 上证50 涨跌幅，单位：百分点）
        yellow_pct = (csi1000_price.astype(np.float64) / csi1000_prev_close[:, None] - 1.0) * 100.0
        white_pct = (sse50_price.astype(np.float64) / sse50_prev_close[:, None] - 1.0) * 100.0
        self.spread = yellow_pct - white_pct


def compute_entry_matrix(fc: MarketFeatureCache, cfg: FusionHighAvgRefConfig) -> np.ndarray:
    """生成 (n_days, 240) 布尔入场信号矩阵（严格因果）。"""
    r = fc.etf_roll5
    w = cfg.etf_w
    r_shift1 = np.full_like(r, np.nan)
    r_shift1[:, 1:] = r[:, :-1]
    r_prev_w = np.full_like(r, np.nan)
    r_prev_w[:, w:] = r[:, :-w]
    min_prior = _rolling_min_past(np.where(np.isfinite(r_shift1), r_shift1, 1e9), cfg.etf_shrink_L)

    etf_s2e = (
        np.isfinite(r)
        & np.isfinite(r_prev_w)
        & (min_prior <= cfg.etf_shrink_th)
        & (r >= cfg.etf_expand_th)
        & ((r - r_prev_w) >= cfg.etf_turn_delta)
        & (r <= cfg.etf_spike_cap)
    )

    if cfg.mkt_filter_mode == "proj_rising":
        mkt_ok = np.isfinite(fc.proj_jump_yi5) & (fc.proj_jump_yi5 >= cfg.mkt_filter_th)
    elif cfg.mkt_filter_mode == "not_shrinking_hard":
        mkt_ok = np.isfinite(fc.mkt_cum_pct_prev) & (fc.mkt_cum_pct_prev >= cfg.mkt_filter_th)
    elif cfg.mkt_filter_mode == "none":
        mkt_ok = np.ones((fc.n_days, fc.n_bars), dtype=bool)
    else:
        raise ValueError(f"未知的 mkt_filter_mode: {cfg.mkt_filter_mode}")

    p, vw = fc.adj_price, fc.adj_vwap
    vwap_ok = (p > vw) & (p <= vw * (1.0 + cfg.max_vwap_dist))
    if cfg.use_prox3:
        vwap_ok &= fc.p_min3_prev <= vw * (1.0 + cfg.vwap_prox)
    mom_ok = (np.isfinite(fc.p_ret5) & (fc.p_ret5 > 0.0)) if cfg.anti_knife else np.ones_like(vwap_ok)

    sig = etf_s2e & mkt_ok & vwap_ok & mom_ok

    mask_t = np.zeros(fc.n_bars, dtype=bool)
    mask_t[cfg.session_start_bar : cfg.session_end_bar] = True
    sig &= mask_t[None, :]

    if cfg.rl2:
        block2 = (
            (np.abs(fc.spread) <= cfg.rl2_band)
            & np.isfinite(fc.mkt_cum_pct_prev)
            & (fc.mkt_cum_pct_prev <= cfg.rl2_shrink)
        )
        sig &= ~block2

    sig &= fc.tradable[:, None]
    return sig


def run_backtest(
    fc: MarketFeatureCache,
    cfg: FusionHighAvgRefConfig,
    return_trades: bool = True,
) -> dict[str, Any]:
    """执行严格因果 1 分钟回测，返回单日净收益序列、交易明细与摩擦统计。"""
    entry_sig = compute_entry_matrix(fc, cfg)
    entry_any_day = entry_sig.any(axis=1)
    d_start = fc.eval_start_idx
    d_end = fc.n_days
    n_eval = d_end - d_start

    r1_d2_mat = (fc.mkt_cum_slope_5d <= cfg.r1_d2_slope) if cfg.enable_r1_d2 else None
    ratio_w = fc.etf_roll5
    prices = fc.adj_price
    raw_prices = fc.raw_price
    vwaps = fc.adj_vwap
    am_highs = fc.am_high_119
    lim_up = fc.limit_up
    lim_dn = fc.limit_dn
    tradable = fc.tradable
    delay = cfg.exec_delay
    vwap_buf_m = 1.0 - cfg.vwap_buf
    nh_m = 1.0 - cfg.near_high_pct
    brk_p = 1.0 + cfg.brk_eps
    ov_always = (cfg.overnight_gate == "always")

    daily_pnl = np.zeros(n_eval, dtype=np.float64)
    trades: list[dict[str, Any]] = []

    blocked_limit_up = 0
    delayed_limit_dn_bars = 0
    delayed_limit_dn_trades = 0
    suspended_hold_trades = 0

    in_pos = False
    entry_d = -1
    entry_t = -1
    entry_fill_t = -1
    entry_p = 0.0
    entry_seq_today = 0
    pending_exit_reason: str | None = None
    cur_ld_del = False
    cur_susp_del = False

    ref_high = 0.0
    seen_pullback = False
    trough_since_high = 1e9
    in_surge = False
    surge_start_t = -1
    surge_max_p = 0.0
    surge_vol_sum = 0.0
    surge_vol_cnt = 0
    seen_above_vwap = False
    below_vwap_cnt = 0

    for d in range(d_start, d_end):
        if not tradable[d]:
            if in_pos:
                cur_susp_del = True
            continue
        if not in_pos and not entry_any_day[d]:
            continue

        entries_today = 0
        last_exit_t_today = -999
        last_exit_won_today = False
        below_vwap_cnt = 0

        if in_pos:
            if d - entry_d == 1 and tradable[entry_d]:
                ref_high = float(prices[entry_d, entry_t:].max())
            seen_pullback = False
            trough_since_high = 1e9
            in_surge = False
            surge_start_t = -1
            surge_max_p = 0.0
            surge_vol_sum = 0.0
            surge_vol_cnt = 0
            seen_above_vwap = False

        is_last = (d == d_end - 1)
        lu_d = float(lim_up[d])
        ld_d = float(lim_dn[d])
        has_lu = cfg.enforce_limits and math.isfinite(lu_d)
        has_ld = cfg.enforce_limits and math.isfinite(ld_d)
        cost_d = get_cost_for_date(cfg, fc.dates[d])

        for t in range(240):
            pv = float(prices[d, t])
            vw = float(vwaps[d, t])

            if not in_pos:
                can_re = (entries_today == 0) or (
                    entries_today < cfg.max_entries_per_day
                    and (not cfg.reentry_only_after_loss or not last_exit_won_today)
                    and (t - last_exit_t_today >= cfg.cooldown_bars)
                )
                if can_re and entry_sig[d, t]:
                    fill_t = min(t + delay, 239)
                    if has_lu and float(raw_prices[d, fill_t]) >= lu_d - 1e-6:
                        blocked_limit_up += 1
                        continue
                    fill_p = float(prices[d, fill_t])
                    in_pos = True
                    entries_today += 1
                    entry_seq_today = entries_today
                    entry_d = d
                    entry_t = t
                    entry_fill_t = fill_t
                    entry_p = fill_p
                    pending_exit_reason = None
                    cur_ld_del = False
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
                continue

            if d == entry_d and t <= entry_fill_t:
                continue

            if pv >= vw:
                seen_above_vwap = True
            below_vwap_cnt = (below_vwap_cnt + 1) if pv < vw * vwap_buf_m else 0

            # 更新二次冲高状态机（T1）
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

            # 卖出优先级：硬止损 → T2 破均价线（含首日/次日宽限）→ T1 二次冲高缩量未新高 → T3 午后失速 → 尾盘 T+1 强平
            exit_reason = pending_exit_reason
            ret_now = pv / entry_p - 1.0

            if exit_reason is None and cfg.stop_loss is not None and ret_now <= cfg.stop_loss:
                exit_reason = "STOP_LOSS"
            if exit_reason is None and below_vwap_cnt >= cfg.vwap_confirm:
                if d == entry_d:
                    if seen_above_vwap and t >= entry_fill_t + cfg.d1_grace:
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
                day_age = d - entry_d
                if day_age >= cfg.max_hold_days or is_last:
                    exit_reason = "EOD_FORCE_T0" if day_age == 0 else "NEXT_DAY_FORCE_T1"
                elif not ov_always and pv < vw:
                    exit_reason = "EOD_GATE_EXIT"

            if exit_reason is not None:
                exit_fill_t = min(t + delay, 239)
                if has_ld and float(raw_prices[d, exit_fill_t]) <= ld_d + 1e-6:
                    pending_exit_reason = exit_reason
                    cur_ld_del = True
                    delayed_limit_dn_bars += 1
                    continue

                exit_p = float(prices[d, exit_fill_t])
                gross_ret = exit_p / entry_p - 1.0
                net_ret = gross_ret - cost_d
                daily_pnl[d - d_start] += net_ret

                if cur_ld_del:
                    delayed_limit_dn_trades += 1
                if cur_susp_del:
                    suspended_hold_trades += 1

                if return_trades:
                    trades.append({
                        "entry_date": fc.dates[entry_d],
                        "entry_bar": int(entry_fill_t),
                        "entry_price": round(entry_p, 5),
                        "exit_date": fc.dates[d],
                        "exit_bar": int(exit_fill_t),
                        "exit_price": round(exit_p, 5),
                        "hold_days": int(d - entry_d),
                        "entry_seq_today": int(entry_seq_today),
                        "gross_ret": round(gross_ret, 6),
                        "cost_used": round(cost_d, 6),
                        "net_ret": round(net_ret, 6),
                        "exit_reason": exit_reason,
                        "lim_dn_delayed": bool(cur_ld_del),
                        "susp_delayed": bool(cur_susp_del),
                    })

                in_pos = False
                pending_exit_reason = None
                cur_ld_del = False
                cur_susp_del = False

                if d == entry_d:
                    last_exit_t_today = exit_fill_t
                    last_exit_won_today = (net_ret > 0.0)
                    if entries_today >= cfg.max_entries_per_day or (cfg.reentry_only_after_loss and net_ret > 0.0):
                        break

    return {
        "daily_pnl": daily_pnl,
        "dates_eval": fc.dates[d_start:d_end],
        "trades": trades,
        "frictions": {
            "blocked_limit_up": int(blocked_limit_up),
            "delayed_limit_dn_bars": int(delayed_limit_dn_bars),
            "delayed_limit_dn_trades": int(delayed_limit_dn_trades),
            "suspended_hold_trades": int(suspended_hold_trades),
        },
    }


def summarize_simple_performance(
    daily_pnl: np.ndarray,
    trades: Sequence[dict[str, Any]],
    dates_eval: Sequence[str],
) -> dict[str, Any]:
    """统计固定本金纯单利表现（绝不含任何复利指标）。"""
    n_days = int(len(daily_pnl))
    raw_sum = float(daily_pnl.sum())
    ann_simple = raw_sum * (242.0 / n_days) * 100.0 if n_days > 0 else 0.0
    eq_s = np.cumsum(daily_pnl)
    pk_s = np.maximum.accumulate(np.concatenate([[0.0], eq_s]))[1:]
    max_dd_simple = float((eq_s - pk_s).min()) * 100.0 if n_days > 0 else 0.0

    n_trades = len(trades)
    trades_per_year = (n_trades / (n_days / 242.0)) if n_days > 0 else 0.0
    days_per_trade = (n_days / n_trades) if n_trades > 0 else None

    out: dict[str, Any] = {
        "eval_start": str(dates_eval[0]) if n_days > 0 else "",
        "eval_end": str(dates_eval[-1]) if n_days > 0 else "",
        "eval_days": n_days,
        "cum_simple_pct": round(raw_sum * 100.0, 2),
        "profit_wan_per_10w": round(raw_sum * 10.0, 2),
        "ann_simple_pct": round(ann_simple, 2),
        "max_dd_simple_pct": round(max_dd_simple, 2),
        "n_trades": n_trades,
        "trades_per_year": round(trades_per_year, 1),
        "days_per_trade": round(days_per_trade, 1) if days_per_trade is not None else None,
    }
    if n_trades > 0:
        nets = np.array([float(t["net_ret"]) for t in trades], dtype=np.float64)
        wins = nets[nets > 0.0]
        losses = nets[nets <= 0.0]
        pf = float(wins.sum() / abs(losses.sum())) if losses.sum() < -1e-12 else (99.9 if wins.sum() > 0 else 0.0)
        ov_rate = sum(1 for t in trades if int(t["hold_days"]) > 0) / n_trades * 100.0
        out.update({
            "avg_trade_pct": round(raw_sum / n_trades * 100.0, 4),
            "win_rate_pct": round(float((nets > 0.0).mean()) * 100.0, 1),
            "profit_factor": round(pf, 2),
            "overnight_rate_pct": round(ov_rate, 1),
        })
        if n_trades > 5:
            out["ex_top5_simple_pct"] = round(float(np.sort(nets)[:-5].sum()) * 100.0, 2)
    else:
        out.update({
            "avg_trade_pct": 0.0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
            "overnight_rate_pct": 0.0,
        })
    return out


def export_trades_csv(trades: Sequence[dict[str, Any]], csv_path: Path) -> None:
    """使用标准库 csv 导出交易明细。"""
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    if not trades:
        csv_path.write_text("", encoding="utf-8")
        return
    fieldnames = list(trades[0].keys())
    with csv_path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(trades)


def load_cache_from_npz(npz_path: Path, asset_key: str, asset_type: str) -> MarketFeatureCache:
    """从标准 .npz 数据集构建特征缓存（支持包含或不含前置停牌/未上市日期的数据）。"""
    z = np.load(npz_path, allow_pickle=False)
    return MarketFeatureCache(
        dates=z["dates"],
        eval_start_idx=int(z["eval_start_idx"]),
        mkt_amt=z["mkt_amt"],
        csi1000_price=z["csi1000_price"],
        csi1000_prev_close=z["csi1000_prev_close"],
        sse50_price=z["sse50_price"],
        sse50_prev_close=z["sse50_prev_close"],
        tradable=z[f"{asset_key}_tradable"],
        raw_price=z[f"{asset_key}_raw_price"],
        tdx_prev_close=z[f"{asset_key}_tdx_prev_close"],
        adj_price=z[f"{asset_key}_adj_price"],
        adj_vwap=z[f"{asset_key}_adj_vwap"],
        adj_prev_close=z[f"{asset_key}_adj_prev_close"],
        amt=z[f"{asset_key}_amt"],
        asset_type=asset_type,
    )


def _make_synthetic_cache(n_days: int = 15) -> MarketFeatureCache:
    dates = [f"2026-01-{i + 1:02d}" for i in range(n_days)]
    mkt_amt = np.full((n_days, 240), 5e9, dtype=np.float64)
    idx_p = np.full((n_days, 240), 100.0, dtype=np.float64)
    idx_pc = np.full(n_days, 100.0, dtype=np.float64)
    tradable = np.ones(n_days, dtype=bool)
    price = np.full((n_days, 240), 1.000, dtype=np.float64)
    vwap = np.full((n_days, 240), 1.000, dtype=np.float64)
    pc = np.full(n_days, 1.000, dtype=np.float64)
    amt = np.full((n_days, 240), 1e7, dtype=np.float64)
    # 第 12 日（评估首日）构造缩量 -> bar 30 放量突破且大盘预测加速
    d = 12
    amt[d, 15:28] = 0.5e7
    amt[d, 26:31] = 2.0e7
    price[d, 28:30] = 1.001
    price[d, 30] = 1.006
    price[d, 31:] = 1.010
    vwap[d, :] = 1.003
    mkt_amt[d, 26:31] = 9e9
    return MarketFeatureCache(
        dates=dates,
        eval_start_idx=12,
        mkt_amt=mkt_amt,
        csi1000_price=idx_p,
        csi1000_prev_close=idx_pc,
        sse50_price=idx_p,
        sse50_prev_close=idx_pc,
        tradable=tradable,
        raw_price=price.copy(),
        tdx_prev_close=pc,
        adj_price=price,
        adj_vwap=vwap,
        adj_prev_close=pc,
        amt=amt,
        asset_type="cyb_etf",
    )


def run_self_test() -> None:
    """运行内置合成数据确定性自检。"""
    # 1) 测试 d1_grace=15 免疫当日买入后短线跌破均价线洗盘，以及 t+1 成交
    fc = _make_synthetic_cache()
    d = 12
    # 买入触发 bar=30，fill_t=31，价格 1.010；bar 32..38 假跌破 VWAP 至 0.999（未触及 -2% 硬止损），随后拉回至 1.020
    fc.adj_price[d, 32:39] = 0.999
    fc.raw_price[d, 32:39] = 0.999
    fc.adj_price[d, 39:] = 1.020
    fc.raw_price[d, 39:] = 1.020
    cfg = FusionHighAvgRefConfig()
    res = run_backtest(fc, cfg, return_trades=True)
    assert len(res["trades"]) == 1, f"预期 1 笔成交，实际 {len(res['trades'])}"
    tr0 = res["trades"][0]
    assert tr0["entry_bar"] == 31, f"预期 t+1=31 成交，实际 {tr0['entry_bar']}"
    # 因 d1_grace=15，bar 32..38 假跌破不应触发 T2 卖出，而应隔夜拿到 d=13
    assert tr0["hold_days"] == 1, f"d1_grace=15 应扛住假跌破并隔夜，实际 {tr0}"

    # 2) 测试 -2% 硬止损不被 d1_grace 屏蔽
    fc_sl = _make_synthetic_cache()
    fc_sl.adj_price[d, 33:] = 0.985
    fc_sl.raw_price[d, 33:] = 0.985
    res_sl = run_backtest(fc_sl, cfg, return_trades=True)
    assert len(res_sl["trades"]) == 1 and res_sl["trades"][0]["exit_reason"] == "STOP_LOSS"

    # 3) 测试 d2_grace=10 免疫次日 09:30–09:40 假跌破
    fc_d2 = _make_synthetic_cache()
    fc_d2.adj_price[d + 1, :8] = 0.995
    fc_d2.raw_price[d + 1, :8] = 0.995
    fc_d2.adj_price[d + 1, 8:] = 1.030
    fc_d2.raw_price[d + 1, 8:] = 1.030
    res_d2 = run_backtest(fc_d2, cfg, return_trades=True)
    assert len(res_d2["trades"]) == 1 and res_d2["trades"][0]["exit_reason"] == "NEXT_DAY_FORCE_T1"

    # 4) 测试涨停拦截
    fc_lu = _make_synthetic_cache()
    fc_lu.tdx_prev_close[d] = 1.000
    fc_lu.limit_up[d] = 1.200
    fc_lu.raw_price[d, 31] = 1.200
    fc_lu.adj_price[d, 31] = 1.200
    res_lu = run_backtest(fc_lu, cfg, return_trades=True)
    assert res_lu["frictions"]["blocked_limit_up"] >= 1, "应拦截涨停买入"
    assert all(t["entry_bar"] != 31 for t in res_lu["trades"])

    # 5) 测试跌停顺延
    fc_ld = _make_synthetic_cache()
    fc_ld.adj_price[d + 1, 234:238] = 0.800
    fc_ld.raw_price[d + 1, 234:238] = 0.800
    fc_ld.adj_price[d + 1, 238:] = 0.850
    fc_ld.raw_price[d + 1, 238:] = 0.850
    fc_ld.limit_dn[d + 1] = 0.800
    res_ld = run_backtest(fc_ld, cfg, return_trades=True)
    assert res_ld["frictions"]["delayed_limit_dn_trades"] == 1
    assert res_ld["trades"][0]["exit_bar"] == 238

    # 6) 测试纯单利统计口径
    st = summarize_simple_performance(res["daily_pnl"], res["trades"], res["dates_eval"])
    exp_simple = round(float(res["daily_pnl"].sum()) * 100.0, 2)
    assert st["cum_simple_pct"] == exp_simple
    assert st["n_trades"] == 1

    # 7) 测试 3 分钟贴线开关（use_prox3）与 +1.5% 乖离上限
    def _make_noprox_cache(bar30_price: float) -> MarketFeatureCache:
        n_days = 15
        dates = [f"2026-01-{i + 1:02d}" for i in range(n_days)]
        mkt_amt = np.full((n_days, 240), 5e9, dtype=np.float64)
        idx_p = np.full((n_days, 240), 100.0, dtype=np.float64)
        idx_pc = np.full(n_days, 100.0, dtype=np.float64)
        tradable = np.ones(n_days, dtype=bool)
        price = np.full((n_days, 240), 1.000, dtype=np.float64)
        vwap = np.full((n_days, 240), 1.000, dtype=np.float64)
        pc = np.full(n_days, 1.000, dtype=np.float64)
        amt = np.full((n_days, 240), 1e7, dtype=np.float64)
        amt[d, 15:28] = 0.5e7
        amt[d, 26:31] = 2.0e7
        mkt_amt[d, 26:31] = 9e9
        price[d, 20:30] = 1.006  # t=27..29 动量为 0 不抢跑，t=30 时 p_min3_prev=1.006 > 1.002 * vwap(1.000)
        price[d, 30:] = bar30_price
        return MarketFeatureCache(
            dates=dates,
            eval_start_idx=d,
            mkt_amt=mkt_amt,
            csi1000_price=idx_p,
            csi1000_prev_close=idx_pc,
            sse50_price=idx_p,
            sse50_prev_close=idx_pc,
            tradable=tradable,
            raw_price=price.copy(),
            tdx_prev_close=pc,
            adj_price=price,
            adj_vwap=vwap,
            adj_prev_close=pc,
            amt=amt,
            asset_type="cyb_etf",
        )

    fc_np = _make_noprox_cache(1.010)
    res_prox_on = run_backtest(fc_np, FusionHighAvgRefConfig(), return_trades=True)
    assert len(res_prox_on["trades"]) == 0, f"默认 use_prox3=True 应拦截未贴线突破，实际 {res_prox_on['trades']}"
    res_prox_off = run_backtest(fc_np, FusionHighAvgRefConfig(use_prox3=False), return_trades=True)
    assert len(res_prox_off["trades"]) == 1 and res_prox_off["trades"][0]["entry_bar"] == 31, res_prox_off["trades"]
    fc_np_far = _make_noprox_cache(1.020)
    res_prox_far = run_backtest(fc_np_far, FusionHighAvgRefConfig(use_prox3=False), return_trades=True)
    assert len(res_prox_far["trades"]) == 0, f"超出 +1.5% 乖离上限仍应拦截，实际 {res_prox_far['trades']}"

    print("[SELF-TEST PASSED] 因果t+1、d1_grace=15、硬止损、d2_grace=10、涨跌停拦截顺延、纯单利统计与3分钟贴线开关全部通过。")


def main() -> None:
    parser = argparse.ArgumentParser(description="fusion_high_avg_ref 策略独立回测脚本（固定本金纯单利）")
    parser.add_argument("--self-test", action="store_true", help="运行内置合成数据确定性自检")
    parser.add_argument("--npz", type=Path, help="标准 1 分钟 .npz 数据集路径")
    parser.add_argument("--asset-key", type=str, help="标的数组前缀（如 kc、gd）")
    parser.add_argument("--asset-type", choices=("cyb_etf", "sh_main"), default="cyb_etf", help="涨跌停板制度")
    parser.add_argument("--cost-mode", choices=("fixed", "stock_real_hist"), default="fixed", help="成本口径")
    parser.add_argument("--cost-rt", type=float, default=0.0004, help="固定双边成本比例（ETF 默认 0.0004）")
    parser.add_argument("--no-prox3", action="store_true", help="去掉近 3 分钟贴近均价线条件（个股不推荐，见文档）")
    parser.add_argument("--export-csv", type=Path, help="可选：导出成交明细 CSV 路径")
    parser.add_argument("--json", action="store_true", help="以 JSON 格式输出摘要")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    if not args.npz or not args.asset_key:
        parser.error("未指定 --self-test 时必须同时提供 --npz 与 --asset-key")

    cfg = FusionHighAvgRefConfig(cost_mode=args.cost_mode, cost_rt=args.cost_rt, use_prox3=not args.no_prox3)
    fc = load_cache_from_npz(args.npz, args.asset_key, args.asset_type)
    res = run_backtest(fc, cfg, return_trades=True)
    stats = summarize_simple_performance(res["daily_pnl"], res["trades"], res["dates_eval"])
    stats["frictions"] = res["frictions"]
    stats["config"] = cfg.to_dict()

    if args.export_csv:
        export_trades_csv(res["trades"], args.export_csv)

    if args.json:
        print(json.dumps(stats, ensure_ascii=False, indent=2))
        return

    prox_label = "" if cfg.use_prox3 else "（去3m贴线）"
    print(f"=== {cfg.name}{prox_label} 回测摘要（固定本金纯单利，{args.asset_key}） ===")
    print(f"区间：{stats['eval_start']} ~ {stats['eval_end']}（{stats['eval_days']} 个交易日）")
    print(f"单利累计收益：{stats['cum_simple_pct']:+.2f}%（固定 10 万净赚 {stats['profit_wan_per_10w']:+.2f} 万元）")
    print(f"折合年化单利：{stats['ann_simple_pct']:+.2f}% | 单利最大回撤：{stats['max_dd_simple_pct']:+.2f}%")
    print(f"做 T 总次数：{stats['n_trades']} 笔（年均 {stats['trades_per_year']:.1f} 笔，每 {stats['days_per_trade']} 日 1 笔）")
    print(f"单笔平均净收益：{stats['avg_trade_pct']:+.4f}% | 胜率：{stats['win_rate_pct']:.1f}% | 盈亏比 PF：{stats['profit_factor']:.2f}")
    print(f"隔夜率：{stats['overnight_rate_pct']:.1f}% | 剔除 Top 5 后单利：{stats.get('ex_top5_simple_pct', 'N/A')}%")
    print(f"撮合摩擦：{res['frictions']}")
    if args.export_csv:
        print(f"已导出成交明细：{args.export_csv}")


if __name__ == "__main__":
    main()
