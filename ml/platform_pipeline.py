from __future__ import annotations

import json
import logging
import math
import os
import random
from dataclasses import asdict, dataclass
from pathlib import Path
from statistics import median
from typing import Any, Callable, Iterable

os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")

import numpy as np
import pandas as pd
import torch
from openpyxl import load_workbook
from sklearn.metrics import (
    accuracy_score,
    confusion_matrix,
    jaccard_score,
    precision_recall_fscore_support,
)
from torch.utils.data import DataLoader, Dataset

# ml/ 是 Python 工作目录/PYTHONPATH 根，因此保留原项目的 src.* 包路径。
from src.checks.data_checks import (
    Schema,
    check_facies_labels,
    check_no_text_nan,
    check_numeric_columns,
    check_required_columns,
    check_train_val_split,
)
from src.datasets.window_dataset import WellWindowDataset
from src.features.lith_segments import apply_lith_segment_features
from src.features.scaling import fit_scaler, safe_nan_to_num, transform_df
from src.features.vocab import build_vocab_from_train, map_text_to_id
from src.models.factory import build_model
from src.preprocess.denoise import DEFAULT_RANGES, DEFAULT_SPIKE_CFG, denoise_folder
from src.preprocess.label_map import map_facies
from src.preprocess.merge import merge_folder
from src.preprocess.safe_paths import assert_within_root, sanitize_filename
from src.preprocess.xlsx_to_flat import flatten_folder
from src.train.engine import compute_class_weights_from_train, run_one_epoch
from src.train.losses import build_allowed_mask_from_train, compute_loss

log = logging.getLogger("platform_ml")

_CUDA_MEMORY_FRACTION_APPLIED: float | None = None

EventFn = Callable[[dict[str, Any]], None]
CancelFn = Callable[[], bool]

SUPPORTED_MODELS = (
    "cnn",
    "lstm",
    "cnnlstm",
    "transformer",
    "tcn",
    "tcn_bilstm",
    "tcn_bilstm_attn",
    "tcn_bilstm_markov",
)


@dataclass(frozen=True)
class TrainConfig:
    formation_group: str = ""
    training_mode: str = "cross_validation"
    validation_dataset_ids: tuple[int, ...] = ()
    model_name: str = "tcn_bilstm_markov"
    num_feats: tuple[str, ...] = ("GR",)
    epochs: int = 20
    lr: float = 2e-3
    weight_decay: float = 1e-4
    batch_size: int = 16
    window: int = 128
    stride: int = 64
    seed: int = 49
    device: str = "cuda"
    use_lith_seg_features: bool = True
    use_class_weights: bool = False
    loss_mode: str = "cls"
    lambda_map: float = 0.05
    lambda_cons: float = 0.02
    emb_dim: int = 8
    dropout: float = 0.4
    cnn_channels: int = 16
    lstm_hidden: int = 128
    num_layers: int = 1
    d_model: int = 128
    n_head: int = 4
    d_ff: int = 256
    max_len: int = 4096
    tcn_channels: int = 128
    tcn_levels: int = 4
    tcn_kernel_size: int = 3
    # plan §10.4 复现/吞吐模式：strict 确定性；fast 允许 cudnn benchmark + AMP。
    reproducibility_mode: str = "strict"
    # plan §10.3 混合精度："" 关闭 / "bf16" / "fp16"（仅 CUDA；CPU 强制关闭）。
    amp_dtype: str = ""
    # plan §10.2 DataLoader：num_workers 默认 0（Windows 多进程兼容回退；>0 需验证可启动）；
    # persistent_workers/prefetch_factor 仅在 num_workers>0 时生效。
    num_workers: int = 0
    persistent_workers: bool = False
    prefetch_factor: int = 2


def normalize_config(raw: dict[str, Any] | None) -> TrainConfig:
    raw = raw or {}
    aliases = {
        "formationGroup": "formation_group",
        "trainingMode": "training_mode",
        "validationDatasetIds": "validation_dataset_ids",
        "modelName": "model_name",
        "numFeats": "num_feats",
        "weightDecay": "weight_decay",
        "batchSize": "batch_size",
        "useLithSegFeatures": "use_lith_seg_features",
        "useClassWeights": "use_class_weights",
        "lossMode": "loss_mode",
        "lambdaMap": "lambda_map",
        "lambdaCons": "lambda_cons",
        "reproducibilityMode": "reproducibility_mode",
        "ampDtype": "amp_dtype",
        "numWorkers": "num_workers",
        "persistentWorkers": "persistent_workers",
        "prefetchFactor": "prefetch_factor",
    }
    data = {aliases.get(k, k): v for k, v in raw.items()}
    if "num_feats" in data:
        data["num_feats"] = tuple(str(x).strip() for x in data["num_feats"] if str(x).strip())
    if "validation_dataset_ids" in data:
        data["validation_dataset_ids"] = tuple(
            sorted({int(x) for x in data["validation_dataset_ids"] if str(x).strip().isdigit() and int(x) > 0})
        )
    allowed = set(TrainConfig.__dataclass_fields__)
    cfg = TrainConfig(**{k: v for k, v in data.items() if k in allowed})
    object.__setattr__(cfg, "formation_group", str(cfg.formation_group).strip())
    object.__setattr__(cfg, "training_mode", str(cfg.training_mode).strip().lower() or "cross_validation")
    if cfg.training_mode not in ("cross_validation", "manual_split"):
        raise ValueError("trainingMode 必须为 cross_validation 或 manual_split")
    object.__setattr__(cfg, "reproducibility_mode", str(cfg.reproducibility_mode).strip().lower() or "strict")
    object.__setattr__(cfg, "amp_dtype", str(cfg.amp_dtype).strip().lower())
    if cfg.model_name not in SUPPORTED_MODELS:
        raise ValueError(f"不支持的模型架构: {cfg.model_name}")
    if not cfg.num_feats:
        raise ValueError("至少选择一条训练特征曲线")
    if not 1 <= cfg.epochs <= 500:
        raise ValueError("epochs 必须在 1..500")
    if not 16 <= cfg.window <= 4096:
        raise ValueError("window 必须在 16..4096")
    if not 1 <= cfg.stride <= cfg.window:
        raise ValueError("stride 必须在 1..window")
    if not 1 <= cfg.batch_size <= 1024:
        raise ValueError("batch_size 必须在 1..1024")
    if cfg.reproducibility_mode not in ("strict", "fast"):
        raise ValueError("reproducibilityMode 必须为 strict 或 fast")
    if cfg.amp_dtype and cfg.amp_dtype not in ("bf16", "fp16"):
        raise ValueError("ampDtype 必须为空 / bf16 / fp16")
    if cfg.training_mode == "cross_validation":
        object.__setattr__(cfg, "validation_dataset_ids", ())
    # CPU 不支持 AMP；强制关闭以免 autocast 报错。
    if cfg.device == "cpu" and cfg.amp_dtype:
        object.__setattr__(cfg, "amp_dtype", "")
    # §10.2 DataLoader 参数校验
    object.__setattr__(cfg, "num_workers", max(0, min(16, int(cfg.num_workers))))
    object.__setattr__(cfg, "persistent_workers", bool(cfg.persistent_workers) and cfg.num_workers > 0)
    object.__setattr__(cfg, "prefetch_factor", max(2, int(cfg.prefetch_factor)))
    return cfg


