// 地震剖面色标与位图渲染（docs/seismic-facies-plan.md §9）。
// 移植自 PaleolithoSystem frontend/src/seismic.ts：插值锚点色标 + 256 级 LUT +
// 整幅 offscreen canvas 一次烘焙（视图层 drawImage 裁剪缩放 → 平滑缩放/平移）。
// Canvas 2D 为浏览器原生 API（与 welllog 的纯 SVG 同属零第三方依赖）。
import type { KmeansResult, SeismicPanelData } from './types';

/** 调色板锚点：signed(对称 ±)与 unsigned(0..1)各有可选方案；viridis 为 8 锚点近似。 */
const STOPS: Record<string, Array<[number, number, number]>> = {
  viridis: [
    [68, 1, 84], [70, 50, 127], [54, 92, 141], [39, 127, 142],
    [31, 161, 135], [74, 194, 109], [159, 218, 58], [253, 231, 37],
  ],
  hot: [[0, 0, 0], [120, 20, 0], [230, 80, 0], [255, 180, 30], [255, 255, 200]],
  gray01: [[0, 0, 0], [255, 255, 255]],
  seismic: [
    [20, 60, 160], [120, 160, 220], [245, 245, 245], [230, 130, 110], [170, 20, 20],
  ],
  grayS: [[0, 0, 0], [255, 255, 255]],
  seismicPro: [[0, 0, 128], [0, 0, 255], [255, 255, 255], [255, 0, 0], [128, 0, 0]],
  // 循环色标：首尾同色，±180° 相位不出现假边界（瞬时相位专用）
  phaseCyc: (() => {
    const s: Array<[number, number, number]> = [];
    for (let i = 0; i <= 12; i++) {
      const th = (i / 12) * 2 * Math.PI;
      const f = (k: number): number =>
        Math.round(255 * (0.5 + 0.5 * Math.cos(th - (k * 2 * Math.PI) / 3)));
      s.push([f(0), f(1), f(2)]);
    }
    return s;
  })(),
};

export const CMAP_SIGNED = ['grayS', 'seismic', 'seismicPro', 'phaseCyc'] as const;
export const CMAP_UNSIGNED = ['viridis', 'hot', 'gray01', 'phaseCyc'] as const;
export const CMAP_LABELS: Record<string, string> = {
  grayS: '灰阶',
  seismic: '红白蓝',
  seismicPro: '蓝白红(专业)',
  viridis: 'viridis',
  hot: '热力',
  gray01: '灰阶',
  phaseCyc: '循环(相位)',
};

const stopColor = (name: string, t: number): [number, number, number] => {
  const s = STOPS[name] ?? STOPS.gray01;
  const x = Math.max(0, Math.min(1, t)) * (s.length - 1);
  const i = Math.min(Math.floor(x), s.length - 2);
  const f = x - i;
  const [a, b] = [s[i], s[i + 1]];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
};

/** 归一值（signed: [-1,1] → [0,1]；unsigned: [0,1]）→ RGB。 */
export const lutColor = (signed: boolean, cmap: string, v: number): [number, number, number] =>
  stopColor(cmap, signed ? (v + 1) / 2 : v);

export const defaultCmap = (signed: boolean): string => (signed ? 'grayS' : 'viridis');

/** 整幅面板一次烘焙成 offscreen canvas；视图层 drawImage 视窗裁剪（平滑缩放/平移）。 */
export function renderToCanvas(p: SeismicPanelData, cmap?: string): HTMLCanvasElement {
  const cm = cmap ?? defaultCmap(p.signed);
  const canvas = document.createElement('canvas');
  canvas.width = p.cols;
  canvas.height = p.rows;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(p.cols, p.rows);
  const px = img.data;
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const v = p.signed ? (i / 255) * 2 - 1 : i / 255;
    const [r, g, b] = lutColor(p.signed, cm, v);
    lut[i * 3] = r;
    lut[i * 3 + 1] = g;
    lut[i * 3 + 2] = b;
  }
  for (let i = 0; i < p.data.length; i++) {
    const o = i * 4;
    const norm = p.signed ? (p.data[i] / 32000 + 1) / 2 : p.data[i] / 32000;
    const idx = Math.max(0, Math.min(255, (norm * 255) | 0)) * 3;
    px[o] = lut[idx];
    px[o + 1] = lut[idx + 1];
    px[o + 2] = lut[idx + 2];
    px[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** 256×1 RGBA LUT 字节（three.js 切片纹理着色用，与 renderToCanvas 的 LUT 同源）。 */
export function bakeLut(signed: boolean, cmap: string): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const v = signed ? (i / 255) * 2 - 1 : i / 255;
    const [r, g, b] = lutColor(signed, cmap, v);
    lut[i * 4] = r;
    lut[i * 4 + 1] = g;
    lut[i * 4 + 2] = b;
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

/** 面板 → 单通道 R8 索引位图。行序上下翻转（v=1 对应数据首行/浅部），与 CanvasTexture flipY 一致。 */
export function toIndexR8(p: SeismicPanelData): { data: Uint8Array; width: number; height: number } {
  const out = new Uint8Array(p.rows * p.cols);
  for (let r = 0; r < p.rows; r++) {
    const src = r * p.cols;
    const dst = (p.rows - 1 - r) * p.cols;
    for (let c = 0; c < p.cols; c++) {
      const norm = p.signed ? (p.data[src + c] / 32000 + 1) / 2 : p.data[src + c] / 32000;
      out[dst + c] = Math.max(0, Math.min(255, (norm * 255) | 0));
    }
  }
  return { data: out, width: p.cols, height: p.rows };
}

/** 十字线读真实值（amplitude = raw × scale）。 */
export const ampAt = (p: SeismicPanelData, row: number, col: number): number | null => {
  if (row < 0 || row >= p.rows || col < 0 || col >= p.cols) return null;
  return p.data[row * p.cols + col] * p.scale;
};

/** K-means 类别配色（色觉友好 Okabe-Ito 系）。 */
export const KM_PALETTE: Array<[number, number, number]> = [
  [230, 159, 0], [86, 180, 233], [0, 158, 115], [204, 121, 167],
  [213, 94, 0], [0, 114, 178], [240, 228, 66], [153, 153, 153],
  [148, 103, 189], [23, 190, 207],
];

/** 类别图 → 彩色 offscreen canvas（叠加时由调用方控制透明度）。 */
export function renderLabelsToCanvas(km: KmeansResult): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = km.cols;
  canvas.height = km.rows;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(km.cols, km.rows);
  const px = img.data;
  for (let i = 0; i < km.labels.length; i++) {
    const [r, g, b] = KM_PALETTE[km.labels[i] % KM_PALETTE.length];
    const o = i * 4;
    px[o] = r;
    px[o + 1] = g;
    px[o + 2] = b;
    px[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/** 属性通道中文名（与服务端 ATTR_LABELS 对齐）。 */
export const ATTR_LABELS: Record<string, string> = {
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
