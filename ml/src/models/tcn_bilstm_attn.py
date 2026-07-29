# -*- coding: utf-8 -*-
import torch
import torch.nn as nn
from src.models.tcn import TemporalBlock


class TCNBiLSTMAttn(nn.Module):
    """
    TCN + BiLSTM + Standard Multi-Head Attention baseline
    输入：
        x_num:    [B, W, d_num]
        group_id: [B, W]
        member_id:[B, W]
        lith_id:  [B, W]
    输出：
        logits:   [B, W, n_classes]
    """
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
        nhead=4,
    ):
        super().__init__()

        # 1. 离散地质特征 Embedding
        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)

        d_in = d_num + 3 * d_emb

        # 2. TCN
        layers = []
        in_ch = d_in
        for i in range(tcn_levels):
            layers.append(
                TemporalBlock(
                    in_channels=in_ch,
                    out_channels=tcn_channels,
                    kernel_size=tcn_kernel_size,
                    dilation=2 ** i,
                    dropout=dropout,
                )
            )
            in_ch = tcn_channels

        self.tcn = nn.Sequential(*layers)

        # 3. BiLSTM
        self.bilstm = nn.LSTM(
            input_size=tcn_channels,
            hidden_size=lstm_hidden,
            num_layers=num_layers,
            batch_first=True,
            bidirectional=True,
            dropout=dropout if num_layers > 1 else 0.0,
        )

        lstm_out_dim = lstm_hidden * 2

        # 4. 普通 Multi-Head Attention
        self.attention = nn.MultiheadAttention(
            embed_dim=lstm_out_dim,
            num_heads=nhead,
            dropout=dropout,
            batch_first=True,
        )

        self.layer_norm = nn.LayerNorm(lstm_out_dim)
        self.dropout = nn.Dropout(dropout)

        # 5. 分类头
        self.head = nn.Linear(lstm_out_dim, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)

        x = torch.cat([x_num, eg, em, el], dim=-1)   # [B, W, D]

        x = x.transpose(1, 2)                        # [B, D, W]
        x = self.tcn(x)
        x = x.transpose(1, 2)                        # [B, W, C]

        lstm_out, _ = self.bilstm(x)                 # [B, W, 2H]

        attn_out, _ = self.attention(
            lstm_out,
            lstm_out,
            lstm_out,
        )

        x = self.layer_norm(lstm_out + self.dropout(attn_out))

        logits = self.head(x)                        # [B, W, K]

        return logits