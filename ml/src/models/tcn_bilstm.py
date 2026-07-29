# -*- coding: utf-8 -*-
import torch
import torch.nn as nn
from src.models.tcn import TemporalBlock

import torch
import torch.nn as nn
from src.models.tcn import TemporalBlock


class TCNBiLSTM(nn.Module):
    """
    轻量版 TCN + LSTM baseline
    目的：作为比 TCN 稍强的序列上下文基线，而不是过强 backbone。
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
        dropout=0.4,
        lstm_hidden=64,
        num_layers=1,
        nhead=4,  # 兼容 factory，不使用
    ):
        super().__init__()

        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)

        d_in = d_num + 3 * d_emb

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

        # 关键：单向 LSTM + 小 hidden
        self.lstm = nn.LSTM(
            input_size=tcn_channels,
            hidden_size=lstm_hidden,
            num_layers=1,
            batch_first=True,
            bidirectional=False,
            dropout=0.0,
        )

        self.dropout = nn.Dropout(dropout)
        self.head = nn.Linear(lstm_hidden, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        x = torch.cat(
            [
                x_num,
                self.emb_g(group_id),
                self.emb_m(member_id),
                self.emb_l(lith_id),
            ],
            dim=-1,
        )

        x = self.tcn(x.transpose(1, 2)).transpose(1, 2)

        lstm_out, _ = self.lstm(x)

        logits = self.head(self.dropout(lstm_out))

        return logits