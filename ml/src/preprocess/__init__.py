# -*- coding: utf-8 -*-
"""数据预处理模块：从多 sheet 单井 xlsx 到可训练总表。

流水线：C0 展平 → C1 去噪 → C2 合并 → C3 标签映射
入口一键脚本：python -m src.scripts.preprocess_all
"""
