# -*- coding: utf-8 -*-
"""
src/train/losses.py

目标：
- 支持 6 种 loss 组合（与你 config.LOSS_MODE 对齐）：
  1) "cls"
  2) "cls_map"
  3) "cls_cons_a"
  4) "cls_cons_b"
  5) "cls_map_cons_a"
  6) "cls_map_cons_b"

约束含义（与你前面讨论一致）：
- Lcls：标准点级分类交叉熵（可带 class_weights）
- Lmap（soft）：多岩性 -> 一岩相 的“允许映射”软约束
    直观：对每个样本点，若模型把概率质量分配给“该岩性在训练中从未出现过的岩相”，就惩罚这部分概率质量。
- Lcons：
    (a) lith_id 不变 => facies 概率分布应相邻一致（在窗口内相邻点做 KL / JS / L2）
    (b) seg_id 段内一致：同一 seg 内 logits/prob 不应发散（对每个段内 prob 的方差做惩罚）

注意：
- Lmap 需要 allowed_mask: [n_lith, K]，表示每个 lith_id 允许的 facies 集合（由训练集统计得到）
- Lcons(b) 需要 seg_id（Dataset return_seg_id=True 时返回）
- 所有 loss 都在 torch 上计算，支持 GPU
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


def _js_divergence(p: torch.Tensor, q: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    """
    Jensen-Shannon divergence (symmetric, bounded).
    p,q: (..., K) probability distributions
    """
    p = torch.clamp(p, min=eps)
    q = torch.clamp(q, min=eps)
    m = 0.5 * (p + q)
    kl_pm = torch.sum(p * (_safe_log(p, eps) - _safe_log(m, eps)), dim=-1)
    kl_qm = torch.sum(q * (_safe_log(q, eps) - _safe_log(m, eps)), dim=-1)
    return 0.5 * (kl_pm + kl_qm)


def _kl_divergence(p: torch.Tensor, q: torch.Tensor, eps: float = 1e-8) -> torch.Tensor:
    """
    KL(p || q)
    p,q: (..., K) probability distributions
    """
    p = torch.clamp(p, min=eps)
    q = torch.clamp(q, min=eps)
    return torch.sum(p * (_safe_log(p, eps) - _safe_log(q, eps)), dim=-1)


# -------------------------
# Allowed mask builder for Lmap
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
    根据训练集统计 (lith_id -> facies) 共现，构造 allowed_mask。
    allowed_mask[lith, k] = 1 表示该 lith_id 允许 facies=k；否则 0。

    - min_count: 共现计数低于该阈值就不视为允许（抑制偶然噪声）

    返回：
      allowed_mask: torch.BoolTensor [n_lith, n_facies]
      table: DataFrame（便于你调试/输出）
    """
    lith = pd.to_numeric(train_df[lith_col], errors="raise").astype(int)
    facies = pd.to_numeric(train_df[facies_col], errors="raise").astype(int)

    tab = (
        pd.DataFrame({"lith": lith, "facies": facies})
        .groupby(["lith", "facies"])
        .size()
        .reset_index(name="count")
    )

    mask = torch.zeros((n_lith, n_facies), dtype=torch.bool)
    for _, row in tab.iterrows():
        li = int(row["lith"])
        fa = int(row["facies"])
        ct = int(row["count"])
        if 0 <= li < n_lith and 0 <= fa < n_facies and ct >= int(min_count):
            mask[li, fa] = True

    return mask, tab.sort_values(["lith", "facies"]).reset_index(drop=True)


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
    """
    logits: [B,W,K]
    y:      [B,W]
    """
    return F.cross_entropy(
        logits.reshape(-1, K),
        y.reshape(-1),
        weight=class_weights
    )


def loss_map_soft(
    logits: torch.Tensor,
    lith_id: torch.Tensor,
    allowed_mask: torch.Tensor,
    *,
    eps: float = 1e-8,
) -> torch.Tensor:
    """
    Lmap(soft):
    对每个点 i，计算模型对“不允许 facies”的概率质量之和 mass_illegal，
    惩罚它：E[mass_illegal]

    logits:      [B,W,K]
    lith_id:     [B,W]  (0..n_lith-1), 0 可以是 UNK（也允许参与；若你想对 UNK 不约束，可在 allowed_mask[0] 全 True）
    allowed_mask:[n_lith,K] bool
    """
    B, W, K = logits.shape
    probs = F.softmax(logits, dim=-1)  # [B,W,K]

    # gather allowed per point
    # allowed_mask[lith_id] -> [B,W,K]
    allowed = allowed_mask[lith_id]  # bool
    illegal = ~allowed
    mass_illegal = torch.sum(probs * illegal.float(), dim=-1)  # [B,W]
    return mass_illegal.mean()


