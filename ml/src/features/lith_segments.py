# -*- coding: utf-8 -*-
from __future__ import annotations
import numpy as np
import pandas as pd
from typing import Sequence


def add_lith_segment_features_one_well(
    g: pd.DataFrame,
    depth_col: str,
    lith_id_col: str,
    num_feats: Sequence[str],
) -> pd.DataFrame:
    g = g.sort_values(depth_col).reset_index(drop=True).copy()
    feature_columns = list(num_feats)

    # 确保数值列可数值化（仅在内存，不写回CSV）
    for f in feature_columns:
        g[f] = pd.to_numeric(g[f], errors="coerce")

    lith = g[lith_id_col].values
    n = len(g)

    seg_id = np.zeros(n, dtype=int)
    seg_len = np.zeros(n, dtype=int)
    pos_in_seg = np.zeros(n, dtype=float)
    is_boundary = np.zeros(n, dtype=int)

    s = 0
    seg = 0
    while s < n:
        e = s
        while e + 1 < n and lith[e+1] == lith[s]:
            e += 1

        seg_id[s:e+1] = seg
        L = e - s + 1
        seg_len[s:e+1] = L
        pos_in_seg[s:e+1] = 0.0 if L == 1 else np.linspace(0, 1, L)
        is_boundary[s] = 1
        is_boundary[e] = 1

        s = e + 1
        seg += 1

    g["seg_id"] = seg_id
    g["seg_len"] = seg_len
    g["pos_in_seg"] = pos_in_seg
    g["is_boundary"] = is_boundary

    seg_means = g.groupby("seg_id")[feature_columns].mean()
    for f in feature_columns:
        g[f"{f}_segmean"] = g["seg_id"].map(seg_means[f]).astype(float)

    return g


def apply_lith_segment_features(
    df: pd.DataFrame,
    well_col: str,
    depth_col: str,
    lith_id_col: str,
    num_feats: Sequence[str],
) -> pd.DataFrame:
    out = []
    for well, g in df.groupby(well_col, sort=False):
        out.append(add_lith_segment_features_one_well(g, depth_col, lith_id_col, num_feats))
    return pd.concat(out, ignore_index=True)
