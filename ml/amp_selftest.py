# -*- coding: utf-8 -*-
"""
阶段六 AMP 集成自测（plan §10.3）：run_one_epoch 在 CUDA 下 bf16 / fp16(+GradScaler) / 关闭
三种路径均可前向-反向并产出有限 loss；CPU 自动关闭 AMP。
运行：python ml/amp_selftest.py
"""
from __future__ import annotations

import torch
from torch.utils.data import DataLoader

from src.train.engine import run_one_epoch

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
BS, C, L, K = 4, 3, 16, 5


class TinyModel(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.lin = torch.nn.Conv1d(C, K, 1)

    def forward(self, x, g, m, l_id):  # 与平台 forward 签名一致
        return self.lin(x)


def loss_fn(logits, y, lith_id, class_weights, allowed_mask, loss_mode, seg_id, lambda_map, lambda_cons):
    loss = torch.nn.functional.cross_entropy(logits.reshape(-1, K), y.reshape(-1).long())
    parts = {
        "Lcls": loss.detach(),
        "Lmap": torch.tensor(0.0),
        "Lcons": torch.tensor(0.0),
        "Ltotal": loss.detach(),
    }
    return loss, parts


def make_batches(n=4):
    batches = []
    for _ in range(n):
        batches.append(
            (
                torch.randn(BS, C, L),
                torch.zeros(BS, L, dtype=torch.long),
                torch.zeros(BS, L, dtype=torch.long),
                torch.zeros(BS, L, dtype=torch.long),
                torch.zeros(BS, L, dtype=torch.long),
            )
        )
    return batches


def run(amp: str, use_scaler: bool) -> float:
    model = TinyModel().to(DEVICE)
    opt = torch.optim.AdamW(model.parameters(), lr=1e-2)
    scaler = (
        torch.amp.GradScaler("cuda", enabled=True)
        if (use_scaler and DEVICE == "cuda")
        else None
    )
    loader = make_batches()  # run_one_epoch 直接迭代 batch 列表
    loss, _ = run_one_epoch(
        model, loader, opt, DEVICE, K,
        train_mode=True,
        compute_loss_fn=loss_fn,
        amp_dtype=amp if DEVICE == "cuda" else "",
        grad_scaler=scaler,
        grad_clip=1.0,
    )
    return loss


def main() -> None:
    # 关闭
    assert torch.isfinite(torch.tensor(run("", False))), "AMP 关闭路径 loss 非有限"
    if DEVICE == "cuda":
        # bf16
        assert torch.isfinite(torch.tensor(run("bf16", False))), "bf16 路径 loss 非有限"
        # fp16 + GradScaler
        assert torch.isfinite(torch.tensor(run("fp16", True))), "fp16+GradScaler 路径 loss 非有限"
        print("[amp] CUDA bf16 / fp16(+scaler) / 关闭 三路径均产出有限 loss [OK]")
    else:
        print("[amp] CPU 环境：AMP 自动关闭，关闭路径 loss 有限 [OK]")
    print("amp_selftest: PASS")


if __name__ == "__main__":
    main()
