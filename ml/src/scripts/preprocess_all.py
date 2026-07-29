# -*- coding: utf-8 -*-
"""
一键预处理：raw_xlsx → flat → denoise → joint → map

用法：
  python -m src.scripts.preprocess_all
  python -m src.scripts.preprocess_all --raw data/raw_xlsx --out data/ALL_wells_denose_map.csv
  python -m src.scripts.preprocess_all --keep-unlabeled   # 保留无微相行（会留 -1）

流水线：
  C0 展平   data/raw_xlsx/*.xlsx -> data/flat/<井号>.csv
  C1 去噪   data/flat/*.csv      -> data/denoise/*.csv
  C2 合并   data/denoise         -> data/ALL_wells_denose.csv
  C3 映射   denose                -> data/ALL_wells_denose_map.csv (= config.ALL_DATA_CSV)

之后即可：python -m src.scripts.train
"""
from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from src import config
from src.preprocess.xlsx_to_flat import flatten_folder
from src.preprocess.denoise import denoise_folder, DEFAULT_RANGES, DEFAULT_SPIKE_CFG
from src.preprocess.merge import merge_folder
from src.preprocess.label_map import map_facies


def main() -> int:
    ap = argparse.ArgumentParser(description="一键预处理 raw xlsx -> 训练总表")
    ap.add_argument("--raw", default=getattr(config, "RAW_XLSX_DIR", "data/raw_xlsx"))
    ap.add_argument("--flat", default=getattr(config, "FLAT_DIR", "data/flat"))
    ap.add_argument("--denoise", default=getattr(config, "DENOISE_DIR", "data/denoise"))
    ap.add_argument("--joint", default=getattr(config, "JOINT_CSV", "data/ALL_wells_denose.csv"))
    ap.add_argument("--out", default=getattr(config, "ALL_DATA_CSV", "data/ALL_wells_denose_map.csv"))
    ap.add_argument("--keep-unlabeled", action="store_true", help="保留无微相行（C0/C3 都不丢弃）")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    log = logging.getLogger("preprocess_all")

    target_curves = getattr(config, "TARGET_CURVES", ["GR", "RXO", "RT", "TNPL"])
    log_cols = getattr(config, "PREPROCESS_LOG_COLS", target_curves)
    ranges = getattr(config, "PREPROCESS_RANGES", DEFAULT_RANGES)
    facies_map = getattr(config, "FACIES_MAP", None)
    keep_cols = list(dict.fromkeys(
        ["深度", "井号", "组", "段", "岩性", "微相"] + list(target_curves)))

    raw, flat_d, den_d = Path(args.raw), Path(args.flat), Path(args.denoise)
    joint, out = Path(args.joint), Path(args.out)

    if not raw.exists() or not any(raw.glob("*.xlsx")):
        log.error("raw 目录无 xlsx: %s（把单井 xlsx 放进去再跑）", raw)
        return 2

    # ---- C0 ----
    log.info("=" * 60)
    log.info("C0 展平: %s -> %s", raw, flat_d)
    rep0 = flatten_folder(raw, flat_d, target_curves, keep_unlabeled=args.keep_unlabeled)

    # ---- C1 ----
    log.info("=" * 60)
    log.info("C1 去噪: %s -> %s (LOG_COLS=%s)", flat_d, den_d, log_cols)
    rep1 = denoise_folder(flat_d, den_d, log_cols, ranges, DEFAULT_SPIKE_CFG)

    # ---- C2 ----
    log.info("=" * 60)
    log.info("C2 合并: %s -> %s", den_d, joint)
    merged = merge_folder(den_d, joint, keep_cols)

    # ---- C3 ----
    log.info("=" * 60)
    log.info("C3 标签映射: %s -> %s", joint, out)
    df, used_map = map_facies(joint, out, facies_map, drop_unlabeled=not args.keep_unlabeled)

    # ---- 汇总 ----
    log.info("=" * 60)
    log.info("预处理完成。")
    log.info("  井数: %d", df["井号"].nunique() if "井号" in df.columns else "?")
    log.info("  行数: %d", len(df))
    if "微相" in df.columns:
        log.info("  K 类别: %d", int(df["微相"].max()) + 1)
    log.info("  训练入口: %s", out)
    log.info("  下一步: python -m src.scripts.train")
    return 0


if __name__ == "__main__":
    sys.exit(main())
