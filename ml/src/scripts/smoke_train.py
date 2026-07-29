# -*- coding: utf-8 -*-
"""
Smoke 训练：只验证「训练侧能否吃下假数据」，不看指标。

与 train.py 的差异（仅这些）：
  1. 只取第 1 口井当验证集（1 折，不跑全井 LOWOCV）
  2. EPOCHS 强制为 1
  3. 输出全部写到 runs_smoke/{MODEL_NAME}/，绝不碰 runs/ 真实产物
  4. BATCH_SIZE 不变（保持真实路径）

其余（Schema 检查、vocab、岩性段特征、scaler、Dataset、build_model、run_one_epoch、
evaluate_pointwise、save_artifacts）全部复用 train.py 同一套代码，因此能真正
验证训练侧链路。

用法：
  python -m src.scripts.smoke_train
  python -m src.scripts.smoke_train --val-well FAKE-B2
"""
from __future__ import annotations

import argparse
import logging
import os
import sys

os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")

import numpy as np
import pandas as pd
import torch
from torch.utils.data import DataLoader

from src import config
from src.checks.data_checks import (
    Schema, check_required_columns, check_no_text_nan, check_numeric_columns,
    check_facies_labels, check_train_val_split,
)
from src.features.vocab import build_vocab_from_train, map_text_to_id
from src.features.lith_segments import apply_lith_segment_features
from src.features.scaling import fit_scaler, transform_df, safe_nan_to_num
from src.datasets.window_dataset import WellWindowDataset
from src.models.factory import build_model
from src.train.engine import (
    set_seed, resolve_device, compute_class_weights_from_train,
    run_one_epoch, evaluate_pointwise, save_artifacts,
)
from src.train.losses import compute_loss, build_allowed_mask_from_train


# ---------- smoke 专用覆盖（不写回 runs/） ----------
SMOKE_RUN_DIR = f"runs_smoke/{config.MODEL_NAME}"
SMOKE_BEST = f"{SMOKE_RUN_DIR}/best_{config.MODEL_NAME}_smoke.pt"
SMOKE_ART = f"{SMOKE_RUN_DIR}/artifacts_{config.MODEL_NAME}_smoke.pkl"
SMOKE_EPOCHS = 1


