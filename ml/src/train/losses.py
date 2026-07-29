# # -*- coding: utf-8 -*-
# """
# src/train/losses.py
# - 重构版 Map Loss：基于“逻辑裕量”的铰链损失 (Hinge Loss)。
# - 统一 Consistency Loss：保持 1D TV 全变分去噪（用户反馈完美）。
# """

# from __future__ import annotations
# from dataclasses import dataclass
# from typing import Dict, Optional, Tuple

# import numpy as np
# import torch
# import torch.nn.functional as F
# import pandas as pd

# # -------------------------
# # utilities
# # -------------------------

# def _safe_log(x: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
#     return torch.log(torch.clamp(x, min=eps))

# # -------------------------
# # Allowed mask builder (恢复为严格布尔矩阵)
# # -------------------------

# def build_allowed_mask_from_train(
#     train_df: pd.DataFrame,
#     *,
#     lith_col: str,
#     facies_col: str,
#     n_lith: int,
#     n_facies: int,
#     min_count: int = 1,
# ) -> Tuple[torch.Tensor, pd.DataFrame]:
#     """
#     根据训练集统计 (lith_id -> facies) 共现，构造布尔掩码。
#     只要出现过，即视为地质上“可能”的组合。
#     """
#     lith = pd.to_numeric(train_df[lith_col], errors="raise").astype(int)
#     facies = pd.to_numeric(train_df[facies_col], errors="raise").astype(int)

#     # 统计共现次数
#     counts = pd.crosstab(lith, facies)
    
#     # 初始化掩码 (0=非法, 1=合法)
#     mask = torch.zeros((n_lith, n_facies), dtype=torch.bool)

#     for li in range(n_lith):
#         if li in counts.index:
#             for fa in range(n_facies):
#                 if fa in counts.columns:
#                     if counts.loc[li, fa] >= min_count:
#                         mask[li, fa] = True
                        
#     return mask, counts

# # -------------------------
# # Loss components
# # -------------------------

# def loss_cls(
#     logits: torch.Tensor,
#     y: torch.Tensor,
#     *,
#     K: int,
#     class_weights: Optional[torch.Tensor] = None,
# ) -> torch.Tensor:
#     """带标签平滑的交叉熵"""
#     return F.cross_entropy(
#         logits.reshape(-1, K),
#         y.reshape(-1),
#         weight=class_weights,
#         label_smoothing=0.05
#     )

# def loss_map_hinge(
#     logits: torch.Tensor,
#     lith_id: torch.Tensor,
#     allowed_mask: torch.Tensor,
#     margin: float = 0.9,
# ) -> torch.Tensor:
#     """
#     全新设计的 Map Loss：Marginal Hinge Loss
#     逻辑：
#     1. 计算当前深度点所有“合法类别”的概率总和 P_valid。
#     2. 如果 P_valid > margin (例如 0.9)，Loss = 0（不干预模型学习）。
#     3. 如果 P_valid < margin，惩罚 (margin - P_valid)。
    
#     优势：它只修正明显的“地质逻辑错误”，不干涉模型在合法类别中的正常竞争，从而保住准确率。
#     """
#     probs = F.softmax(logits, dim=-1) # [B, W, K]
    
#     # 提取合法掩码 [B, W, K]
#     # allowed_mask 是布尔型，True=1.0, False=0.0
#     valid_mask = allowed_mask[lith_id].float() 
    
#     # 计算合法类别的总概率质量
#     p_valid_sum = torch.sum(probs * valid_mask, dim=-1) # [B, W]
    
#     # Hinge Loss: max(0, margin - p_valid_sum)
#     # 只有当合法概率不足时才产生惩罚
#     loss = torch.clamp(margin - p_valid_sum, min=0.0)
    
#     return loss.mean()

# def loss_cons(
#     logits: torch.Tensor,
#     lith_id: torch.Tensor,
# ) -> torch.Tensor:
#     """统一连续性约束 (1D TV Loss) - 用户反馈：完美，保持不变"""
#     log_p = F.log_softmax(logits, dim=-1)
#     p0 = log_p[:, :-1, :]
#     p1 = log_p[:, 1:, :]
#     same_lith = (lith_id[:, :-1] == lith_id[:, 1:])
    
