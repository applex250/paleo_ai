# -*- coding: utf-8 -*-
import torch
import torch.nn as nn
from src.models.tcn import TemporalBlock

class MarkovGuidedAttention(nn.Module):
    """
    创新点：双轨马尔可夫引导注意力机制 (Dual-Track Markov-Guided Attention)
    结合数据驱动的自注意力与物理驱动的马尔可夫转移约束。
    """
    def __init__(self, hidden_dim, n_classes, nhead=4, dropout=0.1):
        super().__init__()
        self.n_classes = n_classes
        
        # 支路 1: 传统多头注意力 (数据驱动的特征相关性)
        self.standard_attn = nn.MultiheadAttention(
            embed_dim=hidden_dim, num_heads=nhead, dropout=dropout, batch_first=True
        )

        # 支路 2: 马尔可夫引导注意力 (物理驱动的地质相关性)
        # 将高维特征降维到 K 维岩相语义空间
        self.proj_q = nn.Linear(hidden_dim, n_classes)
        self.proj_k = nn.Linear(hidden_dim, n_classes)
        
        # 核心：可学习的 [K, K] 马尔可夫转移矩阵
        # 模型会在训练中自动学出瓦尔特相律 (可以提取出来画热力图放进论文)
        self.markov_matrix = nn.Parameter(torch.eye(n_classes))

        self.layer_norm = nn.LayerNorm(hidden_dim)
        self.dropout = nn.Dropout(dropout)

    def forward(self, x):
        # --- Track 1: Standard Attention ---
        attn_out, _ = self.standard_attn(x, x, x)

        # --- Track 2: Markov-Guided Attention ---
        # 1. 投影到岩相空间 [B, W, K]
        q_facies = self.proj_q(x) 
        k_facies = self.proj_k(x)

        # 2. 计算融入了马尔可夫矩阵的双线性注意力分数: Q * M * K^T
        # q_m shape: [B, W, K]
        q_m = torch.matmul(q_facies, self.markov_matrix) 
        # markov_scores shape: [B, W, W]
        markov_scores = torch.matmul(q_m, k_facies.transpose(1, 2)) 

        # 3. 缩放并归一化为注意力权重
        markov_weights = torch.softmax(markov_scores / (self.n_classes ** 0.5), dim=-1)

        # 4. 施加于原始特征 Value
        markov_out = torch.matmul(markov_weights, x) # [B, W, W] x [B, W, D] -> [B, W, D]

        # --- Feature Fusion ---
        # 残差连接 + 双轨融合
        out = x + self.dropout(attn_out) + self.dropout(markov_out)
        out = self.layer_norm(out)

        return out


class TCNBiLSTMMarkovAttn(nn.Module):
    """
    带有物理先验马尔可夫注意力的 TCN-BiLSTM 网络
    """
    def __init__(
        self, d_num, n_group, n_member, n_lith, n_classes,
        d_emb=8, tcn_channels=128, tcn_levels=4, tcn_kernel_size=3,
        dropout=0.3, lstm_hidden=128, num_layers=1, nhead=4
    ):
        super().__init__()
        self.emb_g = nn.Embedding(n_group, d_emb)
        self.emb_m = nn.Embedding(n_member, d_emb)
        self.emb_l = nn.Embedding(n_lith, d_emb)
        
        d_in = d_num + 3 * d_emb

        # TCN
        layers = []
        in_ch = d_in
        for i in range(tcn_levels):
            layers.append(
                TemporalBlock(
                    in_channels=in_ch, out_channels=tcn_channels,
                    kernel_size=tcn_kernel_size, dilation=2**i, dropout=dropout
                )
            )
            in_ch = tcn_channels
        self.tcn = nn.Sequential(*layers)

        # BiLSTM
        self.bilstm = nn.LSTM(
            input_size=tcn_channels, hidden_size=lstm_hidden,
            num_layers=num_layers, batch_first=True, bidirectional=True,
            dropout=dropout if num_layers > 1 else 0.0
        )

        # === 核心替换：使用自定义的马尔可夫双轨注意力 ===
        lstm_out_dim = lstm_hidden * 2
        self.markov_attention = MarkovGuidedAttention(
            hidden_dim=lstm_out_dim, n_classes=n_classes, nhead=nhead, dropout=dropout
        )

        # 分类头
        self.head = nn.Linear(lstm_out_dim, n_classes)

    def forward(self, x_num, group_id, member_id, lith_id):
        x = torch.cat([x_num, self.emb_g(group_id), self.emb_m(member_id), self.emb_l(lith_id)], dim=-1)
        x = self.tcn(x.transpose(1, 2)).transpose(1, 2)
        lstm_out, _ = self.bilstm(x)
        
        # 经过马尔可夫双轨注意力
        attn_out = self.markov_attention(lstm_out)
        
        # 完美兼容你原有的所有计算流程！
        return self.head(attn_out)