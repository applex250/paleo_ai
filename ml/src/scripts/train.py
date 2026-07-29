# -*- coding: utf-8 -*-
"""
train.py
- 读取 train/val CSV
- 严格数据检查
- vocab（仅用 TRAIN）
- 可选：岩性段结构特征（seg_id/seg_len/pos_in_seg/is_boundary + segmean）
- scaler（仅 fit TRAIN）
- nan_to_num 兜底
- 构建窗口 Dataset（可选 return_seg_id，用于 cls_cons_b / cls_map_cons_b）
- 训练（支持 6 种 loss 组合：cls / cls_map / cls_cons_a / cls_cons_b / cls_map_cons_b）
- 保存 best（文件名由 config.BEST_MODEL_PATH 控制，可带模型名）
- 验证集点级评估
- 保存 artifacts（vocab/scaler/x_num_cols/...）
"""

import os
import pandas as pd
import numpy as np
import torch
from torch.utils.data import DataLoader

from src import config
from src.checks.data_checks import (
    Schema, check_required_columns, check_no_text_nan, check_numeric_columns,
    check_facies_labels, check_train_val_split
)
from src.features.vocab import build_vocab_from_train, map_text_to_id
from src.features.lith_segments import apply_lith_segment_features
from src.features.scaling import fit_scaler, transform_df, safe_nan_to_num
from src.datasets.window_dataset import WellWindowDataset
from src.models.factory import build_model
from src.train.engine import (
    set_seed, resolve_device, compute_class_weights_from_train,
    run_one_epoch, evaluate_pointwise, save_artifacts
)

from src.train.losses import compute_loss, build_allowed_mask_from_train

# # 单井
# def main():
#     os.makedirs(config.RUN_DIR, exist_ok=True)
#     set_seed(config.SEED)
#     device = resolve_device(config.DEVICE)

#     schema = Schema(
#         depth_col=config.DEPTH_COL,
#         group_col=config.GROUP_COL,
#         member_col=config.MEMBER_COL,
#         well_col=config.WELL_COL,
#         lith_col=config.LITH_COL,
#         facies_col=config.FACIES_COL,
#         num_feats=config.NUM_FEATS
#     )

#     # 1) 读数据
#     train_df = pd.read_csv(config.TRAIN_CSV, encoding="utf-8-sig")
#     val_df   = pd.read_csv(config.VAL_CSV,   encoding="utf-8-sig")

#     # 2) 训练前检查（强制）
#     check_required_columns(train_df, schema, "TRAIN")
#     check_required_columns(val_df,   schema, "VAL")
#     if config.STRICT_NO_NAN:
#         check_no_text_nan(train_df, schema, "TRAIN")
#         check_no_text_nan(val_df,   schema, "VAL")
#     check_numeric_columns(train_df, schema, "TRAIN", strict_no_nan=config.STRICT_NO_NAN)
#     check_numeric_columns(val_df,   schema, "VAL",   strict_no_nan=config.STRICT_NO_NAN)
#     check_facies_labels(train_df, schema, "TRAIN", ignore_label=config.IGNORE_LABEL)
#     check_facies_labels(val_df,   schema, "VAL",   ignore_label=config.IGNORE_LABEL)
#     check_train_val_split(
#         train_df, val_df, schema,
#         forbid_well_overlap=config.FORBID_WELL_OVERLAP,
#         require_train_covers_val=config.REQUIRE_TRAIN_COVERS_VAL_CLASSES
#     )

#     # 3) 排序（序列模型前提）
#     train_df = train_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
#     val_df   = val_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)

#     # 4) vocab 只用 TRAIN 建立（严谨）
#     group2id  = build_vocab_from_train(train_df[config.GROUP_COL])
#     member2id = build_vocab_from_train(train_df[config.MEMBER_COL])
#     lith2id   = build_vocab_from_train(train_df[config.LITH_COL])

#     for d in (train_df, val_df):
#         map_text_to_id(d, config.GROUP_COL,  group2id,  "group_id")
#         map_text_to_id(d, config.MEMBER_COL, member2id, "member_id")
#         map_text_to_id(d, config.LITH_COL,   lith2id,   "lith_id")

#     # 5) 可选：岩性段结构特征
#     if config.USE_LITH_SEG_FEATURES:
#         train_df = apply_lith_segment_features(
#             train_df, config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS
#         )
#         val_df   = apply_lith_segment_features(
#             val_df,   config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS
#         )
#         segmean_feats = [f"{f}_segmean" for f in config.NUM_FEATS]
#         struct_feats  = ["seg_len", "pos_in_seg", "is_boundary"]
#         x_num_cols = config.NUM_FEATS + segmean_feats + struct_feats
#     else:
#         x_num_cols = config.NUM_FEATS

