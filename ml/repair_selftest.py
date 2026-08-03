# -*- coding: utf-8 -*-
"""
阶段七 _repair 向量化自测（plan §11.3）：searchsorted 向量化与旧逐点循环逐元素一致，
并报告加速比。覆盖全噪声/无噪声/首尾噪声等边界。

运行：python ml/repair_selftest.py
"""
from __future__ import annotations

import time

import numpy as np

from src.preprocess.denoise import _repair, _repair_loop


def case(values: np.ndarray, noise: np.ndarray) -> None:
    a = _repair(values, noise)
    b = _repair_loop(values, noise)
    assert a.shape == b.shape
    # NaN 视作相等；其余逐元素容差
    both_nan = np.isnan(a) & np.isnan(b)
    ok = both_nan | (np.isfinite(a) & np.isfinite(b) & (np.abs(a - b) <= 1e-9))
    assert ok.all(), f"_repair 不一致：diff at {np.where(~ok)[0][:5]}"


def main() -> None:
    rng = np.random.RandomState(7)

    # 1. 随机值 + 随机噪声
    n = 5000
    values = rng.randn(n).astype(np.float32) * 100
    noise = rng.rand(n) < 0.2
    case(values, noise)

    # 2. 边界：全噪声（无 good）
    case(values, np.ones(n, dtype=bool))
    # 3. 边界：无噪声
    case(values, np.zeros(n, dtype=bool))
    # 4. 边界：首尾为噪声
    noise2 = np.zeros(n, dtype=bool)
    noise2[:5] = True
    noise2[-5:] = True
    case(values, noise2)
    # 5. 边界：长段连续噪声
    noise3 = np.zeros(n, dtype=bool)
    noise3[1000:1100] = True
    case(values, noise3)
    print("[repair] 向量化 vs 逐点：随机+4 边界场景逐元素一致 [OK]")

    # 性能
    big = rng.randn(20000).astype(np.float32) * 100
    bnoise = rng.rand(20000) < 0.3

    def bench(fn) -> float:
        t0 = time.perf_counter()
        for _ in range(20):
            fn(big, bnoise)
        return (time.perf_counter() - t0) / 20

    t_new = bench(_repair)
    t_old = bench(_repair_loop)
    print(f"[repair] 向量化 {t_new*1000:.2f}ms vs 逐点 {t_old*1000:.2f}ms，加速 {t_old/t_new:.1f}x")
    print("repair_selftest: PASS")


if __name__ == "__main__":
    main()