def _emit(emit: EventFn, **event: Any) -> None:
    emit(event)


def _check_cancel(cancelled: CancelFn) -> None:
    if cancelled():
        raise InterruptedError("任务已取消")


def _data_loader(dataset, cfg: TrainConfig, *, shuffle: bool, generator=None) -> DataLoader:
    """构造 DataLoader（plan §10.2）：num_workers/pin_memory/persistent_workers/prefetch_factor。
    num_workers=0 为 Windows 兼容回退；>0 时启用 persistent_workers/prefetch_factor。"""
    kwargs: dict[str, Any] = dict(
        batch_size=cfg.batch_size,
        shuffle=shuffle,
        num_workers=cfg.num_workers,
        pin_memory=cfg.device == "cuda",
        generator=generator,
    )
    if cfg.num_workers > 0:
        kwargs["persistent_workers"] = cfg.persistent_workers
        kwargs["prefetch_factor"] = cfg.prefetch_factor
    return DataLoader(dataset, **kwargs)


def _seed(seed: int, mode: str = "strict") -> None:
    os.environ["PYTHONHASHSEED"] = str(seed)
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)
    if mode == "fast":
        # plan §10.4 fast：允许 cudnn benchmark（吞吐优先），放弃严格确定性。
        torch.backends.cudnn.deterministic = False
        torch.backends.cudnn.benchmark = True
        torch.use_deterministic_algorithms(False, warn_only=True)
    else:
        torch.backends.cudnn.deterministic = True
        torch.backends.cudnn.benchmark = False
        torch.use_deterministic_algorithms(True, warn_only=True)


def _cuda_memory_fraction() -> float:
    raw = os.environ.get("ML_CUDA_MEMORY_FRACTION", "0.9").strip()
    try:
        fraction = float(raw)
    except ValueError as exc:
        raise ValueError("ML_CUDA_MEMORY_FRACTION 必须是 0 到 1 之间的数值") from exc
    if not 0 < fraction <= 1:
        raise ValueError("ML_CUDA_MEMORY_FRACTION 必须大于 0 且不超过 1")
    return fraction


def _device(pref: str) -> str:
    global _CUDA_MEMORY_FRACTION_APPLIED
    if pref == "cuda" and torch.cuda.is_available():
        fraction = _cuda_memory_fraction()
        if _CUDA_MEMORY_FRACTION_APPLIED is None:
            torch.cuda.set_per_process_memory_fraction(fraction, device=0)
            _CUDA_MEMORY_FRACTION_APPLIED = fraction
        elif fraction != _CUDA_MEMORY_FRACTION_APPLIED:
            raise ValueError("同一 Worker 进程不能动态切换 ML_CUDA_MEMORY_FRACTION")
        return "cuda"
    return "cpu"


def _runtime_info(device: str) -> dict[str, Any]:
    runtime: dict[str, Any] = {
        "python": os.sys.version.split()[0],
        "torch": torch.__version__,
        "device": device,
    }
    if device == "cuda":
        fraction = _CUDA_MEMORY_FRACTION_APPLIED or _cuda_memory_fraction()
        total_memory = int(torch.cuda.get_device_properties(0).total_memory)
        runtime.update(
            {
                "cudaDeviceName": torch.cuda.get_device_name(0),
                "cudaRuntimeVersion": torch.version.cuda,
                "cudnnVersion": torch.backends.cudnn.version(),
                "cudaMemoryFraction": fraction,
                "cudaMemoryLimitBytes": int(total_memory * fraction),
                "cudaTotalMemoryBytes": total_memory,
            }
        )
    return runtime


def _schema(cfg: TrainConfig) -> Schema:
    return Schema(
        depth_col="深度",
        group_col="组",
        member_col="段",
        well_col="井号",
        lith_col="岩性",
        facies_col="微相",
        num_feats=list(cfg.num_feats),
    )


def _preprocess(
    input_dir: Path,
    work_dir: Path,
    cfg: TrainConfig,
    *,
    training: bool,
    emit: EventFn,
    cancelled: CancelFn,
    facies_map: dict[str, int] | None = None,
) -> tuple[pd.DataFrame, dict[str, int] | None]:
    flat_dir = work_dir / "flat"
    denoise_dir = work_dir / "denoise"
    joint_csv = work_dir / "ALL_wells_denoise.csv"
    mapped_csv = work_dir / "ALL_wells_denoise_map.csv"

    _emit(emit, stage="preprocessing", progress=4, message="C0：展开单井工作簿")
    report = flatten_folder(
        input_dir,
        flat_dir,
        cfg.num_feats,
        keep_unlabeled=not training,
        require_curves=True,
        formation_group=cfg.formation_group or None,
    )
    failures = report[report.get("error", pd.Series(index=report.index, dtype=object)).notna()]
    if not failures.empty:
        details = failures[[c for c in ("file", "error") if c in failures.columns]].to_dict("records")
        raise ValueError(f"工作簿展开失败: {details}")
    if report.empty or int(report["rows"].sum()) == 0:
        raise ValueError("预处理后没有可用深度点")
    _check_cancel(cancelled)

    ranges = {feat: DEFAULT_RANGES.get(feat, (-float("inf"), float("inf"))) for feat in cfg.num_feats}
    _emit(emit, stage="preprocessing", progress=10, message="C1：测井曲线去噪")
    denoise_report = denoise_folder(flat_dir, denoise_dir, cfg.num_feats, ranges, DEFAULT_SPIKE_CFG)
    if not denoise_report.empty and denoise_report["status"].astype(str).str.startswith("error").any():
        raise ValueError("曲线去噪失败，详见 denoise_summary.csv")
    _check_cancel(cancelled)

    keep_cols = ["深度", "井号", "组", "段", "岩性", "微相", *cfg.num_feats]
    if cfg.formation_group:
        keep_cols.append("scope_segment_id")
    _emit(emit, stage="preprocessing", progress=15, message="C2：合并训练井")
    merged = merge_folder(denoise_dir, joint_csv, keep_cols)

    if training:
        _emit(emit, stage="preprocessing", progress=19, message="C3：生成确定性微相标签映射")
        processed, facies_map = map_facies(
            joint_csv,
            mapped_csv,
            facies_map=facies_map,
            drop_unlabeled=True,
        )
    else:
        processed = merged.copy()
        for col in ("组", "段", "岩性"):
            processed[col] = processed[col].fillna("未知").astype(str)
    _check_cancel(cancelled)
    return processed, facies_map