#     # 6) scaler：只 fit TRAIN，再 transform VAL
#     scaler = fit_scaler(train_df, x_num_cols)
#     train_df = transform_df(train_df, scaler, x_num_cols)
#     val_df   = transform_df(val_df,   scaler, x_num_cols)

#     # 7) nan_to_num
#     if config.APPLY_NAN_TO_NUM:
#         train_df = safe_nan_to_num(
#             train_df, x_num_cols,
#             nan=config.NAN_FILL_VALUE,
#             posinf=config.INF_FILL_VALUE,
#             neginf=config.INF_FILL_VALUE
#         )
#         val_df   = safe_nan_to_num(
#             val_df, x_num_cols,
#             nan=config.NAN_FILL_VALUE,
#             posinf=config.INF_FILL_VALUE,
#             neginf=config.INF_FILL_VALUE
#         )

#     # 8) K（只由 TRAIN 决定）
#     y_train = pd.to_numeric(train_df[config.FACIES_COL], errors="raise").astype(int).values
#     K = int(y_train.max()) + 1

#     # 9) allowed_mask for Lmap
#     allowed_mask = None
#     if "map" in config.LOSS_MODE:
#         allowed_mask, _tab = build_allowed_mask_from_train(
#             train_df,
#             lith_col="lith_id",
#             facies_col=config.FACIES_COL,
#             n_lith=len(lith2id),
#             n_facies=K,
#             min_count=getattr(config, "ALLOW_MIN_COUNT", 1)
#         )
#         allowed_mask = allowed_mask.to(device)
#         print("allowed_mask built:", tuple(allowed_mask.shape))

#     # 10) Dataset / Loader
#     train_ds = WellWindowDataset(
#         train_df,
#         well_col=config.WELL_COL,
#         depth_col=config.DEPTH_COL,
#         facies_col=config.FACIES_COL,
#         x_num_cols=x_num_cols,
#         window=config.WINDOW,
#         stride=config.STRIDE,
#         nonoverlap=False,
#         return_seg_id=config.NEED_SEG_ID,
#     )
#     val_ds = WellWindowDataset(
#         val_df,
#         well_col=config.WELL_COL,
#         depth_col=config.DEPTH_COL,
#         facies_col=config.FACIES_COL,
#         x_num_cols=x_num_cols,
#         window=config.WINDOW,
#         stride=config.WINDOW,
#         nonoverlap=True,
#         return_seg_id=config.NEED_SEG_ID,
#     )

#     train_loader = DataLoader(
#         train_ds, batch_size=config.BATCH_SIZE, shuffle=True, drop_last=True, num_workers=0
#     )
#     val_loader   = DataLoader(
#         val_ds, batch_size=config.BATCH_SIZE, shuffle=False, drop_last=False, num_workers=0
#     )

#     print("DEVICE:", device)
#     print("MODEL :", config.MODEL_NAME)
#     print("LOSS_MODE:", config.LOSS_MODE, "| NEED_SEG_ID:", config.NEED_SEG_ID)
#     print("Windows | TRAIN:", len(train_ds), "VAL:", len(val_ds))
#     print("K classes:", K)

#     # 11) Model
#     model = build_model(
#         config.MODEL_NAME,
#         d_num=len(x_num_cols),
#         n_group=len(group2id),
#         n_member=len(member2id),
#         n_lith=len(lith2id),
#         n_classes=K,
#         d_emb=config.EMB_DIM,
#         dropout=config.DROPOUT,

#         # CNN / CNNLSTM
#         cnn_channels=getattr(config, "CNN_CHANNELS", 128),

#         # LSTM / CNNLSTM
#         lstm_hidden=getattr(config, "LSTM_HIDDEN", 128),
#         num_layers=getattr(config, "NUM_LAYERS", getattr(config, "N_LAYERS", 1)),

#         # Transformer
#         d_model=getattr(config, "D_MODEL", 128),
#         nhead=getattr(config, "N_HEAD", 4),
#         dim_ff=getattr(config, "D_FF", 256),
#         max_len=getattr(config, "MAX_LEN", 4096),

#         # TCN
#         tcn_channels=getattr(config, "TCN_CHANNELS", 128),
#         tcn_levels=getattr(config, "TCN_LEVELS", 4),
#         tcn_kernel_size=getattr(config, "TCN_KERNEL_SIZE", 3),
#     ).to(device)

