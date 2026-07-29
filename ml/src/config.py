# -*- coding: utf-8 -*-

#数据路径和数据路径必须与输入数据一一对应！

# 1) 数据路径
ALL_DATA_CSV = r"data/ALL_wells_denose_map.csv"

# ============================================================
# 1a) 预处理流水线路径与曲线配置（C0->C1->C2->C3）
#     一键入口: python -m src.scripts.preprocess_all
# ============================================================
RAW_XLSX_DIR   = "data/raw_xlsx"            # 单井多 sheet xlsx 输入目录
FLAT_DIR       = "data/flat"                # C0 展平输出
DENOISE_DIR    = "data/denoise"             # C1 去噪输出
JOINT_CSV      = "data/ALL_wells_denose.csv"  # C2 合并输出

# C0 直取曲线（列头已由上游统一；缺失列自动置 0）
TARGET_CURVES = ["GR", "RXO", "RT", "TNPL"]

# C1 去噪曲线白名单 + 物理范围
PREPROCESS_LOG_COLS = ["GR", "RXO", "RT", "TNPL"]
PREPROCESS_RANGES = {
    "GR":   (0, 400),
    "RXO":  (0.1, 1000),
    "RT":   (0.1, 1000),
    "TNPL": (-15, 45),
}

# C3 微相 -> 整数 标签映射；None 时自动按出现顺序生成并写盘
FACIES_MAP = None

# 1) 数据路径
DEPTH_COL  = "深度"
GROUP_COL  = "组"
MEMBER_COL = "段"
WELL_COL   = "井号"
LITH_COL   = "岩性"
FACIES_COL = "微相" #沉积微相/沉积亚相/沉积相

# NUM_FEATS  = ["TNPL","GR","RXO","RT"]   
NUM_FEATS  = ["GR"]  

# 3) 核心超参
SEED = 49 #49
DEVICE = "cuda"  # "cuda" or "cpu"；脚本会自动检测不可用则回退
WINDOW = 128     # 128点=16m（0.125m采样）--窗口
STRIDE = 64
BATCH_SIZE = 16
#目前最好效果：128，64

EPOCHS = 2
LR = 2e-3
WEIGHT_DECAY = 1e-4

# 4) 特征开关
USE_LITH_SEG_FEATURES = True   # 岩性段结构特征 + 段均值广播
USE_CLASS_WEIGHTS = False      # 你之前最后一版没强依赖，可开关

# 5) 检查策略
FORBID_WELL_OVERLAP = True              # 训练井与验证井不允许重叠（井级防泄露）
REQUIRE_TRAIN_COVERS_VAL_CLASSES = True # val 不得出现 train 未见类别（否则训练目标不成立）
IGNORE_LABEL = -1                       # 若存在 -1 视为无标签点（检查会报错；你若要容忍可改策略）
STRICT_NO_NAN = True

# B) 宽松：允许 NaN，但在训练输入阶段用 nan_to_num 变成 0.0（等价于“均值附近的占位”）
APPLY_NAN_TO_NUM = True
NAN_FILL_VALUE = 0.0
INF_FILL_VALUE = 0.0

# ======================
# 7) 采样步长检查（只作为 warning）
# ======================
EXPECTED_STEP = 0.125
STEP_TOL = 1e-3
# ======================
# 8) 模型选择
# ======================
MODEL_NAME = "tcn_bilstm_markov"   # "cnnlstm" / "transformer" / "cnn" / "lstm" / "tcn"/tcn_bilstm_attn_crf"
#tcn_bilstm_markov
# 通用参数
EMB_DIM = 8
DROPOUT = 0.4#0.4

# CNN / CNNLSTM 参数
CNN_CHANNELS = 16

# LSTM / CNNLSTM 参数
LSTM_HIDDEN = 128#16
NUM_LAYERS = 1

# Transformer 参数
D_MODEL = 128
N_HEAD = 4
N_LAYERS = 2
D_FF = 256
MAX_LEN = 4096

# TCN 参数
TCN_CHANNELS = 128
TCN_LEVELS = 4
TCN_KERNEL_SIZE = 3

# 9) 输出目录
RUN_DIR = f"runs/{MODEL_NAME}"
BEST_MODEL_PATH = f"{RUN_DIR}/best_{MODEL_NAME}.pt"
ARTIFACT_PATH   = f"{RUN_DIR}/artifacts_{MODEL_NAME}.pkl"   # 保存 vocab / scaler / X_NUM_COLS / K 等

# 10) 导出预测验证集文件
PRED_COL = "预测值"
OUT_VAL_PRED_CSV  = f"{RUN_DIR}/val_with_pred_{MODEL_NAME}.csv"
OUT_VAL_PRED_PNG  = f"{RUN_DIR}/val_with_pred_{MODEL_NAME}.png"

# 11) 无标签数据推理
OUT_PREDICT_CSV   = f"{RUN_DIR}/predict_result_{MODEL_NAME}.csv"
OUT_PREDICT_PNG   = f"{RUN_DIR}/predict_result_{MODEL_NAME}.png"

# 12) 预测结果异常检查
ANOMALY_INPUT_CSV = r"C:\Users\byf\Desktop\SingleWellFacies-健硕版\runs\predict_result_cnnlstm.csv"   # 默认检查无标签推理输出；也可手动改成任意预测结果表
ADJ_MATRIX_CSV = "data/adjacency_matrix.csv"

# 薄层阈值（深度单位，通常与深度列一致；例如 0.5 表示 0.5m）
THIN_LAYER_THRESHOLD = 0.5

# 低置信度阈值
CONFIDENCE_THRESHOLD = 0.60

# 输出
OUT_ANOMALY_INTERVAL_CSV = f"{RUN_DIR}/anomaly_intervals_{MODEL_NAME}.csv"

# 13) Debug
DEBUG_ASSERTS = True  # batch 内检查 y 是否在[0,K-1]，避免 CUDA device-side assert

# ========= Loss mode =========
LOSS_MODE =  "cls"
NEED_SEG_ID = "cons_b" in LOSS_MODE  # 只要包含 cons_b 就需要 seg_id

LAMBDA_MAP  = 0.05   # 软映射约束强度（0.1~1 典型）
LAMBDA_CONS = 0.02   # 连续性约束强度（0.05~0.5 典型）

ALLOW_MIN_COUNT = 1

print("LOSS_MODE:", LOSS_MODE)
print("LAMBDA_MAP/LAMBDA_CONS:", LAMBDA_MAP, LAMBDA_CONS)
print("ALLOW_MIN_COUNT:", ALLOW_MIN_COUNT)


# 放在 src 目录下，用绝对路径更稳（不受运行目录影响）
TRANSITION_B_PATH = "/home/s4090/byy1f/yuanba_paper_K/src/priors/transition_B_geology_v1.csv"

# 软正则强度（0=关闭；建议从 0.05~0.2 起步）
LAMBDA_MARKOV = 0

print("TRANSITION_B_PATH:", TRANSITION_B_PATH)
print("LAMBDA_MARKOV:", LAMBDA_MARKOV)

# ========= Sequence-quality metrics =========
TVR_TAU = 0.05   # B[from, to] < tau 记为违背转移
REPORT_SEQUENCE_METRICS = True