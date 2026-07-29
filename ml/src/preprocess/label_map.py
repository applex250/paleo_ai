# -*- coding: utf-8 -*-
"""
C3 - 岩性归一化 + 微相文本 → 整数标签

- 岩性：NaN / "" / 空格 / "未定名" → "未知"
- 微相：按 FACIES_MAP 映射为整数；未映射 → -1，随后默认【丢弃 -1 行】
- 曲线列原样透传，不做任何处理。

FACIES_MAP 由 config 提供。若未配置，会自动扫描全部微相文本按出现顺序编号，
并把生成的映射写盘（供人工确认后回填到 config）。
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Dict, Optional

import pandas as pd

log = logging.getLogger(__name__)

LITHO_COL = "岩性"
FACIES_COL = "微相"


def normalize_lithology(x):
    if pd.isna(x):
        return "未知"
    s = str(x).strip()
    if s == "" or s == "未定名":
        return "未知"
    return s


def map_facies(in_csv: str | Path, out_csv: str | Path,
               facies_map: Optional[Dict[str, int]] = None,
               *, drop_unlabeled: bool = True) -> tuple[pd.DataFrame, Dict[str, int]]:
    in_csv, out_csv = Path(in_csv), Path(out_csv)
    df = pd.read_csv(in_csv, encoding="utf-8-sig")
    n0 = len(df)

    # 岩性归一化
    if LITHO_COL in df.columns:
        df[LITHO_COL] = df[LITHO_COL].apply(normalize_lithology)

    # 微相映射
    if FACIES_COL not in df.columns:
        raise ValueError(f"C3: 缺「{FACIES_COL}」列: {in_csv}")

    clean = df[FACIES_COL].astype(str).str.strip().replace({"nan": None, "None": None})
    clean = clean.where(clean.notna() & (clean != ""), None)

    # 自动生成映射（仅当未提供时）
    if facies_map is None:
        uniq = sorted([x for x in clean.dropna().unique().tolist()])
        facies_map = {name: i for i, name in enumerate(uniq)}
        log.warning("C3: 未提供 FACIES_MAP，自动生成（%d 类）：%s", len(facies_map), facies_map)
        # 写盘供人工确认后回填到 config.FACIES_MAP
        pd.DataFrame(sorted(facies_map.items()), columns=["微相", "标签"]).to_csv(
            out_csv.parent / "auto_facies_map.csv", index=False, encoding="utf-8-sig")

    df[FACIES_COL] = clean.map(facies_map)
    # clean 里 None（原空）→ NaN；未映射 → NaN
    n_unmapped = int(df[FACIES_COL].isna().sum())
    df[FACIES_COL] = df[FACIES_COL].fillna(-1).astype(int)

    unknown_raw = clean[clean.notna() & ~clean.isin(facies_map.keys())]
    if len(unknown_raw):
        log.warning("C3: 未映射的微相文本: %s", sorted(unknown_raw.unique().tolist()))

    # 丢弃无标签
    if drop_unlabeled:
        df = df[df[FACIES_COL] >= 0].reset_index(drop=True)
        log.info("C3: 丢弃无标签行 %d，保留 %d / %d", n0 - len(df), len(df), n0)

    out_csv.parent.mkdir(parents=True, exist_ok=True)
    df.to_csv(out_csv, index=False, encoding="utf-8-sig")
    log.info("C3: -> %s (rows=%d, K=%d)", out_csv, len(df), int(df[FACIES_COL].max()) + 1)

    # QC 打印
    if FACIES_COL in df.columns:
        log.info("C3 微相分布:\n%s", df[FACIES_COL].value_counts().sort_index().to_string())
    return df, facies_map


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    map_facies("data/ALL_wells_denose.csv", "data/ALL_wells_denose_map.csv")