#     optimizer = torch.optim.AdamW(
#         model.parameters(),
#         lr=config.LR,
#         weight_decay=config.WEIGHT_DECAY
#     )

#     class_weights = None
#     if config.USE_CLASS_WEIGHTS:
#         class_weights = compute_class_weights_from_train(y_train, K).to(device)
#         print("Class weights:", class_weights.detach().cpu().numpy())

#     # 12) Train loop + 保存 best
#     best_val = float("inf")
#     best_model_path = config.BEST_MODEL_PATH
#     print("BEST_MODEL_PATH:", best_model_path)

#     for ep in range(1, config.EPOCHS + 1):
#         tr_loss, tr_logs = run_one_epoch(
#             model, train_loader, optimizer, device, K,
#             class_weights=class_weights,
#             train_mode=True,
#             debug_asserts=config.DEBUG_ASSERTS,
#             need_seg_id=config.NEED_SEG_ID,
#             compute_loss_fn=compute_loss,
#             loss_mode=config.LOSS_MODE,
#             allowed_mask=allowed_mask,
#             lambda_map=getattr(config, "LAMBDA_MAP", 0.0),
#             lambda_cons=getattr(config, "LAMBDA_CONS", 0.0),
#         )

#         va_loss, va_logs = run_one_epoch(
#             model, val_loader, optimizer, device, K,
#             class_weights=class_weights,
#             train_mode=False,
#             debug_asserts=False,
#             need_seg_id=config.NEED_SEG_ID,
#             compute_loss_fn=compute_loss,
#             loss_mode=config.LOSS_MODE,
#             allowed_mask=allowed_mask,
#             lambda_map=getattr(config, "LAMBDA_MAP", 0.0),
#             lambda_cons=getattr(config, "LAMBDA_CONS", 0.0),
#         )

#         print(
#             f"Epoch {ep:02d} | train={tr_loss:.4f} | val={va_loss:.4f} | "
#             f"tr(Lcls/Lmap/Lcons)={tr_logs['Lcls']:.4f}/{tr_logs['Lmap']:.4f}/{tr_logs['Lcons']:.4f} | "
#             f"va(Lcls/Lmap/Lcons)={va_logs['Lcls']:.4f}/{va_logs['Lmap']:.4f}/{va_logs['Lcons']:.4f}"
#         )

#         if np.isfinite(va_loss) and va_loss < best_val:
#             best_val = va_loss
#             torch.save(model.state_dict(), best_model_path)
#             print(f"  Saved best -> {best_model_path} (best_val={best_val:.6f})")

#     # 13) 最优权重评估
#     try:
#         state = torch.load(best_model_path, map_location=device, weights_only=True)
#     except TypeError:
#         state = torch.load(best_model_path, map_location=device)

#     model.load_state_dict(state)

#     acc, rep, cm = evaluate_pointwise(
#         model, val_loader, device, need_seg_id=config.NEED_SEG_ID
#     )
#     print("\n=== VAL evaluation (point-wise) ===")
#     print("Accuracy:", acc)
#     print(rep)
#     print("Confusion matrix:\n", cm)

#     # 14) 保存 artifacts
#     artifacts = {
#         "schema": schema,
#         "group2id": group2id,
#         "member2id": member2id,
#         "lith2id": lith2id,
#         "scaler": scaler,
#         "x_num_cols": x_num_cols,
#         "K": K,
#         "use_lith_seg_features": config.USE_LITH_SEG_FEATURES,
#         "loss_mode": config.LOSS_MODE,
#         "need_seg_id": config.NEED_SEG_ID,
#         "model_name": config.MODEL_NAME,
#     }
#     save_artifacts(config.ARTIFACT_PATH, artifacts)
#     print("\nSaved artifacts ->", config.ARTIFACT_PATH)
#     return 0

# 7折
# -*- coding: utf-8 -*-
"""
train.py
- 读取全量 CSV (ALL_DATA_CSV)
- 7折交叉验证 (Leave-One-Well-Out)
- 自动保存运行日志 (logging) 并计算平均指标
- 严格数据检查、vocab（仅用 TRAIN）、可选岩性段特征
- scaler（仅 fit TRAIN）、nan_to_num兜底
- 构建窗口 Dataset
- 训练与验证，保存每折 best model 和 artifacts
"""

