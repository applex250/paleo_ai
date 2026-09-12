// 剖面 K-means 无监督分类（地震相功能 docs/seismic-facies-plan.md §4）。
// 移植自 PaleolithoSystem backend/app/cluster.py：特征 = raw/amp/freq/cont 标准化向量，
// kmeans++ 初始化 + 子采样 6 万点拟合 + 全图分块预测；逐类统计 + 观察属性建议词
// （高/中/低振幅、高频/中频/低频、连续/较连续/断续），供前端「圈相」预填。
import { computeAttr } from './seismicAttr.ts';
import type { Section2D } from './segyCore';

export interface KmeansSuggest {
  amplitude: string;
  frequency: string;
  continuity: string;
}

export interface KmeansClassStat {
  cls: number;
  pixels: number;
  amp: number;
  freq: number;
  cont: number;
  suggest: KmeansSuggest;
}

export interface KmeansOutcome {
  labels: Uint8Array; // [rows, cols] 行主序
  rows: number;
  cols: number;
  stats: KmeansClassStat[];
}

/** mulberry32 确定性 RNG（等价 numpy default_rng 的可复现用途）。 */
const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const KMEANS_ITERS = 30;
const FIT_SAMPLE = 60000;

/** kmeans++ 初始化 + Lloyd 迭代（X 为 n×d 行主序）。 */
const kmeansFit = (
  X: Float64Array,
  n: number,
  d: number,
  k: number,
  rng: () => number,
): Float64Array => {
  const centers = new Float64Array(k * d);
  const d2 = new Float64Array(n);
  const pick = (first: boolean): void => {
    let idx: number;
    if (first) {
      idx = Math.floor(rng() * n);
    } else {
      // 概率 ∝ d2 的加权抽样（累积和 + 二分）
      let total = 0;
      for (let i = 0; i < n; i++) total += d2[i];
      if (total <= 0) {
        idx = Math.floor(rng() * n);
      } else {
        const r = rng() * total;
        let acc = 0;
        idx = n - 1;
        for (let i = 0; i < n; i++) {
          acc += d2[i];
          if (acc >= r) {
            idx = i;
            break;
          }
        }
      }
    }
    centers.set(X.subarray(idx * d, idx * d + d), usedSlots * d);
    usedSlots++;
    // 更新各点到最近（含新）中心的距离²
    const base = (usedSlots - 1) * d;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < d; j++) {
        const diff = X[i * d + j] - centers[base + j];
        s += diff * diff;
      }
      if (usedSlots === 1 || s < d2[i]) d2[i] = s;
    }
  };
  let usedSlots = 0;
  for (let c = 0; c < k; c++) pick(c === 0);
  const lab = new Int32Array(n);
  for (let it = 0; it < KMEANS_ITERS; it++) {
    // 分配
    for (let i = 0; i < n; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        let s = 0;
        for (let j = 0; j < d; j++) {
          const diff = X[i * d + j] - centers[c * d + j];
          s += diff * diff;
        }
        if (s < bestD) {
          bestD = s;
          best = c;
        }
      }
      lab[i] = best;
    }
    // 更新（空类保留原心）
    const sums = new Float64Array(k * d);
    const counts = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      counts[lab[i]]++;
      for (let j = 0; j < d; j++) sums[lab[i] * d + j] += X[i * d + j];
    }
    let converged = true;
    for (let c = 0; c < k; c++) {
      if (counts[c] === 0) continue;
      for (let j = 0; j < d; j++) {
        const v = sums[c * d + j] / counts[c];
        if (Math.abs(v - centers[c * d + j]) > 1e-6) converged = false;
        centers[c * d + j] = v;
      }
    }
    if (converged) break;
  }
  return centers;
};

/** 按类间相对水平给出观察属性建议（反射结构留给专家）。 */
export const suggestFacets = (
  stats: KmeansClassStat,
  allStats: KmeansClassStat[],
): KmeansSuggest => {
  const tier = (key: 'amp' | 'freq', hi: string, mid: string, lo: string): string => {
    const vals = allStats.map((s) => s[key]).sort((a, b) => a - b);
    const r = vals.indexOf(stats[key]) / Math.max(vals.length - 1, 1);
    return r >= 2 / 3 ? hi : r >= 1 / 3 ? mid : lo;
  };
  const c = stats.cont;
  return {
    amplitude: tier('amp', '高振幅', '中振幅', '低振幅'),
    frequency: tier('freq', '高频', '中频', '低频'),
    continuity: c >= 0.75 ? '连续' : c >= 0.5 ? '较连续' : '断续',
  };
};

