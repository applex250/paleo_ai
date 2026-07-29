# -*- coding: utf-8 -*-
import os
import numpy as np
import pandas as pd
import torch
from torch.utils.data import Dataset, DataLoader

from src import config
from src.features.vocab import map_text_to_id
from src.features.lith_segments import apply_lith_segment_features
from src.features.scaling import transform_df, safe_nan_to_num
from src.models.factory import build_model
from src.train.engine import resolve_device, load_artifacts


class ValInferDataset(Dataset):
    """
    不重叠 + 末尾补一窗，确保覆盖尾部。
    每个窗口返回 gid，用于把预测结果回填到原始行。
    """
    def __init__(self, df, *, well_col, depth_col, x_num_cols, window):
        self.df = df
        self.well_col = well_col
        self.depth_col = depth_col
        self.x_num_cols = list(x_num_cols)
        self.window = int(window)

        self.groups = {}
        self.starts = []

        for well, g in df.groupby(well_col, sort=False):
            g = g.sort_values(depth_col).reset_index(drop=True)
            self.groups[str(well)] = g
            n = len(g)

            if n < self.window:
                # 如果井段长度小于窗口长度，当前模型无法直接推理
                continue

            for s in range(0, n - self.window + 1, self.window):
                self.starts.append((str(well), s))

            last_s = n - self.window
            if self.starts and self.starts[-1] != (str(well), last_s):
                self.starts.append((str(well), last_s))

    def __len__(self):
        return len(self.starts)

    def __getitem__(self, idx):
        well, s = self.starts[idx]
        g = self.groups[well].iloc[s:s + self.window]

        x_num = torch.tensor(g[self.x_num_cols].values, dtype=torch.float32)
        g_id  = torch.tensor(g["group_id"].values, dtype=torch.long)
        m_id  = torch.tensor(g["member_id"].values, dtype=torch.long)
        l_id  = torch.tensor(g["lith_id"].values, dtype=torch.long)
        gid   = torch.tensor(g["_gid"].values, dtype=torch.long)

        return x_num, g_id, m_id, l_id, gid


def load_state_safely(path, device):
    try:
        return torch.load(path, map_location=device, weights_only=True)
    except TypeError:
        return torch.load(path, map_location=device)