def _validate_training_frame(
    df: pd.DataFrame,
    cfg: TrainConfig,
    validation_wells: set[str] | None = None,
) -> dict[str, Any]:
    schema = _schema(cfg)
    check_required_columns(df, schema, "ALL")
    check_no_text_nan(df, schema, "ALL")
    check_numeric_columns(df, schema, "ALL", strict_no_nan=True)
    check_facies_labels(df, schema, "ALL", ignore_label=-1)
    wells = [str(x) for x in df["井号"].unique()]
    if len(wells) < 2:
        raise ValueError("LOWOCV 至少需要 2 口井")
    # 每井标签集只计算一次（整列 to_numeric + 一次 groupby），
    # 替代下方覆盖检查里「每口井对全表重跑一次布尔掩码 + to_numeric」的 O(井数×行数) 重复转换。
    labels_int = pd.to_numeric(df["微相"]).astype(int)
    well_label_sets: dict[str, set[int]] = {
        str(well): set(grp.unique().tolist())
        for well, grp in labels_int.groupby(df["井号"], sort=False)
    }
    well_scopes: list[dict[str, Any]] = []
    short: dict[str, int] = {}
    for well, well_frame in df.groupby("井号", sort=False):
        segment_frames = (
            [segment for _, segment in well_frame.groupby("scope_segment_id", sort=False)]
            if "scope_segment_id" in well_frame.columns
            else [well_frame]
        )
        window_count = sum(
            max(0, (len(segment) - cfg.window) // cfg.stride + 1)
            for segment in segment_frames
        )
        if window_count == 0:
            short[str(well)] = int(len(well_frame))
        well_scopes.append(
            {
                "wellName": str(well),
                "formationGroup": cfg.formation_group or None,
                "depthMin": float(pd.to_numeric(well_frame["深度"]).min()),
                "depthMax": float(pd.to_numeric(well_frame["深度"]).max()),
                "rowCount": int(len(well_frame)),
                "windowCount": int(window_count),
                "intervals": [
                    {
                        "top": float(pd.to_numeric(segment["深度"]).min()),
                        "bottom": float(pd.to_numeric(segment["深度"]).max()),
                        "rowCount": int(len(segment)),
                    }
                    for segment in segment_frames
                ],
            }
        )
    if short:
        raise ValueError(f"以下井在目标地层组内无法形成 WINDOW={cfg.window} 的连续窗口: {short}")
    all_labels = set(pd.to_numeric(df["微相"]).astype(int).unique())
    if cfg.training_mode == "manual_split":
        selected_validation = {str(well) for well in (validation_wells or set())}
        if not selected_validation:
            raise ValueError("手动划分模式缺少验证井")
        train_wells = set(wells) - selected_validation
        if not train_wells:
            raise ValueError("手动划分模式至少需要 1 口训练井")
        missing_wells = selected_validation - set(wells)
        if missing_wells:
            raise ValueError(f"验证井不存在于预处理结果: {sorted(missing_wells)}")
        train_df = df[df["井号"].astype(str).isin(train_wells)]
        val_df = df[df["井号"].astype(str).isin(selected_validation)]
        check_train_val_split(
            train_df,
            val_df,
            schema,
            forbid_well_overlap=True,
            require_train_covers_val=True,
        )
    else:
        # LOWOCV 覆盖检查：井 w 的标签需被「其余井的并集」覆盖。
        for well in wells:
            train_labels: set[int] = set()
            for other, other_labels in well_label_sets.items():
                if other != well:
                    train_labels |= other_labels
            missing = sorted(well_label_sets[well] - train_labels)
            if missing:
                raise ValueError(f"井 {well} 含其他训练井未覆盖的标签: {missing}")
    return {
        "wellCount": len(wells),
        "wells": wells,
        "rowCount": int(len(df)),
        "classCount": len(all_labels),
        "formationGroup": cfg.formation_group or None,
        "wellScopes": well_scopes,
        "trainingMode": cfg.training_mode,
        "validationWells": sorted(str(well) for well in (validation_wells or set())),
        "trainingWells": sorted(str(well) for well in (set(wells) - set(validation_wells or set()))),
    }


def _prepare_frames(
    train_raw: pd.DataFrame,
    val_raw: pd.DataFrame | None,
    cfg: TrainConfig,
) -> tuple[pd.DataFrame, pd.DataFrame | None, dict[str, Any]]:
    train_df = train_raw.sort_values(["井号", "深度"]).reset_index(drop=True).copy()
    val_df = (
        val_raw.sort_values(["井号", "深度"]).reset_index(drop=True).copy()
        if val_raw is not None
        else None
    )
    group2id = build_vocab_from_train(train_df["组"])
    member2id = build_vocab_from_train(train_df["段"])
    lith2id = build_vocab_from_train(train_df["岩性"])
    for frame in (train_df, val_df):
        if frame is None:
            continue
        map_text_to_id(frame, "组", group2id, "group_id")
        map_text_to_id(frame, "段", member2id, "member_id")
        map_text_to_id(frame, "岩性", lith2id, "lith_id")

    if cfg.use_lith_seg_features:
        train_df = apply_lith_segment_features(train_df, "井号", "深度", "lith_id", cfg.num_feats)
        if val_df is not None:
            val_df = apply_lith_segment_features(val_df, "井号", "深度", "lith_id", cfg.num_feats)
        x_num_cols = [*cfg.num_feats, *[f"{f}_segmean" for f in cfg.num_feats], "seg_len", "pos_in_seg", "is_boundary"]
    else:
        x_num_cols = list(cfg.num_feats)

    scaler = fit_scaler(train_df, x_num_cols)
    train_df = transform_df(train_df, scaler, x_num_cols)
    if val_df is not None:
        val_df = transform_df(val_df, scaler, x_num_cols)
    train_df = safe_nan_to_num(train_df, x_num_cols, nan=0.0, posinf=0.0, neginf=0.0)
    if val_df is not None:
        val_df = safe_nan_to_num(val_df, x_num_cols, nan=0.0, posinf=0.0, neginf=0.0)

    k = int(pd.to_numeric(train_df["微相"]).max()) + 1
    artifacts = {
        "group2id": group2id,
        "member2id": member2id,
        "lith2id": lith2id,
        "xNumCols": x_num_cols,
        "K": k,
        "scaler": {
            "mean": scaler.mean_.tolist(),
            "scale": scaler.scale_.tolist(),
            "var": scaler.var_.tolist(),
            "nFeatures": int(scaler.n_features_in_),
        },
    }
    return train_df, val_df, artifacts


def _model_kwargs(cfg: TrainConfig, artifacts: dict[str, Any]) -> dict[str, Any]:
    return {
        "d_num": len(artifacts["xNumCols"]),
        "n_group": len(artifacts["group2id"]),
        "n_member": len(artifacts["member2id"]),
        "n_lith": len(artifacts["lith2id"]),
        "n_classes": artifacts["K"],
        "d_emb": cfg.emb_dim,
        "dropout": cfg.dropout,
        "cnn_channels": cfg.cnn_channels,
        "lstm_hidden": cfg.lstm_hidden,
        "num_layers": cfg.num_layers,
        "d_model": cfg.d_model,
        "nhead": cfg.n_head,
        "dim_ff": cfg.d_ff,
        "max_len": cfg.max_len,
        "tcn_channels": cfg.tcn_channels,
        "tcn_levels": cfg.tcn_levels,
        "tcn_kernel_size": cfg.tcn_kernel_size,
    }


class PointWindowDataset(Dataset):
    def __init__(self, df: pd.DataFrame, x_num_cols: Iterable[str], window: int, *, with_labels: bool):
        self.groups: dict[str, pd.DataFrame] = {}
        self.starts: list[tuple[str, int]] = []
        self.x_num_cols = list(x_num_cols)
        self.window = int(window)
        self.with_labels = with_labels
        group_cols = ["井号"]
        if "scope_segment_id" in df.columns:
            group_cols.append("scope_segment_id")
        for key, group in df.groupby(group_cols, sort=False):
            well = key[0] if isinstance(key, tuple) else key
            segment = key[1] if isinstance(key, tuple) and len(key) > 1 else "full"
            sequence_key = f"{well}::{segment}"
            group = group.sort_values("深度").reset_index(drop=True)
            self.groups[sequence_key] = group
            n = len(group)
            if n < self.window:
                continue
            starts = list(range(0, n - self.window + 1, self.window))
            last = n - self.window
            if not starts or starts[-1] != last:
                starts.append(last)
            self.starts.extend((sequence_key, start) for start in starts)

    def __len__(self) -> int:
        return len(self.starts)

    def __getitem__(self, idx: int):
        well, start = self.starts[idx]
        group = self.groups[well].iloc[start : start + self.window]
        base = (
            torch.tensor(group[self.x_num_cols].values, dtype=torch.float32),
            torch.tensor(group["group_id"].values, dtype=torch.long),
            torch.tensor(group["member_id"].values, dtype=torch.long),
            torch.tensor(group["lith_id"].values, dtype=torch.long),
            torch.tensor(group["_gid"].values, dtype=torch.long),
        )
        if self.with_labels:
            return (*base, torch.tensor(group["微相"].values, dtype=torch.long))
        return base


def _structured_metrics(y_true: np.ndarray, y_pred: np.ndarray, k: int) -> dict[str, Any]:
    labels = list(range(k))
    precision, recall, f1, support = precision_recall_fscore_support(
        y_true, y_pred, labels=labels, zero_division=0
    )
    macro = precision_recall_fscore_support(y_true, y_pred, average="macro", zero_division=0)
    weighted = precision_recall_fscore_support(y_true, y_pred, average="weighted", zero_division=0)
    return {
        "accuracy": float(accuracy_score(y_true, y_pred)),
        "macroPrecision": float(macro[0]),
        "macroRecall": float(macro[1]),
        "macroF1": float(macro[2]),
        "weightedF1": float(weighted[2]),
        "macroIoU": float(jaccard_score(y_true, y_pred, labels=labels, average="macro", zero_division=0)),
        "confusionMatrix": confusion_matrix(y_true, y_pred, labels=labels).tolist(),
        "perClass": [
            {
                "label": idx,
                "precision": float(precision[idx]),
                "recall": float(recall[idx]),
                "f1": float(f1[idx]),
                "support": int(support[idx]),
            }
            for idx in labels
        ],
    }


def _accumulate_into(prob_sum, counts, truths, probs, gids, y=None):
    """向量化累计窗口概率到深度点（plan §11.2）：np.add.at 处理重复 gid，float32 累计。

    与旧双循环逐元素等价（prob_sum/counts 累加；truths 最后出现者覆盖）。
    """
    gids_flat = np.asarray(gids).reshape(-1).astype(np.int64, copy=False)
    probs_flat = np.asarray(probs).reshape(-1, np.asarray(probs).shape[-1])
    np.add.at(prob_sum, gids_flat, probs_flat)
    np.add.at(counts, gids_flat, 1)
    if truths is not None and y is not None:
        truths[gids_flat] = np.asarray(y).reshape(-1)


def _accumulate_into_loop(prob_sum, counts, truths, probs, gids, y=None):
    """旧双循环实现（float64 参考基准，仅供一致性测试）。"""
    gids_np = np.asarray(gids)
    probs_np = np.asarray(probs)
    y_np = np.asarray(y) if y is not None else None
    for i in range(gids_np.shape[0]):
        for j in range(gids_np.shape[1]):
            gid = int(gids_np[i, j])
            prob_sum[gid] += probs_np[i, j]
            counts[gid] += 1
            if truths is not None and y_np is not None:
                truths[gid] = int(y_np[i, j])



def _predict_points(
    model: torch.nn.Module,
    frame: pd.DataFrame,
    artifacts: dict[str, Any],
    cfg: TrainConfig,
    device: str,
    *,
    with_labels: bool,
) -> tuple[np.ndarray, np.ndarray, np.ndarray | None]:
    work = frame.reset_index(drop=True).copy()
    work["_gid"] = np.arange(len(work), dtype=int)
    dataset = PointWindowDataset(work, artifacts["xNumCols"], cfg.window, with_labels=with_labels)
    loader = DataLoader(dataset, batch_size=cfg.batch_size, shuffle=False, num_workers=0)
    prob_sum = np.zeros((len(work), artifacts["K"]), dtype=np.float32)
    counts = np.zeros(len(work), dtype=np.int64)
    truths = np.full(len(work), -1, dtype=np.int64) if with_labels else None
    model.eval()
    with torch.no_grad():
        for batch in loader:
            if with_labels:
                x_num, group_id, member_id, lith_id, gids, y = batch
            else:
                x_num, group_id, member_id, lith_id, gids = batch
                y = None
            logits = model(
                x_num.to(device), group_id.to(device), member_id.to(device), lith_id.to(device)
            )
            probs = torch.softmax(logits, dim=-1).cpu().numpy()
            gids_np = gids.numpy()
            y_np = y.numpy() if y is not None else None
            # plan §11.2：np.add.at 向量化累计（float32），替代双 Python 循环。
            _accumulate_into(prob_sum, counts, truths, probs, gids_np, y_np)
    if (counts == 0).any():
        raise RuntimeError("存在未被推理窗口覆盖的深度点")
    avg_prob = prob_sum / counts[:, None]
    return avg_prob.argmax(axis=1), avg_prob.max(axis=1), truths


def fold_checkpoint_relpath(fold_index: int) -> str:
    """fold checkpoint 的相对文件名：仅按 fold_index 命名（plan §5.2.3）。

    井号只写入指标 / manifest（``wellName``），绝不进入 checkpoint 文件名，避免井号路径穿越。
    """
    return f"fold_{fold_index:02d}.pt"


def _train_fold(
    all_df: pd.DataFrame,
    val_wells: Iterable[str],
    fold_index: int,
    cfg: TrainConfig,
    device: str,
    out_dir: Path,
    emit: EventFn,
    cancelled: CancelFn,
    progress_start: float,
    progress_span: float,
) -> dict[str, Any]:
    _seed(cfg.seed, cfg.reproducibility_mode)
    # 保持对旧内部调用（单个 str 井号）的兼容，同时支持手动划分模式的多口验证井。
    selected_val_wells = {val_wells} if isinstance(val_wells, str) else {str(well) for well in val_wells}
    if not selected_val_wells:
        raise ValueError("验证井不能为空")
    val_well_label = "、".join(sorted(selected_val_wells))
    # plan §11.1.5 fold 进度恢复：已完成的折（结果 + checkpoint 均存在）直接跳过重训，
    # 使 Worker 重启后无需重跑已完成折。
    result_file = out_dir / f"fold_{fold_index:02d}.result.json"
    if result_file.exists() and (out_dir / fold_checkpoint_relpath(fold_index)).exists():
        try:
            _emit(
                emit,
                stage="cross_validation",
                progress=progress_start + progress_span,
                message=f"Fold {fold_index} 命中已完成进度，跳过重训",
            )
            return json.loads(result_file.read_text(encoding="utf-8"))
        except Exception:
            pass  # 进度文件损坏 → 落到重新训练
    train_raw = all_df[~all_df["井号"].astype(str).isin(selected_val_wells)].copy()
    val_raw = all_df[all_df["井号"].astype(str).isin(selected_val_wells)].copy()
    check_train_val_split(
        train_raw,
        val_raw,
        _schema(cfg),
        forbid_well_overlap=True,
        require_train_covers_val=True,
    )
    train_df, val_df, artifacts = _prepare_frames(train_raw, val_raw, cfg)
    assert val_df is not None
    k = artifacts["K"]
    need_seg_id = "cons_b" in cfg.loss_mode
    train_ds = WellWindowDataset(
        train_df,
        well_col="井号",
        depth_col="深度",
        facies_col="微相",
        x_num_cols=artifacts["xNumCols"],
        window=cfg.window,
        stride=cfg.stride,
        nonoverlap=False,
        return_seg_id=need_seg_id,
    )
    val_ds = WellWindowDataset(
        val_df,
        well_col="井号",
        depth_col="深度",
        facies_col="微相",
        x_num_cols=artifacts["xNumCols"],
        window=cfg.window,
        stride=cfg.window,
        nonoverlap=True,
        return_seg_id=need_seg_id,
    )
    if len(train_ds) == 0 or len(val_ds) == 0:
        raise ValueError(f"Fold {fold_index} 无有效训练或验证窗口")
    generator = torch.Generator().manual_seed(cfg.seed)
    train_loader = _data_loader(train_ds, cfg, shuffle=True, generator=generator)
    val_loader = _data_loader(val_ds, cfg, shuffle=False)
    model_kwargs = _model_kwargs(cfg, artifacts)
    model = build_model(cfg.model_name, **model_kwargs).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay)
    y_train = pd.to_numeric(train_df["微相"]).astype(int).values
    class_weights = (
        compute_class_weights_from_train(y_train, k).to(device) if cfg.use_class_weights else None
    )
    allowed_mask = None
    if "map" in cfg.loss_mode:
        allowed_mask, _ = build_allowed_mask_from_train(
            train_df,
            lith_col="lith_id",
            facies_col="微相",
            n_lith=len(artifacts["lith2id"]),
            n_facies=k,
        )
        allowed_mask = allowed_mask.to(device)

    best_loss = math.inf
    best_epoch = 1
    epochs_no_improve = 0
    patience = int(os.environ.get("ML_EARLY_STOP_PATIENCE", "0") or 0)  # plan §11.1.3 早停；0=关闭
    min_delta = 1e-4
    best_path = assert_within_root(out_dir, out_dir / fold_checkpoint_relpath(fold_index))
    # plan §10.3：fp16 用 GradScaler（跨 epoch 复用）；bf16 不需要 scaler。
    use_scaler = cfg.amp_dtype == "fp16" and isinstance(device, str) and device.startswith("cuda")
    grad_scaler = torch.amp.GradScaler("cuda", enabled=use_scaler) if use_scaler else None
    for epoch in range(1, cfg.epochs + 1):
        _check_cancel(cancelled)
        train_loss, _ = run_one_epoch(
            model,
            train_loader,
            optimizer,
            device,
            k,
            class_weights=class_weights,
            train_mode=True,
            debug_asserts=True,
            need_seg_id=need_seg_id,
            compute_loss_fn=compute_loss,
            loss_mode=cfg.loss_mode,
            allowed_mask=allowed_mask,
            lambda_map=cfg.lambda_map,
            lambda_cons=cfg.lambda_cons,
            amp_dtype=cfg.amp_dtype,
            grad_scaler=grad_scaler,
            grad_clip=1.0,
        )
        val_loss, _ = run_one_epoch(
            model,
            val_loader,
            optimizer,
            device,
            k,
            class_weights=class_weights,
            train_mode=False,
            need_seg_id=need_seg_id,
            compute_loss_fn=compute_loss,
            loss_mode=cfg.loss_mode,
            allowed_mask=allowed_mask,
            lambda_map=cfg.lambda_map,
            lambda_cons=cfg.lambda_cons,
            amp_dtype=cfg.amp_dtype,
        )
        if np.isfinite(val_loss) and val_loss < best_loss - min_delta:
            best_loss = float(val_loss)
            best_epoch = epoch
            epochs_no_improve = 0
            torch.save(model.state_dict(), best_path)
        else:
            epochs_no_improve += 1
            if patience and epochs_no_improve >= patience:
                _emit(
                    emit,
                    stage="cross_validation",
                    progress=progress_start + progress_span,
                    message=f"Fold {fold_index} 早停于 epoch {epoch}（patience={patience}）",
                )
                break
        fold_fraction = ((epoch - 1) / cfg.epochs) * progress_span
        _emit(
            emit,
            stage="cross_validation",
            progress=progress_start + fold_fraction,
            message=f"Fold {fold_index} / 验证井 {val_well_label}，Epoch {epoch}/{cfg.epochs}",
            metric={
                "scope": "epoch",
                "foldIndex": fold_index,
                "wellName": val_well_label,
                "epoch": epoch,
                "trainLoss": float(train_loss),
                "valLoss": float(val_loss),
            },
        )
    if not best_path.exists():
        # 所有 epoch 的验证损失均非有限（学习率爆炸/数据异常）→ 没有可加载的最优权重。
        # 显式报错，避免 FileNotFoundError 掩盖真实原因。
        raise ValueError(
            f"Fold {fold_index} 没有产生有限验证损失，未能保存最优模型（bestValLoss={best_loss}）"
        )
    model.load_state_dict(torch.load(best_path, map_location=device, weights_only=True))
    pred, _confidence, truth = _predict_points(model, val_df, artifacts, cfg, device, with_labels=True)
    assert truth is not None
    metrics = _structured_metrics(truth, pred, k)
    metrics.update({"bestValLoss": best_loss, "bestEpoch": best_epoch})
    _emit(
        emit,
        stage="cross_validation",
        progress=progress_start + progress_span,
        message=f"Fold {fold_index} 完成，验证井={val_well_label}，Accuracy={metrics['accuracy']:.4f}",
        metric={"scope": "fold", "foldIndex": fold_index, "wellName": val_well_label, **metrics},
    )
    del model
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    result = {"foldIndex": fold_index, "wellName": val_well_label, **metrics}
    try:
        result_file.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass  # 进度落盘失败不影响结果
    return result


