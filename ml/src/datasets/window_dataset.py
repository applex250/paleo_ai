# -*- coding: utf-8 -*-
from __future__ import annotations

import pandas as pd
import torch
from torch.utils.data import Dataset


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
        return_seg_id: bool = False,      # NEW
        seg_id_col: str = "seg_id",       # NEW（如你用别的列名可改）
    ):
        """
        返回：
          - return_seg_id=False: (x_num, group_id, member_id, lith_id, y)
          - return_seg_id=True : (x_num, group_id, member_id, lith_id, seg_id, y)

        注意：window 不跨井；nonoverlap=True 时 stride=window
        """
        self.window = int(window)
        self.stride = int(window) if nonoverlap else int(stride)

        self.well_col = well_col
        self.depth_col = depth_col
        self.facies_col = facies_col
        self.x_num_cols = list(x_num_cols)

        self.return_seg_id = bool(return_seg_id)  # NEW
        self.seg_id_col = str(seg_id_col)         # NEW

        # 如果需要 seg_id，但 df 没有 seg_id 列，直接给清晰报错
        if self.return_seg_id and self.seg_id_col not in df.columns:
            raise RuntimeError(
                f"return_seg_id=True but '{self.seg_id_col}' not found in df. "
                f"Please enable lith segment features so df contains '{self.seg_id_col}'."
            )

        self.groups = {}
        self.starts = []

        group_cols = [self.well_col]
        if "scope_segment_id" in df.columns:
            group_cols.append("scope_segment_id")
        for key, g in df.groupby(group_cols, sort=False):
            well = key[0] if isinstance(key, tuple) else key
            segment = key[1] if isinstance(key, tuple) and len(key) > 1 else "full"
            sequence_key = f"{well}::{segment}"
            g = g.sort_values(self.depth_col).reset_index(drop=True)
            self.groups[sequence_key] = g
            n = len(g)
            if n < self.window:
                continue
            for s in range(0, n - self.window + 1, self.stride):
                self.starts.append((sequence_key, s))

    def __len__(self):
        return len(self.starts)

    def __getitem__(self, idx):
        well, s = self.starts[idx]
        g = self.groups[well].iloc[s : s + self.window]

        x_num = torch.tensor(g[self.x_num_cols].values, dtype=torch.float32)
        group_id  = torch.tensor(g["group_id"].values, dtype=torch.long)
        member_id = torch.tensor(g["member_id"].values, dtype=torch.long)
        lith_id   = torch.tensor(g["lith_id"].values, dtype=torch.long)
        y         = torch.tensor(g[self.facies_col].values, dtype=torch.long)

        if self.return_seg_id:
            seg_id = torch.tensor(g[self.seg_id_col].values, dtype=torch.long)
            return x_num, group_id, member_id, lith_id, seg_id, y

        return x_num, group_id, member_id, lith_id, y