def build_infer_model(art, device):
    group2id = art["group2id"]
    member2id = art["member2id"]
    lith2id = art["lith2id"]
    x_num_cols = art["x_num_cols"]
    K = art["K"]

    model = build_model(
        config.MODEL_NAME,
        d_num=len(x_num_cols),
        n_group=len(group2id),
        n_member=len(member2id),
        n_lith=len(lith2id),
        n_classes=K,
        d_emb=config.EMB_DIM,
        dropout=config.DROPOUT,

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

    return model


def infer_one_fold(all_df, fold, val_well, device):
    """
    对单个 fold 的验证井进行推理。
    注意：这里必须加载该 fold 对应的 artifact 和 best model。
    """
    current_best_model = config.BEST_MODEL_PATH.replace(".pt", f"_fold{fold+1}_{val_well}.pt")
    current_artifact = config.ARTIFACT_PATH.replace(".pkl", f"_fold{fold+1}_{val_well}.pkl")

    if not os.path.exists(current_best_model):
        raise FileNotFoundError(f"找不到模型文件: {current_best_model}")

    if not os.path.exists(current_artifact):
        raise FileNotFoundError(f"找不到 artifact 文件: {current_artifact}")

    print(f"\n{'='*80}")
    print(f"Fold {fold+1} | 验证井: {val_well}")
    print("Model   :", current_best_model)
    print("Artifact:", current_artifact)

    art = load_artifacts(current_artifact)

    group2id = art["group2id"]
    member2id = art["member2id"]
    lith2id = art["lith2id"]
    scaler = art["scaler"]
    x_num_cols = art["x_num_cols"]
    use_seg = art["use_lith_seg_features"]

    # 当前 fold 的验证井
    val_raw = all_df[all_df[config.WELL_COL] == val_well].copy()
    val_raw = val_raw.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
    val_raw["_gid"] = np.arange(len(val_raw), dtype=int)

    # 构建模型输入表
    val_proc = val_raw.copy()

    map_text_to_id(val_proc, config.GROUP_COL, group2id, "group_id")
    map_text_to_id(val_proc, config.MEMBER_COL, member2id, "member_id")
    map_text_to_id(val_proc, config.LITH_COL, lith2id, "lith_id")

    if use_seg:
        val_proc = apply_lith_segment_features(
            val_proc,
            config.WELL_COL,
            config.DEPTH_COL,
            "lith_id",
            config.NUM_FEATS
        )

    val_proc = transform_df(val_proc, scaler, x_num_cols)

    if config.APPLY_NAN_TO_NUM:
        val_proc = safe_nan_to_num(
            val_proc,
            x_num_cols,
            nan=config.NAN_FILL_VALUE,
            posinf=config.INF_FILL_VALUE,
            neginf=config.INF_FILL_VALUE
        )

    infer_ds = ValInferDataset(
        val_proc,
        well_col=config.WELL_COL,
        depth_col=config.DEPTH_COL,
        x_num_cols=x_num_cols,
        window=config.WINDOW
    )

    infer_loader = DataLoader(
        infer_ds,
        batch_size=config.BATCH_SIZE,
        shuffle=False,
        num_workers=0
    )

    print("Val points    :", len(val_raw))
    print("Infer windows :", len(infer_ds))

    model = build_infer_model(art, device)
    state = load_state_safely(current_best_model, device)
    model.load_state_dict(state)
    model.eval()

    pred_dict = {}
    
    # ====== 新增：智能探测当前模型是否带有 CRF 层 ======
    actual_model = model.module if hasattr(model, "module") else model
    is_crf_model = hasattr(actual_model, "crf")

    with torch.no_grad():
        for x_num, g_id, m_id, l_id, gid in infer_loader:
            x_num = x_num.to(device)
            g_id  = g_id.to(device)
            m_id  = m_id.to(device)
            l_id  = l_id.to(device)

            # ====== 新增：根据模型类型选择不同的推理分支 ======
            if is_crf_model:
                # CRF 维特比解码分支：接收 Tuple，并直接使用 best_paths
                best_paths, _ = model(x_num, g_id, m_id, l_id)
                pred = best_paths.cpu().numpy()  # shape: [B, W]
            else:
                # 传统 Softmax 概率 argmax 分支
                logits = model(x_num, g_id, m_id, l_id)
                pred = logits.argmax(dim=-1).cpu().numpy()  # shape: [B, W]
                
            gid = gid.numpy()

            for i in range(pred.shape[0]):
                for j in range(pred.shape[1]):
                    pred_dict[int(gid[i, j])] = int(pred[i, j])

    val_raw[config.PRED_COL] = val_raw["_gid"].map(pred_dict).astype("Int64")
    val_raw["fold"] = fold + 1
    val_raw["val_well"] = val_well
    val_raw["model_path"] = current_best_model
    val_raw["artifact_path"] = current_artifact

    miss = int(val_raw[config.PRED_COL].isna().sum())
    print("Pred missing  :", miss)

    return val_raw


def main():
    os.makedirs(config.RUN_DIR, exist_ok=True)
    device = resolve_device(config.DEVICE)

    data_path = getattr(config, "ALL_DATA_CSV", "data/all_data.csv")
    all_df = pd.read_csv(data_path, encoding="utf-8-sig")

    # 建议和 train.py 保持一致。
    # 如果你的 train.py 用的是 unique()，这里也用 unique()，避免 fold 顺序错位。
    wells = all_df[config.WELL_COL].unique()

    print("DEVICE:", device)
    print("MODEL :", config.MODEL_NAME)
    print("ALL_DATA_CSV:", data_path)
    print("Detected wells:", list(wells))

    all_outputs = []

    for fold, val_well in enumerate(wells):
        fold_out = infer_one_fold(all_df, fold, val_well, device)
        all_outputs.append(fold_out)

        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    out_all = pd.concat(all_outputs, axis=0, ignore_index=True)

    cols_out = (
        ["fold", "val_well"]
        + [config.DEPTH_COL, config.GROUP_COL, config.MEMBER_COL, config.WELL_COL]
        + config.NUM_FEATS
        + [config.LITH_COL, config.FACIES_COL, config.PRED_COL]
    )

    # 防止某些列不存在时报错
    cols_out = [c for c in cols_out if c in out_all.columns]
    out_all = out_all[cols_out].copy()

    out_path = getattr(
        config,
        "OUT_CV_VAL_PRED_CSV",
        os.path.join(config.RUN_DIR, "cv7_all_val_predictions.csv")
    )

    out_all.to_csv(out_path, index=False, encoding="utf-8-sig")

    print("\n" + "#"*80)
    print("已完成 7 折验证井真实值与预测值导出")
    print("Saved:", out_path)
    print("Total rows:", len(out_all))
    print("Preview:")
    print(out_all.head(10))
    print("#"*80)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())