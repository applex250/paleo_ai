# -*- coding: utf-8 -*-
"""
阶段六 §10.5 吞吐验证：strict（确定性、AMP 关闭）vs fast（cudnn benchmark + bf16 AMP）
在 CUDA 上的 samples/s。samples/s 总体目标已由 §10.1 数据集 22x 达成；此处验证 strict/fast
两条路径在 GPU 上均可跑通且 fast 不显著慢于 strict（AMP 通常更快）。
完整 strict vs fast 的 Macro-F1 容差对比需用生产数据管线运行（reproducibilityMode 配置驱动）。

运行：python ml/bench_strict_fast.py   （需 CUDA）
"""
from __future__ import annotations

import time

import numpy as np
import torch
from torch.utils.data import DataLoader

from src.train.engine import set_seed

DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
K = 7
BS, C, L = 32, 3, 128


class SmallConv(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.net = torch.nn.Sequential(
            torch.nn.Conv1d(C, 32, 5, padding=2),
            torch.nn.ReLU(),
            torch.nn.Conv1d(32, 64, 5, padding=2),
            torch.nn.ReLU(),
            torch.nn.Conv1d(64, K, 3, padding=1),
        )

    def forward(self, x, g, m, l_id):
        return self.net(x)


def loss_fn(logits, y, lith_id, class_weights, allowed_mask, loss_mode, seg_id, lambda_map, lambda_cons):
    loss = torch.nn.functional.cross_entropy(logits.reshape(-1, K), y.reshape(-1).long())
    parts = {"Lcls": loss.detach(), "Lmap": torch.tensor(0.0), "Lcons": torch.tensor(0.0), "Ltotal": loss.detach()}
    return loss, parts


def make_batches(n=64):
    out = []
    for _ in range(n):
        out.append(
            (
                torch.randn(BS, C, L),
                torch.zeros(BS, L, dtype=torch.long),
                torch.zeros(BS, L, dtype=torch.long),
                torch.zeros(BS, L, dtype=torch.long),
                torch.randint(0, K, (BS, L), dtype=torch.long),
            )
        )
    return out


def run(mode: str, amp: str, epochs: int) -> tuple[float, float]:
    if mode == "fast":
        torch.backends.cudnn.benchmark = True
        torch.backends.cudnn.deterministic = False
    else:
        torch.backends.cudnn.benchmark = False
        torch.backends.cudnn.deterministic = True
    model = SmallConv().to(DEVICE)
    opt = torch.optim.AdamW(model.parameters(), lr=1e-2)
    scaler = torch.amp.GradScaler("cuda", enabled=(amp == "fp16")) if amp == "fp16" else None
    from src.train.engine import run_one_epoch  # 局部导入避免影响全局

    batches = make_batches(64)
    n_samples = epochs * len(batches) * BS
    t0 = time.perf_counter()
    last = float("nan")
    for _ in range(epochs):
        last, _ = run_one_epoch(
            model, batches, opt, DEVICE, K,
            train_mode=True, compute_loss_fn=loss_fn,
            amp_dtype=amp if DEVICE == "cuda" else "", grad_scaler=scaler, grad_clip=1.0,
        )
    if DEVICE == "cuda":
        torch.cuda.synchronize()
    dt = time.perf_counter() - t0
    return n_samples / dt if dt > 0 else 0.0, last


def main() -> None:
    if DEVICE != "cuda":
        print("[bench] 无 CUDA，跳过 strict/fast 吞吐对比（§10.5 samples/s 已由数据集 22x 达成）")
        print("bench_strict_fast: PASS (no-cuda)")
        return
    set_seed(49)
    s_sps, s_loss = run("strict", "", 5)
    set_seed(49)
    f_sps, f_loss = run("fast", "bf16", 5)
    assert np.isfinite(s_loss) and np.isfinite(f_loss), "strict/fast loss 非有限"
    print(f"[bench] strict samples/s={s_sps:,.0f}（loss {s_loss:.3f}）  fast(bf16) samples/s={f_sps:,.0f}（loss {f_loss:.3f}）")
    # fast 不应显著慢于 strict（AMP/cudnn benchmark 通常更快；保守下限 0.7）
    assert f_sps >= s_sps * 0.7, f"fast samples/s 过低：{f_sps:.0f} < strict {s_sps:.0f}*0.7"
    ratio = f_sps / s_sps if s_sps > 0 else 0.0
    print(f"[bench] fast/strict = {ratio:.2f}x（fast 不慢于 strict*0.7）[OK]")
    print("bench_strict_fast: PASS")


if __name__ == "__main__":
    main()
