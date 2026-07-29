# -*- coding: utf-8 -*-
import torch
import torch.nn as nn


class LSTMSeq(nn.Module):
    def __init__(
        self,
        d_num,
        n_group,
        n_member,
        n_lith,
        n_classes,
        d_emb=8,
        lstm_hidden=128,
        dropout=0.4,
        num_layers=1,
    ):
        super().__init__()
        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)

        d_in = d_num + 3 * d_emb

        self.in_drop = nn.Dropout(dropout)

        self.lstm = nn.LSTM(
            input_size=d_in,
            hidden_size=lstm_hidden,
            num_layers=num_layers,
            batch_first=True,
            bidirectional=True,
            dropout=dropout if num_layers > 1 else 0.0,
        )

        self.out_drop = nn.Dropout(dropout)
        self.head = nn.Linear(2 * lstm_hidden, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)

        x = torch.cat([x_num, eg, em, el], dim=-1)   # [B, W, D]
        x = self.in_drop(x)
        x, _ = self.lstm(x)                          # [B, W, 2H]
        x = self.out_drop(x)
        return self.head(x)                          # [B, W, K]