def _train_final(
    all_df: pd.DataFrame,
    cfg: TrainConfig,
    final_epochs: int,
    device: str,
    artifact_dir: Path,
    emit: EventFn,
    cancelled: CancelFn,
) -> tuple[dict[str, Any], dict[str, Any]]:
    _seed(cfg.seed, cfg.reproducibility_mode)
    train_df, _, artifacts = _prepare_frames(all_df, None, cfg)
    k = artifacts["K"]
    need_seg_id = "cons_b" in cfg.loss_mode
    dataset = WellWindowDataset(
        train_df,
        well_col="井号",
        depth_col="深度",
        facies_col="微相",
        x_num_cols=artifacts["xNumCols"],
        window=cfg.window,
        stride=cfg.stride,
        nonoverlap=False,
        return_seg_id=need_seg_id,
    )
    generator = torch.Generator().manual_seed(cfg.seed)
    loader = _data_loader(dataset, cfg, shuffle=True, generator=generator)
    model_kwargs = _model_kwargs(cfg, artifacts)
    model = build_model(cfg.model_name, **model_kwargs).to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay)
    y_train = pd.to_numeric(train_df["微相"]).astype(int).values
    class_weights = (
        compute_class_weights_from_train(y_train, k).to(device) if cfg.use_class_weights else None
    )
    allowed_mask = None
    if "map" in cfg.loss_mode:
        allowed_mask, _ = build_allowed_mask_from_train(
            train_df,
            lith_col="lith_id",
            facies_col="微相",
            n_lith=len(artifacts["lith2id"]),
            n_facies=k,
        )
        allowed_mask = allowed_mask.to(device)
    use_scaler = cfg.amp_dtype == "fp16" and isinstance(device, str) and device.startswith("cuda")
    grad_scaler = torch.amp.GradScaler("cuda", enabled=use_scaler) if use_scaler else None
    last_loss = float("nan")
    for epoch in range(1, final_epochs + 1):
        _check_cancel(cancelled)
        last_loss, _ = run_one_epoch(
            model,
            loader,
            optimizer,
            device,
            k,
            class_weights=class_weights,
            train_mode=True,
            debug_asserts=True,
            need_seg_id=need_seg_id,
            compute_loss_fn=compute_loss,
            loss_mode=cfg.loss_mode,
            allowed_mask=allowed_mask,
            lambda_map=cfg.lambda_map,
            lambda_cons=cfg.lambda_cons,
            amp_dtype=cfg.amp_dtype,
            grad_scaler=grad_scaler,
            grad_clip=1.0,
        )
        _emit(
            emit,
            stage="final_training",
            progress=82 + 13 * epoch / final_epochs,
            message=f"全量井重训 Epoch {epoch}/{final_epochs}",
            metric={"scope": "final_epoch", "epoch": epoch, "trainLoss": float(last_loss)},
        )
    artifact_dir.mkdir(parents=True, exist_ok=True)
    torch.save(model.state_dict(), artifact_dir / "model.pt")
    return artifacts, {"modelKwargs": model_kwargs, "finalEpochs": final_epochs, "finalTrainLoss": last_loss}


