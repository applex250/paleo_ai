# -*- coding: utf-8 -*-
import torch.nn as nn
import torch.nn.functional as F
import torch


class CNNLSTM(nn.Module):
    def __init__(self, d_num, n_group, n_member, n_lith, n_classes,
                 d_emb=8, cnn_channels=128, lstm_hidden=128, dropout=0.4):
        super().__init__()
        self.emb_g = nn.Embedding(n_group,  d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith,   d_emb)

        d_in = d_num + 3*d_emb
        self.conv1 = nn.Conv1d(d_in, cnn_channels, kernel_size=5, padding=2)
        self.conv2 = nn.Conv1d(cnn_channels, cnn_channels, kernel_size=5, padding=2)
        self.drop = nn.Dropout(dropout)

        self.lstm = nn.LSTM(
            input_size=cnn_channels,
            hidden_size=lstm_hidden,
            num_layers=1,
            batch_first=True,
            bidirectional=True,
        )
        self.head = nn.Linear(2*lstm_hidden, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)

        x = torch.cat([x_num, eg, em, el], dim=-1)  # [B,W,D]
        x = x.transpose(1, 2)                       # [B,D,W]
        x = F.relu(self.conv1(x))
        x = self.drop(x)
        x = F.relu(self.conv2(x))
        x = self.drop(x)
        x = x.transpose(1, 2)                       # [B,W,C]
        x, _ = self.lstm(x)
        return self.head(x)                         # [B,W,K]
