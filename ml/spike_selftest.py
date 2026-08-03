# -*- coding: utf-8 -*-
"""
阶段七 跳变检测向量化自测（plan §11.3）：_spike_flags（sliding_window_view+nanmedian）
与逐点 _spike_flags_loop 逐元素一致（普通列 + 电阻率 log10 列 + NaN + 岩性翻转门）。

运行：python ml/spike_selftest.py
"""
from __future__ import annotations

import time

import numpy as np

from src.preprocess.denoise import DEFAULT_SPIKE_CFG, _spike_flags, _spike_flags_loop

CFG = DEFAULT_SPIKE_CFG


def check(values: np.ndarray, litho: np.ndarray, col: str) -> None:
    a = _spike_flags(values, litho, col, CFG)
    b = _spike_flags_loop(values, litho, col, CFG)
    diff = np.where(a != b)[0]
    assert diff.size == 0, f"{col}: spike flags 不一致 at {diff[:5]}（vec={a.sum()} loop={b.sum()}）"


def main() -> None:
    rng = np.random.RandomState(3)
    n = 4000
    litho = rng.randint(0, 5, size=n).astype(float)
    # 注入若干单点翻转，使这些点不满足岩性三点一致门
    for i in rng.choice(range(1, n - 1), size=80, replace=False):
        litho[i] = 99

    for col in ("GR", "RXO"):
        if col == "RXO":
            vals = np.power(10.0, rng.randn(n) * 0.5 + 1).astype(np.float32)  # 正值，走 log10
        else:
            vals = (rng.randn(n) * 50 + 100).astype(np.float32)
        vals[rng.rand(n) < 0.05] = np.nan  # 注入 NaN
        # 注入明显跳变（稳定点处大偏离）
        for i in rng.choice(range(1, n - 1), size=30, replace=False):
            if litho[i] == litho[i - 1] == litho[i + 1]:
                vals[i] = vals[i] * 50 + 1e5 if np.isfinite(vals[i]) else 1e5
        check(vals, litho, col)

    print("[spike] GR + RXO(log10) + NaN + 岩性翻转：向量化与逐点逐元素一致 [OK]")

    # 岩性为字符串列（真实数据形态：'细砂岩' 等）——验证不触发 float 转换
    str_litho = np.array(["细砂岩"] * n, dtype=object)
    for i in rng.choice(range(1, n - 1), size=80, replace=False):
        str_litho[i] = "泥岩"
    vals_gr = (rng.randn(n) * 50 + 100).astype(np.float32)
    check(vals_gr, str_litho, "GR")
    print("[spike] 字符串岩性列（'细砂岩' 等）：向量化与逐点一致，不触发 float 转换 [OK]")

    # 性能
    big = (rng.randn(20000) * 50 + 100).astype(np.float32)
    big_litho = rng.randint(0, 5, size=20000).astype(float)

    def bench(fn) -> float:
        t0 = time.perf_counter()
        for _ in range(10):
            fn(big, big_litho, "GR", CFG)
        return (time.perf_counter() - t0) / 10

    t_new = bench(_spike_flags)
    t_old = bench(_spike_flags_loop)
    print(f"[spike] 向量化 {t_new*1000:.2f}ms vs 逐点 {t_old*1000:.2f}ms，加速 {t_old/t_new:.1f}x")
    print("spike_selftest: PASS")


if __name__ == "__main__":
    main()
