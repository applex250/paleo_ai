# -*- coding: utf-8 -*-
"""
阶段七 §11.1.5 fold 进度恢复自测：已有 result_file + checkpoint 时，_train_fold 直接返回
保存的结果，不重训。运行：python ml/fold_resume_selftest.py
"""
from __future__ import annotations

import json
import tempfile
from pathlib import Path

import pandas as pd

from platform_pipeline import _train_fold, fold_checkpoint_relpath, normalize_config


def main() -> None:
    cfg = normalize_config({
        "formationGroup": "测试组",
        "modelName": "cnn",
        "numFeats": ["GR"],
        "epochs": 1,
        "batchSize": 4,
        "window": 16,
        "stride": 8,
        "device": "cpu",
    })

    with tempfile.TemporaryDirectory(prefix="ai-fold-resume-") as tmp:
        out_dir = Path(tmp)
        saved = {
            "foldIndex": 1,
            "wellName": "W1",
            "accuracy": 0.95,
            "macroF1": 0.82,
            "bestEpoch": 1,
            "bestValLoss": 0.5,
        }
        (out_dir / "fold_01.result.json").write_text(json.dumps(saved, ensure_ascii=False), encoding="utf-8")
        (out_dir / fold_checkpoint_relpath(1)).write_bytes(b"fake_state_dict")

        empty_df = pd.DataFrame({"井号": pd.Series([], dtype=str), "深度": pd.Series([], dtype=float)})
        result = _train_fold(
            empty_df, "W1", 1, cfg, "cpu", out_dir,
            lambda event: None, lambda: False, 22.0, 10.0,
        )
        assert result["foldIndex"] == saved["foldIndex"], f"foldIndex 不符: {result}"
        assert result["accuracy"] == saved["accuracy"], f"accuracy 不符: {result}"
        assert result["wellName"] == saved["wellName"], f"wellName 不符: {result}"
        print("[fold-resume] 已完成折命中恢复，跳过重训，返回保存结果 [OK]")
        print("fold_resume_selftest: PASS")


if __name__ == "__main__":
    main()
