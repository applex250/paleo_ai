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


class PredictDataset(Dataset):
    """
    无标签推理 Dataset：
    - 不重叠滑窗
    - 末尾补一窗，确保覆盖尾部
    - 返回全局行号 _gid 用于回填预测结果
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
                continue

            # 非重叠窗口
            for s in range(0, n - self.window + 1, self.window):
                self.starts.append((str(well), s))

            # 末尾补窗，避免尾部未覆盖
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


def check_predict_input_columns(df: pd.DataFrame):
    """
    无标签推理输入检查：
    必须存在模型推理所需的基本字段，但不要求 FACIES_COL 存在。
    """
    required_cols = [
        config.DEPTH_COL,
        config.GROUP_COL,
        config.MEMBER_COL,
        config.WELL_COL,
        config.LITH_COL,
    ] + list(config.NUM_FEATS)

    missing = [c for c in required_cols if c not in df.columns]
    if missing:
        raise ValueError(f"预测输入缺少必要列: {missing}")

    # 关键文本列不允许为空
    text_cols = [config.GROUP_COL, config.MEMBER_COL, config.WELL_COL, config.LITH_COL]
    for col in text_cols:
        if df[col].isna().any():
            n_bad = int(df[col].isna().sum())
            raise ValueError(f"预测输入列 {col} 存在空值，数量={n_bad}")

    # 数值列必须可转数值
    for col in [config.DEPTH_COL] + list(config.NUM_FEATS):
        try:
            pd.to_numeric(df[col], errors="raise")
        except Exception as e:
            raise ValueError(f"预测输入列 {col} 不能安全转换为数值: {e}")


def main():
    os.makedirs(config.RUN_DIR, exist_ok=True)
    device = resolve_device(config.DEVICE)

    print("MODEL:", config.MODEL_NAME)
    print("BEST_MODEL_PATH:", config.BEST_MODEL_PATH)
    print("ARTIFACT_PATH:", config.ARTIFACT_PATH)
    print("PREDICT_CSV:", config.PREDICT_CSV)
    print("OUT_PREDICT_CSV:", config.OUT_PREDICT_CSV)

    # 1) 读取 artifacts
    art = load_artifacts(config.ARTIFACT_PATH)
    schema = art["schema"]
    group2id = art["group2id"]
    member2id = art["member2id"]
    lith2id = art["lith2id"]
    scaler = art["scaler"]
    x_num_cols = art["x_num_cols"]
    K = art["K"]
    use_seg = art["use_lith_seg_features"]

    # 2) 读取无标签输入
    pred_raw = pd.read_csv(config.PREDICT_CSV, encoding="utf-8-sig")
    check_predict_input_columns(pred_raw)

    pred_raw = pred_raw.sort_values([config.WELL_COL, config.DEPTH_COL]).reset_index(drop=True)
    pred_raw["_gid"] = np.arange(len(pred_raw), dtype=int)

    # 3) 构建推理输入副本
    pred_proc = pred_raw.copy()

    # 文本 -> id（未知类别映射为 UNK=0）
    map_text_to_id(pred_proc, config.GROUP_COL,  group2id,  "group_id")
    map_text_to_id(pred_proc, config.MEMBER_COL, member2id, "member_id")
    map_text_to_id(pred_proc, config.LITH_COL,   lith2id,   "lith_id")

    # 可选：岩性段结构特征
    if use_seg:
        pred_proc = apply_lith_segment_features(
            pred_proc,
            config.WELL_COL,
            config.DEPTH_COL,
            "lith_id",
            config.NUM_FEATS
        )

    # scaler（使用训练阶段 fit 的 scaler）
    pred_proc = transform_df(pred_proc, scaler, x_num_cols)

    # nan_to_num 兜底
    if config.APPLY_NAN_TO_NUM:
        pred_proc = safe_nan_to_num(
            pred_proc,
            x_num_cols,
            nan=config.NAN_FILL_VALUE,
            posinf=config.INF_FILL_VALUE,
            neginf=config.INF_FILL_VALUE
        )

    # 4) 构建推理 DataLoader
    infer_ds = PredictDataset(
        pred_proc,
        well_col=config.WELL_COL,
        depth_col=config.DEPTH_COL,
        x_num_cols=x_num_cols,
        window=config.WINDOW
    )

    if len(infer_ds) == 0:
        raise ValueError(
            f"没有可用于推理的窗口。请检查输入井数据长度是否都小于 WINDOW={config.WINDOW}"
        )

    infer_loader = DataLoader(
        infer_ds,
        batch_size=config.BATCH_SIZE,
        shuffle=False,
        num_workers=0
    )

    print("Infer windows:", len(infer_ds), "approx points covered:", len(infer_ds) * config.WINDOW)

    # 5) 建模
    model = build_model(
        config.MODEL_NAME,
        d_num=len(x_num_cols),
        n_group=len(group2id),
        n_member=len(member2id),
        n_lith=len(lith2id),
        n_classes=K,
        d_emb=config.EMB_DIM,
        dropout=config.DROPOUT,

        # CNN / CNNLSTM
        cnn_channels=getattr(config, "CNN_CHANNELS", 128),

        # LSTM / CNNLSTM
        lstm_hidden=getattr(config, "LSTM_HIDDEN", 128),
        num_layers=getattr(config, "NUM_LAYERS", getattr(config, "N_LAYERS", 1)),

        # Transformer
        d_model=getattr(config, "D_MODEL", 128),
        nhead=getattr(config, "N_HEAD", 4),
        dim_ff=getattr(config, "D_FF", 256),
        max_len=getattr(config, "MAX_LEN", 4096),

        # TCN
        tcn_channels=getattr(config, "TCN_CHANNELS", 128),
        tcn_levels=getattr(config, "TCN_LEVELS", 4),
        tcn_kernel_size=getattr(config, "TCN_KERNEL_SIZE", 3),
    ).to(device)

    # 6) 加载权重
    try:
        state = torch.load(config.BEST_MODEL_PATH, map_location=device, weights_only=True)
    except TypeError:
        state = torch.load(config.BEST_MODEL_PATH, map_location=device)

    model.load_state_dict(state)
    model.eval()

    # 7) 推理并回填：gid -> pred / conf
    pred_dict = {}
    conf_dict = {}

    with torch.no_grad():
        for x_num, g_id, m_id, l_id, gid in infer_loader:
            x_num = x_num.to(device)
            g_id  = g_id.to(device)
            m_id  = m_id.to(device)
            l_id  = l_id.to(device)

            logits = model(x_num, g_id, m_id, l_id)              # [B, W, K]
            prob = torch.softmax(logits, dim=-1)                 # [B, W, K]
            pred = prob.argmax(dim=-1).cpu().numpy()             # [B, W]
            conf = prob.max(dim=-1).values.cpu().numpy()         # [B, W]
            gid  = gid.numpy()                                   # [B, W]

            for i in range(pred.shape[0]):
                for j in range(pred.shape[1]):
                    row_id = int(gid[i, j])
                    pred_dict[row_id] = int(pred[i, j])
                    conf_dict[row_id] = float(conf[i, j])

    # 8) 写回输出表
    pred_raw[config.PRED_COL] = pred_raw["_gid"].map(pred_dict).astype("Int64")
    pred_raw["预测置信度"] = pred_raw["_gid"].map(conf_dict).astype(float)

    miss = int(pred_raw[config.PRED_COL].isna().sum())
    print("Pred missing (not covered):", miss)

    # 动态导出列：如果原表有真值列，则一起保留；没有也不报错
    cols_out = [config.DEPTH_COL, config.GROUP_COL, config.MEMBER_COL, config.WELL_COL] \
               + list(config.NUM_FEATS) + [config.LITH_COL]

    if config.FACIES_COL in pred_raw.columns:
        cols_out.append(config.FACIES_COL)

    cols_out += [config.PRED_COL, "预测置信度"]

    out = pred_raw[cols_out].copy()
    out.to_csv(config.OUT_PREDICT_CSV, index=False, encoding="utf-8-sig")

    print("Saved:", config.OUT_PREDICT_CSV)
    print("\nPreview:\n", out.head(10))
    print("PREDICT_SUCCESS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())