# -*- coding: utf-8 -*-
"""
C2 - 合并多井 flat/denoised csv 为总表

按 KEEP_COLS 选列：缺的列补 NaN，多余的列丢弃，按指定顺序重排；纵向 concat。
不做任何曲线数值处理。
"""
from __future__ import annotations

import logging
from pathlib import Path
from typing import List, Sequence

import numpy as np
import pandas as pd

log = logging.getLogger(__name__)

# 与 C0 输出一致
DEFAULT_KEEP_COLS: List[str] = [
    "深度", "井号", "组", "段", "岩性", "微相",
    "GR", "RXO", "RT", "TNPL",
]


def merge_folder(in_dir: str | Path, out_csv: str | Path,
                 keep_cols: Sequence[str] = DEFAULT_KEEP_COLS) -> pd.DataFrame:
    in_dir, out_csv = Path(in_dir), Path(out_csv)
    files = sorted(in_dir.glob("*.csv"))
    files = [f for f in files if "summary" not in f.name]
    log.info("C2 merge: 发现 %d 个 csv 于 %s", len(files), in_dir)

    parts, missing_report = [], []
    for p in files:
        df = pd.read_csv(p, encoding="utf-8-sig")
        miss = [c for c in keep_cols if c not in df.columns]
        if miss:
            missing_report.append({"file": p.name, "missing": ",".join(miss)})
        for c in keep_cols:
            if c not in df.columns:
                df[c] = np.nan
        parts.append(df[keep_cols])

    if not parts:
        raise RuntimeError(f"C2: {in_dir} 下没有可合并的 csv")

    merged = pd.concat(parts, ignore_index=True)
    out_csv.parent.mkdir(parents=True, exist_ok=True)
    merged.to_csv(out_csv, index=False, encoding="utf-8-sig")
    log.info("C2 merge: -> %s (%d rows, %d wells)", out_csv, len(merged),
             merged["井号"].nunique() if "井号" in merged.columns else 0)

    if missing_report:
        mr = pd.DataFrame(missing_report)
        mr.to_csv(out_csv.parent / "合并缺列报告.csv", index=False, encoding="utf-8-sig")
        log.warning("C2 merge: 缺列报告已写出（%d 个文件有缺列）", len(mr))
    return merged


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    merge_folder("data/denoise", "data/ALL_wells_denose.csv")
