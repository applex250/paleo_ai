# -*- coding: utf-8 -*-
"""
阶段七 预测聚合向量化自测（plan §11.2）：np.add.at(float32) 与旧双循环(float64)
逐点等价（覆盖计数/truths 精确一致；argmax/max 在容差内），并报告加速比。

运行：python ml/predict_aggregate_selftest.py
"""
from __future__ import annotations

import time

import numpy as np

from platform_pipeline import _accumulate_into, _accumulate_into_loop


def main() -> None:
    rng = np.random.RandomState(42)
    N_POINTS = 1000
    K = 35
    B, W = 64, 128
    # 随机深度点下标（模拟重叠滑窗覆盖），保证每个点被多次覆盖
    gids = rng.randint(0, N_POINTS, size=(B, W)).astype(np.int64)
    probs = rng.rand(B, W, K).astype(np.float32)
    y = rng.randint(0, K, size=(B, W)).astype(np.int64)

    # 向量化（float32）
    ps_v = np.zeros((N_POINTS, K), dtype=np.float32)
    c_v = np.zeros(N_POINTS, dtype=np.int64)
    t_v = np.full(N_POINTS, -1, dtype=np.int64)
    _accumulate_into(ps_v, c_v, t_v, probs, gids, y)

    # 旧循环（float64 参考）
    ps_l = np.zeros((N_POINTS, K), dtype=np.float64)
    c_l = np.zeros(N_POINTS, dtype=np.int64)
    t_l = np.full(N_POINTS, -1, dtype=np.int64)
    _accumulate_into_loop(ps_l, c_l, t_l, probs, gids, y)

    # 覆盖计数必须精确一致
    assert np.array_equal(c_v, c_l), "覆盖计数必须一致"
    # truths 必须精确一致（最后出现者覆盖）
    assert np.array_equal(t_v, t_l), "truths 必须一致"

    covered = c_v > 0
    avg_v = ps_v[covered] / np.maximum(c_v[covered, None], 1)
    avg_l = ps_l[covered] / np.maximum(c_l[covered, None], 1)
    # argmax 在 float32 容差内一致
    assert np.array_equal(avg_v.argmax(1), avg_l.argmax(1)), "argmax 应在 float32 容差内一致"
    # max 概率在容差内
    assert np.allclose(avg_v.max(1), avg_l.max(1), atol=1e-3), "max 概率应在容差内"

    # 性能对比
    def bench_vec() -> float:
        ps = np.zeros((N_POINTS, K), dtype=np.float32)
        c = np.zeros(N_POINTS, dtype=np.int64)
        t = np.full(N_POINTS, -1, dtype=np.int64)
        t0 = time.perf_counter()
        for _ in range(5):
            _accumulate_into(ps, c, t, probs, gids, y)
        return time.perf_counter() - t0

    def bench_loop() -> float:
        ps = np.zeros((N_POINTS, K), dtype=np.float64)
        c = np.zeros(N_POINTS, dtype=np.int64)
        t = np.full(N_POINTS, -1, dtype=np.int64)
        t0 = time.perf_counter()
        for _ in range(5):
            _accumulate_into_loop(ps, c, t, probs, gids, y)
        return time.perf_counter() - t0

    dt_v = bench_vec()
    dt_l = bench_loop()
    print(
        f"[predict_aggregate] 向量化 {dt_v/5*1000:.2f}ms vs 循环 {dt_l/5*1000:.2f}ms"
        f"，加速 {dt_l/dt_v:.1f}x；覆盖点 {int(covered.sum())}/{N_POINTS}"
    )
    print("predict_aggregate_selftest: PASS")


if __name__ == "__main__":
    main()
