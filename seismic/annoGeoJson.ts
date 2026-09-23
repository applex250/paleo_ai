// 地震相标注数据导出（切片数据）：GeoJSON 风格的矢量 mask 构建 —— 纯函数、无 DOM 依赖
//（服务端自测可直接 import）。一对导出 = 剖面 PNG（全幅 cols×rows，1px/采样）+ 本 JSON。
// 像素坐标采用 GIS 栅格约定：左上角为原点、x 向右 y 向下，像素 (i, j) 的中心在 (i+0.5, j+0.5)；
// 与 SectionCanvas 的 texel-center 契约同源（makePanelGeom.traceToCol / msToRow 在全幅视窗下
// 直接给出该约定的连续像素坐标），故 JSON 里的多边形与 PNG 严格对齐。
import { makePanelGeom, sectionKey } from './geo';
import type { SectionSel, SeismicAnnotation, SeismicPanelData } from './types';

export const SLICE_EXPORT_VERSION = 1;

export type ExportCoord = [number, number];

export type ExportGeometry =
  | { type: 'Point'; coordinates: ExportCoord }
  | { type: 'LineString'; coordinates: ExportCoord[] }
  | { type: 'Polygon'; coordinates: ExportCoord[][] };

export interface SliceExportFeature {
  type: 'Feature';
  id: number;
  properties: {
    kind: 'point' | 'line' | 'polygon' | 'roi';
    /** 观察属性（受控词表；完备区为 null） */
    facets: Record<string, string> | null;
    confidence: number | null;
    certainty: string | null;
    status: 'draft' | 'confirmed';
    description: string | null;
    /** 原始剖面坐标 [线号/道序号, TWT ms]，便于物理坐标训练与追溯 */
    sectionCoords: ExportCoord[];
  };
  geometry: ExportGeometry;
}

export interface SliceExportMetadata {
  version: number;
  /** 源数据集文件名（地震数据分类下的 SEG-Y 或剖面图片） */
  source: string;
  sourceFormat: 'segy' | 'image';
  section: SectionSel;
  sectionKey: string;
  /** 配对的 PNG 文件名 */
  image: string;
  /** PNG 像素尺寸 */
  width: number;
  height: number;
  /** 数据网格：道数 × 采样数（SEG-Y 按显示比例渲染时与 width/height 不同） */
  dataCols: number;
  dataRows: number;
  /** 首/末像素中心对应的横轴值、纵轴值（与 SectionCanvas 面板同义） */
  traceAxis: [number, number];
  yAxis: [number, number];
  traceAxisLabel: string;
  yAxisLabel: string;
  pixelCoord: string;
  render: string;
  counts: { total: number; confirmed: number; draft: number; byKind: Record<string, number> };
  exportedAt: string;
}

export interface SliceExportJson {
  type: 'FeatureCollection';
  metadata: SliceExportMetadata;
  features: SliceExportFeature[];
}

const PIXEL_COORD_NOTE =
  '像素坐标：左上角为原点，x 向右、y 向下，单位为 PNG 像素；像素 (i, j) 的中心在 (i+0.5, j+0.5)。' +
  '换算（PNG 像素 → 物理值，两步）：dataCol = (x - 0.5) * (dataCols - 1) / (width - 1) + 0.5，' +
  'trace = traceAxis[0] + (dataCol - 0.5) * (traceAxis[1] - traceAxis[0]) / (dataCols - 1)；' +
  'y 同理：dataRow = (y - 0.5) * (dataRows - 1) / (height - 1) + 0.5，' +
  'twt = yAxis[0] + (dataRow - 0.5) * (yAxis[1] - yAxis[0]) / (dataRows - 1)' +
  '（width==dataCols 时第一步为恒等，即 1 像素 = 1 道 × 1 采样）';

/** djb2 → 8 位十六进制：任意测线路径点的稳定短标识（文件名用）。 */
export const hash8 = (s: string): string => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(16).padStart(8, '0');
};

/** 剖面文件名片段：il_1500 / xl_2300 / path_<hash8>。 */
export const sectionSlug = (sel: SectionSel): string =>
  sel.kind === 'path' ? `path_${hash8(JSON.stringify(sel.points))}` : `${sel.kind}_${sel.pos}`;