import os
os.environ["CUBLAS_WORKSPACE_CONFIG"] = ":4096:8"
import logging
import pandas as pd
import numpy as np
import torch
from datetime import datetime
from torch.utils.data import DataLoader

from src import config
from src.checks.data_checks import (
    Schema, check_required_columns, check_no_text_nan, check_numeric_columns,
    check_facies_labels, check_train_val_split
)
from src.features.vocab import build_vocab_from_train, map_text_to_id
from src.features.lith_segments import apply_lith_segment_features
from src.features.scaling import fit_scaler, transform_df, safe_nan_to_num
from src.datasets.window_dataset import WellWindowDataset
from src.models.factory import build_model
from src.train.engine import (
    set_seed, resolve_device, compute_class_weights_from_train,
    run_one_epoch, evaluate_pointwise, save_artifacts
)

from src.train.losses import compute_loss, build_allowed_mask_from_train


def setup_logger(run_dir):
    """配置日志：同时输出到控制台和文件"""
    log_file = os.path.join(run_dir, f"train_cv_{datetime.now().strftime('%Y%m%d_%H%M%S')}.log")
    
    logger = logging.getLogger()
    logger.setLevel(logging.INFO)
    
    # 防止重复添加 Handler
    if not logger.handlers:
        # 文件处理器
        file_handler = logging.FileHandler(log_file, encoding='utf-8')
        file_handler.setFormatter(logging.Formatter('%(asctime)s - %(message)s'))
        logger.addHandler(file_handler)
        
        # 终端处理器
        stream_handler = logging.StreamHandler()
        stream_handler.setFormatter(logging.Formatter('%(message)s'))
        logger.addHandler(stream_handler)
        
    return log_file


