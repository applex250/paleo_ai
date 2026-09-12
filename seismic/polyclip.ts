// 多边形互斥绘制（D5 决策），移植自 PaleolithoSystem frontend/src/polyclip.ts：
// 新画/被编辑的多边形向已有多边形让位——subject − clips 的布尔差集，
// 重叠边界精确采用 clip 的边界。坐标即标注数据坐标 [traceX, twtMs]，无投影换算。
import polygonClipping from 'polygon-clipping';

export type Pt = [number, number];
/** 未闭合环(首尾不重复)，与标注 geometry.pts 同构 */

export interface ClipResult {
  /** 差集最大连通块的外环(首尾不重复)；empty/hasHoles 时无意义 */
  pts: Pt[];
  /** subject 被完全覆盖 */
  empty: boolean;
  /** 最大块带空洞(subject 环抱某个已有形状)——单环数据模型无法保真存储 */
  hasHoles: boolean;
  /** 差集被切成 ≥2 块，已按 D3 决策丢弃较小块 */
  multipiece: boolean;
}

const closedRing = (pts: Pt[]): Pt[] => {
  const [x0, y0] = pts[0];
  const [xn, yn] = pts[pts.length - 1];
  return x0 === xn && y0 === yn ? pts : [...pts, [x0, y0]];
};

/** shoelace 面积(带符号,取绝对值)；用于挑最大连通块 */
const ringArea = (ring: Pt[]): number => {
  let a = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a / 2);
};

const dropTail = (ring: Pt[]): Pt[] => ring.slice(0, -1);

/** 顶点编辑的 coincidence 容差(数据单位)：互斥裁剪产生的共享顶点
 *  来自同一次布尔运算,坐标一致到浮点误差级,0.05 远小于有意义的位移 */
export const vtxEPS = 0.05;

export const ptsClose = (a: Pt, b: Pt, eps = vtxEPS): boolean =>
  Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps;

/** p 是否落在 a→b 线段内部(不含端点)——T 型共享边界检测 */
export function onSegment(p: Pt, a: Pt, b: Pt, eps = vtxEPS): boolean {
  const cross = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (len < eps) return false;
  if (Math.abs(cross) / len > eps) return false;
  const dot = (p[0] - a[0]) * (b[0] - a[0]) + (p[1] - a[1]) * (b[1] - a[1]);
  return dot > eps * eps && dot < len * len - eps * eps;
}

export function differenceLargest(subject: Pt[], clips: Pt[][]): ClipResult {
  if (subject.length < 3) return { pts: subject, empty: false, hasHoles: false, multipiece: false };
  if (!clips.length) return { pts: subject, empty: false, hasHoles: false, multipiece: false };
  const subjectGeom: polygonClipping.Geom = [[closedRing(subject)]];
  const clipsGeom: polygonClipping.Geom = clips.filter((c) => c.length >= 3).map((c) => [closedRing(c)]);
  let result: polygonClipping.Geom;
  try {
    result = polygonClipping.difference(subjectGeom, ...clipsGeom);
  } catch {
    // 库对退化输入(自交/零面积)可能抛错：按"无法裁剪"原样放行，由用户调整绘制
    return { pts: subject, empty: false, hasHoles: false, multipiece: false };
  }
  if (!result.length) return { pts: [], empty: true, hasHoles: false, multipiece: false };
  // 按外环面积取最大连通块；有洞即视为环抱已有多边形
  let best: { outer: Pt[]; holes: number; area: number } | null = null;
  for (const poly of result) {
    const outer = poly[0];
    const area = ringArea(outer);
    if (!best || area > best.area) best = { outer, holes: poly.length - 1, area };
  }
  const multipiece = result.length > 1;
  const holes = best!.holes > 0;
  return {
    pts: holes ? subject : dropTail(best!.outer),
    empty: false,
    hasHoles: holes,
    multipiece,
  };
}