def main() -> int:
    ap = argparse.ArgumentParser(description="Smoke: 验证训练侧能否吃下当前 ALL_DATA_CSV")
    ap.add_argument("--val-well", default=None, help="指定验证井（默认第一口）")
    args = ap.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    log = logging.getLogger("smoke_train")

    os.makedirs(SMOKE_RUN_DIR, exist_ok=True)
    set_seed(config.SEED)
    device = resolve_device(config.DEVICE)
    log.info("[smoke] DEVICE=%s  MODEL=%s  RUN_DIR=%s  EPOCHS=%d",
             device, config.MODEL_NAME, SMOKE_RUN_DIR, SMOKE_EPOCHS)

    schema = Schema(
        depth_col=config.DEPTH_COL, group_col=config.GROUP_COL,
        member_col=config.MEMBER_COL, well_col=config.WELL_COL,
        lith_col=config.LITH_COL, facies_col=config.FACIES_COL,
        num_feats=config.NUM_FEATS,
    )

    # 1) 读全量（= 当前 ALL_DATA_CSV，通常指向假数据 map 总表）
    all_df = pd.read_csv(config.ALL_DATA_CSV, encoding="utf-8-sig")
    wells = list(all_df[config.WELL_COL].unique())
    val_well = args.val_well if args.val_well in wells else wells[0]
    log.info("[smoke] 井列表=%s", wells)
    log.info("[smoke] 验证井=%s （只跑这 1 折）", val_well)

    train_df = all_df[all_df[config.WELL_COL] != val_well].copy()
    val_df = all_df[all_df[config.WELL_COL] == val_well].copy()
    log.info("[smoke] train rows=%d  val rows=%d", len(train_df), len(val_df))

    # 2) 检查（与 train.py 完全一致）
    check_required_columns(train_df, schema, "TRAIN")
    check_required_columns(val_df, schema, "VAL")
    if config.STRICT_NO_NAN:
        check_no_text_nan(train_df, schema, "TRAIN")
        check_no_text_nan(val_df, schema, "VAL")
    check_numeric_columns(train_df, schema, "TRAIN", strict_no_nan=config.STRICT_NO_NAN)
    check_numeric_columns(val_df, schema, "VAL", strict_no_nan=config.STRICT_NO_NAN)
    check_facies_labels(train_df, schema, "TRAIN", ignore_label=config.IGNORE_LABEL)
    check_facies_labels(val_df, schema, "VAL", ignore_label=config.IGNORE_LABEL)
    check_train_val_split(
        train_df, val_df, schema,
        forbid_well_overlap=config.FORBID_WELL_OVERLAP,
        require_train_covers_val=config.REQUIRE_TRAIN_COVERS_VAL_CLASSES,
    )
    log.info("[smoke] ✅ Schema/NaN/标签/井重叠/类别覆盖 检查全部通过")

    # 3) 排序
    train_df = train_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
    val_df = val_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)

    # 4) vocab（仅 train）
    group2id = build_vocab_from_train(train_df[config.GROUP_COL])
    member2id = build_vocab_from_train(train_df[config.MEMBER_COL])
    lith2id = build_vocab_from_train(train_df[config.LITH_COL])
    for d in (train_df, val_df):
        map_text_to_id(d, config.GROUP_COL, group2id, "group_id")
        map_text_to_id(d, config.MEMBER_COL, member2id, "member_id")
        map_text_to_id(d, config.LITH_COL, lith2id, "lith_id")
    log.info("[smoke] vocab: group=%d member=%d lith=%d",
             len(group2id), len(member2id), len(lith2id))

    # 5) 岩性段特征
    if config.USE_LITH_SEG_FEATURES:
        train_df = apply_lith_segment_features(train_df, config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS)
        val_df = apply_lith_segment_features(val_df, config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS)
        segmean_feats = [f"{f}_segmean" for f in config.NUM_FEATS]
        struct_feats = ["seg_len", "pos_in_seg", "is_boundary"]
        x_num_cols = config.NUM_FEATS + segmean_feats + struct_feats
    else:
        x_num_cols = config.NUM_FEATS
    log.info("[smoke] x_num_cols=%s  d_num=%d", x_num_cols, len(x_num_cols))

    # 6) scaler（仅 fit train）
    scaler = fit_scaler(train_df, x_num_cols)
    train_df = transform_df(train_df, scaler, x_num_cols)
    val_df = transform_df(val_df, scaler, x_num_cols)
    if config.APPLY_NAN_TO_NUM:
        train_df = safe_nan_to_num(train_df, x_num_cols, nan=config.NAN_FILL_VALUE, posinf=config.INF_FILL_VALUE, neginf=config.INF_FILL_VALUE)
        val_df = safe_nan_to_num(val_df, x_num_cols, nan=config.NAN_FILL_VALUE, posinf=config.INF_FILL_VALUE, neginf=config.INF_FILL_VALUE)

    # 7) K
    y_train = pd.to_numeric(train_df[config.FACIES_COL], errors="raise").astype(int).values
    K = int(y_train.max()) + 1
    log.info("[smoke] K=%d", K)

    # 8) allowed_mask
    allowed_mask = None
    if "map" in config.LOSS_MODE:
        allowed_mask, _ = build_allowed_mask_from_train(
            train_df, lith_col="lith_id", facies_col=config.FACIES_COL,
            n_lith=len(lith2id), n_facies=K, min_count=getattr(config, "ALLOW_MIN_COUNT", 1),
        )
        allowed_mask = allowed_mask.to(device)

    # 9) Dataset / Loader
    train_ds = WellWindowDataset(
        train_df, well_col=config.WELL_COL, depth_col=config.DEPTH_COL, facies_col=config.FACIES_COL,
        x_num_cols=x_num_cols, window=config.WINDOW, stride=config.STRIDE, nonoverlap=False,
        return_seg_id=config.NEED_SEG_ID,
    )
    val_ds = WellWindowDataset(
        val_df, well_col=config.WELL_COL, depth_col=config.DEPTH_COL, facies_col=config.FACIES_COL,
        x_num_cols=x_num_cols, window=config.WINDOW, stride=config.WINDOW, nonoverlap=True,
        return_seg_id=config.NEED_SEG_ID,
    )
    log.info("[smoke] windows: train=%d val=%d", len(train_ds), len(val_ds))
    if len(train_ds) == 0:
        log.error("[smoke] 训练窗口数为 0，无法 smoke。请检查井长 ≥ WINDOW(%d)", config.WINDOW)
        return 2

    g = torch.Generator(); g.manual_seed(config.SEED)
    train_loader = DataLoader(train_ds, batch_size=config.BATCH_SIZE, shuffle=True, drop_last=False, num_workers=0, generator=g)
    val_loader = DataLoader(val_ds, batch_size=config.BATCH_SIZE, shuffle=False, drop_last=False, num_workers=0)

    # 10) Model
    model = build_model(
        config.MODEL_NAME,
        d_num=len(x_num_cols), n_group=len(group2id), n_member=len(member2id),
        n_lith=len(lith2id), n_classes=K, d_emb=config.EMB_DIM, dropout=config.DROPOUT,
        cnn_channels=getattr(config, "CNN_CHANNELS", 128),
        lstm_hidden=getattr(config, "LSTM_HIDDEN", 128),
        num_layers=getattr(config, "NUM_LAYERS", getattr(config, "N_LAYERS", 1)),
        d_model=getattr(config, "D_MODEL", 128), nhead=getattr(config, "N_HEAD", 4),
        dim_ff=getattr(config, "D_FF", 256), max_len=getattr(config, "MAX_LEN", 4096),
        tcn_channels=getattr(config, "TCN_CHANNELS", 128),
        tcn_levels=getattr(config, "TCN_LEVELS", 4),
        tcn_kernel_size=getattr(config, "TCN_KERNEL_SIZE", 3),
    ).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=config.LR, weight_decay=config.WEIGHT_DECAY)

    class_weights = None
    if config.USE_CLASS_WEIGHTS:
        class_weights = compute_class_weights_from_train(y_train, K).to(device)

    # 11) 跑 1 epoch（不看指标，只验证不报错）
    log.info("[smoke] 开始训练 1 epoch ...")
    best_val = float("inf")
    for ep in range(1, SMOKE_EPOCHS + 1):
        tr_loss, tr_logs = run_one_epoch(
            model, train_loader, optimizer, device, K, class_weights=class_weights,
            train_mode=True, debug_asserts=config.DEBUG_ASSERTS, need_seg_id=config.NEED_SEG_ID,
            compute_loss_fn=compute_loss, loss_mode=config.LOSS_MODE, allowed_mask=allowed_mask,
            lambda_map=getattr(config, "LAMBDA_MAP", 0.0), lambda_cons=getattr(config, "LAMBDA_CONS", 0.0),
        )
        va_loss, va_logs = run_one_epoch(
            model, val_loader, optimizer, device, K, class_weights=class_weights,
            train_mode=False, debug_asserts=False, need_seg_id=config.NEED_SEG_ID,
            compute_loss_fn=compute_loss, loss_mode=config.LOSS_MODE, allowed_mask=allowed_mask,
            lambda_map=getattr(config, "LAMBDA_MAP", 0.0), lambda_cons=getattr(config, "LAMBDA_CONS", 0.0),
        )
        log.info("[smoke] Epoch %02d | train=%.4f val=%.4f", ep, tr_loss, va_loss)
        if np.isfinite(va_loss) and va_loss < best_val:
            best_val = va_loss
            torch.save(model.state_dict(), SMOKE_BEST)
            log.info("[smoke]   saved -> %s", SMOKE_BEST)

    # 12) 评估 1 次（仅证明 eval 路径通，不解读指标）
    if os.path.exists(SMOKE_BEST):
        try:
            state = torch.load(SMOKE_BEST, map_location=device, weights_only=True)
        except TypeError:
            state = torch.load(SMOKE_BEST, map_location=device)
        model.load_state_dict(state)
    acc, rep, cm = evaluate_pointwise(model, val_loader, device, need_seg_id=config.NEED_SEG_ID)
    log.info("[smoke] eval ok | accuracy=%.4f (假数据，仅供验证流程，不代表模型质量)", acc)

    # 13) artifacts
    artifacts = {
        "schema": schema, "group2id": group2id, "member2id": member2id, "lith2id": lith2id,
        "scaler": scaler, "x_num_cols": x_num_cols, "K": K,
        "use_lith_seg_features": config.USE_LITH_SEG_FEATURES,
        "loss_mode": config.LOSS_MODE, "need_seg_id": config.NEED_SEG_ID,
        "model_name": config.MODEL_NAME, "smoke": True,
    }
    save_artifacts(SMOKE_ART, artifacts)
    log.info("[smoke] artifacts -> %s", SMOKE_ART)
    log.info("[smoke] ✅ 训练侧 smoke 通过：假数据可被完整吃下（检查→vocab→段特征→scaler→滑窗→前向→loss→eval→存档）")
    log.info("[smoke] 真实 runs/ 未被触碰；smoke 产物仅在 %s/", SMOKE_RUN_DIR)
    return 0


if __name__ == "__main__":
    sys.exit(main())
