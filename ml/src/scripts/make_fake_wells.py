# -*- coding: utf-8 -*-
"""
生成虚假单井 xlsx（多 sheet），用于端到端验收 C0→C3 流水线。

产出 3 口井，每口含：
  - 测井曲线  (统一列头: 井号,深度,TVD,TVDSS,CAL,BS,GR,RXO,RT,AC,TNPL,DEN,PE,DT,ZDEN)
  - 岩性道    (区间)
  - 地层单位道 (组/段 区间)
  - 文本道    (微相 区间)

数据特征：
  - 0.125m 采样；曲线值由岩性驱动 + 噪声 + 少量尖峰 + 少量 -9999 哨兵
  - 组/段/岩性/微相 区间连续覆盖全程（不产生无标签空洞）
"""
from __future__ import annotations
import numpy as np
import pandas as pd
from pathlib import Path

RNG = np.random.default_rng(2026)

# 岩性 -> 典型曲线基线 (GR, RXO, RT, TNPL)
LITHO_PROFILE = {
    "泥岩":     {"GR": 120, "RXO": 3.0,  "RT": 5.0,  "TNPL": 30},
    "粉砂岩":   {"GR": 90,  "RXO": 8.0,  "RT": 12.0, "TNPL": 21},
    "细砂岩":   {"GR": 55,  "RXO": 25.0, "RT": 40.0, "TNPL": 15},
    "砂砾岩":   {"GR": 70,  "RXO": 50.0, "RT": 80.0, "TNPL": 12},
    "煤层":     {"GR": 40,  "RXO": 100.0,"RT": 200.0,"TNPL": 40},
    "石灰岩":   {"GR": 35,  "RXO": 80.0, "RT": 150.0,"TNPL": 5},
}
LITHO_LIST = list(LITHO_PROFILE.keys())

# 岩性 -> 微相（粗映射，保证语义合理）
LITHO_TO_FACIES = {
    "泥岩":   "前三角洲泥",
    "粉砂岩": "远砂坝",
    "细砂岩": "河口坝",
    "砂砾岩": "水下分流河道",
    "煤层":   "沼泽沉积",
    "石灰岩": "浅湖",
}
FACIES_LIST = sorted(set(LITHO_TO_FACIES.values()))

DEPTH_TOP = 2000.0
DEPTH_BOT = 2320.0
STEP = 0.125


def make_segments(top: float, bot: float, rng, n_min=10, n_max=25):
    """把 [top,bot] 切成若干连续段，返回 [(t0,t1,litho), ...]。"""
    pts = [top]
    cur = top
    while cur < bot - 5:
        seg = rng.uniform(8, 25)
        cur = min(cur + seg, bot)
        pts.append(cur)
    if pts[-1] < bot:
        pts.append(bot)
    segs = []
    for i in range(len(pts) - 1):
        litho = LITHO_LIST[rng.integers(0, len(LITHO_LIST))]
        segs.append((pts[i], pts[i + 1], litho))
    return segs