#     if same_lith.sum() == 0:
#         return torch.zeros((), device=logits.device, requires_grad=True)

#     tv_loss = torch.abs(p0 - p1).sum(dim=-1)
#     return tv_loss[same_lith].mean()

# # -------------------------
# # loss composition
# # -------------------------

# def compute_loss(
#     *,
#     logits: torch.Tensor,
#     y: torch.Tensor,
#     lith_id: torch.Tensor,
#     class_weights: Optional[torch.Tensor],
#     allowed_mask: Optional[torch.Tensor],
#     loss_mode: str,
#     seg_id: Optional[torch.Tensor] = None,
#     lambda_map: float = 0.0,
#     lambda_cons: float = 0.0,
#     **kwargs
# ) -> Tuple[torch.Tensor, Dict[str, torch.Tensor]]:
#     """
#     组合计算
#     """
#     assert logits.dim() == 3, "logits must be [B,W,K]"
#     K = logits.shape[-1]
#     mode = str(loss_mode).lower().strip()

#     Lcls = loss_cls(logits, y, K=K, class_weights=class_weights)
#     Lmap = torch.zeros((), device=logits.device)
#     Lcons = torch.zeros((), device=logits.device)

#     if "map" in mode:
#         if allowed_mask is None:
#             raise RuntimeError("LOSS_MODE contains 'map' but allowed_mask is None.")
#         # 使用全新的 Hinge 逻辑
#         Lmap = loss_map_hinge(logits, lith_id, allowed_mask, margin=0.9)
        
#     if "cons" in mode:
#         Lcons = loss_cons(logits, lith_id)

#     # 最终组合：注意 lambda_map 建议设置在 0.5 - 1.0 之间
#     total = Lcls + float(lambda_map) * Lmap + float(lambda_cons) * Lcons

#     parts = {
#         "Lcls": Lcls.detach(),
#         "Lmap": Lmap.detach(),
#         "Lcons": Lcons.detach(),
#         "Ltotal": total.detach(),
#     }
#     return total, parts

# -*- coding: utf-8 -*-
"""
src/train/losses.py
- Macro-Map Loss：基于邻域平滑的宏观岩相约束，完美解决薄夹层导致的横纹噪音。
- 1D TV Cons Loss：保持完美效果的连续性去噪。
"""

from __future__ import annotations
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

import numpy as np
import torch
import torch.nn.functional as F
import pandas as pd

# -------------------------
# utilities
# -------------------------

