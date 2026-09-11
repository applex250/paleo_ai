> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# 阶段一实施说明：修复训练路径穿越（plan §5）

## 漏洞定位（先读后改，§18.1）

井号（`井号`）来自 XLSX「测井曲线」表，是**业务字段**。当前被错误地用作**磁盘文件名**，构成路径穿越：

1. **`ml/src/preprocess/xlsx_to_flat.py:274-276`（主 sink）**
   ```python
   well = str(flat[WELL_COL].iloc[0]) if len(flat) else p.stem
   out_csv = out_dir / f"{well}.csv"          # ← well 来自 XLSX 井号
   flat.to_csv(out_csv, ...)
   ```
   构造 `井号 = "../../outside"` 的 xlsx → 写入 `out_dir/../../outside.csv`，逃逸任务目录。

2. **`ml/platform_pipeline.py:596`（fold checkpoint sink）**
   ```python
   best_path = out_dir / f"fold_{fold_index:02d}_{val_well}.pt"   # ← val_well 来自 井号
   ```
   构造 `井号 = "../../outside"` → 写入逃逸 fold 目录的 `.pt`。

3. **`ml/platform_pipeline.py:919`（推理结果工作簿，次要）**
   ```python
   target = output_dir / source.name      # ← source.name = 上传快照文件名
   ```
   `source.name` 来自 `workspace/input` 下上传文件名，可信度高于井号但仍可被上传者构造；需防御性收敛。

下游链路确认安全（无需改动）：
- `denoise_folder`（denoise.py:191/198）按 `*.csv` glob、按 `井号` 列读内容；输出名沿用输入名 → 经阶段一收敛后为安全 token。
- `merge_folder`（merge.py:29）按 `*.csv` glob、按 `井号` 列合并 → 与文件名无关。
- 任务输出目录 `flat_dir/denoise_dir/...` 全部由可信 `workspace` 派生（platform_pipeline.py:222-225, 747, 930-933）——符合 §5.2.6。
- 井号始终写入 CSV 列内容（xlsx_to_flat.py:151）——重命名输出文件不影响井身份。

## 实现方案

### 新增 `ml/src/preprocess/safe_paths.py`（统一安全路径函数，§5.2.4-5.2.6）

- `SafePathError(ValueError)`：固定 `code = "E_PATH_TRAVERSAL"`，中文信息（§2“明确、稳定的错误码和中文错误信息”）。
- `sanitize_filename(name, *, fallback=None) -> str`：把任意来源字符串清洗为**单一文件名 token**。
  - 拒绝（抛 `SafePathError` 或回落 fallback）：空串、`/` `\` `:` `<` `>` `|` `"` `?` `*`、控制字符(0x00-0x1F/0x7F)、`..`、首尾 `.` 或空格、Windows 设备名(`CON/PRN/AUX/NUL/COMn/LPTn`，含扩展)、超长(>200)。
  - 保留中文、字母、数字、空格、连字符、中间单点。
- `assert_within_root(root, target) -> Path`：`resolve()` 后断言 `target == root` 或 `root in target.parents`，否则抛 `SafePathError`。所有写入前的硬护栏。
- `is_within(root, target) -> bool` / `is_safe_single_name(name) -> bool`：供测试断言。

### 改 `ml/src/preprocess/xlsx_to_flat.py`

`flatten_folder` 输出文件名**不再来自井号**，改用「输入快照文件名」清洗（§5.2.2）：
```python
from .safe_paths import sanitize_filename, assert_within_root
...
token = sanitize_filename(p.stem, fallback=f"well_{i:03d}")
out_csv = flat_dir / f"{token}.csv"
out_csv = assert_within_root(flat_dir, out_csv)   # 硬护栏
```
井号仅写入 CSV 内容与汇总报告（`well` 字段不变），不进入文件名。

### 改 `ml/platform_pipeline.py`

- fold checkpoint（§5.2.3）：`fold_{fold_index:02d}_{val_well}.pt` → `fold_{fold_index:02d}.pt`（井号只进指标 `wellName`，不进文件名）；并 `assert_within_root` 护栏。
- 推理工作簿（§5.2.6）：`source.name` 经 `sanitize_filename` 清洗 + `assert_within_root`。

## 测试（TDD，§18.2 先写失败测试）

新增 `ml/path_safety_selftest.py`（沿用 `*_selftest.py` + `main()` 约定，`python ml/path_safety_selftest.py` 运行，`ml/` 自动上 `sys.path`）：

1. **`safe_paths` 单元层**：`sanitize_filename` 对 §5.3 全部恶意井号（`../../outside`、`..\..\outside`、`C:\temp\owned`、`\\server\share\owned`、`/tmp/owned`、`CON`、`NUL`、超长、控制字符）要么抛 `SafePathError` 要么回落 fallback，绝不返回含 `/` `\` `..` 的 token；合法名（中文/空格/连字符）原样保留。`assert_within_root` 对逃逸路径抛错、对根内路径放行。
2. **`flatten_folder` 集成层**：对每个恶意井号构造单井 xlsx → `flatten_folder` → 断言**任务根目录外无新增/覆盖文件**，且井号（即便恶意）原样保留在输出 CSV 的 `井号` 列，输出文件名是清洗后的安全 token。
3. **fold checkpoint 命名层**：暴露 `fold_checkpoint_relpath(fold_index)`（= `fold_{idx:02d}.pt`），断言**不含井号**且 `assert_within_root(out_dir, out_dir/relpath)` 成立。

合法中文/空格/连字符井号仍能完成展平与窗口切分（沿用 `scope_selftest` 的窗口构造断言）。

## 兼容性 / 不变性（plan §1, §18）

- 不删除功能、不降低校验、不取消快照。
- 井号作为业务字段在数据/指标/manifest 中语义不变。
- 训练结果格式（CSV 列、fold 指标结构、`fold_metrics.csv`）不变；仅 `.pt` 文件名去掉井号后缀（不影响加载——按 fold 顺序加载，见 `_train_fold` 末尾 `torch.load(best_path)`）。
- 仅提交本计划涉及的文件（`safe_paths.py`、`xlsx_to_flat.py`、`platform_pipeline.py`、新测试、本说明、基线 doc）；用户未提交 UI 改动不动。

## 提交拆分（plan §17.1）

- 提交 A：`docs`（基线 + 本说明）+ 新增失败测试 `ml/path_safety_selftest.py`。
- 提交 B：`fix(ml): prevent well-name path traversal`（`safe_paths.py` + 两处收敛 + 测试转绿）。
