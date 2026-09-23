// 地震剖面几何变换（docs/seismic-facies-plan.md §9）：**texel-center 坐标契约**。
// 显示 ↔ 数据 ↔ 标注存储三方共用同一约定（移植自 PaleolithoSystem SectionView.tsx）：
//   行 r 的中心对应时间 yAxis[0] + (r-0.5)·msStep；列 c 的中心对应 traceAxis[0] + (c-0.5)·traceStep。
// 存储坐标：traceX = 线号（il/xl 剖面）或 道序号（path 剖面），twt 保留 1 位小数。
import type { SectionSel, SeismicPanelData } from './types';

export interface ViewWin {
  c0: number;
  c1: number;
  r0: number;
  r1: number;
}

export interface PanelGeom {
  colToTrace: (c: number) => number;
  traceToCol: (t: number) => number;
  rowToMs: (r: number) => number;
  msToRow: (ms: number) => number;
  colToPx: (c: number) => number;
  rowToPx: (r: number) => number;
  pxToCol: (x: number) => number;
  pxToRow: (y: number) => number;
}

/** 由面板数据 + 视窗 + 画布尺寸构建全部变换（半像素居中配准）。 */
export const makePanelGeom = (
  panel: SeismicPanelData,
  win: ViewWin,
  plotW: number,
  plotH: number,
): PanelGeom => {
  const traceStep = (panel.traceAxis[1] - panel.traceAxis[0]) / Math.max(panel.cols - 1, 1);
  const msStep = (panel.yAxis[1] - panel.yAxis[0]) / Math.max(panel.rows - 1, 1);
  const colToTrace = (c: number): number => panel.traceAxis[0] + (c - 0.5) * traceStep;
  const traceToCol = (t: number): number => (t - panel.traceAxis[0]) / traceStep + 0.5;
  const rowToMs = (r: number): number => panel.yAxis[0] + (r - 0.5) * msStep;
  const msToRow = (ms: number): number => (ms - panel.yAxis[0]) / msStep + 0.5;
  const colToPx = (c: number): number => ((c - win.c0) / (win.c1 - win.c0)) * plotW;
  const rowToPx = (r: number): number => ((r - win.r0) / (win.r1 - win.r0)) * plotH;
  const pxToCol = (x: number): number => win.c0 + (x / plotW) * (win.c1 - win.c0);
  const pxToRow = (y: number): number => win.r0 + (y / plotH) * (win.r1 - win.r0);
  return { colToTrace, traceToCol, rowToMs, msToRow, colToPx, rowToPx, pxToCol, pxToRow };
};

export const clampTrace = (t: number, panel: SeismicPanelData): number =>
  Math.min(Math.max(t, Math.min(...panel.traceAxis)), Math.max(...panel.traceAxis));

/** 剖面绑定键（标注与剖面的精确绑定，与后端 sectionKey 一致）。 */
export const sectionKey = (sel: SectionSel): string =>
  sel.kind === 'path' ? `path:${JSON.stringify(sel.points)}` : `${sel.kind}:${sel.pos}`;

/** 轴刻度 nice ticks（移植源 niceTicks）。 */
export const niceTicks = (a: number, b: number, count: number): number[] => {
  const span = Math.abs(b - a);
  if (!span || count < 1) return [];
  const step = Math.pow(10, Math.floor(Math.log10(span / count)));
  const err = span / count / step;
  const mult = err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1;
  const s = step * mult;
  // 刻度按步长精度取整：步长 < 1（图片剖面细缩放：几百像素才 1 个线号）时保留小数。
  // 之前无条件 Math.round 会把 1, 1.5, 2, 2.5 折成 1, 2, 2, 3 → 同一位置重复刻度
  const dec = Math.max(0, Math.ceil(-Math.log10(s)));
  const lo = Math.ceil(Math.min(a, b) / s) * s;
  const out: number[] = [];
  for (let v = lo; v <= Math.max(a, b) + s * 0.001; v += s) {
    const t = Number(v.toFixed(dec));
    if (out[out.length - 1] !== t) out.push(t);
  }
  return out;
};
