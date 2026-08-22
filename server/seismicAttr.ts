// 定量地震属性计算（地震相功能 docs/seismic-facies-plan.md §3）。
// 移植自 PaleolithoSystem backend/app/attributes.py：Hilbert 解析信号（Taner 1979 复道分析）
// 派生瞬时振幅/频率/相位/带宽/甜度/ln频率 + 窗口相似系数相干 + 滑窗能量。
// FFT 为手写 radix-2 迭代实现（零依赖）；signed 标志决定前端灰阶映射方式。
import type { Section2D } from './segyCore';

export const ATTRS = ['raw', 'amp', 'freq', 'phase', 'cont', 'bwid', 'energy', 'sweet', 'lnfreq'] as const;
export type AttrName = (typeof ATTRS)[number];

export const ATTR_LABELS: Record<AttrName, string> = {
  raw: '原始振幅',
  amp: '瞬时振幅',
  freq: '瞬时频率',
  phase: '瞬时相位',
  cont: '相干',
  bwid: '瞬时带宽',
  energy: '能量',
  sweet: '甜度',
  lnfreq: 'ln瞬时频率',
};

export const isAttrName = (v: string): v is AttrName =>
  (ATTRS as readonly string[]).includes(v);

export interface AttrResult {
  data: Float32Array; // [rows, cols] 行主序，与输入剖面同网格
  signed: boolean;
}

// ---- FFT（radix-2 迭代，实部/虚部双数组）----

const fft = (re: Float64Array, im: Float64Array, inverse: boolean): void => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let j = 0; j < half; j++) {
        const a = i + j;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
};

const nextPow2 = (n: number): number => {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
};

/** 逐列 Hilbert 解析信号：z = x + i·H(x)（与 scipy.signal.hilbert 同权：
 *  DC/Nyquist 权 1，正频率权 2）。输出两个 rows×cols 数组。 */
export const hilbertColumns = (
  section: Float32Array,
  rows: number,
  cols: number,
): { zr: Float32Array; zi: Float32Array } => {
  const n = nextPow2(rows);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const zr = new Float32Array(rows * cols);
  const zi = new Float32Array(rows * cols);
  const half = n >> 1;
  for (let c = 0; c < cols; c++) {
    re.fill(0);
    im.fill(0);
    for (let r = 0; r < rows; r++) re[r] = section[r * cols + c];
    fft(re, im, false);
    // 解析信号权（scipy hilbert）：k=0 与（偶 n 时）k=n/2 为 1，正频率为 2
    for (let k = 1; k < half; k++) {
      re[k] *= 2;
      im[k] *= 2;
    }
    re[half] = n % 2 === 0 ? re[half] : re[half] * 2;
    im[half] = n % 2 === 0 ? im[half] : im[half] * 2;
    // 负频率（k > n/2）权 0
    for (let k = half + 1; k < n; k++) {
      re[k] = 0;
      im[k] = 0;
    }
    fft(re, im, true);
    for (let r = 0; r < rows; r++) {
      zr[r * cols + c] = re[r];
      zi[r * cols + c] = im[r];
    }
  }
  return { zr, zi };
};

/** 相位解缠（沿列，周期 2π；语义同 np.unwrap）。原地修改。 */
const unwrapPhase = (ph: Float64Array): void => {
  const TWO_PI = 2 * Math.PI;
  for (let r = 1; r < ph.length; r++) {
    const d = ph[r] - ph[r - 1];
    let dm = d % TWO_PI;
    if (dm > Math.PI) dm -= TWO_PI;
    else if (dm < -Math.PI) dm += TWO_PI;
    ph[r] = ph[r - 1] + dm;
  }
};

/** 沿列一阶差分（np.gradient 语义：内部中心差分、端点单侧）。ph 为单列缓冲。 */
const gradColumn = (ph: Float64Array, rows: number, spacing: number, out: Float64Array): void => {
  if (rows === 1) {
    out[0] = 0;
    return;
  }
  out[0] = (ph[1] - ph[0]) / spacing;
  for (let r = 1; r < rows - 1; r++) out[r] = (ph[r + 1] - ph[r - 1]) / (2 * spacing);
  out[rows - 1] = (ph[rows - 1] - ph[rows - 2]) / spacing;
};

/** 瞬时频率 (Hz)：相位微分 / 2π，裁剪到 [0, Nyquist]。 */
const instFreq = (
  zr: Float32Array,
  zi: Float32Array,
  rows: number,
  cols: number,
  dtMs: number,
): Float32Array => {
  const out = new Float32Array(rows * cols);
  const ph = new Float64Array(rows);
  const g = new Float64Array(rows);
  const dtS = dtMs / 1000;
  const nyq = 1000 / (2 * dtMs);
  const TWO_PI = 2 * Math.PI;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) ph[r] = Math.atan2(zi[r * cols + c], zr[r * cols + c]);
    unwrapPhase(ph);
    gradColumn(ph, rows, dtS, g);
    for (let r = 0; r < rows; r++) {
      out[r * cols + c] = Math.min(Math.max(g[r] / TWO_PI, 0), nyq);
    }
  }
  return out;
};

