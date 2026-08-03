# -*- coding: utf-8 -*-
"""
阶段六 WellWindowDataset 优化自测（plan §10.1/§10.5）：
1. 新（预计算数组）vs 旧（.iloc）逐元素一致（含 return_seg_id 路径）。
2. samples/s 前后对比（单进程 DataLoader，报告加速比）。

运行：python ml/window_dataset_perf_selftest.py
"""
from __future__ import annotations

import time

import numpy as np
import pandas as pd
import torch
from torch.utils.data import DataLoader

from src.datasets.window_dataset import WellWindowDataset


def build_frame() -> pd.DataFrame:
    parts = []
    rng = np.random.RandomState(7)
    for w in range(3):
        for seg in range(2):
            n = 1500
            parts.append(
                pd.DataFrame(
                    {
                        "井号": f"W{w}",
                        "scope_segment_id": f"W{w}:{seg}",
                        "深度": np.arange(n) * 0.125 + 1000.0,
                        "GR": (rng.randn(n) * 20 + 60).astype("float32"),
                        "group_id": 0,
                        "member_id": 0,
                        "lith_id": np.arange(n) % 5,
                        "微相": np.arange(n) % 7,
                        "seg_id": np.arange(n) % 3,
                    }
                )
            )
    return pd.concat(parts, ignore_index=True)


def bench(ds) -> float:
    loader = DataLoader(ds, batch_size=128, shuffle=False, num_workers=0)
    next(iter(loader))  # warmup
    t0 = time.perf_counter()
    for _batch in loader:
        pass
    dt = time.perf_counter() - t0
    return len(ds) / dt if dt > 0 else float("inf")


def main() -> None:
    frame = build_frame()
    common = dict(
        well_col="井号",
        depth_col="深度",
        facies_col="微相",
        x_num_cols=["GR"],
        window=128,
        stride=64,
        nonoverlap=False,
    )

    # ---- 1. 逐元素一致性（含 seg_id）----
    legacy = WellWindowDataset(frame, return_seg_id=True, legacy=True, **common)
    fast = WellWindowDataset(frame, return_seg_id=True, legacy=False, **common)
    assert len(legacy) == len(fast), f"窗口数不一致 {len(legacy)} vs {len(fast)}"
    for i in range(len(fast)):
        lo = legacy[i]
        fa = fast[i]
        assert len(lo) == len(fa)
        for a, b in zip(lo, fa):
            assert torch.equal(a, b), f"第 {i} 个窗口不一致：{a.shape} vs {b.shape}"
    # 也校验 return_seg_id=False 路径
    legacy2 = WellWindowDataset(frame, legacy=True, **common)
    fast2 = WellWindowDataset(frame, legacy=False, **common)
    for i in range(len(fast2)):
        lo = legacy2[i]
        fa = fast2[i]
        for a, b in zip(lo, fa):
            assert torch.equal(a, b)
    print(f"[window_dataset] 新旧逐元素一致：{len(fast)} 个窗口全部相等 [OK]")

    # ---- 2. samples/s 前后对比 ----
    legacy_sps = bench(legacy2)
    fast_sps = bench(fast2)
    ratio = fast_sps / legacy_sps if legacy_sps > 0 else float("inf")
    print(
        f"[window_dataset] samples/s：旧(.iloc)={legacy_sps:,.0f}  新(数组)={fast_sps:,.0f}"
        f"  加速比={ratio:.2f}x"
    )
    assert fast_sps >= legacy_sps, "新实现不应慢于旧实现"
    print("window_dataset_perf_selftest: PASS")


if __name__ == "__main__":
    main()
