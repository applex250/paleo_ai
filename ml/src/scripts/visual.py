# -*- coding: utf-8 -*-
import os
import numpy as np
import pandas as pd
import matplotlib.pyplot as plt
from matplotlib.colors import ListedColormap, BoundaryNorm
from matplotlib.patches import Patch
from src import config
import matplotlib.font_manager as fm

plt.rcParams['font.sans-serif'] = ['Microsoft YaHei', 'SimHei', 'DejaVu Sans']
plt.rcParams['axes.unicode_minus'] = False  # 解决负号显示问题

# =========================================================
# 1. 基础配置：文件路径
# =========================================================
csv_path = config.OUT_VAL_PRED_CSV                 
save_path = config.OUT_VAL_PRED_PNG

# 深度列名
depth_col = "深度"  


# 2. 列顺序配置
plot_columns = [
    config.FACIES_COL,
    config.PRED_COL
]
# 显示名称（横轴标签）
display_names = {
    config.FACIES_COL:"真实值",
    config.PRED_COL:"预测值"
}

# =========================================================
# 3. 类别配置
# =========================================================
class_ids = [0, 1, 2, 3, 4,5,6,7,8,9,10,11,12,13,14,15,16]

class_name_map = {
    0: "浅湖",
    1: "三角洲平原",
    2: "三角洲前缘",
    3: "湖底扇",
    4: "滨湖",
}

class_color_map = {
    0: "#4B2E83",  # 紫
    1: "#7BC043",  # 绿
    2: "#FDE725",  # 黄
    3: "#F89540",  # 橙
    4: "#D64B4B",  # 红
}


# =========================================================
# 4. 绘图参数
# =========================================================
# 测井图习惯：浅部在上，深部在下
depth_increasing_downward = True

# 每列之间的空隙
wspace = 0.12

# 图片大小
figsize = (13, 8)

# 是否显示边框
show_spines = True

# 深度刻度数量
n_depth_ticks = 8

# 字体大小
xlabel_fontsize = 12
ylabel_fontsize = 13
tick_fontsize = 10
legend_fontsize = 11
legend_title_fontsize = 12

# 导出分辨率
dpi = 300


# =========================================================
# 5. 读取数据
# =========================================================
df = pd.read_csv(csv_path)

# 检查深度列
if depth_col not in df.columns:
    raise ValueError(f"CSV 中未找到深度列: {depth_col}")

# 检查模型列
missing_cols = [c for c in plot_columns if c not in df.columns]
if missing_cols:
    raise ValueError(f"以下列在CSV中不存在: {missing_cols}")

# 保留需要列
df = df[[depth_col] + plot_columns].copy()

# 深度转数值
df[depth_col] = pd.to_numeric(df[depth_col], errors="coerce")
if df[depth_col].isna().any():
    raise ValueError(f"深度列 {depth_col} 中存在无法转换为数值的内容")

# 按深度升序排序（浅到深）
df = df.sort_values(by=depth_col, ascending=True).reset_index(drop=True)

# 检查类别是否合法
valid_set = set(class_ids)
for c in plot_columns:
    bad_mask = ~df[c].isin(valid_set)
    if bad_mask.any():
        bad_vals = sorted(df.loc[bad_mask, c].dropna().unique().tolist())
        raise ValueError(f"列 {c} 中存在非法类别值: {bad_vals}，只允许 {class_ids}")

depth = df[depth_col].to_numpy()
n_samples = len(df)
n_cols = len(plot_columns)

if n_samples < 2:
    raise ValueError("样本数太少，至少需要 2 行数据")


# =========================================================
# 6. 构建离散颜色映射
# =========================================================
colors = [class_color_map[k] for k in class_ids]
cmap = ListedColormap(colors)
bounds = np.array(class_ids + [class_ids[-1] + 1]) - 0.5
norm = BoundaryNorm(bounds, cmap.N)


# =========================================================
# 7. 深度范围
# =========================================================
depth_min = depth.min()
depth_max = depth.max()

# imshow 的 extent
# extent = [xmin, xmax, ymin, ymax]
# 为了让深度对应真实坐标，纵向用 depth_min ~ depth_max
if depth_increasing_downward:
    extent_y0, extent_y1 = depth_max, depth_min
else:
    extent_y0, extent_y1 = depth_min, depth_max


# =========================================================
# 8. 开始绘图
# =========================================================
fig, axes = plt.subplots(
    1, n_cols,
    figsize=figsize,
    sharey=True
)

if n_cols == 1:
    axes = [axes]

for i, (ax, col) in enumerate(zip(axes, plot_columns)):
    arr = df[col].to_numpy().reshape(-1, 1)

    ax.imshow(
        arr,
        cmap=cmap,
        norm=norm,
        aspect="auto",
        interpolation="nearest",
        extent=[0, 1, extent_y0, extent_y1]
    )

    # x轴不显示刻度，只显示列名
    ax.set_xticks([])
    ax.set_xlabel(display_names.get(col, col), fontsize=xlabel_fontsize)
    
    # 统一x范围
    ax.set_xlim(0, 1)

    # 只有最左侧显示深度轴
    if i == 0:
        yticks = np.linspace(depth_min, depth_max, n_depth_ticks)
        ax.set_yticks(yticks)
        ax.set_ylabel("Depth (m)", fontsize=ylabel_fontsize)
        ax.tick_params(axis="y", labelsize=tick_fontsize)
    else:
        ax.tick_params(axis="y", left=False, labelleft=False)

    if show_spines:
        for spine in ax.spines.values():
            spine.set_visible(True)
            spine.set_linewidth(0.8)
            spine.set_color("black")
    else:
        for spine in ax.spines.values():
            spine.set_visible(False)


# 子图间距；右侧专门预留图例空间
plt.subplots_adjust(left=0.08, right=0.82, bottom=0.10, top=0.98, wspace=wspace)


# =========================================================
# 9. 图例（放在图外右侧，不重合）
# =========================================================
legend_handles = [
    Patch(facecolor=class_color_map[k], edgecolor="black", label=class_name_map[k])
    for k in class_ids
]

fig.legend(
    handles=legend_handles,
    loc="center left",
    bbox_to_anchor=(0.84, 0.5),   # 图外右侧
    frameon=False,
    title="Classes",
    fontsize=legend_fontsize,
    title_fontsize=legend_title_fontsize
)


# =========================================================
# 10. 保存与显示
# =========================================================
plt.savefig(save_path, dpi=dpi, bbox_inches="tight")
plt.show()

print(f"图已保存到: {os.path.abspath(save_path)}")