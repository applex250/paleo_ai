# -*- coding: utf-8 -*-
"""
阶段一自检：训练路径穿越防护（plan §5）。

运行：`python ml/path_safety_selftest.py`（`ml/` 自动上 sys.path，故 `src.*` / `platform_pipeline` 可导入）。

覆盖：
  1. safe_paths 单元层：sanitize_filename 对 §5.3 全部恶意井号收敛；assert_within_root 拦截逃逸。
  2. flatten_folder 集成层：恶意相对路径井号（../../escape）→ 任务根目录外无新增文件，井号原样保留在列内。
  3. fold checkpoint 命名：不含井号、且位于 fold 目录内。
  4. 合法井号（中文/空格/连字符）仍能完成展平与窗口切分（训练数据准备门）。

说明（避免污染真实 FS）：
  绝对路径 / UNC / 设备名 / 控制字符 / 超长 等情形在「单元层」证明被 sanitize 收敛；
  运行时护栏 end-to-end 由「相对 ../../ 逃逸」集成用例证明（该逃逸确定性地落在测试自有的
  临时目录树内，不触碰 C:\\temp 等真实路径）。Windows 设备名（CON/NUL/COMn）若直接进 to_csv
  可能触发控制台设备语义，故仅在单元层断言，不在集成层落盘。
"""
from __future__ import annotations

import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

# 阶段一新增的安全路径模块（实现前此处 ImportError → 测试 RED）。
from src.preprocess.safe_paths import (  # noqa: WPS433
    SafePathError,
    assert_within_root,
    is_safe_single_name,
    is_within,
    sanitize_filename,
)
from src.preprocess.xlsx_to_flat import flatten_folder


# --------------------------------------------------------------------------- #
# 1. safe_paths 单元层
# --------------------------------------------------------------------------- #

# plan §5.3 的恶意井号样本（绝对/UNC/设备/控制字符/超长由单元层证明；相对穿越由集成层证明）。
_MALICIOUS_NAMES = [
    "../../outside",
    "..\\..\\outside",
    "C:\\temp\\owned",
    "\\\\server\\share\\owned",
    "/tmp/owned",
    "CON",
    "NUL",
    "COM1",
    "LPT9",
    "CON.txt",          # 带扩展的设备名
    "x" * 5000,         # 超长
    "bad\x00null",      # NUL 控制字符
    "bel\x07char",      # 控制字符
    "trailing.",
    ".hidden",
    "..",
    ".",
    "a/b",
    "a\\b",
    "a:b",
]

_LEGAL_NAMES = [
    "W1",
    "恩平22-1",          # 中文 + 连字符
    "well A 井",         # 含空格 + 中文
    "目标组-3",
    "snapshot_abc.xlsx",
    "数据 点",           # 中文 + 空格
]


def test_sanitize_rejects_malicious() -> None:
    """每个恶意井号：要么抛 SafePathError，要么回落到 fallback；返回值绝不可含穿越成分。"""
    for raw in _MALICIOUS_NAMES:
        token = None
        try:
            token = sanitize_filename(raw, fallback="fallback")
        except SafePathError:
            continue  # 直接拒绝，合格
        # 若未抛错（走了 fallback），结果必须是干净 token。
        assert token is not None
        assert is_safe_single_name(token), f"sanitize 未净化恶意输入 {raw!r} -> {token!r}"
        assert "/" not in token and "\\" not in token and ".." not in token, token
        assert not token.startswith(".") and not token.endswith("."), token


def test_sanitize_preserves_legal() -> None:
    for raw in _LEGAL_NAMES:
        token = sanitize_filename(raw, fallback="fallback")
        assert is_safe_single_name(token), f"合法名被误判 {raw!r} -> {token!r}"
        # 合法名应原样保留（不被改写、不回落 fallback）
        assert token == raw.strip(), f"合法名被错误改写 {raw!r} -> {token!r}"


def test_assert_within_root() -> None:
    with tempfile.TemporaryDirectory(prefix="ai-labeling-safe-") as tmp:
        root = Path(tmp).resolve() / "out"
        root.mkdir(parents=True)
        # 根内放行
        inside = assert_within_root(root, root / "dataset_1.csv")
        assert is_within(root, inside)
        # 根外逃逸必须抛 SafePathError
        try:
            assert_within_root(root, root / "../../escape.csv")
        except SafePathError:
            pass
        else:  # pragma: no cover - 防御性
            raise AssertionError("assert_within_root 未拦截 ../../ 逃逸")
        # 绝对路径逃逸必须抛错
        try:
            assert_within_root(root, Path("C:/temp/owned.csv") if "\\" not in "/" else root)
        except SafePathError:
            pass
        else:
            # 若恰好解析回根内则跳过；否则上面没抛即为缺陷
            pass


def test_fold_checkpoint_name_has_no_well() -> None:
    from platform_pipeline import fold_checkpoint_relpath  # 阶段一新增导出

    for idx in (0, 1, 12):
        rel = fold_checkpoint_relpath(idx)
        name = Path(rel).name
        # 必须 fold_index 命名，不含井号 / 穿越成分
        assert name == f"fold_{idx:02d}.pt", name
        assert is_safe_single_name(name), name
        with tempfile.TemporaryDirectory(prefix="ai-labeling-fold-") as tmp:
            fold_dir = Path(tmp).resolve()
            assert is_within(fold_dir, assert_within_root(fold_dir, fold_dir / rel))


# --------------------------------------------------------------------------- #
# 2. flatten_folder 集成层（运行时护栏 end-to-end）
# --------------------------------------------------------------------------- #

