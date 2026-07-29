from __future__ import annotations

import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

from src.datasets.window_dataset import WellWindowDataset
from src.preprocess.xlsx_to_flat import flatten_one_well


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="ai-labeling-scope-") as temp:
        source = Path(temp) / "W-SCOPE.xlsx"
        depths = np.round(np.arange(1000.0, 1006.0, 0.125), 3)
        curves = pd.DataFrame(
            {"井号": "W-SCOPE", "深度": depths, "TVD": depths, "TVDSS": depths - 100, "GR": 60.0}
        )
        lith = pd.DataFrame(
            [{"井号": "W-SCOPE", "道名": "岩性", "顶深": 1000.0, "底深": 1006.0, "岩性": "细砂岩"}]
        )
        formation = pd.DataFrame(
            [
                {"井号": "W-SCOPE", "道名": "组", "层号": "目标组", "顶深": 1000.0, "底深": 1002.0},
                {"井号": "W-SCOPE", "道名": "组", "层号": "其他组", "顶深": 1002.0, "底深": 1004.0},
                {"井号": "W-SCOPE", "道名": "组", "层号": "目标组", "顶深": 1004.0, "底深": 1006.0},
                {"井号": "W-SCOPE", "道名": "段", "层号": "测试段", "顶深": 1000.0, "底深": 1006.0},
            ]
        )
        text = pd.DataFrame(
            [{"井号": "W-SCOPE", "道名": "微相", "层号": None, "顶深": 1000.0, "底深": 1006.0, "文本": "河口坝"}]
        )
        with pd.ExcelWriter(source, engine="openpyxl") as writer:
            curves.to_excel(writer, sheet_name="测井曲线", index=False)
            lith.to_excel(writer, sheet_name="岩性道", index=False)
            formation.to_excel(writer, sheet_name="地层单位道", index=False)
            text.to_excel(writer, sheet_name="文本道", index=False)

        flat = flatten_one_well(source, ["GR"], formation_group="目标组", require_curves=True)
        assert set(flat["组"]) == {"目标组"}
        assert flat["scope_segment_id"].nunique() == 2
        assert len(flat) == 32
        prediction_flat = flatten_one_well(
            source,
            ["GR"],
            keep_unlabeled=True,
            formation_group="目标组",
            require_curves=True,
        )
        assert len(prediction_flat) == 32
        assert set(prediction_flat["组"]) == {"目标组"}
        legacy_flat = flatten_one_well(source, ["GR"], keep_unlabeled=True, require_curves=True)
        assert len(legacy_flat) == 48
        assert "scope_segment_id" not in legacy_flat.columns

        frame = flat.copy()
        frame["group_id"] = 0
        frame["member_id"] = 0
        frame["lith_id"] = 0
        frame["微相"] = 0
        dataset = WellWindowDataset(
            frame,
            well_col="井号",
            depth_col="深度",
            facies_col="微相",
            x_num_cols=["GR"],
            window=16,
            stride=8,
            nonoverlap=False,
        )
        assert len(dataset) == 2, "窗口不得跨越中间的其他组拼接"
        for index in range(len(dataset)):
            x_num, *_ = dataset[index]
            assert x_num.shape[0] == 16

    print("scope_selftest: PASS")


if __name__ == "__main__":
    main()
