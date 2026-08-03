# -*- coding: utf-8 -*-
from __future__ import annotations
import os
import pickle
import numpy as np
import torch
import torch.nn.functional as F
from sklearn.metrics import classification_report, confusion_matrix

from src.train.metrics import pointwise_accuracy

def set_seed(seed: int):
    import os
    import random
    import numpy as np
    import torch

    os.environ["PYTHONHASHSEED"] = str(seed)

    random.seed(seed)
    np.random.seed(seed)

    torch.manual_seed(seed)
    torch.cuda.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)

    torch.backends.cudnn.deterministic = True
    torch.backends.cudnn.benchmark = False

    torch.use_deterministic_algorithms(True)
    
def resolve_device(device_pref: str) -> str:
    if device_pref == "cuda" and torch.cuda.is_available():
        return "cuda"
    return "cpu"


def compute_class_weights_from_train(train_labels: np.ndarray, K: int) -> torch.Tensor:
    # 温和权重：1/sqrt(freq)，并归一化均值为1
    freq = np.zeros(K, dtype=float)
    for k in range(K):
        freq[k] = float((train_labels == k).sum())
    w = np.zeros(K, dtype=float)
    mask = freq > 0
    w[mask] = 1.0 / np.sqrt(freq[mask])
    if w[mask].mean() > 0:
        w[mask] = w[mask] / w[mask].mean()
    return torch.tensor(w, dtype=torch.float32)

def unpack_batch(batch, device: str, need_seg_id: bool):
    """
    兼容两种 batch：
      - need_seg_id=False: (x_num, g_id, m_id, l_id, y)
      - need_seg_id=True : (x_num, g_id, m_id, l_id, seg_id, y)

    返回统一格式：
      x_num, g_id, m_id, l_id, seg_id_or_none, y  （均已搬到 device）
    """
    if need_seg_id:
        x_num, g_id, m_id, l_id, seg_id, y = batch
        return (
            x_num.to(device),
            g_id.to(device),
            m_id.to(device),
            l_id.to(device),
            seg_id.to(device),
            y.to(device),
        )
    else:
        x_num, g_id, m_id, l_id, y = batch
        return (
            x_num.to(device),
            g_id.to(device),
            m_id.to(device),
            l_id.to(device),
            None,
            y.to(device),
        )


