# -*- coding: utf-8 -*-
"""
阶段七 expand_intervals 向量化自测（plan §11.3）：布尔索引/searchsorted 向量化实现
与旧逐点循环逐元素等价，并报告加速比。

运行：python ml/expand_intervals_selftest.py
"""
from __future__ import annotations

import time

import numpy as np
import pandas as pd

from src.preprocess.xlsx_to_flat import expand_intervals


def loop_reference(depth, intervals, top_col, bot_col, value_col):
    """旧逐点循环实现（参考基准）。"""
    out = np.full(len(depth), None, dtype=object)
    if intervals is None or len(intervals) == 0 or len(depth) == 0:
        return out
    iv = intervals[[top_col, bot_col, value_col]].copy()
    for c in (top_col, bot_col):
        iv[c] = pd.to_numeric(iv[c], errors="coerce")
    iv = iv.dropna(subset=[top_col, bot_col])
    if len(iv) == 0:
        return out
    iv = iv.sort_values(top_col).reset_index(drop=True)
    tops = iv[top_col].to_numpy(dtype=float)
    bots = iv[bot_col].to_numpy(dtype=float)
    vals = iv[value_col].to_numpy()
    idx = np.searchsorted(tops, depth, side="right") - 1
    for i in range(len(depth)):
        j = int(idx[i])
        if j < 0:
            continue
        if depth[i] >= tops[j] and depth[i] <= bots[j]:
            out[i] = vals[j]
    return out


def main() -> None:
    rng = np.random.RandomState(1)
    n_iv = 200
    tops = rng.rand(n_iv) * 5000
    bots = tops + rng.rand(n_iv) * 50 + 5  # 含重叠区间
    vals = np.array([f"v{i}" for i in range(n_iv)])
    iv = pd.DataFrame({"顶深": tops, "底深": bots, "岩性": vals})
    iv = iv.sample(frac=1, random_state=2).reset_index(drop=True)  # 打乱行序（保留配对）
    depth = np.sort(rng.rand(20000) * 5100)

    new = expand_intervals(depth, iv, "顶深", "底深", "岩性")
    ref = loop_reference(depth, iv, "顶深", "底深", "岩性")
    assert new.shape == ref.shape, f"形状不一致 {new.shape} vs {ref.shape}"
    mismatches = 0
    for i in range(len(depth)):
        n, r = new[i], ref[i]
        if not ((n is None and r is None) or (n == r)):
            mismatches += 1
    assert mismatches == 0, f"逐元素不一致 {mismatches} 处"
    hit_rate = float((ref != None).sum()) / len(ref)
    print(f"[expand_intervals] 逐元素一致：{len(ref)} 点（命中率 {hit_rate:.0%}）[OK]")

    def bench(fn) -> float:
        t0 = time.perf_counter()
        for _ in range(10):
            fn(depth, iv, "顶深", "底深", "岩性")
        return (time.perf_counter() - t0) / 10

    dt_new = bench(expand_intervals)
    dt_ref = bench(loop_reference)
    print(
        f"[expand_intervals] 向量化 {dt_new*1000:.2f}ms vs 循环 {dt_ref*1000:.2f}ms"
        f"，加速 {dt_ref/dt_new:.1f}x"
    )
    print("expand_intervals_selftest: PASS")


if __name__ == "__main__":
    main()