/** 5×5 窗口相似系数相干：(Σd)²/(n·Σd²)，钳边窗口（近似 uniform_filter）。 */
const coherence = (section: Float32Array, rows: number, cols: number): Float32Array => {
  const out = new Float32Array(rows * cols);
  const R = 2; // 半窗 (5×5)
  for (let r = 0; r < rows; r++) {
    const r0 = Math.max(0, r - R);
    const r1 = Math.min(rows - 1, r + R);
    for (let c = 0; c < cols; c++) {
      const c0 = Math.max(0, c - R);
      const c1 = Math.min(cols - 1, c + R);
      let s = 0;
      let s2 = 0;
      let n = 0;
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          const v = section[rr * cols + cc];
          s += v;
          s2 += v * v;
          n++;
        }
      }
      const num = (s / n) * (s / n);
      const den = s2 / n + 1e-10;
      out[r * cols + c] = Math.min(Math.max(num / den, 0), 1);
    }
  }
  return out;
};

/** 滑窗(9 样点)纵向均方能量。 */
const energyAttr = (section: Float32Array, rows: number, cols: number): Float32Array => {
  const out = new Float32Array(rows * cols);
  const R = 4; // 半窗 9
  for (let c = 0; c < cols; c++) {
    // 前缀和：ps[r] = Σ section[i,c]², i<r
    const ps = new Float64Array(rows + 1);
    for (let r = 0; r < rows; r++) {
      const v = section[r * cols + c];
      ps[r + 1] = ps[r] + v * v;
    }
    for (let r = 0; r < rows; r++) {
      const lo = Math.max(0, r - R);
      const hi = Math.min(rows - 1, r + R);
      out[r * cols + c] = (ps[hi + 1] - ps[lo]) / (hi - lo + 1);
    }
  }
  return out;
};

/** (attribute_section, signed) —— signed 决定前端灰阶映射方式（移植语义）。 */
export const computeAttr = (
  section: Section2D,
  attr: AttrName,
  dtMs: number,
): AttrResult => {
  const { data, rows, cols } = section;
  if (attr === 'raw') return { data, signed: true };
  if (attr === 'cont') return { data: coherence(data, rows, cols), signed: false };
  if (attr === 'energy') return { data: energyAttr(data, rows, cols), signed: false };
  // 其余属性由一次解析信号派生
  const { zr, zi } = hilbertColumns(data, rows, cols);
  const out = new Float32Array(rows * cols);
  const dtS = dtMs / 1000;
  if (attr === 'amp') {
    for (let i = 0; i < out.length; i++) out[i] = Math.hypot(zr[i], zi[i]);
    return { data: out, signed: false };
  }
  if (attr === 'phase') {
    for (let i = 0; i < out.length; i++) out[i] = Math.atan2(zi[i], zr[i]);
    return { data: out, signed: true };
  }
  if (attr === 'freq') {
    return { data: instFreq(zr, zi, rows, cols, dtMs), signed: false };
  }
  if (attr === 'bwid') {
    // 瞬时带宽 (Barnes 1992)：|d(envelope)/dt| / (2π·envelope)
    const env = new Float32Array(rows * cols);
    for (let i = 0; i < env.length; i++) env[i] = Math.hypot(zr[i], zi[i]);
    const ph = new Float64Array(rows);
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) ph[r] = env[r * cols + c];
      for (let r = 0; r < rows; r++) {
        let gv: number;
        if (rows === 1) gv = 0;
        else if (r === 0) gv = (ph[1] - ph[0]) / dtS;
        else if (r === rows - 1) gv = (ph[rows - 1] - ph[rows - 2]) / dtS;
        else gv = (ph[r + 1] - ph[r - 1]) / (2 * dtS);
        const e = ph[r];
        out[r * cols + c] = Math.abs(gv) / (2 * Math.PI * e + 1e-10);
      }
    }
    return { data: out, signed: false };
  }
  if (attr === 'sweet') {
    const freq = instFreq(zr, zi, rows, cols, dtMs);
    for (let i = 0; i < out.length; i++) {
      const env = Math.hypot(zr[i], zi[i]);
      out[i] = env / Math.sqrt(Math.max(freq[i], 1e-3));
    }
    return { data: out, signed: false };
  }
  if (attr === 'lnfreq') {
    const freq = instFreq(zr, zi, rows, cols, dtMs);
    for (let i = 0; i < out.length; i++) out[i] = Math.log(Math.max(freq[i], 0.1));
    return { data: out, signed: false };
  }
  throw new Error(`unknown attr: ${attr}`);
};