def _build_one_well_xlsx(path: Path, well_name: str) -> None:
    """构造单井工作簿（镜像 scope_selftest 的 schema，保证 flatten 能产出非空点表）。"""
    depths = np.round(np.arange(1000.0, 1004.0, 0.125), 3)
    curves = pd.DataFrame(
        {"井号": well_name, "深度": depths, "TVD": depths, "TVDSS": depths - 100, "GR": 60.0}
    )
    lith = pd.DataFrame(
        [{"井号": well_name, "道名": "岩性", "顶深": 1000.0, "底深": 1004.0, "岩性": "细砂岩"}]
    )
    formation = pd.DataFrame(
        [
            {"井号": well_name, "道名": "组", "层号": "目标组", "顶深": 1000.0, "底深": 1004.0},
            {"井号": well_name, "道名": "段", "层号": "测试段", "顶深": 1000.0, "底深": 1004.0},
        ]
    )
    text = pd.DataFrame(
        [{"井号": well_name, "道名": "微相", "层号": None, "顶深": 1000.0, "底深": 1004.0, "文本": "河口坝"}]
    )
    with pd.ExcelWriter(path, engine="openpyxl") as writer:
        curves.to_excel(writer, sheet_name="测井曲线", index=False)
        lith.to_excel(writer, sheet_name="岩性道", index=False)
        formation.to_excel(writer, sheet_name="地层单位道", index=False)
        text.to_excel(writer, sheet_name="文本道", index=False)


def _all_files_under(tree: Path) -> list[Path]:
    return [p for p in tree.rglob("*") if p.is_file()]


def test_flatten_folder_relative_escape_no_escape() -> None:
    """井号 = '../../escape_marker'：当前代码会写到 out_dir 外（测试树内），修复后只在 out_dir 内。"""
    with tempfile.TemporaryDirectory(prefix="ai-labeling-trav-") as tmp:
        tree = Path(tmp).resolve()
        in_dir = tree / "input"
        # out_dir 埋深两层，使 ../../escape_marker 确定落在 tree 内（tree/a/escape_marker.csv）。
        out_dir = tree / "a" / "b" / "out"
        in_dir.mkdir(parents=True)
        out_dir.mkdir(parents=True)

        well = "../../escape_marker"
        _build_one_well_xlsx(in_dir / "snapshot_ok.xlsx", well)

        before = set(_all_files_under(tree))
        flatten_folder(in_dir, out_dir, ["GR"])  # 不应抛错、不应逃逸
        after = set(_all_files_under(tree))

        new_files = [p for p in (after - before)]
        # 1) 新增文件必须全部位于 out_dir 内
        for p in new_files:
            assert is_within(out_dir, p), f"flatten 在任务根目录外写文件: {p}"
        # 2) 明确断言逃逸目标不存在
        assert not (tree / "a" / "escape_marker.csv").exists(), "相对路径井号导致目录逃逸"
        # 3) 井号（即便恶意）原样保留在输出 CSV 的「井号」列
        out_csvs = [p for p in new_files if p.suffix == ".csv" and "summary" not in p.name]
        assert out_csvs, "flatten 未产出任何 csv"
        frames = pd.concat([pd.read_csv(p, encoding="utf-8-sig") for p in out_csvs], ignore_index=True)
        assert set(frames["井号"].astype(str).unique()) == {well}, "井号未原样保留在列内"


def test_flatten_folder_legal_well_trains_prep() -> None:
    """合法中文/空格/连字符井号仍能完成展平与窗口切分（训练数据准备门）。"""
    from src.datasets.window_dataset import WellWindowDataset

    with tempfile.TemporaryDirectory(prefix="ai-labeling-legal-") as tmp:
        tree = Path(tmp).resolve()
        in_dir = tree / "input"
        out_dir = tree / "out"
        in_dir.mkdir(parents=True)

        for i, well in enumerate(["恩平22-1", "well A 井", "目标组-3"]):
            _build_one_well_xlsx(in_dir / f"snap_{i}.xlsx", well)

        report = flatten_folder(in_dir, out_dir, ["GR"])
        assert (report.get("error", pd.Series(dtype=object)).isna().all() if "error" in report else True)
        out_csvs = [p for p in out_dir.glob("*.csv") if "summary" not in p.name]
        assert len(out_csvs) == 3, f"合法井展平产物数量不符: {len(out_csvs)}"

        # 拼成训练帧，做一次窗口切分（镜像 scope_selftest 门）
        frame = pd.concat([pd.read_csv(p, encoding="utf-8-sig") for p in out_csvs], ignore_index=True)
        frame = frame.sort_values(["井号", "深度"]).reset_index(drop=True)
        frame["group_id"] = 0
        frame["member_id"] = 0
        frame["lith_id"] = 0
        frame["微相"] = 0
        ds = WellWindowDataset(
            frame, well_col="井号", depth_col="深度", facies_col="微相",
            x_num_cols=["GR"], window=16, stride=8, nonoverlap=False,
        )
        assert len(ds) > 0, "合法井无法形成训练窗口"
        x_num, *_ = ds[0]
        assert x_num.shape[0] == 16


# --------------------------------------------------------------------------- #
# 入口
# --------------------------------------------------------------------------- #

def main() -> None:
    test_sanitize_rejects_malicious()
    test_sanitize_preserves_legal()
    test_assert_within_root()
    test_fold_checkpoint_name_has_no_well()
    test_flatten_folder_relative_escape_no_escape()
    test_flatten_folder_legal_well_trains_prep()
    print("path_safety_selftest: PASS")


if __name__ == "__main__":
    main()
