# -*- coding: utf-8 -*-
from __future__ import annotations
from dataclasses import dataclass
from typing import Dict, Any, List, Optional, Tuple
import pandas as pd
import numpy as np


@dataclass
class Schema:
    depth_col: str
    group_col: str
    member_col: str
    well_col: str
    lith_col: str
    facies_col: str
    num_feats: List[str]


def _coerce_numeric(series: pd.Series) -> pd.Series:
    return pd.to_numeric(series, errors="coerce")


def check_required_columns(df: pd.DataFrame, schema: Schema, name: str):
    required = [
        schema.depth_col, schema.group_col, schema.member_col, schema.well_col,
        schema.lith_col, schema.facies_col
    ] + schema.num_feats
    missing = [c for c in required if c not in df.columns]
    if missing:
        raise ValueError(f"[{name}] 缺少必要列: {missing}")


def check_no_text_nan(df: pd.DataFrame, schema: Schema, name: str, max_rows: int = 5):
    text_cols = [schema.group_col, schema.member_col, schema.well_col, schema.lith_col]
    bad = [c for c in text_cols if df[c].isna().any()]
    if bad:
        ex = df.loc[df[bad].isna().any(axis=1),
                    [schema.well_col, schema.depth_col] + bad].head(max_rows)
        raise ValueError(f"[{name}] 文本列存在 NaN: {bad}\n示例:\n{ex}")


def check_numeric_columns(df: pd.DataFrame, schema: Schema, name: str, strict_no_nan: bool, max_rows: int = 5):
    # depth
    d = _coerce_numeric(df[schema.depth_col])
    if d.isna().any():
        ex = df.loc[d.isna(), [schema.well_col, schema.depth_col]].head(max_rows)
        raise ValueError(f"[{name}] 深度列存在非数值/NaN\n示例:\n{ex}")

    # curves
    bad_cols = []
    examples = {}
    for c in schema.num_feats:
        x = _coerce_numeric(df[c])
        if x.isna().any():
            bad_cols.append(c)
            examples[c] = df.loc[x.isna(), [schema.well_col, schema.depth_col, c]].head(min(3, max_rows))
    if strict_no_nan and bad_cols:
        msg = [f"[{name}] 数值列存在 NaN/非数值（严格模式直接退出）: {bad_cols}"]
        for c in bad_cols[:5]:
            msg.append(f"\n列 {c} 示例:\n{examples[c]}")
        raise ValueError("\n".join(msg))


def check_facies_labels(df: pd.DataFrame, schema: Schema, name: str, ignore_label: int, max_rows: int = 5):
    y = _coerce_numeric(df[schema.facies_col])
    if y.isna().any():
        ex = df.loc[y.isna(), [schema.well_col, schema.depth_col, schema.facies_col]].head(max_rows)
        raise ValueError(f"[{name}] 沉积相列存在 NaN/非数值\n示例:\n{ex}")

    # -1 检查（你之前就因 -1 触发过 CUDA assert）
    yi = y.astype(int)
    if (yi == ignore_label).any():
        ex = df.loc[yi == ignore_label, [schema.well_col, schema.depth_col, schema.facies_col]].head(max_rows)
        raise ValueError(f"[{name}] 发现 IGNORE_LABEL={ignore_label}（请先剔除或改策略）\n示例:\n{ex}")

    # 整数性检查（例如 3.2）
    frac = np.abs(y.values - np.round(y.values))
    if np.any(frac > 1e-6):
        mask = frac > 1e-6
        ex = df.loc[mask, [schema.well_col, schema.depth_col, schema.facies_col]].head(max_rows)
        raise ValueError(f"[{name}] 沉积相标签不是整数\n示例:\n{ex}")


def check_depth_sequence(df: pd.DataFrame, schema: Schema, name: str, window: int,
                         expected_step: Optional[float], step_tol: float) -> Dict[str, Any]:
    warnings = []
    short_wells = []
    step_median = {}

    for well, g in df.groupby(schema.well_col, sort=False):
        g = g.sort_values(schema.depth_col)
        d = _coerce_numeric(g[schema.depth_col]).values
        if len(d) < window:
            short_wells.append((str(well), int(len(d))))
            continue

        dd = np.diff(d)
        if np.any(dd < 0):
            raise ValueError(f"[{name}] 井 {well} 深度不是升序（请按井号+深度排序）")

        dup_ratio = float((dd == 0).mean()) if len(dd) > 0 else 0.0
        if dup_ratio > 0.01:
            raise ValueError(f"[{name}] 井 {well} 重复深度过多 dup_ratio={dup_ratio:.4f}")

        if expected_step is not None and len(dd) > 0:
            med = float(np.median(dd))
            step_median[str(well)] = med
            if abs(med - expected_step) > step_tol:
                warnings.append(f"[{name}] well={well} depth_step_median={med:.4f} != expected {expected_step}")

    return {"warnings": warnings, "short_wells": short_wells, "step_median": step_median}


def check_train_val_split(train_df: pd.DataFrame, val_df: pd.DataFrame, schema: Schema,
                          forbid_well_overlap: bool, require_train_covers_val: bool) -> Dict[str, Any]:
    tr_wells = set(train_df[schema.well_col].astype(str).unique())
    va_wells = set(val_df[schema.well_col].astype(str).unique())
    overlap = tr_wells & va_wells
    if forbid_well_overlap and overlap:
        raise ValueError(f"[SPLIT] Train/Val 井号重叠（疑似泄露）: {sorted(list(overlap))}")

    if require_train_covers_val:
        tr_cls = set(_coerce_numeric(train_df[schema.facies_col]).astype(int).unique().tolist())
        va_cls = set(_coerce_numeric(val_df[schema.facies_col]).astype(int).unique().tolist())
        unseen = va_cls - tr_cls
        if unseen:
            raise ValueError(f"[LABEL] VAL 出现 TRAIN 未见类别: {sorted(list(unseen))}")

    return {"overlap_wells": sorted(list(overlap))}
