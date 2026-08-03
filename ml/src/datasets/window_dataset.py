# -*- coding: utf-8 -*-
"""
滑动窗口数据集（plan §10.1 优化）。

优化要点：
- __init__ 阶段把每个 sequence 的所需列转为连续 NumPy 数组（float32 / int64）。
- __getitem__ 不再执行 pandas .iloc / 列选择 / dtype 转换，只对预计算数组做切片 +
  torch.from_numpy（零拷贝视图，DataLoader collate 时再拷贝）。
- 窗口不跨井、不跨 scope_segment（深度断点），与旧实现一致。
- legacy=True 保留旧 .iloc 路径，供「新旧逐元素一致性测试」比对。
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import torch
from torch.utils.data import Dataset

# __getitem__ 需要的固定列（调用方须先在 df 中备齐）
_FIXED_INT_COLS = ("group_id", "member_id", "lith_id")


class WellWindowDataset(Dataset):
    def __init__(
        self,
        df: pd.DataFrame,
        *,
        well_col: str,
        depth_col: str,
        facies_col: str,
        x_num_cols,
        window: int,
        stride: int,
        nonoverlap: bool,
        return_seg_id: bool = False,
        seg_id_col: str = "seg_id",
        legacy: bool = False,
    ):
        """
        返回：
          - return_seg_id=False: (x_num, group_id, member_id, lith_id, y)
          - return_seg_id=True : (x_num, group_id, member_id, lith_id, seg_id, y)

        注意：window 不跨井；nonoverlap=True 时 stride=window。legacy=True 走旧 .iloc 路径。
        """
        self.window = int(window)
        self.stride = int(window) if nonoverlap else int(stride)

        self.well_col = well_col
        self.depth_col = depth_col
        self.facies_col = facies_col
        self.x_num_cols = list(x_num_cols)

        self.return_seg_id = bool(return_seg_id)
        self.seg_id_col = str(seg_id_col)
        self.legacy = bool(legacy)

        if self.return_seg_id and self.seg_id_col not in df.columns:
            raise RuntimeError(
                f"return_seg_id=True but '{self.seg_id_col}' not found in df. "
                f"Please enable lith segment features so df contains '{self.seg_id_col}'."
            )

        self.groups: dict = {}
        self.starts: list = []

        group_cols = [self.well_col]
        if "scope_segment_id" in df.columns:
            group_cols.append("scope_segment_id")
        for key, g in df.groupby(group_cols, sort=False):
            well = key[0] if isinstance(key, tuple) else key
            segment = key[1] if isinstance(key, tuple) and len(key) > 1 else "full"
            sequence_key = f"{well}::{segment}"
            g = g.sort_values(self.depth_col).reset_index(drop=True)
            self.groups[sequence_key] = self._materialize(g)
            n = len(g)
            if n < self.window:
                continue
            for s in range(0, n - self.window + 1, self.stride):
                self.starts.append((sequence_key, s))

    def _materialize(self, g: pd.DataFrame):
        """把一个 sequence 的所需列预计算为连续 NumPy 数组（legacy 时保留 DataFrame）。"""
        if self.legacy:
            return g
        arrs = {
            "x_num": np.ascontiguousarray(g[self.x_num_cols].to_numpy(dtype=np.float32)),
            "facies": np.ascontiguousarray(g[self.facies_col].to_numpy(dtype=np.int64)),
        }
        for c in _FIXED_INT_COLS:
            if c in g.columns:
                arrs[c] = np.ascontiguousarray(g[c].to_numpy(dtype=np.int64))
        if self.return_seg_id and self.seg_id_col in g.columns:
            arrs["seg_id"] = np.ascontiguousarray(g[self.seg_id_col].to_numpy(dtype=np.int64))
        return arrs

    def __len__(self):
        return len(self.starts)

    def __getitem__(self, idx):
        well, s = self.starts[idx]
        e = s + self.window
        if self.legacy:
            # 旧路径：pandas .iloc + 列选择 + dtype 转换（保留用于一致性比对）。
            g = self.groups[well].iloc[s:e]
            x_num = torch.tensor(g[self.x_num_cols].to_numpy(), dtype=torch.float32)
            group_id = torch.tensor(g["group_id"].to_numpy(), dtype=torch.long)
            member_id = torch.tensor(g["member_id"].to_numpy(), dtype=torch.long)
            lith_id = torch.tensor(g["lith_id"].to_numpy(), dtype=torch.long)
            y = torch.tensor(g[self.facies_col].to_numpy(), dtype=torch.long)
            if self.return_seg_id:
                seg_id = torch.tensor(g[self.seg_id_col].to_numpy(), dtype=torch.long)
                return x_num, group_id, member_id, lith_id, seg_id, y
            return x_num, group_id, member_id, lith_id, y

        a = self.groups[well]
        x_num = torch.from_numpy(a["x_num"][s:e])
        group_id = torch.from_numpy(a["group_id"][s:e])
        member_id = torch.from_numpy(a["member_id"][s:e])
        lith_id = torch.from_numpy(a["lith_id"][s:e])
        y = torch.from_numpy(a["facies"][s:e])
        if self.return_seg_id:
            seg_id = torch.from_numpy(a["seg_id"][s:e])
            return x_num, group_id, member_id, lith_id, seg_id, y
        return x_num, group_id, member_id, lith_id, y