def run_training_job(
    payload: dict[str, Any],
    emit: EventFn,
    cancelled: CancelFn,
) -> dict[str, Any]:
    cfg = normalize_config(payload.get("config"))
    workspace = Path(payload["workspace"]).resolve()
    input_dir = workspace / "input"
    preprocess_dir = workspace / "preprocess"
    fold_dir = workspace / "folds"
    artifact_dir = workspace / "artifacts"
    fold_dir.mkdir(parents=True, exist_ok=True)
    _seed(cfg.seed, cfg.reproducibility_mode)
    device = _device(cfg.device)
    raw_label_map = payload.get("labelMap")
    if not isinstance(raw_label_map, dict) or not raw_label_map:
        raise ValueError("训练任务缺少提交时固化的 labelMap")
    label_map = {str(name): int(label_id) for name, label_id in raw_label_map.items()}
    if sorted(label_map.values()) != list(range(len(label_map))):
        raise ValueError("labelMap 的标签 ID 必须从 0 开始连续编号")
    runtime = _runtime_info(device)
    memory_message = ""
    if device == "cuda":
        memory_message = (
            f"，显存上限={runtime['cudaMemoryLimitBytes'] / 1024**3:.2f} GiB"
            f" ({runtime['cudaMemoryFraction']:.0%})"
        )
    _emit(
        emit,
        stage="preprocessing",
        progress=1,
        message=f"训练环境就绪，device={device}{memory_message}",
    )
    all_df, facies_map = _preprocess(
        input_dir,
        preprocess_dir,
        cfg,
        training=True,
        emit=emit,
        cancelled=cancelled,
        facies_map=label_map,
    )
    assert facies_map is not None
    dataset_well_by_id = {
        int(item.get("datasetId")): str(item.get("wellName") or "")
        for item in payload.get("datasets", [])
        if isinstance(item, dict) and str(item.get("datasetId", "")).isdigit()
    }
    selected_validation_wells = {
        dataset_well_by_id[dataset_id]
        for dataset_id in cfg.validation_dataset_ids
        if dataset_id in dataset_well_by_id and dataset_well_by_id[dataset_id]
    }
    summary = _validate_training_frame(all_df, cfg, selected_validation_wells)
    _emit(
        emit,
        stage="cross_validation",
        progress=22,
        message=f"预检通过：{summary['wellCount']} 口井、{summary['rowCount']} 个深度点",
    )
    wells = summary["wells"]
    # plan §11.1.1 折无关预计算：一次性按 (井号, 深度) 排序，各折切片继承顺序，
    # _prepare_frames 的 per-fold 排序成为 no-op（排序不依赖折划分/标签，无验证井泄漏风险）。
    # 注意：词表/scaler/lith-seg 仍按各折训练井拟合（§11.1.2），不缓存。
    all_df = all_df.sort_values(["井号", "深度"]).reset_index(drop=True)
    fold_results: list[dict[str, Any]] = []
    fold_groups: list[set[str]] = (
        [selected_validation_wells]
        if cfg.training_mode == "manual_split"
        else [{str(well)} for well in wells]
    )
    fold_span = 58.0 / len(fold_groups)
    for idx, validation_group in enumerate(fold_groups, start=1):
        _check_cancel(cancelled)
        fold_results.append(
            _train_fold(
                all_df,
                validation_group,
                idx,
                cfg,
                device,
                fold_dir,
                emit,
                cancelled,
                22 + (idx - 1) * fold_span,
                fold_span,
            )
        )
    best_epochs = [int(x["bestEpoch"]) for x in fold_results]
    cv_metrics: dict[str, Any] = {
        "evaluationMode": cfg.training_mode,
        "folds": fold_results,
    }
    for metric_key, contract_name in (
        ("accuracy", "Accuracy"),
        ("macroPrecision", "MacroPrecision"),
        ("macroRecall", "MacroRecall"),
        ("macroF1", "MacroF1"),
        ("weightedF1", "WeightedF1"),
        ("macroIoU", "MacroIoU"),
    ):
        values = [float(fold[metric_key]) for fold in fold_results]
        cv_metrics[f"mean{contract_name}"] = float(np.mean(values))
        cv_metrics[f"std{contract_name}"] = float(np.std(values))
    final_epochs = max(1, min(cfg.epochs, int(round(median(best_epochs)))))
    final_df = (
        all_df[~all_df["井号"].astype(str).isin(selected_validation_wells)].copy()
        if cfg.training_mode == "manual_split"
        else all_df
    )
    _emit(
        emit,
        stage="final_training",
        progress=82,
        message=(
            f"手动训练集/验证集评估完成，使用最佳 Epoch {final_epochs} 进行训练集重训"
            if cfg.training_mode == "manual_split"
            else f"LOWOCV 完成，使用最佳 Epoch 中位数 {final_epochs} 进行全量重训"
        ),
        metric={"scope": "cv_summary", **cv_metrics},
    )
    artifacts, final_info = _train_final(
        final_df, cfg, final_epochs, device, artifact_dir, emit, cancelled
    )
    if device == "cuda":
        torch.cuda.synchronize(0)
        runtime["cudaPeakMemoryAllocatedBytes"] = int(torch.cuda.max_memory_allocated(0))
        runtime["cudaPeakMemoryReservedBytes"] = int(torch.cuda.max_memory_reserved(0))
    inverse_labels = {str(v): k for k, v in facies_map.items()}
    manifest = {
        "formatVersion": 2 if cfg.formation_group else 1,
        "taskType": "single_well_facies_sequence_v1",
        "modelName": cfg.model_name,
        "config": asdict(cfg) | {"num_feats": list(cfg.num_feats)},
        "trainingScope": (
            {"type": "formation_group", "name": cfg.formation_group}
            if cfg.formation_group
            else {"type": "full_well", "name": None}
        ),
        "featureArtifacts": artifacts,
        "faciesMap": facies_map,
        "labelNames": inverse_labels,
        "dataSummary": summary,
        "metrics": cv_metrics,
        **final_info,
        "runtime": runtime,
    }
    (artifact_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (artifact_dir / "metrics.json").write_text(
        json.dumps(cv_metrics, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    pd.DataFrame(fold_results).drop(columns=["confusionMatrix", "perClass"], errors="ignore").to_csv(
        artifact_dir / "fold_metrics.csv", index=False, encoding="utf-8-sig"
    )
    _emit(emit, stage="registering", progress=98, message="模型包生成完成，等待平台注册")
    return {
        "artifactDir": str(artifact_dir),
        "manifest": manifest,
        "metrics": cv_metrics,
        "modelName": cfg.model_name,
        "summary": summary,
    }


def _apply_manifest_features(frame: pd.DataFrame, manifest: dict[str, Any]) -> pd.DataFrame:
    artifacts = manifest["featureArtifacts"]
    cfg = normalize_config(manifest["config"])
    work = frame.sort_values(["井号", "深度"]).reset_index(drop=True).copy()
    map_text_to_id(work, "组", artifacts["group2id"], "group_id")
    map_text_to_id(work, "段", artifacts["member2id"], "member_id")
    map_text_to_id(work, "岩性", artifacts["lith2id"], "lith_id")
    if cfg.use_lith_seg_features:
        work = apply_lith_segment_features(work, "井号", "深度", "lith_id", cfg.num_feats)
    cols = artifacts["xNumCols"]
    values = work[cols].astype(float).values
    mean = np.asarray(artifacts["scaler"]["mean"], dtype=float)
    scale = np.asarray(artifacts["scaler"]["scale"], dtype=float)
    scale = np.where(scale == 0, 1.0, scale)
    work[cols] = np.nan_to_num((values - mean) / scale, nan=0.0, posinf=0.0, neginf=0.0)
    return work


def _write_prediction_workbooks(
    input_dir: Path, output_dir: Path, results: pd.DataFrame
) -> list[str]:
    output_dir.mkdir(parents=True, exist_ok=True)
    written: list[str] = []
    for idx, source in enumerate(sorted(input_dir.glob("*.xlsx"))):
        wb = load_workbook(source)
        if "AI预测结果" in wb.sheetnames:
            del wb["AI预测结果"]
        ws = wb.create_sheet("AI预测结果")
        ws.append(["井号", "深度", "预测标签", "预测微相", "预测置信度"])
        # 快照文件名是数据 ID；以工作簿首个真实井号对应结果，单井文件只会命中一口井。
        source_wells: set[str] = set()
        for sheet in wb.worksheets:
            headers = [cell.value for cell in sheet[1]] if sheet.max_row >= 1 else []
            if "井号" not in headers:
                continue
            # 注意：不得复用外层 enumerate 的 idx——旧代码在这里遮蔽了它，
            # 导致 fallback 文件名里的序号变成「井号」列号。
            well_col = headers.index("井号") + 1
            for row in range(2, min(sheet.max_row, 20) + 1):
                value = sheet.cell(row=row, column=well_col).value
                if value and str(value).strip() != "井号":
                    source_wells.add(str(value).strip())
        subset = results[results["井号"].astype(str).isin(source_wells)]
        for row in subset[["井号", "深度", "预测值", "预测微相", "预测置信度"]].itertuples(index=False):
            ws.append(list(row))
        # 推理结果工作簿文件名清洗自上传快照名；井号在内容中，不进入文件名（plan §5.2.6）。
        target_name = sanitize_filename(source.name, fallback=f"prediction_{idx:03d}.xlsx")
        target = assert_within_root(output_dir, output_dir / target_name)
        wb.save(target)
        written.append(str(target))
    return written


def run_prediction_job(
    payload: dict[str, Any],
    emit: EventFn,
    cancelled: CancelFn,
) -> dict[str, Any]:
    workspace = Path(payload["workspace"]).resolve()
    input_dir = workspace / "input"
    output_dir = workspace / "results"
    model_dir = Path(payload["modelArtifactDir"]).resolve()
    manifest = json.loads((model_dir / "manifest.json").read_text(encoding="utf-8"))
    cfg = normalize_config(manifest["config"])
    device = _device(str(payload.get("device") or cfg.device))
    runtime = _runtime_info(device)
    _emit(
        emit,
        stage="preprocessing",
        progress=5,
        message=f"展开待预测单井数据，device={device}",
        runtime=runtime,
    )
    raw, _ = _preprocess(
        input_dir,
        workspace / "preprocess",
        cfg,
        training=False,
        emit=emit,
        cancelled=cancelled,
    )
    short: dict[str, int] = {}
    for well, well_frame in raw.groupby("井号", sort=False):
        segments = (
            [segment for _, segment in well_frame.groupby("scope_segment_id", sort=False)]
            if "scope_segment_id" in well_frame.columns
            else [well_frame]
        )
        if not any(len(segment) >= cfg.window for segment in segments):
            short[str(well)] = int(len(well_frame))
    if short:
        raise ValueError(f"以下井在目标地层组内无法形成 WINDOW={cfg.window} 的连续推理窗口: {short}")
    processed = _apply_manifest_features(raw, manifest)
    model = build_model(manifest["modelName"], **manifest["modelKwargs"]).to(device)
    model.load_state_dict(torch.load(model_dir / "model.pt", map_location=device, weights_only=True))
    scope_message = f"，地层组={cfg.formation_group}" if cfg.formation_group else "，范围=历史全井"
    _emit(emit, stage="predicting", progress=45, message=f"使用 {manifest['modelName']} 执行批量推理{scope_message}")
    pred, confidence, _ = _predict_points(
        model, processed, manifest["featureArtifacts"], cfg, device, with_labels=False
    )
    inverse = {int(k): v for k, v in manifest["labelNames"].items()}
    result = raw.drop(columns=["scope_segment_id"], errors="ignore").sort_values(["井号", "深度"]).reset_index(drop=True).copy()
    result["预测值"] = pred
    result["预测微相"] = [inverse.get(int(x), f"未知类别-{x}") for x in pred]
    result["预测置信度"] = confidence
    output_dir.mkdir(parents=True, exist_ok=True)
    csv_path = output_dir / "prediction.csv"
    result.to_csv(csv_path, index=False, encoding="utf-8-sig")
    _check_cancel(cancelled)
    workbook_paths = _write_prediction_workbooks(input_dir, output_dir / "workbooks", result)
    summary = {
        "wellCount": int(result["井号"].nunique()),
        "rowCount": int(len(result)),
        "formationGroup": cfg.formation_group or None,
        "meanConfidence": float(result["预测置信度"].mean()),
        "classCounts": {str(k): int(v) for k, v in result["预测微相"].value_counts().items()},
        # plan §6.8：每井摘要（仅新推理任务写入；服务端/前端对历史结果优雅降级）。
        "perWell": [
            {
                "wellName": str(well),
                "rowCount": int(len(grp)),
                "meanConfidence": float(grp["预测置信度"].mean()),
                "classCounts": {str(k): int(v) for k, v in grp["预测微相"].value_counts().items()},
            }
            for well, grp in result.groupby("井号")
        ],
    }
    _emit(emit, stage="completed", progress=100, message="批量推理完成")
    return {
        "resultCsv": str(csv_path),
        "workbooks": workbook_paths,
        "summary": summary,
    }
