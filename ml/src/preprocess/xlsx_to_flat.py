# -*- coding: utf-8 -*-
"""
C0 - 多 sheet 单井 xlsx → 扁平深度点表 (flat CSV)

输入：一个 xlsx，含 sheet：
  - 测井曲线   (点列：井号, 深度, 以及曲线列)
  - 岩性道     (区间：顶深, 底深, 岩性)
  - 地层单位道 (区间：道名∈{组,段}, 层号, 顶深, 底深)
  - 文本道     (区间：道名=微相, 文本, 顶深, 底深)

输出：单井 flat csv，列：
  深度, 井号, 组, 段, 岩性, 微相, <TARGET_CURVES...>

关键策略（与方案一致）：
  - 曲线列头已由上游 merge 工具统一，C0 按 TARGET_CURVES 直接取列；
    目标列不存在 → 整列置 0（warning）。
  - -9999 / 哨兵空值 → NaN（留给 C1 修噪）。
  - 区间展开：[顶深, 底深)，相邻区间无缝；用 searchsorted 在排序后的顶深上定位。
  - 默认丢弃无微相的深度行（保证训练无 -1）；可由 keep_unlabeled 控制。
  - 井号以「测井曲线」表为准；与其它 sheet 冲突时 warning。
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import List, Optional, Sequence

import numpy as np
import pandas as pd

from .safe_paths import assert_within_root, sanitize_filename

log = logging.getLogger(__name__)

# ---------- 可调常量（与 config 对齐，函数内可被参数覆盖） ----------
DEFAULT_TARGET_CURVES: List[str] = ["GR", "RXO", "RT", "TNPL"]
SENTINEL_NULL_VALUES = (-9999, -9999.0, -999, "")   # 视作空值的哨兵
DEPTH_COL = "深度"
WELL_COL = "井号"

SHEET_CURVES = "测井曲线"
SHEET_LITH = "岩性道"
SHEET_STRAT = "地层单位道"
SHEET_TEXT = "文本道"


# ============================================================
# 工具：区间 → 点列展开
# ============================================================

def expand_intervals(depth: np.ndarray, intervals: pd.DataFrame,
                     top_col: str = "顶深", bot_col: str = "底深",
                     value_col: str = "岩性") -> np.ndarray:
    """把区间表展开成与 depth 等长的点列（object 数组，未命中=None）。

    约定 [top, bot) 半开区间；相邻区间无缝隙时覆盖全部 depth。
    intervals 允许乱序、允许重叠（取 top<=depth 的最后一条）。
    """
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

    # 每个深度点：找最后一条 top<=depth（searchsorted），再向量化校验是否落在区间内。
    idx = np.searchsorted(tops, depth, side="right") - 1
    out = np.full(len(depth), None, dtype=object)
    mask = idx >= 0
    if not mask.any():
        return out
    cand = idx[mask]  # 候选区间下标（仅 depth 点）
    hit = (depth[mask] >= tops[cand]) & (depth[mask] <= bots[cand])
    out_positions = np.where(mask)[0][hit]
    out[out_positions] = vals[cand[hit]]
    return out


# ============================================================
# 单文件处理
# ============================================================

def _normalize_nulls(df: pd.DataFrame, cols: Sequence[str]) -> pd.DataFrame:
    """把哨兵空值替换成 NaN。"""
    df = df.copy()
    for c in cols:
        if c in df.columns:
            df[c] = df[c].replace(list(SENTINEL_NULL_VALUES), np.nan)
    return df


def _resolve_sheet_name(sheet_names: Sequence[str], base_name: str) -> str | None:
    """兼容平台允许的「分类名+井号后缀」Sheet 命名。"""
    exact = [name for name in sheet_names if str(name).strip() == base_name]
    if exact:
        return exact[0]
    prefixed = [
        name for name in sheet_names
        if str(name).strip().startswith(base_name) and len(str(name).strip()) > len(base_name)
    ]
    if len(prefixed) > 1:
        raise ValueError(f"存在多个「{base_name}」分类 sheet: {prefixed}")
    return prefixed[0] if prefixed else None


def flatten_one_well(
    xlsx_path: str | Path,
    target_curves: Sequence[str] = DEFAULT_TARGET_CURVES,
    *,
    keep_unlabeled: bool = False,
    facies_dao_name: str = "微相",
    require_curves: bool = False,
    formation_group: str | None = None,
) -> pd.DataFrame:
    """读一个单井 xlsx，返回扁平点表 DataFrame。

    返回列顺序：深度, 井号, 组, 段, 岩性, 微相, <target_curves...>
    """
    xlsx_path = Path(xlsx_path)
    xl = pd.ExcelFile(xlsx_path)
    sheets = {
        base: _resolve_sheet_name(xl.sheet_names, base)
        for base in (SHEET_CURVES, SHEET_LITH, SHEET_STRAT, SHEET_TEXT)
    }

    # 1) 主表：测井曲线
    if sheets[SHEET_CURVES] is None:
        raise ValueError(f"{xlsx_path.name}: 缺少 sheet「{SHEET_CURVES}」")
    curves = pd.read_excel(xl, sheet_name=sheets[SHEET_CURVES])
    if DEPTH_COL not in curves.columns:
        raise ValueError(f"{xlsx_path.name}: 「{SHEET_CURVES}」缺少「{DEPTH_COL}」列")

    curves[DEPTH_COL] = pd.to_numeric(curves[DEPTH_COL], errors="coerce")
    curves = curves.dropna(subset=[DEPTH_COL]).sort_values(DEPTH_COL).reset_index(drop=True)
    depth = curves[DEPTH_COL].to_numpy(dtype=float)

    # 井号：以测井曲线为准
    if WELL_COL in curves.columns:
        well_id = str(curves[WELL_COL].dropna().iloc[0]) if curves[WELL_COL].notna().any() else xlsx_path.stem
    else:
        well_id = xlsx_path.stem

    # 2) 曲线：按名直取，缺失置 0
    flat = pd.DataFrame({DEPTH_COL: depth})
    flat[WELL_COL] = well_id
    for c in target_curves:
        if c in curves.columns:
            flat[c] = pd.to_numeric(curves[c], errors="coerce").to_numpy()
        else:
            if require_curves:
                raise ValueError(f"{xlsx_path.name}: 训练特征缺少曲线列「{c}」")
            flat[c] = 0.0
            log.warning("井 %s: 缺曲线列「%s」，已置 0", well_id, c)
    # 哨兵空值 → NaN
    flat = _normalize_nulls(flat, target_curves)

    # 3) 岩性（区间）
    lith = None
    if sheets[SHEET_LITH] is not None:
        lith = pd.read_excel(xl, sheet_name=sheets[SHEET_LITH])
        flat["岩性"] = expand_intervals(depth, lith, value_col="岩性")
    else:
        flat["岩性"] = None
        log.warning("井 %s: 缺 sheet「%s」，岩性置空", well_id, SHEET_LITH)

    # 4) 组 / 段（地层单位道）
    strat = None
    if sheets[SHEET_STRAT] is not None:
        strat = pd.read_excel(xl, sheet_name=sheets[SHEET_STRAT])
    for tag in ("组", "段"):
        if strat is not None and "道名" in strat.columns:
            sub = strat[strat["道名"].astype(str).str.strip() == tag]
            flat[tag] = expand_intervals(depth, sub, value_col="层号")
        else:
            flat[tag] = None
            log.warning("井 %s: 无法展开「%s」", well_id, tag)

    # 5) 微相（文本道，道名=微相）
    text = None
    if sheets[SHEET_TEXT] is not None:
        text = pd.read_excel(xl, sheet_name=sheets[SHEET_TEXT])
    xl.close()
    if text is not None and "道名" in text.columns:
        sub = text[text["道名"].astype(str).str.strip() == facies_dao_name]
        flat["微相"] = expand_intervals(depth, sub, value_col="文本")
    else:
        flat["微相"] = None
        log.warning("井 %s: 无法展开「微相」", well_id)

    # 训练/推理范围限定为一个地层组。组值已按地层区间展开到深度点。
    selected_group = str(formation_group or "").strip()
    if selected_group:
        flat = flat[flat["组"].astype(str).str.strip() == selected_group].reset_index(drop=True)
        if flat.empty:
            raise ValueError(f"{xlsx_path.name}: 不存在地层组「{selected_group}」或该组与测井曲线无交集")

    # 井号冲突检查
    if lith is not None and WELL_COL in lith.columns:
        lith_wells = set(lith[WELL_COL].dropna().astype(str).unique())
        if lith_wells and well_id not in lith_wells:
            log.warning("井 %s: 「测井曲线」井号与「岩性道」(%s) 不一致",
                        well_id, sorted(lith_wells))

    # 6) 默认丢弃无微相行
    n_before = len(flat)
    if not keep_unlabeled and "微相" in flat.columns:
        flat = flat[flat["微相"].notna()].reset_index(drop=True)
    n_drop = n_before - len(flat)
    if n_drop:
        log.info("井 %s: 丢弃无微相行 %d / %d（保留 %d）", well_id, n_drop, n_before, len(flat))

    # 目标组可能重复出现，微相标注也可能存在空档。生成连续序列 ID，后续去噪和切窗不得跨越断点。
    if selected_group and len(flat):
        depths = pd.to_numeric(flat[DEPTH_COL], errors="coerce")
        positive = depths.diff()
        positive = positive[positive > 0]
        step = float(positive.median()) if len(positive) else float("nan")
        threshold = step * 1.5 + 1e-9 if np.isfinite(step) else float("inf")
        breaks = depths.diff().isna() | (depths.diff() <= 0) | (depths.diff() > threshold)
        flat["scope_segment_id"] = [f"{well_id}:{int(x)}" for x in breaks.cumsum().astype(int)]

    # 组/段/岩性 文本空值填「未知」（避免训练 check_no_text_nan 报错；词表会给独立 ID）
    for c in ("组", "段", "岩性"):
        if c in flat.columns:
            flat[c] = flat[c].where(flat[c].notna(), "未知")

    # 列顺序
    col_order = [DEPTH_COL, WELL_COL, "组", "段", "岩性", "微相"] + list(target_curves)
    if "scope_segment_id" in flat.columns:
        col_order.append("scope_segment_id")
    return flat[col_order]


# ============================================================
# 目录批处理
# ============================================================

def flatten_folder(
    in_dir: str | Path,
    out_dir: str | Path,
    target_curves: Sequence[str] = DEFAULT_TARGET_CURVES,
    *,
    keep_unlabeled: bool = False,
    require_curves: bool = False,
    formation_group: str | None = None,
) -> pd.DataFrame:
    """批量展平 in_dir 下所有 *.xlsx，每口井写一个 csv 到 out_dir。

    返回汇总报告 DataFrame（每井一行：井号, 行数, 深度范围, 各曲线有效率, 微相类别数）。
    """
    in_dir = Path(in_dir)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    files = sorted([p for p in in_dir.glob("*.xlsx") if not p.name.startswith("~$")])
    log.info("C0 flatten: 发现 %d 个 xlsx 于 %s", len(files), in_dir)
    reports = []

    for idx, p in enumerate(files):
        try:
            flat = flatten_one_well(
                p,
                target_curves,
                keep_unlabeled=keep_unlabeled,
                require_curves=require_curves,
                formation_group=formation_group,
            )
            # 输出文件名只来自可信来源（输入快照文件名），井号仅作为业务字段写入内容与汇总报告，
            # 绝不进入磁盘文件名（plan §5.2.2 / §5.2.4）。
            well = str(flat[WELL_COL].iloc[0]) if len(flat) else p.stem
            name_token = sanitize_filename(p.stem, fallback=f"well_{idx:03d}")
            out_csv = assert_within_root(out_dir, out_dir / f"{name_token}.csv")
            flat.to_csv(out_csv, index=False, encoding="utf-8-sig")

            row = {
                "file": p.name, "well": well, "out_csv": out_csv.name,
                "rows": len(flat),
                "depth_min": float(flat[DEPTH_COL].min()) if len(flat) else float("nan"),
                "depth_max": float(flat[DEPTH_COL].max()) if len(flat) else float("nan"),
                "微相类别数": flat["微相"].nunique() if len(flat) else 0,
                "岩性类别数": flat["岩性"].nunique() if len(flat) else 0,
            }
            for c in target_curves:
                if c in flat.columns:
                    valid = pd.to_numeric(flat[c], errors="coerce").notna()
                    row[f"{c}_有效率"] = float(valid.mean()) if len(flat) else 0.0
            reports.append(row)
            log.info("  [OK] %s -> %s (%d rows)", p.name, out_csv.name, len(flat))
        except Exception as e:  # noqa: BLE001
            log.error("  [FAIL] %s : %r", p.name, e)
            reports.append({"file": p.name, "well": p.stem, "out_csv": None,
                            "rows": 0, "error": repr(e)})

    rep = pd.DataFrame(reports)
    rep_csv = out_dir / "flatten_summary.csv"
    rep.to_csv(rep_csv, index=False, encoding="utf-8-sig")
    log.info("C0 flatten 汇总: %s", rep_csv)
    return rep


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    import sys
    src = sys.argv[1] if len(sys.argv) > 1 else "data/raw_xlsx"
    dst = sys.argv[2] if len(sys.argv) > 2 else "data/flat"
    flatten_folder(src, dst)