def make_well(well_id: str, out_path: Path):
    rng = np.random.default_rng(abs(hash(well_id)) % (2**32))
    depth = np.round(np.arange(DEPTH_TOP, DEPTH_BOT + STEP / 2, STEP), 3)
    n = len(depth)

    # 组 / 段（连续）
    grp_mid = DEPTH_TOP + (DEPTH_BOT - DEPTH_TOP) * 0.55
    strat_rows = []
    strat_rows.append(dict(井号=well_id, 道名="组", 层号="恩平组",
                           顶深=DEPTH_TOP, 底深=DEPTH_BOT, 相类型=np.nan,
                           顶部不整合=False, 底部不整合=False, 底部未钻穿=False))
    strat_rows.append(dict(井号=well_id, 道名="段", 层号="恩平一段",
                           顶深=DEPTH_TOP, 底深=grp_mid, 相类型=np.nan,
                           顶部不整合=False, 底部不整合=False, 底部未钻穿=False))
    strat_rows.append(dict(井号=well_id, 道名="段", 层号="恩平二段",
                           顶深=grp_mid, 底深=DEPTH_BOT, 相类型=np.nan,
                           顶部不整合=False, 底部不整合=False, 底部未钻穿=False))

    # 岩性段 + 微相段（岩性驱动）
    segs = make_segments(DEPTH_TOP, DEPTH_BOT, rng)
    lith_rows, facies_rows = [], []
    for (t0, t1, litho) in segs:
        lith_rows.append(dict(井号=well_id, 道名="岩性", 顶深=t0, 底深=t1, 岩性=litho))
        facies_rows.append(dict(井号=well_id, 道名="微相", 层号=np.nan,
                                顶深=t0, 底深=t1, 文本=LITHO_TO_FACIES[litho]))

    # 测井曲线：按每个深度点所属岩性生成
    # 定位每个 depth 对应的岩性段
    tops = np.array([s[0] for s in segs])
    seg_idx = np.searchsorted(tops, depth, side="right") - 1
    seg_idx = np.clip(seg_idx, 0, len(segs) - 1)
    lith_per_pt = np.array([segs[j][2] for j in seg_idx])

    GR = np.zeros(n); RXO = np.zeros(n); RT = np.zeros(n); TNPL = np.zeros(n)
    for i in range(n):
        p = LITHO_PROFILE[lith_per_pt[i]]
        GR[i]   = p["GR"]   + rng.normal(0, 8)
        RXO[i]  = p["RXO"]  * rng.lognormal(0, 0.15)
        RT[i]   = p["RT"]   * rng.lognormal(0, 0.2)
        TNPL[i] = p["TNPL"] + rng.normal(0, 2)

    # 注入少量尖峰（异常值）
    n_spike = max(3, n // 400)
    for _ in range(n_spike):
        i = rng.integers(2, n - 2)
        GR[i] += rng.choice([-1, 1]) * rng.uniform(60, 120)

    # 注入 -9999 哨兵空值（约 1.5%）
    for arr in (GR, RXO, RT, TNPL):
        mask = rng.random(n) < 0.015
        arr[mask] = -9999

    # 其余统一表头列（C0 不提取，但保留以匹配真实结构）
    TVD = depth.copy()
    TVDSS = depth - 100.0
    CAL = 8.5 + rng.normal(0, 0.3, n); CAL[rng.random(n) < 0.01] = -9999
    BS = np.full(n, 8.5)
    AC = 80 + rng.normal(0, 5, n)
    DEN = 2.4 + rng.normal(0, 0.05, n)
    PE = 3 + rng.normal(0, 0.5, n)
    DT = AC.copy()
    ZDEN = DEN.copy()

    curves = pd.DataFrame({
        "井号": well_id, "深度": depth, "TVD": TVD, "TVDSS": TVDSS,
        "CAL": CAL, "BS": BS, "GR": GR, "RXO": RXO, "RT": RT,
        "AC": AC, "TNPL": TNPL, "DEN": DEN, "PE": PE, "DT": DT, "ZDEN": ZDEN,
    })

    with pd.ExcelWriter(out_path, engine="openpyxl") as xw:
        curves.to_excel(xw, sheet_name="测井曲线", index=False)
        pd.DataFrame(lith_rows).to_excel(xw, sheet_name="岩性道", index=False)
        pd.DataFrame(strat_rows).to_excel(xw, sheet_name="地层单位道", index=False)
        pd.DataFrame(facies_rows).to_excel(xw, sheet_name="文本道", index=False)
    return out_path, len(curves), len(lith_rows)


def main():
    out_dir = Path("data/raw_xlsx")
    out_dir.mkdir(parents=True, exist_ok=True)
    wells = ["FAKE-A1", "FAKE-B2", "FAKE-C3"]
    print(f"生成 {len(wells)} 口虚假井 -> {out_dir}")
    for w in wells:
        p, n_pts, n_seg = make_well(w, out_dir / f"{w}.xlsx")
        print(f"  [OK] {p.name}  点数={n_pts}  岩性/微相段={n_seg}")
    print("完成。下一步: python -m src.scripts.preprocess_all")


if __name__ == "__main__":
    main()
