# -*- coding: utf-8 -*-
from __future__ import annotations

from src.models.cnn_lstm import CNNLSTM
from src.models.transformer import TransformerSeq
from src.models.cnn import CNNSeq
from src.models.lstm import LSTMSeq
from src.models.tcn import TCNSeq
# --- 新增模型导入 ---
from src.models.tcn_bilstm_attn_crf import TCNBiLSTMAttnCRF
from src.models.tcn_bilstm_markov import TCNBiLSTMMarkovAttn
from src.models.tcn_bilstm_attn import TCNBiLSTMAttn
from src.models.tcn_bilstm import TCNBiLSTM
def _pick(d: dict, keys: list[str]) -> dict:
    return {k: d[k] for k in keys if k in d}


def build_model(name: str, **kwargs):
    name = name.lower()

    common_keys = ["d_num", "n_group", "n_member", "n_lith", "n_classes", "d_emb", "dropout"]
    cnnlstm_keys = common_keys + ["cnn_channels", "lstm_hidden"]
    trf_keys = common_keys + ["d_model", "nhead", "num_layers", "dim_ff", "max_len"]

    cnn_keys = common_keys + ["cnn_channels"]
    lstm_keys = common_keys + ["lstm_hidden", "num_layers"]
    tcn_keys = common_keys + ["tcn_channels", "tcn_levels", "tcn_kernel_size"]
    
    # --- 新增混合模型参数路由 ---
    tcn_bilstm_attn_keys = common_keys + ["tcn_channels", "tcn_levels", "tcn_kernel_size", "lstm_hidden", "num_layers", "nhead"]

    if name == "cnnlstm":
        return CNNLSTM(**_pick(kwargs, cnnlstm_keys))

    if name == "transformer":
        return TransformerSeq(**_pick(kwargs, trf_keys))

    if name == "cnn":
        return CNNSeq(**_pick(kwargs, cnn_keys))

    if name == "lstm":
        return LSTMSeq(**_pick(kwargs, lstm_keys))

    if name == "tcn":
        return TCNSeq(**_pick(kwargs, tcn_keys))

    # --- 新增模型实例化 ---
    if name == "tcn_bilstm_attn":
        return TCNBiLSTMAttn(**_pick(kwargs, tcn_bilstm_attn_keys))

    # ====== 新增路由 ======
    if name == "tcn_bilstm_attn_crf":
        return TCNBiLSTMAttnCRF(**_pick(kwargs, tcn_bilstm_attn_keys))
    
    if name == "tcn_bilstm_markov":
        return TCNBiLSTMMarkovAttn(**_pick(kwargs, tcn_bilstm_attn_keys))
    
    if name == "tcn_bilstm":
        return TCNBiLSTM(**_pick(kwargs, tcn_bilstm_attn_keys))
    
    raise ValueError(f"Unknown model name: {name}")