/** 导出对基名：<源文件名去扩展>__<剖面片段>（.png / .json 共用）。 */
export const exportBaseName = (sourceFilename: string, sel: SectionSel): string =>
  `${sourceFilename.replace(/\.[^.]+$/, '')}__${sectionSlug(sel)}`;

export const traceAxisLabel = (sel: SectionSel): string =>
  sel.kind === 'il' ? 'Xline' : sel.kind === 'xl' ? 'Inline' : '道序号';

/** 剖面人类可读名：Inline 1500 / Xline 2300 / 任意测线（N 路径点）。 */
export const sectionTitle = (sel: SectionSel): string =>
  sel.kind === 'path'
    ? `任意测线（${sel.points.length} 路径点）`
    : sel.kind === 'il'
      ? `Inline ${sel.pos}`
      : `Xline ${sel.pos}`;

const r2 = (v: number): number => Math.round(v * 100) / 100;

export interface ImageSize {
  width: number;
  height: number;
}

/** PNG 像素上限（约 4096²）：超出则等比缩小，避免超过上传体积上限 */
export const MAX_PNG_PIXELS = 16_000_000;

/**
 * SEG-Y 导出 PNG 的目标尺寸：完整剖面按工作台绘图区（plotW×plotH）的显示比例渲染，
 * 与「Fit」后看到的画面同形；放大到两个方向都不低于数据网格（不丢采样），再受像素上限约束。
 */
export const segyExportSize = (
  panel: Pick<SeismicPanelData, 'rows' | 'cols'>,
  plot: { w: number; h: number },
): ImageSize => {
  const pw = Math.max(1, plot.w);
  const ph = Math.max(1, plot.h);
  let s = Math.max(panel.cols / pw, panel.rows / ph, 1);
  if (pw * s * ph * s > MAX_PNG_PIXELS) s = Math.sqrt(MAX_PNG_PIXELS / (pw * ph));
  return { width: Math.max(1, Math.round(pw * s)), height: Math.max(1, Math.round(ph * s)) };
};

/** 像素中心保持的线性重采样：数据网格 from 列/行 → 图片 to 像素（首末中心 0.5 ↔ 0.5，to-0.5 ↔ from-0.5）。 */
const rescale = (c: number, from: number, to: number): number =>
  from <= 1 || to <= 1 ? c : ((c - 0.5) * (to - 1)) / (from - 1) + 0.5;

/**
 * 存储坐标 [traceX, twt] → PNG 连续像素坐标（GIS 约定）。
 * imageSize 缺省 = 数据网格（1 像素 = 1 道 × 1 采样）；SEG-Y 导出按显示比例渲染时
 * PNG 尺寸 ≠ 数据网格，几何随之等比重采样，保证与 PNG 严格对齐。
 */
export const makePixelMapper = (
  sel: SectionSel,
  panel: Pick<SeismicPanelData, 'rows' | 'cols' | 'traceAxis' | 'yAxis'>,
  imageSize?: ImageSize,
): ((pt: ExportCoord) => ExportCoord) => {
  const full = { c0: 0, c1: panel.cols, r0: 0, r1: panel.rows };
  // 全幅视窗 + 画布尺寸 = cols×rows 时 colToPx/rowToPx 为恒等，traceToCol/msToRow 即数据像素坐标
  const g = makePanelGeom(panel as SeismicPanelData, full, panel.cols, panel.rows);
  const isPath = sel.kind === 'path';
  const w = imageSize?.width ?? panel.cols;
  const h = imageSize?.height ?? panel.rows;
  return (pt) => [
    r2(rescale(isPath ? pt[0] + 0.5 : g.traceToCol(pt[0]), panel.cols, w)),
    r2(rescale(g.msToRow(pt[1]), panel.rows, h)),
  ];
};

const closeRing = (ring: ExportCoord[]): ExportCoord[] => {
  if (ring.length === 0) return ring;
  const [f, l] = [ring[0], ring[ring.length - 1]];
  return f[0] === l[0] && f[1] === l[1] ? ring : [...ring, [f[0], f[1]]];
};

