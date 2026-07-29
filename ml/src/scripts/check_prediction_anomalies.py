# -*- coding: utf-8 -*-
import os
import pandas as pd
import numpy as np

from src import config


def _require_columns(df: pd.DataFrame, cols: list[str], name: str):
    missing = [c for c in cols if c not in df.columns]
    if missing:
        raise ValueError(f"{name} 缺少必要列: {missing}")


def _load_adjacency_matrix(path: str) -> pd.DataFrame:
    adj = pd.read_csv(path, index_col=0, encoding="utf-8-sig")
    adj.index = adj.index.astype(int)
    adj.columns = adj.columns.astype(int)
    adj = adj.astype(int)
    return adj


def _estimate_step(depths: np.ndarray) -> float:
    depths = np.asarray(depths, dtype=float)
    if len(depths) <= 1:
        return float(getattr(config, "EXPECTED_STEP", 1.0))
    diffs = np.diff(depths)
    diffs = diffs[np.isfinite(diffs) & (diffs > 0)]
    if len(diffs) == 0:
        return float(getattr(config, "EXPECTED_STEP", 1.0))
    return float(np.median(diffs))


def _segment_ids_by_value(values: np.ndarray) -> np.ndarray:
    values = np.asarray(values)
    if len(values) == 0:
        return np.array([], dtype=int)

    seg = np.zeros(len(values), dtype=int)
    cur = 0
    for i in range(1, len(values)):
        if values[i] != values[i - 1]:
            cur += 1
        seg[i] = cur
    return seg


def _merge_flag_to_intervals(df: pd.DataFrame, flag_col: str, reason_name: str) -> list[dict]:
    """
    将某一种异常标记列（True/False）按井分别合并成区间
    输出字段仅：
    起始深度、结束深度、原因
    """
    rows = []

    for well, g in df.groupby(config.WELL_COL, sort=False):
        g = g.sort_values(config.DEPTH_COL).copy()

        start_depth = None
        end_depth = None

        for _, row in g.iterrows():
            is_bad = bool(row[flag_col])
            depth = float(row[config.DEPTH_COL])

            if is_bad:
                if start_depth is None:
                    start_depth = depth
                    end_depth = depth
                else:
                    end_depth = depth
            else:
                if start_depth is not None:
                    rows.append({
                        "起始深度": start_depth,
                        "结束深度": end_depth,
                        "原因": reason_name,
                    })
                    start_depth = None
                    end_depth = None

        if start_depth is not None:
            rows.append({
                "起始深度": start_depth,
                "结束深度": end_depth,
                "原因": reason_name,
            })

    return rows


def _check_jump_flags(df: pd.DataFrame, adj: pd.DataFrame) -> pd.Series:
    """
    跳相检查：
    若相邻两点类别变化且邻接矩阵不允许，则边界两侧点都标记为 True
    """
    pred_col = config.PRED_COL
    jump_flag = pd.Series(False, index=df.index)

    for well, g in df.groupby(config.WELL_COL, sort=False):
        g = g.sort_values(config.DEPTH_COL)
        idxs = g.index.to_list()
        preds = g[pred_col].astype(int).values

        for i in range(1, len(g)):
            a = int(preds[i - 1])
            b = int(preds[i])

            if a == b:
                continue

            if (a not in adj.index) or (b not in adj.columns):
                raise ValueError(f"邻接矩阵中缺少类别 ({a}, {b}) 的定义")

            allowed = int(adj.loc[a, b])
            if allowed == 0:
                jump_flag.loc[idxs[i - 1]] = True
                jump_flag.loc[idxs[i]] = True

    return jump_flag


def _check_thin_layer_flags(df: pd.DataFrame) -> pd.Series:
    """
    薄层检查：
    连续相同类别的一整段，若厚度 < 阈值，则整段标记为 True
    """
    pred_col = config.PRED_COL
    threshold = float(config.THIN_LAYER_THRESHOLD)
    thin_flag = pd.Series(False, index=df.index)

    for well, g in df.groupby(config.WELL_COL, sort=False):
        g = g.sort_values(config.DEPTH_COL).copy()
        depths = pd.to_numeric(g[config.DEPTH_COL], errors="raise").astype(float).values
        preds = pd.to_numeric(g[pred_col], errors="raise").astype(int).values

        step = _estimate_step(depths)
        seg_ids = _segment_ids_by_value(preds)
        g["_seg_id_local"] = seg_ids

        for _, gs in g.groupby("_seg_id_local", sort=False):
            seg_idxs = gs.index.to_list()
            seg_depths = pd.to_numeric(gs[config.DEPTH_COL], errors="raise").astype(float).values

            if len(seg_depths) == 1:
                thickness = step
            else:
                thickness = float(seg_depths.max() - seg_depths.min() + step)

            if thickness < threshold:
                thin_flag.loc[seg_idxs] = True

    return thin_flag


def _check_low_confidence_flags(df: pd.DataFrame) -> pd.Series:
    """
    低置信度检查：
    置信度 < 阈值，则标记为 True
    """
    conf = pd.to_numeric(df["预测置信度"], errors="raise").astype(float)
    threshold = float(config.CONFIDENCE_THRESHOLD)
    return conf < threshold


def main():
    os.makedirs(config.RUN_DIR, exist_ok=True)

    print("ANOMALY_INPUT_CSV:", config.ANOMALY_INPUT_CSV)
    print("ADJ_MATRIX_CSV:", config.ADJ_MATRIX_CSV)
    print("THIN_LAYER_THRESHOLD:", config.THIN_LAYER_THRESHOLD)
    print("CONFIDENCE_THRESHOLD:", config.CONFIDENCE_THRESHOLD)

    df = pd.read_csv(config.ANOMALY_INPUT_CSV, encoding="utf-8-sig")
    _require_columns(
        df,
        [
            config.DEPTH_COL,
            config.WELL_COL,
            config.PRED_COL,
            "预测置信度",
        ],
        "异常检查输入表"
    )

    df = df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
    df[config.DEPTH_COL] = pd.to_numeric(df[config.DEPTH_COL], errors="raise").astype(float)
    df[config.PRED_COL] = pd.to_numeric(df[config.PRED_COL], errors="raise").astype(int)
    df["预测置信度"] = pd.to_numeric(df["预测置信度"], errors="raise").astype(float)

    # 1) 跳相
    adj = _load_adjacency_matrix(config.ADJ_MATRIX_CSV)
    df["_flag_jump"] = _check_jump_flags(df, adj)

    # 2) 薄层
    df["_flag_thin"] = _check_thin_layer_flags(df)

    # 3) 低置信度
    df["_flag_lowconf"] = _check_low_confidence_flags(df)

    # 分别按原因合并区间
    rows = []
    rows.extend(_merge_flag_to_intervals(df, "_flag_jump", "跳相"))
    rows.extend(_merge_flag_to_intervals(df, "_flag_thin", "薄层"))
    rows.extend(_merge_flag_to_intervals(df, "_flag_lowconf", "置信度低"))

    out = pd.DataFrame(rows, columns=["起始深度", "结束深度", "原因"])
    out = out.sort_values(["起始深度", "结束深度", "原因"]).reset_index(drop=True)

    out.to_csv(config.OUT_ANOMALY_INTERVAL_CSV, index=False, encoding="utf-8-sig")

    print("Saved interval anomalies ->", config.OUT_ANOMALY_INTERVAL_CSV)
    print("\nPreview:")
    print(out.head(30))
    print("ANOMALY_CHECK_SUCCESS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())