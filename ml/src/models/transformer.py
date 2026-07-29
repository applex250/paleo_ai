# -*- coding: utf-8 -*-
import numpy as np
import torch
import torch.nn as nn


class PositionalEncoding(nn.Module):
    def __init__(self, d_model: int, max_len: int = 4096):
        super().__init__()
        pe = torch.zeros(max_len, d_model, dtype=torch.float32)
        position = torch.arange(0, max_len, dtype=torch.float32).unsqueeze(1)
        div = torch.exp(torch.arange(0, d_model, 2, dtype=torch.float32) * (-np.log(10000.0) / d_model))
        pe[:, 0::2] = torch.sin(position * div)
        pe[:, 1::2] = torch.cos(position * div)
        self.register_buffer("pe", pe, persistent=False)

    def forward(self, x):
        W = x.size(1)
        return x + self.pe[:W].unsqueeze(0)


class TransformerSeq(nn.Module):
    def __init__(self, d_num, n_group, n_member, n_lith, n_classes,
                 d_emb=8, d_model=128, nhead=4, num_layers=2, dim_ff=256, dropout=0.5, max_len=4096):
        super().__init__()
        self.emb_g = nn.Embedding(n_group,  d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith,   d_emb)

        d_in = d_num + 3*d_emb
        self.proj = nn.Linear(d_in, d_model)
        self.pos  = PositionalEncoding(d_model, max_len=max_len)
        self.drop = nn.Dropout(dropout)

        enc_layer = nn.TransformerEncoderLayer(
            d_model=d_model, nhead=nhead, dim_feedforward=dim_ff,
            dropout=dropout, batch_first=True, activation="gelu", norm_first=True
        )
        self.encoder = nn.TransformerEncoder(enc_layer, num_layers=num_layers)
        self.head = nn.Linear(d_model, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)
        x = torch.cat([x_num, eg, em, el], dim=-1)  # [B,W,D]
        x = self.proj(x)
        x = self.pos(x)
        x = self.drop(x)
        x = self.encoder(x)
        return self.head(x)                          # [B,W,K]
