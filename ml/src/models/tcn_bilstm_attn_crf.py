# -*- coding: utf-8 -*-
import torch
import torch.nn as nn
# from torchcrf import CRF
from src.models.tcn import TemporalBlock  # 复用已有的 TCN 模块

class TCNBiLSTMAttnCRF(nn.Module):
    def __init__(
        self,
        d_num,
        n_group,
        n_member,
        n_lith,
        n_classes,
        d_emb=8,
        tcn_channels=128,
        tcn_levels=4,
        tcn_kernel_size=3,
        dropout=0.3,
        lstm_hidden=128,
        num_layers=1,
        nhead=4
    ):
        super().__init__()
        # --- 1. 离散特征 Embedding ---
        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)
        
        d_in = d_num + 3 * d_emb

        # --- 2. TCN 模块 ---
        layers = []
        in_ch = d_in
        for i in range(tcn_levels):
            dilation = 2 ** i
            layers.append(
                TemporalBlock(
                    in_channels=in_ch,
                    out_channels=tcn_channels,
                    kernel_size=tcn_kernel_size,
                    dilation=dilation,
                    dropout=dropout,
                )
            )
            in_ch = tcn_channels
        self.tcn = nn.Sequential(*layers)

        # --- 3. BiLSTM 模块 ---
        self.bilstm = nn.LSTM(
            input_size=tcn_channels,
            hidden_size=lstm_hidden,
            num_layers=num_layers,
            batch_first=True,
            bidirectional=True,
            dropout=dropout if num_layers > 1 else 0.0
        )

        # --- 4. Multi-Head Attention ---
        lstm_out_dim = lstm_hidden * 2
        self.attention = nn.MultiheadAttention(
            embed_dim=lstm_out_dim,
            num_heads=nhead,
            dropout=0.2,
            batch_first=True
        )

        # --- 5. 分类发射头 ---
        self.head = nn.Linear(lstm_out_dim, n_classes)
        self.layer_norm = nn.LayerNorm(lstm_out_dim)

        # --- 6. 核心新增：CRF 层 ---
        self.crf = CRF(n_classes, batch_first=True)

    def forward(self, x_num, group_id, member_id, lith_id, tags=None):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)
        x = torch.cat([x_num, eg, em, el], dim=-1)

        x = x.transpose(1, 2)
        x = self.tcn(x)
        x = x.transpose(1, 2)

        lstm_out, _ = self.bilstm(x)
        attn_out, _ = self.attention(lstm_out, lstm_out, lstm_out)

        x = self.layer_norm(lstm_out + attn_out)

        # 这里输出的是发射分数 (Emissions)
        emissions = self.head(x)  # [B, W, K]

        # --- 动态路由分支 ---
        if tags is not None:
            # 训练阶段：传入了真实标签，计算负对数似然 (NLL Loss)
            loss = -self.crf(emissions, tags)
            return loss, emissions
        else:
            # 推理阶段：不传标签，触发 Viterbi 动态规划解码
            best_paths = self.crf.decode(emissions)
            # CRF 返回的是 List[List[int]]，需要转回 Tensor 以保持接口统一
            return torch.tensor(best_paths, device=emissions.device), emissions