def loss_cons_a(
    logits: torch.Tensor,
    lith_id: torch.Tensor,
    *,
    method: str = "js",   # "js" | "kl" | "l2"
    eps: float = 1e-8
) -> torch.Tensor:
    """
    Lcons(a): lith_id 相邻不变 => 相邻 facies 概率分布应一致
    - 在窗口内做相邻差分（t 与 t+1）
    - 只在 lith_id[t] == lith_id[t+1] 的位置计算一致性损失

    logits:  [B,W,K]
    lith_id: [B,W]
    """
    probs = F.softmax(logits, dim=-1)  # [B,W,K]
    p0 = probs[:, :-1, :]              # [B,W-1,K]
    p1 = probs[:, 1:, :]               # [B,W-1,K]

    same = (lith_id[:, :-1] == lith_id[:, 1:])  # [B,W-1] bool
    if same.sum() == 0:
        return torch.zeros((), device=logits.device)

    if method == "js":
        d = _js_divergence(p0, p1, eps=eps)  # [B,W-1]
    elif method == "kl":
        # 对称 KL：0.5*(KL(p0||p1)+KL(p1||p0))
        d = 0.5 * (_kl_divergence(p0, p1, eps=eps) + _kl_divergence(p1, p0, eps=eps))
    elif method == "l2":
        d = torch.mean((p0 - p1) ** 2, dim=-1)
    else:
        raise ValueError(f"Unknown cons_a method: {method}")

    return d[same].mean()


def loss_cons_b(
    logits: torch.Tensor,
    seg_id: torch.Tensor,
    *,
    use_probs: bool = True,
    eps: float = 1e-8
) -> torch.Tensor:
    """
    Lcons(b): 同一 seg_id 段内一致（段内概率分布不要发散）
    - 对每个 batch 的每个 seg，计算段内 probs 的方差（或 logits 的方差），再求均值。

    logits: [B,W,K]
    seg_id: [B,W]  (同一窗口内的 seg_id 值，来自你构造的 lith RLE 分段)
    """
    if seg_id is None:
        raise RuntimeError("loss_cons_b requires seg_id, but seg_id is None.")

    x = F.softmax(logits, dim=-1) if use_probs else logits  # [B,W,K]
    B, W, K = x.shape

    # 逐 batch 处理（seg_id 不同 batch 不共享）
    total = torch.zeros((), device=logits.device)
    denom = 0

    for b in range(B):
        sid = seg_id[b]  # [W]
        xb = x[b]        # [W,K]
        uniq = torch.unique(sid)

        for u in uniq:
            idx = (sid == u)
            n = int(idx.sum().item())
            if n <= 1:
                continue
            seg_vals = xb[idx]             # [n,K]
            mu = seg_vals.mean(dim=0, keepdim=True)
            var = ((seg_vals - mu) ** 2).mean()  # scalar
            total = total + var
            denom += 1

    if denom == 0:
        return torch.zeros((), device=logits.device)
    return total / float(denom)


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
    # 可选：给 cons 方法选择（你说“两种方法可采用”）
    cons_a_method: str = "js",   # "js" | "kl" | "l2"
    cons_b_use_probs: bool = True,
) -> Tuple[torch.Tensor, Dict[str, torch.Tensor]]:
    """
    返回：
      total_loss, parts
    parts 包含：Lcls, Lmap, Lcons, Ltotal
    """
    assert logits.dim() == 3, "logits must be [B,W,K]"
    K = logits.shape[-1]
    mode = str(loss_mode).lower().strip()

    # ---- base: Lcls ----
    Lcls = loss_cls(logits, y, K=K, class_weights=class_weights)

    # ---- optional parts init ----
    Lmap = torch.zeros((), device=logits.device)
    Lcons = torch.zeros((), device=logits.device)

    # ---- Lmap ----
    if "map" in mode:
        if allowed_mask is None:
            raise RuntimeError("LOSS_MODE contains 'map' but allowed_mask is None. Build it from train first.")
        Lmap = loss_map_soft(logits, lith_id, allowed_mask)
    # ---- Lcons ----
    if "cons_a" in mode:
        Lcons = loss_cons_a(logits, lith_id, method=cons_a_method)
    elif "cons_b" in mode:
        Lcons = loss_cons_b(logits, seg_id, use_probs=cons_b_use_probs)

    # ---- composition rules ----
    # 支持 6 种组合：
    # cls
    # cls_map
    # cls_cons_a
    # cls_cons_b
    # cls_map_cons_a
    # cls_map_cons_b
    if mode == "cls":
        total = Lcls
    elif mode == "cls_map":
        total = Lcls + float(lambda_map) * Lmap
    elif mode == "cls_cons_a":
        total = Lcls + float(lambda_cons) * Lcons
    elif mode == "cls_cons_b":
        total = Lcls + float(lambda_cons) * Lcons
    elif mode == "cls_map_cons_a":
        total = Lcls + float(lambda_map) * Lmap + float(lambda_cons) * Lcons
    elif mode == "cls_map_cons_b":
        total = Lcls + float(lambda_map) * Lmap + float(lambda_cons) * Lcons
    else:
        raise ValueError(
            f"Unknown loss_mode='{loss_mode}'. "
            f"Expected one of: cls, cls_map, cls_cons_a, cls_cons_b, cls_map_cons_a, cls_map_cons_b"
        )

    parts = {
        "Lcls": Lcls.detach(),
        "Lmap": Lmap.detach(),
        "Lcons": Lcons.detach(),
        "Ltotal": total.detach(),
    }
    return total, parts
