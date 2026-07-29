from __future__ import annotations

import pandas as pd

from src.features.lith_segments import add_lith_segment_features_one_well


def main() -> None:
    frame = pd.DataFrame(
        {
            "depth": [1000.0, 1000.125, 1000.25],
            "lith_id": [0, 0, 1],
            "GR": [10.0, 20.0, 40.0],
            "RT": [1.0, 3.0, 9.0],
        }
    )

    result = add_lith_segment_features_one_well(
        frame,
        "depth",
        "lith_id",
        ("GR", "RT"),
    )

    assert result["GR_segmean"].tolist() == [15.0, 15.0, 40.0]
    assert result["RT_segmean"].tolist() == [2.0, 2.0, 9.0]
    print("lith_segments_selftest: PASS")


if __name__ == "__main__":
    main()