def run_one_epoch(
    model,
    loader,
    optimizer,
    device,
    K,
    class_weights=None,
    train_mode=True,
    debug_asserts=False,
    *,
    need_seg_id: bool = False,
    compute_loss_fn=None,
    loss_mode: str = "cls",
    allowed_mask=None,
    lambda_map: float = 0.0,
    lambda_cons: float = 0.0,
    amp_dtype=None,           # plan §10.3：None/"bf16"/"fp16"，仅 CUDA 生效
    grad_scaler=None,         # fp16 的 GradScaler（调用方创建并跨 epoch 复用）
    grad_clip: float = 0.0,   # plan §10.3.5：梯度裁剪（>0 启用）
):
    model.train() if train_mode else model.eval()
    losses = []
    logs = {"Lcls": [], "Lmap": [], "Lcons": [], "Ltotal": []}

    # 智能探测：当前模型是否带有 CRF 层
    actual_model = model.module if hasattr(model, "module") else model
    is_crf_model = hasattr(actual_model, "crf")

    use_amp = amp_dtype in ("bf16", "fp16") and isinstance(device, str) and device.startswith("cuda")
    amp_torch_dtype = {"bf16": torch.bfloat16, "fp16": torch.float16}.get(amp_dtype) if use_amp else None

    with torch.set_grad_enabled(train_mode):
        for batch in loader:
            x_num, g_id, m_id, l_id, seg_id, y = unpack_batch(batch, device, need_seg_id)

            # plan §10.3：CUDA 下 autocast 包裹前向 + 损失；fp16 反向用 GradScaler。
            with torch.autocast(device_type="cuda", dtype=amp_torch_dtype, enabled=use_amp):
                if is_crf_model:
                    # ====== CRF 模型专用训练逻辑 ======
                    crf_loss, emissions = model(x_num, g_id, m_id, l_id, tags=y)

                    # 如果配置了 map，继续复用 compute_loss_fn 计算 map 损失 (基于 emissions)
                    # 强行将 lambda_cons 设为 0，因为 CRF 已经接管了连续性约束
                    _, parts = compute_loss_fn(
                        logits=emissions, y=y, lith_id=l_id, class_weights=class_weights,
                        allowed_mask=allowed_mask, loss_mode=loss_mode,
                        seg_id=seg_id, lambda_map=lambda_map, lambda_cons=0.0
                    )

                    # 联合 Loss = CRF转移损失 + Macro-Map惩罚
                    loss = crf_loss.mean() + float(lambda_map) * parts["Lmap"]

                    # 重写日志记录
                    parts["Lcls"] = crf_loss.mean().detach()
                    parts["Ltotal"] = loss.detach()
                    parts["Lcons"] = torch.tensor(0.0, device=device)
                else:
                    # ====== 传统模型训练逻辑 (原封不动) ======
                    logits = model(x_num, g_id, m_id, l_id)
                    loss, parts = compute_loss_fn(
                        logits=logits, y=y, lith_id=l_id, class_weights=class_weights,
                        allowed_mask=allowed_mask, loss_mode=loss_mode,
                        seg_id=seg_id, lambda_map=lambda_map, lambda_cons=lambda_cons
                    )

            if train_mode:
                optimizer.zero_grad(set_to_none=True)
                if grad_scaler is not None:
                    grad_scaler.scale(loss).backward()
                    if grad_clip > 0 or is_crf_model:
                        grad_scaler.unscale_(optimizer)
                        torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=(grad_clip or 5.0))
                    grad_scaler.step(optimizer)
                    grad_scaler.update()
                else:
                    loss.backward()
                    clip = grad_clip or (5.0 if is_crf_model else 0.0)
                    if clip > 0:
                        torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=clip)
                    optimizer.step()

            losses.append(float(loss.detach().cpu()))
            for k in ["Lcls", "Lmap", "Lcons", "Ltotal"]:
                logs[k].append(float(parts[k].detach().cpu()))

    mean_loss = float(np.mean(losses)) if losses else float("nan")
    mean_logs = {k: (float(np.mean(v)) if len(v) else float("nan")) for k, v in logs.items()}
    return mean_loss, mean_logs


def evaluate_pointwise(model, loader, device, *, need_seg_id: bool = False):
    model.eval()
    all_y = []
    all_p = []
    
    actual_model = model.module if hasattr(model, "module") else model
    is_crf_model = hasattr(actual_model, "crf")
    
    with torch.no_grad():
        for batch in loader:
            x_num, g_id, m_id, l_id, seg_id, y = unpack_batch(batch, device, need_seg_id)

            if is_crf_model:
                # CRF 维特比解码
                best_paths, _ = model(x_num, g_id, m_id, l_id, tags=None)
                pred = best_paths.cpu().numpy().reshape(-1)
            else:
                # 传统 Softmax 概率 argmax
                logits = model(x_num, g_id, m_id, l_id)
                pred = logits.argmax(dim=-1).cpu().numpy().reshape(-1)

            yy = y.cpu().numpy().reshape(-1)
            all_p.append(pred)
            all_y.append(yy)

    y_true = np.concatenate(all_y) if all_y else np.array([], dtype=int)
    y_pred = np.concatenate(all_p) if all_p else np.array([], dtype=int)

    acc = pointwise_accuracy(y_true, y_pred)
    rep = classification_report(y_true, y_pred, digits=4, zero_division=0)
    cm  = confusion_matrix(y_true, y_pred)
    return acc, rep, cm


def save_artifacts(path: str, artifacts: dict):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        pickle.dump(artifacts, f)


def load_artifacts(path: str) -> dict:
    with open(path, "rb") as f:
        return pickle.load(f)