def _safe_log(x: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    return torch.log(torch.clamp(x, min=eps))

# -------------------------
# Allowed mask builder (严格布尔掩码)
# -------------------------

def build_allowed_mask_from_train(
    train_df: pd.DataFrame,
    *,
    lith_col: str,
    facies_col: str,
    n_lith: int,
    n_facies: int,
    min_count: int = 1,
) -> Tuple[torch.Tensor, pd.DataFrame]:
    """
    恢复为严格的布尔掩码：0=非法，1=合法。
    """
    lith = pd.to_numeric(train_df[lith_col], errors="raise").astype(int)
    facies = pd.to_numeric(train_df[facies_col], errors="raise").astype(int)

    counts = pd.crosstab(lith, facies)
    mask = torch.zeros((n_lith, n_facies), dtype=torch.bool)

    for li in range(n_lith):
        if li in counts.index:
            for fa in range(n_facies):
                if fa in counts.columns:
                    if counts.loc[li, fa] >= min_count:
                        mask[li, fa] = True
                        
    return mask, counts

# -------------------------
# Loss components
# -------------------------

def loss_cls(
    logits: torch.Tensor,
    y: torch.Tensor,
    *,
    K: int,
    class_weights: Optional[torch.Tensor] = None,
) -> torch.Tensor:
    """分类损失"""
    return F.cross_entropy(
        logits.reshape(-1, K),
        y.reshape(-1),
        weight=class_weights,
        label_smoothing=0.05
    )

def loss_map_macro(
    logits: torch.Tensor,
    lith_id: torch.Tensor,
    allowed_mask: torch.Tensor,
    margin: float = 0.9,
    window_size: int = 15, # 地质平滑窗口 (假设 0.125m 采样，15 个点约 2 米)
) -> torch.Tensor:
    """
    终极版 Map Loss: Macro-Neighborhood Hinge Loss
    核心原理：不惩罚局部的岩性薄夹层，只惩罚宏观上完全非法的地质段。
    """
    probs = F.softmax(logits, dim=-1) # [B, W, K]
    B, W, K = probs.shape
    
    # 提取逐点的合法掩码 [B, W, K]
    valid_mask = allowed_mask[lith_id].float() 
    
    # --- 核心创新：对掩码进行 1D 滑动平均平滑 ---
    # 将形状转为 [B, K, W] 以适应 Conv1d
    valid_mask_t = valid_mask.transpose(1, 2)
    
    # 构建均值滤波器核 [K, 1, window_size]
    kernel = torch.ones((K, 1, window_size), device=logits.device) / window_size
    pad = window_size // 2
    
    # 分组卷积 (groups=K) 保证各个类别的掩码独立平滑
    # 这一步把孤立的非法薄层(0)被周围合法的(1)淹没，把孤立的合法薄层(1)被周围非法的(0)淹没
    smoothed_mask_t = F.conv1d(valid_mask_t, kernel, padding=pad, groups=K)
    
    # 转回 [B, W, K]
    smoothed_mask = smoothed_mask_t.transpose(1, 2)
    
    # 计算邻域平滑后的合法概率总和
    p_valid_sum = torch.sum(probs * smoothed_mask, dim=-1) # [B, W]
    
    # Hinge Loss: 只在宏观上概率不足 margin 时才惩罚
    loss = torch.clamp(margin - p_valid_sum, min=0.0)
    
    return loss.mean()

def loss_cons(
    logits: torch.Tensor,
    lith_id: torch.Tensor,
) -> torch.Tensor:
    """统一连续性约束 (1D TV Loss)"""
    log_p = F.log_softmax(logits, dim=-1)
    p0 = log_p[:, :-1, :]
    p1 = log_p[:, 1:, :]
    same_lith = (lith_id[:, :-1] == lith_id[:, 1:])
    
    if same_lith.sum() == 0:
        return torch.zeros((), device=logits.device, requires_grad=True)

    tv_loss = torch.abs(p0 - p1).sum(dim=-1)
    return tv_loss[same_lith].mean()

# -------------------------
# loss composition
# -------------------------

def compute_loss(
    *,
    logits: torch.Tensor,
    y: torch.Tensor,
    lith_id: torch.Tensor,
    class_weights: Optional[torch.Tensor],
    allowed_mask: Optional[torch.Tensor],
    loss_mode: str,
    seg_id: Optional[torch.Tensor] = None,
    lambda_map: float = 0.0,
    lambda_cons: float = 0.0,
    **kwargs
) -> Tuple[torch.Tensor, Dict[str, torch.Tensor]]:
    """
    组合计算
    """
    assert logits.dim() == 3, "logits must be [B,W,K]"
    K = logits.shape[-1]
    mode = str(loss_mode).lower().strip()

    Lcls = loss_cls(logits, y, K=K, class_weights=class_weights)
    Lmap = torch.zeros((), device=logits.device)
    Lcons = torch.zeros((), device=logits.device)

    if "map" in mode:
        if allowed_mask is None:
            raise RuntimeError("LOSS_MODE contains 'map' but allowed_mask is None.")
        # 调用宏观平滑版的 Macro-Map
        Lmap = loss_map_macro(logits, lith_id, allowed_mask, margin=0.9, window_size=15)
        
    if "cons" in mode:
        Lcons = loss_cons(logits, lith_id)

    total = Lcls + float(lambda_map) * Lmap + float(lambda_cons) * Lcons

    parts = {
        "Lcls": Lcls.detach(),
        "Lmap": Lmap.detach(),
        "Lcons": Lcons.detach(),
        "Ltotal": total.detach(),
    }
    return total, parts