/** 当前剖面 K-means：特征 raw/amp/freq/cont 标准化 → 分类 + 统计 + 建议词。 */
export const kmeansSection = (
  section: Section2D,
  dtMs: number,
  k: number,
  seed: number,
): KmeansOutcome => {
  const { rows, cols } = section;
  const nPix = rows * cols;
  const feats: Float32Array[] = (['raw', 'amp', 'freq', 'cont'] as const).map((a) =>
    computeAttr(section, a, dtMs).data,
  );
  const d = feats.length;

  // 展平 + 标准化
  const F = new Float64Array(nPix * d);
  for (let f = 0; f < d; f++) {
    for (let i = 0; i < nPix; i++) F[i * d + f] = feats[f][i];
  }
  const mu = new Float64Array(d);
  const sd = new Float64Array(d);
  for (let j = 0; j < d; j++) {
    let s = 0;
    for (let i = 0; i < nPix; i++) s += F[i * d + j];
    mu[j] = s / nPix;
    let s2 = 0;
    for (let i = 0; i < nPix; i++) {
      const dv = F[i * d + j] - mu[j];
      s2 += dv * dv;
    }
    sd[j] = Math.sqrt(s2 / nPix) + 1e-9;
    for (let i = 0; i < nPix; i++) F[i * d + j] = (F[i * d + j] - mu[j]) / sd[j];
  }

  const rng = mulberry32(seed);
  // 子采样拟合（不放回：部分 Fisher-Yates）
  const nFit = Math.min(FIT_SAMPLE, nPix);
  const fitIdx = new Int32Array(nFit);
  const pool = new Int32Array(nPix);
  for (let i = 0; i < nPix; i++) pool[i] = i;
  for (let i = 0; i < nFit; i++) {
    const j = i + Math.floor(rng() * (nPix - i));
    const t = pool[i];
    pool[i] = pool[j];
    pool[j] = t;
    fitIdx[i] = pool[i];
  }
  const Xfit = new Float64Array(nFit * d);
  for (let i = 0; i < nFit; i++) {
    for (let j = 0; j < d; j++) Xfit[i * d + j] = F[fitIdx[i] * d + j];
  }
  const centers = kmeansFit(Xfit, nFit, d, k, rng);

  // 全图分块预测
  const labels = new Uint8Array(nPix);
  const CHUNK = 200000;
  for (let lo = 0; lo < nPix; lo += CHUNK) {
    const hi = Math.min(lo + CHUNK, nPix);
    for (let i = lo; i < hi; i++) {
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < k; c++) {
        let s = 0;
        for (let j = 0; j < d; j++) {
          const diff = F[i * d + j] - centers[c * d + j];
          s += diff * diff;
        }
        if (s < bestD) {
          bestD = s;
          best = c;
        }
      }
      labels[i] = best;
    }
  }

  // 统计（amp=feats[1], freq=feats[2], cont=feats[3]，未标准化原值）
  const stats: KmeansClassStat[] = [];
  for (let c = 0; c < k; c++) {
    let pixels = 0;
    let sA = 0;
    let sF = 0;
    let sC = 0;
    for (let i = 0; i < nPix; i++) {
      if (labels[i] !== c) continue;
      pixels++;
      sA += feats[1][i];
      sF += feats[2][i];
      sC += feats[3][i];
    }
    stats.push({
      cls: c,
      pixels,
      amp: pixels ? Math.round((sA / pixels) * 10) / 10 : 0,
      freq: pixels ? Math.round((sF / pixels) * 10) / 10 : 0,
      cont: pixels ? Math.round((sC / pixels) * 1000) / 1000 : 0,
      suggest: { amplitude: '', frequency: '', continuity: '' },
    });
  }
  for (const s of stats) s.suggest = suggestFacets(s, stats);
  return { labels, rows, cols, stats };
};
