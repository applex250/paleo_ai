# -*- coding: utf-8 -*-
import torch
import torch.nn as nn


class Chomp1d(nn.Module):
    def __init__(self, chomp_size: int):
        super().__init__()
        self.chomp_size = chomp_size

    def forward(self, x):
        if self.chomp_size == 0:
            return x
        return x[:, :, :-self.chomp_size].contiguous()


class TemporalBlock(nn.Module):
    def __init__(self, in_channels, out_channels, kernel_size, dilation, dropout=0.2):
        super().__init__()
        padding = (kernel_size - 1) * dilation

        self.conv1 = nn.Conv1d(
            in_channels,
            out_channels,
            kernel_size=kernel_size,
            padding=padding,
            dilation=dilation,
        )
        self.chomp1 = Chomp1d(padding)
        self.bn1 = nn.BatchNorm1d(out_channels)
        self.relu1 = nn.ReLU()
        self.drop1 = nn.Dropout(dropout)

        self.conv2 = nn.Conv1d(
            out_channels,
            out_channels,
            kernel_size=kernel_size,
            padding=padding,
            dilation=dilation,
        )
        self.chomp2 = Chomp1d(padding)
        self.bn2 = nn.BatchNorm1d(out_channels)
        self.relu2 = nn.ReLU()
        self.drop2 = nn.Dropout(dropout)

        self.net = nn.Sequential(
            self.conv1, self.chomp1, self.bn1, self.relu1, self.drop1,
            self.conv2, self.chomp2, self.bn2, self.relu2, self.drop2
        )

        self.downsample = nn.Conv1d(in_channels, out_channels, kernel_size=1) \
            if in_channels != out_channels else None
        self.final_relu = nn.ReLU()

    def forward(self, x):
        out = self.net(x)
        res = x if self.downsample is None else self.downsample(x)
        return self.final_relu(out + res)


class TCNSeq(nn.Module):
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
    ):
        super().__init__()
        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)

        d_in = d_num + 3 * d_emb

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
        self.head = nn.Linear(tcn_channels, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        eg = self.emb_g(group_id)
        em = self.emb_m(member_id)
        el = self.emb_l(lith_id)

        x = torch.cat([x_num, eg, em, el], dim=-1)   # [B, W, D]
        x = x.transpose(1, 2)                        # [B, D, W]
        x = self.tcn(x)                              # [B, C, W]
        x = x.transpose(1, 2)                        # [B, W, C]
        return self.head(x)                          # [B, W, K]