/** 单条标注 → GeoJSON Feature（几何为像素坐标）；点数不足的坏数据返回 null。 */
export const annotationToFeature = (
  a: SeismicAnnotation,
  toPx: (pt: ExportCoord) => ExportCoord,
): SliceExportFeature | null => {
  const src = (a.pts ?? []) as ExportCoord[];
  let geometry: ExportGeometry;
  if (a.kind === 'point') {
    if (src.length < 1) return null;
    geometry = { type: 'Point', coordinates: toPx(src[0]) };
  } else if (a.kind === 'line') {
    if (src.length < 2) return null;
    geometry = { type: 'LineString', coordinates: src.map(toPx) };
  } else if (a.kind === 'polygon') {
    if (src.length < 3) return null;
    geometry = { type: 'Polygon', coordinates: [closeRing(src.map(toPx))] };
  } else {
    // roi：两个对角点 → 矩形环
    if (src.length < 2) return null;
    const [p1, p2] = [toPx(src[0]), toPx(src[1])];
    const x0 = Math.min(p1[0], p2[0]);
    const x1 = Math.max(p1[0], p2[0]);
    const y0 = Math.min(p1[1], p2[1]);
    const y1 = Math.max(p1[1], p2[1]);
    geometry = { type: 'Polygon', coordinates: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]] };
  }
  return {
    type: 'Feature',
    id: a.id,
    properties: {
      kind: a.kind,
      facets: a.kind === 'roi' ? null : (a.sf ?? null),
      confidence: a.confidence ?? null,
      certainty: a.certainty ?? null,
      status: a.status,
      description: a.description ?? null,
      sectionCoords: src.map((p) => [p[0], p[1]]),
    },
    geometry,
  };
};

export interface BuildSliceExportInput {
  source: string;
  sourceFormat: 'segy' | 'image';
  sel: SectionSel;
  panel: Pick<SeismicPanelData, 'rows' | 'cols' | 'traceAxis' | 'yAxis'>;
  /** 该文件的全部标注；函数内按当前剖面过滤 */
  annotations: SeismicAnnotation[];
  imageName: string;
  /** 实际 PNG 尺寸；缺省 = 数据网格 cols×rows */
  imageSize?: ImageSize;
  render: string;
  now?: Date;
}

/** 构建一对导出的 JSON（FeatureCollection + metadata）。 */
export const buildSliceExportJson = (input: BuildSliceExportInput): SliceExportJson => {
  const { source, sourceFormat, sel, panel, annotations, imageName, render } = input;
  const width = input.imageSize?.width ?? panel.cols;
  const height = input.imageSize?.height ?? panel.rows;
  const key = sectionKey(sel);
  const toPx = makePixelMapper(sel, panel, { width, height });
  const features: SliceExportFeature[] = [];
  const byKind: Record<string, number> = {};
  let confirmed = 0;
  for (const a of annotations) {
    if (sectionKey(a.section) !== key) continue;
    const f = annotationToFeature(a, toPx);
    if (!f) continue;
    features.push(f);
    byKind[a.kind] = (byKind[a.kind] ?? 0) + 1;
    if (a.status === 'confirmed') confirmed++;
  }
  return {
    type: 'FeatureCollection',
    metadata: {
      version: SLICE_EXPORT_VERSION,
      source,
      sourceFormat,
      section: sel,
      sectionKey: key,
      image: imageName,
      width,
      height,
      dataCols: panel.cols,
      dataRows: panel.rows,
      traceAxis: [panel.traceAxis[0], panel.traceAxis[1]],
      yAxis: [panel.yAxis[0], panel.yAxis[1]],
      traceAxisLabel: traceAxisLabel(sel),
      yAxisLabel: 'TWT (ms)',
      pixelCoord: PIXEL_COORD_NOTE,
      render,
      counts: { total: features.length, confirmed, draft: features.length - confirmed, byKind },
      exportedAt: (input.now ?? new Date()).toISOString(),
    },
    features,
  };
};

/** 预览端的宽松结构校验（服务端列表接口与浏览器预览共用）。 */
export const isSliceExportJson = (v: unknown): v is SliceExportJson => {
  if (typeof v !== 'object' || v == null) return false;
  const o = v as Record<string, unknown>;
  if (o.type !== 'FeatureCollection' || !Array.isArray(o.features)) return false;
  const m = o.metadata as Record<string, unknown> | undefined;
  return (
    !!m &&
    typeof m.source === 'string' &&
    typeof m.image === 'string' &&
    Number.isFinite(Number(m.width)) &&
    Number.isFinite(Number(m.height))
  );
};