def main():
    os.makedirs(config.RUN_DIR, exist_ok=True)
    set_seed(config.SEED)
    log_path = setup_logger(config.RUN_DIR)
    
    logging.info(f"====== 训练任务启动 | 日志保存至: {log_path} ======")
    
    device = resolve_device(config.DEVICE)
    logging.info(f"使用设备 DEVICE: {device}")

    schema = Schema(
        depth_col=config.DEPTH_COL,
        group_col=config.GROUP_COL,
        member_col=config.MEMBER_COL,
        well_col=config.WELL_COL,
        lith_col=config.LITH_COL,
        facies_col=config.FACIES_COL,
        num_feats=config.NUM_FEATS
    )

    # 1) 读全量数据
    # 请确保 config.py 中有 ALL_DATA_CSV = "data/all_data.csv"
    data_path = getattr(config, "ALL_DATA_CSV", "data/all_data.csv")
    all_df = pd.read_csv(data_path, encoding="utf-8-sig")
    wells = all_df[config.WELL_COL].unique()
    
    logging.info("="*80)
    logging.info(f"检测到 {len(wells)} 口井，开启留一井法 (Leave-One-Well-Out) 交叉验证...")
    logging.info(f"井列表: {list(wells)}")
    logging.info(f"使用模型: {config.MODEL_NAME} | 约束模式: {config.LOSS_MODE}")
    logging.info("="*80)

    # 用于保存每折最终在验证集上的准确率
    all_fold_metrics = []

    # 外层循环：遍历每一口井作为验证集
    for fold, val_well in enumerate(wells):
        logging.info(f"\n\n{'='*25} Fold {fold+1}/{len(wells)} | 验证井: {val_well} {'='*25}")
        
        # 每次循环重新设定种子，保证初始化的公平性
        set_seed(config.SEED)

        # 动态划分训练集和验证集
        train_df = all_df[all_df[config.WELL_COL] != val_well].copy()
        val_df   = all_df[all_df[config.WELL_COL] == val_well].copy()

        # 动态生成保存路径
        current_best_model = config.BEST_MODEL_PATH.replace(".pt", f"_fold{fold+1}_{val_well}.pt")
        current_artifact = config.ARTIFACT_PATH.replace(".pkl", f"_fold{fold+1}_{val_well}.pkl")

        # 2) 训练前检查
        check_required_columns(train_df, schema, "TRAIN")
        check_required_columns(val_df,   schema, "VAL")
        if config.STRICT_NO_NAN:
            check_no_text_nan(train_df, schema, "TRAIN")
            check_no_text_nan(val_df,   schema, "VAL")
        check_numeric_columns(train_df, schema, "TRAIN", strict_no_nan=config.STRICT_NO_NAN)
        check_numeric_columns(val_df,   schema, "VAL",   strict_no_nan=config.STRICT_NO_NAN)
        check_facies_labels(train_df, schema, "TRAIN", ignore_label=config.IGNORE_LABEL)
        check_facies_labels(val_df,   schema, "VAL",   ignore_label=config.IGNORE_LABEL)
        check_train_val_split(
            train_df, val_df, schema,
            forbid_well_overlap=config.FORBID_WELL_OVERLAP,
            require_train_covers_val=config.REQUIRE_TRAIN_COVERS_VAL_CLASSES
        )

        # 3) 排序
        train_df = train_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
        val_df   = val_df.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)

        # 4) vocab 只用当前折的 TRAIN 建立
        group2id  = build_vocab_from_train(train_df[config.GROUP_COL])
        member2id = build_vocab_from_train(train_df[config.MEMBER_COL])
        lith2id   = build_vocab_from_train(train_df[config.LITH_COL])

        for d in (train_df, val_df):
            map_text_to_id(d, config.GROUP_COL,  group2id,  "group_id")
            map_text_to_id(d, config.MEMBER_COL, member2id, "member_id")
            map_text_to_id(d, config.LITH_COL,   lith2id,   "lith_id")

        # 5) 岩性段结构特征
        if config.USE_LITH_SEG_FEATURES:
            train_df = apply_lith_segment_features(train_df, config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS)
            val_df   = apply_lith_segment_features(val_df,   config.WELL_COL, config.DEPTH_COL, "lith_id", config.NUM_FEATS)
            segmean_feats = [f"{f}_segmean" for f in config.NUM_FEATS]
            struct_feats  = ["seg_len", "pos_in_seg", "is_boundary"]
            x_num_cols = config.NUM_FEATS + segmean_feats + struct_feats
        else:
            x_num_cols = config.NUM_FEATS

        # 6) scaler：只 fit TRAIN，transform VAL
        scaler = fit_scaler(train_df, x_num_cols)
        train_df = transform_df(train_df, scaler, x_num_cols)
        val_df   = transform_df(val_df,   scaler, x_num_cols)

        # 7) nan_to_num
        if config.APPLY_NAN_TO_NUM:
            train_df = safe_nan_to_num(train_df, x_num_cols, nan=config.NAN_FILL_VALUE, posinf=config.INF_FILL_VALUE, neginf=config.INF_FILL_VALUE)
            val_df   = safe_nan_to_num(val_df,   x_num_cols, nan=config.NAN_FILL_VALUE, posinf=config.INF_FILL_VALUE, neginf=config.INF_FILL_VALUE)

        # 8) K 类别数
        y_train = pd.to_numeric(train_df[config.FACIES_COL], errors="raise").astype(int).values
        K = int(y_train.max()) + 1

        # 9) allowed_mask for Lmap
        allowed_mask = None
        if "map" in config.LOSS_MODE:
            allowed_mask, _tab = build_allowed_mask_from_train(
                train_df, lith_col="lith_id", facies_col=config.FACIES_COL,
                n_lith=len(lith2id), n_facies=K, min_count=getattr(config, "ALLOW_MIN_COUNT", 1)
            )
            allowed_mask = allowed_mask.to(device)
            logging.info(f"allowed_mask built: {tuple(allowed_mask.shape)}")

        # 10) Dataset / Loader
        train_ds = WellWindowDataset(
            train_df, well_col=config.WELL_COL, depth_col=config.DEPTH_COL, facies_col=config.FACIES_COL,
            x_num_cols=x_num_cols, window=config.WINDOW, stride=config.STRIDE, nonoverlap=False, return_seg_id=config.NEED_SEG_ID,
        )
        val_ds = WellWindowDataset(
            val_df, well_col=config.WELL_COL, depth_col=config.DEPTH_COL, facies_col=config.FACIES_COL,
            x_num_cols=x_num_cols, window=config.WINDOW, stride=config.WINDOW, nonoverlap=True, return_seg_id=config.NEED_SEG_ID,
        )

    
        # train_loader = DataLoader(train_ds, batch_size=config.BATCH_SIZE, shuffle=True, drop_last=True, num_workers=0)
        g = torch.Generator()
        g.manual_seed(config.SEED)

        train_loader = DataLoader(
            train_ds,
            batch_size=config.BATCH_SIZE,
            shuffle=True,
            drop_last=False,
            num_workers=0,
            generator=g
        )
        
        val_loader   = DataLoader(val_ds, batch_size=config.BATCH_SIZE, shuffle=False, drop_last=False, num_workers=0)

        logging.info(f"Windows | TRAIN: {len(train_ds)} | VAL: {len(val_ds)} | K classes: {K}")

        # 11) Model
        model = build_model(
            config.MODEL_NAME,
            d_num=len(x_num_cols), n_group=len(group2id), n_member=len(member2id), n_lith=len(lith2id), n_classes=K,
            d_emb=config.EMB_DIM, dropout=config.DROPOUT,
            cnn_channels=getattr(config, "CNN_CHANNELS", 128),
            lstm_hidden=getattr(config, "LSTM_HIDDEN", 128),
            num_layers=getattr(config, "NUM_LAYERS", getattr(config, "N_LAYERS", 1)),
            d_model=getattr(config, "D_MODEL", 128),
            nhead=getattr(config, "N_HEAD", 4),
            dim_ff=getattr(config, "D_FF", 256),
            max_len=getattr(config, "MAX_LEN", 4096),
            tcn_channels=getattr(config, "TCN_CHANNELS", 128),
            tcn_levels=getattr(config, "TCN_LEVELS", 4),
            tcn_kernel_size=getattr(config, "TCN_KERNEL_SIZE", 3),
        ).to(device)

        optimizer = torch.optim.AdamW(model.parameters(), lr=config.LR, weight_decay=config.WEIGHT_DECAY)

        class_weights = None
        if config.USE_CLASS_WEIGHTS:
            class_weights = compute_class_weights_from_train(y_train, K).to(device)
            logging.info(f"Class weights: {class_weights.detach().cpu().numpy()}")

        # 12) Train loop
        best_val = float("inf")
        logging.info(f"Model Path: {current_best_model}")

        for ep in range(1, config.EPOCHS + 1):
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

            log_str = (f"Epoch {ep:02d} | train={tr_loss:.4f} | val={va_loss:.4f} | "
                       f"tr(cls/map/cons)={tr_logs['Lcls']:.4f}/{tr_logs['Lmap']:.4f}/{tr_logs['Lcons']:.4f} | "
                       f"va(cls/map/cons)={va_logs['Lcls']:.4f}/{va_logs['Lmap']:.4f}/{va_logs['Lcons']:.4f}")
            logging.info(log_str)

            if np.isfinite(va_loss) and va_loss < best_val:
                best_val = va_loss
                torch.save(model.state_dict(), current_best_model)
                logging.info(f"  --> Saved best for {val_well} (val_loss={best_val:.6f})")
        
        # 13) 评估当前折的最优权重
        try:
            state = torch.load(current_best_model, map_location=device, weights_only=True)
        except TypeError:
            state = torch.load(current_best_model, map_location=device)

        model.load_state_dict(state)

        acc, rep, cm = evaluate_pointwise(model, val_loader, device, need_seg_id=config.NEED_SEG_ID)
        
        logging.info(f"\n--- VAL Evaluation for Fold {fold+1} ({val_well}) ---")
        logging.info(f"Accuracy: {acc:.4f}")
        logging.info(f"\n{rep}")
        logging.info(f"Confusion matrix:\n{cm}")

        # 收集当前折准确率指标
        all_fold_metrics.append(acc)

        # 14) 保存 artifacts
        artifacts = {
            "schema": schema, "group2id": group2id, "member2id": member2id, "lith2id": lith2id,
            "scaler": scaler, "x_num_cols": x_num_cols, "K": K,
            "use_lith_seg_features": config.USE_LITH_SEG_FEATURES,
            "loss_mode": config.LOSS_MODE, "need_seg_id": config.NEED_SEG_ID, "model_name": config.MODEL_NAME,
        }
        save_artifacts(current_artifact, artifacts)
        
        # 释放显存，防止 OOM
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    # ==========================================
    # 15) 全局交叉验证指标统计 (Mean ± Std)
    # ==========================================
    avg_acc = np.mean(all_fold_metrics)
    std_acc = np.std(all_fold_metrics)
    
    logging.info("\n" + "#"*80)
    logging.info("【 7 折交叉验证 (LOWOCV) 最终统计结果汇总 】")
    for i, res in enumerate(all_fold_metrics):
        logging.info(f"  - Fold {i+1} (验证井: {wells[i]}): Accuracy = {res:.4f}")
    
    logging.info("-" * 50)
    logging.info(f"  >> 平均准确率 (Mean Accuracy): {avg_acc:.4f}")
    logging.info(f"  >> 准确率标准差 (Std Deviation): {std_acc:.4f}")
    logging.info(f"  >> 论文可写格式: {avg_acc:.2%} ± {std_acc:.2%}")
    logging.info("#"*80 + "\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())