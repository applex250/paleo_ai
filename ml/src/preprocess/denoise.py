# -*- coding: utf-8 -*-
"""
C1 - 测井曲线去噪（适配海油 flat csv）

从「测井曲线预处理/c1_denoise.py」移植核心算法：
  A) 越界噪音：超出物理范围 RANGES
  B) 跳变噪音：岩性三点一致前提下，局部 Median+MAD 判定；电阻率在 log10 空间
修正策略：最近可信前/后点插值。

与原版的差异：
  - 输入为 C0 产出的 flat csv（已含 深度/井号/岩性/曲线 等列）
  - LOG_COLS / RANGES 由 config 提供（默认 GR/RXO/RT/TNPL）
  - 缺曲线列（C0 已置 0）只做越界检测，不会 KeyError
  - 电阻率列名 RXO/RT 也走 log10 空间（原版只对 RD/RS）
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Dict, List, Sequence

import numpy as np
import pandas as pd

log = logging.getLogger(__name__)

# 物理范围（与 config.PREPROCESS_RANGES 对齐）
DEFAULT_RANGES: Dict[str, tuple] = {
    "GR":   (0, 400),
    "RXO":  (0.1, 1000),
    "RT":   (0.1, 1000),
    "TNPL": (-15, 45),
}

# 跳变检测参数
DEFAULT_SPIKE_CFG = {
    "enable": True,
    "window": 5,        # 半窗 -> 11 点
    "k": 8.0,           # 灵敏度（越大越不敏感）
    "eps": 1e-3,
    "litho_strict_3pt": True,
}

RESISTIVITY_LOG10_COLS = ("RXO", "RT", "RD", "RS")


# ============================================================
# 噪音判定
# ============================================================

def _robust_mad(x: np.ndarray) -> float:
    x = x[np.isfinite(x)]
    if x.size == 0:
        return np.nan
    m = np.median(x)
    return np.median(np.abs(x - m))


def _litho_stable(litho: np.ndarray, i: int) -> bool:
    if litho is None or i <= 0 or i >= len(litho) - 1:
        return False
    a, b, c = litho[i - 1], litho[i], litho[i + 1]
    if pd.isna(a) or pd.isna(b) or pd.isna(c):
        return False
    return a == b == c


def _spike_flags(values: np.ndarray, litho, col: str, cfg: dict) -> np.ndarray:
    """向量化跳变检测（plan §11.3）：sliding_window_view + nanmedian 一次性计算每点窗口的中位数/MAD，
    与逐点实现逐元素等价（窗口内有限值的中位数、|x-m| 的中位数、阈值与岩性三点一致门相同）。"""
    n = len(values)
    flags = np.zeros(n, dtype=bool)
    if n < 3:
        return flags
    w = int(cfg["window"])
    k = float(cfg["k"])
    eps = float(cfg["eps"])

    if col in RESISTIVITY_LOG10_COLS:
        v = values.astype(float).copy()
        v[v <= 0] = np.nan
        v = np.log10(v)
    else:
        v = values.astype(float).copy()

    # 岩性三点一致门（与 _litho_stable 等价的向量化掩码）。岩性可为字符串列，故用 object + pd.isna。
    stable = np.zeros(n, dtype=bool)
    if litho is not None:
        la = np.asarray(litho, dtype=object)
        if la.shape == v.shape:
            nonnull = ~pd.isna(la)
            stable[1:-1] = (
                nonnull[:-2] & nonnull[1:-1] & nonnull[2:]
                & (la[:-2] == la[1:-1]) & (la[1:-1] == la[2:])
            )
    if not stable.any():
        return flags

    # 用 NaN 填充两端，使 sliding_window_view 覆盖所有 i（边缘点与逐点实现的 max(0,·)/min(n,·) 等价）。
    W = 2 * w + 1
    vp = np.pad(v, (w, w), constant_values=np.nan)
    windows = np.lib.stride_tricks.sliding_window_view(vp, W)  # [n, W]
    finite = np.isfinite(windows)
    cnt = finite.sum(axis=1)
    with np.errstate(invalid="ignore", all="ignore"):
        m = np.nanmedian(windows, axis=1)  # 窗口内有限值的中位数
        abs_dev = np.abs(windows - m[:, None])
        mad = np.nanmedian(abs_dev, axis=1)
    thr = k * 1.4826 * mad + eps
    candidate = (
        (cnt >= 5)
        & np.isfinite(v)
        & np.isfinite(m)
        & np.isfinite(mad)
        & (np.abs(v - m) > thr)
    )
    return candidate & stable


def _spike_flags_loop(values: np.ndarray, litho, col: str, cfg: dict) -> np.ndarray:
    """旧逐点实现（参考，仅供一致性测试）。"""
    n = len(values)
    flags = np.zeros(n, dtype=bool)
    if n < 3:
        return flags
    w = int(cfg["window"])
    k = float(cfg["k"])
    eps = float(cfg["eps"])

    if col in RESISTIVITY_LOG10_COLS:
        v = values.astype(float).copy()
        v[v <= 0] = np.nan
        v = np.log10(v)
    else:
        v = values.astype(float).copy()

    for i in range(1, n - 1):
        if not _litho_stable(litho, i):
            continue
        lo, hi = max(0, i - w), min(n, i + w + 1)
        win = v[lo:hi]
        win = win[np.isfinite(win)]
        if win.size < 5:
            continue
        m = np.median(win)
        mad = _robust_mad(win)
        if not np.isfinite(mad):
            continue
        thr = k * 1.4826 * mad + eps
        if np.isfinite(v[i]) and abs(v[i] - m) > thr:
            flags[i] = True
    return flags


def _repair(values: np.ndarray, noise: np.ndarray) -> np.ndarray:
    """向量化修复（plan §11.3）：对噪声位置用 searchsorted 在 good 上找最近前后有效索引，
    替代旧逐点 O(n²) 重复扫描。语义与旧逐点实现一致（前后都有→均值；仅前/仅后→取该侧）。"""
    out = values.astype(float).copy()
    good = np.where(~noise)[0]
    if good.size == 0:
        return out
    noisy = np.where(noise)[0]
    if noisy.size == 0:
        return out
    pos = np.searchsorted(good, noisy)  # good 中 < noisy 的元素数
    has_prev = pos > 0
    has_next = pos < good.size
    prev_idx = np.where(has_prev, good[np.maximum(pos - 1, 0)], 0)
    next_idx = np.where(has_next, good[np.minimum(pos, good.size - 1)], 0)
    pv = out[prev_idx]  # 用 float64 副本，与旧逐点 out[pi] 精度一致
    nv = out[next_idx]
    both = has_prev & has_next
    only_prev = has_prev & ~has_next
    only_next = ~has_prev & has_next
    repair = np.where(both, (pv + nv) / 2.0, np.where(only_prev, pv, np.where(only_next, nv, np.nan)))
    out[noisy] = repair
    return out


def _repair_loop(values: np.ndarray, noise: np.ndarray) -> np.ndarray:
    """旧逐点实现（float64 参考，仅供一致性测试）。"""
    n = len(values)
    out = values.astype(float).copy()
    good = np.where(~noise)[0]
    if good.size == 0:
        return out
    for i in range(n):
        if not noise[i]:
            out[i] = float(values[i])
            continue
        prev = good[good < i]
        nxt = good[good > i]
        pi = prev[-1] if prev.size else None
        ni = nxt[0] if nxt.size else None
        if pi is not None and ni is not None:
            out[i] = (out[pi] + float(values[ni])) / 2.0
        elif pi is not None:
            out[i] = out[pi]
        elif ni is not None:
            out[i] = float(values[ni])
    return out


# ============================================================
# 单表处理
# ============================================================

def denoise_one_table(df: pd.DataFrame, log_cols: Sequence[str],
                      ranges: Dict[str, tuple], spike_cfg: dict,
                      depth_col: str = "深度", litho_col: str = "岩性") -> tuple[pd.DataFrame, pd.DataFrame]:
    if "scope_segment_id" in df.columns and df["scope_segment_id"].nunique(dropna=False) > 1:
        cleaned_parts = []
        report_parts = []
        for segment_id, segment in df.groupby("scope_segment_id", sort=False, dropna=False):
            cleaned, report = denoise_one_table(segment, log_cols, ranges, spike_cfg, depth_col, litho_col)
            cleaned_parts.append(cleaned)
            report.insert(0, "scope_segment_id", str(segment_id))
            report_parts.append(report)
        return (
            pd.concat(cleaned_parts, ignore_index=True),
            pd.concat(report_parts, ignore_index=True),
        )
    df = df.copy()
    # 相关列转数值
    for c in [depth_col] + [c for c in log_cols if c in df.columns]:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    litho = df[litho_col].to_numpy() if litho_col in df.columns else None

    rows = []
    for col in log_cols:
        if col not in df.columns:
            rows.append({"log": col, "status": "missing", "noise_range": None,
                         "noise_spike": None, "noise_total": None, "n": len(df)})
            continue
        if col not in ranges:
            rows.append({"log": col, "status": "no_range", "noise_range": None,
                         "noise_spike": None, "noise_total": None, "n": len(df)})
            continue
        vmin, vmax = ranges[col]
        raw = df[col].to_numpy(dtype=float)
        # 越界噪音向量化（与 _is_noise 逐点等价：NaN→噪音；越界→噪音；
        # 边界为 ±inf 时 inf 不算越界——NaN 参与比较为 False，需显式补 isnan）。
        # 旧实现对每条曲线数万深度点跑逐点 Python 循环，单井慢数百毫秒。
        range_noise = np.isnan(raw) | (raw < vmin) | (raw > vmax)
        spike_noise = np.zeros(len(raw), dtype=bool)
        if spike_cfg.get("enable", False) and litho is not None:
            spike_noise = _spike_flags(raw, litho, col, spike_cfg)
        noise = range_noise | spike_noise
        df[col] = _repair(raw, noise)
        rows.append({"log": col, "status": "ok",
                     "noise_range": int(range_noise.sum()),
                     "noise_spike": int(spike_noise.sum()),
                     "noise_total": int(noise.sum()), "n": len(df)})
    return df, pd.DataFrame(rows)


# ============================================================
# 目录批处理
# ============================================================

def denoise_folder(in_dir: str | Path, out_dir: str | Path,
                   log_cols: Sequence[str], ranges: Dict[str, tuple],
                   spike_cfg: dict | None = None) -> pd.DataFrame:
    in_dir, out_dir = Path(in_dir), Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    spike_cfg = spike_cfg or DEFAULT_SPIKE_CFG
    files = sorted([p for p in in_dir.glob("*.csv") if "summary" not in p.name])
    log.info("C1 denoise: 发现 %d 个 csv 于 %s", len(files), in_dir)
    reports = []
    for p in files:
        try:
            df = pd.read_csv(p, encoding="utf-8-sig")
            cleaned, rep = denoise_one_table(df, log_cols, ranges, spike_cfg)
            out_csv = out_dir / p.name
            cleaned.to_csv(out_csv, index=False, encoding="utf-8-sig")
            rep.insert(0, "file", p.name)
            reports.append(rep)
            log.info("  [OK] %s (%d rows)", p.name, len(cleaned))
        except Exception as e:  # noqa: BLE001
            log.error("  [FAIL] %s : %r", p.name, e)
            reports.append(pd.DataFrame([{"file": p.name, "log": None,
                                          "status": f"error: {e!r}", "n": 0}]))
    if reports:
        all_rep = pd.concat(reports, ignore_index=True)
        all_rep.to_csv(out_dir / "denoise_summary.csv", index=False, encoding="utf-8-sig")
        return all_rep
    return pd.DataFrame()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    denoise_folder("data/flat", "data/denoise", list(DEFAULT_RANGES.keys()), DEFAULT_RANGES)
