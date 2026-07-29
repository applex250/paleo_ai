# -*- coding: utf-8 -*-
import sys
import pandas as pd

from src import config
from src.checks.data_checks import (
    Schema, check_required_columns, check_no_text_nan, check_numeric_columns,
    check_facies_labels, check_depth_sequence, check_train_val_split
)


def main():
    schema = Schema(
        depth_col=config.DEPTH_COL,
        group_col=config.GROUP_COL,
        member_col=config.MEMBER_COL,
        well_col=config.WELL_COL,
        lith_col=config.LITH_COL,
        facies_col=config.FACIES_COL,
        num_feats=config.NUM_FEATS
    )

    train_df = pd.read_csv(config.TRAIN_CSV, encoding="utf-8-sig")
    val_df   = pd.read_csv(config.VAL_CSV,   encoding="utf-8-sig")

    # ---- 基础列检查
    check_required_columns(train_df, schema, "TRAIN")
    check_required_columns(val_df,   schema, "VAL")

    # ---- 文本列 NaN
    if config.STRICT_NO_NAN:
        check_no_text_nan(train_df, schema, "TRAIN")
        check_no_text_nan(val_df,   schema, "VAL")

    # ---- 数值列 NaN/非数值
    check_numeric_columns(train_df, schema, "TRAIN", strict_no_nan=config.STRICT_NO_NAN)
    check_numeric_columns(val_df,   schema, "VAL",   strict_no_nan=config.STRICT_NO_NAN)

    # ---- facies 标签
    check_facies_labels(train_df, schema, "TRAIN", ignore_label=config.IGNORE_LABEL)
    check_facies_labels(val_df,   schema, "VAL",   ignore_label=config.IGNORE_LABEL)

    # ---- 深度序列与步长（warning）
    rep_tr = check_depth_sequence(train_df, schema, "TRAIN",
                                  window=config.WINDOW,
                                  expected_step=config.EXPECTED_STEP,
                                  step_tol=config.STEP_TOL)
    rep_va = check_depth_sequence(val_df, schema, "VAL",
                                  window=config.WINDOW,
                                  expected_step=config.EXPECTED_STEP,
                                  step_tol=config.STEP_TOL)

    # ---- split 检查（井号重叠、类别覆盖）
    rep_split = check_train_val_split(
        train_df, val_df, schema,
        forbid_well_overlap=config.FORBID_WELL_OVERLAP,
        require_train_covers_val=config.REQUIRE_TRAIN_COVERS_VAL_CLASSES
    )

    print("=== CHECK PASSED ===")
    print("TRAIN rows/wells:", len(train_df), train_df[config.WELL_COL].nunique())
    print("VAL   rows/wells:", len(val_df),   val_df[config.WELL_COL].nunique())
    if rep_split["overlap_wells"]:
        print("overlap wells:", rep_split["overlap_wells"])
    if rep_tr["short_wells"]:
        print("TRAIN short wells:", rep_tr["short_wells"])
    if rep_va["short_wells"]:
        print("VAL short wells:", rep_va["short_wells"])
    for w in rep_tr["warnings"] + rep_va["warnings"]:
        print("WARN:", w)

    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print("\n=== CHECK FAILED ===")
        print(str(e))
        sys.exit(2)
