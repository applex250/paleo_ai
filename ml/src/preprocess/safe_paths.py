# -*- coding: utf-8 -*-
"""
安全路径工具（阶段一：训练路径穿越防护，plan §5.2.4-5.2.6）。

核心约束
--------
- 业务字段（井号、组、段、岩性、上传文件名等）只能写入数据内容、指标和 manifest，
  **绝不直接作为磁盘文件名**。任何从这类来源派生的文件名必须先经 ``sanitize_filename`` 清洗。
- 所有任务输出目录都由可信 workspace 派生；任何把候选路径拼接到受信根目录的写入，
  必须经 ``assert_within_root`` 硬护栏确认候选路径等于根目录或位于其下。

错误契约（plan §2）：所有拒绝统一抛 ``SafePathError``，``code = E_PATH_TRAVERSAL``，
附带稳定中文信息。
"""
from __future__ import annotations

from pathlib import Path

ERR_CODE = "E_PATH_TRAVERSAL"

# 单一文件名 token 最大长度（防超长路径 / Windows MAX_PATH 相关风险）。
_MAX_NAME_LEN = 200

# Windows 保留设备名（大小写无关，可带扩展：CON / CON.txt 均命中）。
_WIN_DEVICES = (
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)

# 路径分隔符 + Windows 非法文件名字符。
_BAD_NAME_CHARS = tuple('/\\:<>|"?*')


class SafePathError(ValueError):
    """候选路径逃逸根目录或包含危险字符。code 固定为 ``E_PATH_TRAVERSAL``。"""

    code = ERR_CODE


def _is_device_name(name: str) -> bool:
    stem = name.split(".", 1)[0].strip().upper()
    return stem in _WIN_DEVICES


def _validate_single_name(name: object) -> str:
    """校验并返回一个「单一文件名 token」（不含任何路径分隔）。

    保留中文、字母、数字、内部空格、连字符、内部单点。拒绝即抛 ``SafePathError``。
    """
    raw = "" if name is None else str(name)
    stripped = raw.strip()
    if stripped == "":
        raise SafePathError(f"{ERR_CODE}: 文件名为空")
    if raw != stripped:
        raise SafePathError(f"{ERR_CODE}: 文件名首尾含空白")
    if any(ch in raw for ch in _BAD_NAME_CHARS):
        raise SafePathError(f"{ERR_CODE}: 文件名含分隔符或非法字符 {raw!r}")
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw):
        raise SafePathError(f"{ERR_CODE}: 文件名含控制字符 {raw!r}")
    if ".." in raw:
        raise SafePathError(f"{ERR_CODE}: 文件名含父目录引用 '..' {raw!r}")
    if raw.startswith(".") or raw.endswith("."):
        raise SafePathError(f"{ERR_CODE}: 文件名首尾为 '.' {raw!r}")
    if _is_device_name(raw):
        raise SafePathError(f"{ERR_CODE}: 文件名为 Windows 保留设备名 {raw!r}")
    if len(raw) > _MAX_NAME_LEN:
        raise SafePathError(f"{ERR_CODE}: 文件名过长（>{_MAX_NAME_LEN}）{raw[:32]!r}…")
    return raw


def is_safe_single_name(name: object) -> bool:
    """``name`` 是否为可直接用作单一文件名的干净 token（不触发任何拒绝规则）。"""
    try:
        _validate_single_name(name)
    except SafePathError:
        return False
    return True


def sanitize_filename(name: object, *, fallback: object = None) -> str:
    """把任意来源字符串清洗为单一文件名 token。

    - 命中拒绝规则时：若提供 ``fallback`` 则返回清洗后的 ``fallback``（``fallback`` 本身必须合法，
      不再二次回落），否则抛 ``SafePathError``。
    - 合法输入（含中文/空格/连字符/内部点）原样返回。
    """
    try:
        return _validate_single_name(name)
    except SafePathError:
        if fallback is None:
            raise
        return _validate_single_name(fallback)


def is_within(root: object, target: object) -> bool:
    """``target`` 解析后是否等于 ``root`` 或位于其下（均按真实路径 resolve）。"""
    root_r = Path(root).resolve()
    target_r = Path(target).resolve()
    return target_r == root_r or root_r in target_r.parents


def assert_within_root(root: object, target: object) -> Path:
    """断言 ``target`` 位于 ``root`` 内（含等于 root），返回解析后的绝对路径，否则抛 ``SafePathError``。

    作为所有「把不可信来源拼接进受信根目录」写入前的硬护栏。
    """
    root_r = Path(root).resolve()
    target_r = Path(target).resolve()
    if not (target_r == root_r or root_r in target_r.parents):
        raise SafePathError(
            f"{ERR_CODE}: 候选路径 {target_r} 逃逸根目录 {root_r}（已拒绝）"
        )
    return target_r
