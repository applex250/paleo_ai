// 地震相标注数据导出（切片数据）：GeoJSON 风格的矢量 mask 构建 —— 纯函数、无 DOM 依赖
//（服务端自测可直接 import）。一组导出 = 剖面 PNG（全幅 cols×rows，1px/采样）+ 本 JSON；
// SEG-Y 来源剖面另带同基名 2D 剖面 .sgy（metadata.sgy 记录文件名）。
// 像素坐标采用 GIS 栅格约定：左上角为原点、x 向右 y 向下，像素 (i, j) 的中心在 (i+0.5, j+0.5)；
// 与 SectionCanvas 的 texel-center 契约同源（makePanelGeom.traceToCol / msToRow 在全幅视窗下
// 直接给出该约定的连续像素坐标），故 JSON 里的多边形与 PNG 严格对齐。
import { makePanelGeom, niceTicks, sectionKey } from './geo';
import type { ImageRegistration } from '../shared/seismicImage';
import type { SectionSel, SeismicAnnotation, SeismicPanelData } from './types';

/** v5：在 v4（sgyInfo）基础上补二维无道头时的 traceOrdered 语义：
 *  JSON 横轴=道号，配对 SEG-Y 的 IL/XL 线号字段清零、仅按 trace 顺序对齐；
 *  有 Inline/Crossline 的二维线与三维剖面仍按真实线号写入道头。v1-v4 全部保留，旧文件仍可读。 */
export const SLICE_EXPORT_VERSION = 5;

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

/** 单轴线性尺度：连续像素坐标（像素中心在 i+0.5）与物理值之间的双向映射。 */
export interface ExportAxisScale {
  /** 轴名：Xline / Inline / 道序号 / TWT */
  label: string;
  /** 物理单位：线号 / 道 / ms */
  unit: string;
  /** 首/末像素中心的物理值（= metadata.traceAxis / yAxis） */
  from: number;
  to: number;
  /** 该轴上的 PNG 像素数 */
  pixels: number;
  /** 该轴上的数据网格数（道数 / 采样数） */
  dataSteps: number;
  /** 每个 PNG 像素的物理增量（带符号：负 = 数值随像素递减，如反向截图的纵轴） */
  perPixel: number;
  /** 每个数据列/数据行的物理增量（SEG-Y 纵轴即采样间隔 dt） */
  perDataStep: number;
  /** 连续像素坐标 x → 物理值：value = a·x + b */
  toValue: { a: number; b: number };
  /** 物理值 → 连续像素坐标：x = a·value + b */
  toPixel: { a: number; b: number };
}

/** 坐标尺度（v2 起）：不必再用端点差自行推导，直接给出每像素/每道/每采样的增量与双向仿射。 */
export interface ExportScale {
  x: ExportAxisScale;
  y: ExportAxisScale;
  /** 纵向采样间隔 ms = |y.perDataStep|；SEG-Y 即 dt */
  sampleIntervalMs: number;
  /** 1 道 / 1 数据行 在 PNG 上占的像素跨度（按显示比例重采样时 ≠ 1） */
  pixelsPerCol: number;
  pixelsPerRow: number;
}

/** 任意测线剖面：每一道的 (Inline, Xline)——道序号 → 实际线号的映射（地图坐标溯源）。 */
export interface ExportPathColumns {
  inline: number[];
  xline: number[];
}

/** 配对 2D 剖面 SEG-Y 的格式与索引对齐信息（写入 metadata.sgyInfo）。 */
export interface SliceExportSegyInfo {
  /** SEG-Y 修订、字节序、样值格式（与 .sgy 文件实际写出完全一致） */
  revision: 1;
  byteOrder: 'big-endian';
  formatCode: 1;
  sampleFormat: '4-byte IBM float';
  /** 来源是否为无可用 Inline/Crossline 的二维单测线（traceOrdered） */
  traceOrdered: boolean;
  /**
   * 道头线号模式：actual=IL/XL 写入真实线号（path 为取整后的插值线号）；
   * zero=无真实线号，IL/XL（189–196）清零，JSON 与 SEG-Y 仅按道序对齐。
   */
  lineHeaderMode: 'actual' | 'zero';
  /** 道数 = metadata.dataCols = SEG-Y trace 数 */
  traces: number;
  /** 每道采样数 = metadata.dataRows = SEG-Y samples/trace */
  samplesPerTrace: number;
  /** 二进制头/道头采样间隔（μs） = round(scale.sampleIntervalMs × 1000) */
  sampleIntervalUs: number;
  /** 延迟记录时间（ms，道头 109–110） = round(yAxis[0]) */
  t0Ms: number;
  /** SEG-Y rev1 道头字节位（从 1 起）：与写出器一致 */
  headerBytes: {
    inline: [189, 192];
    crossline: [193, 196];
    sampleCount: [115, 116];
    sampleInterval: [117, 118];
    delay: [109, 110];
  };
  /**
   * JSON sectionCoords（[traceX, twt]）→ SEG-Y 0-based 道/采样索引：
   * il/xl：traceIndex = (traceX - traceAxis[0]) / scale.x.perDataStep；
   * path：traceX 即道序号（0-based 列索引），traceIndex = traceX；
   * 两者：sampleIndex = (twt - yAxis[0]) / scale.sampleIntervalMs。
   */
  traceIndexBase: 0;
  sampleIndexBase: 0;
  traceIndexFormula: string;
  sampleIndexFormula: string;
  /**
   * 每道（0-based 道序号对应）Inline / Xline 精确值：
   * il/xl 为线号（整数）；path 为插值后的分数线号（与 pathColumns 相同）。
   * traceOrdered=true（lineHeaderMode=zero）时省略——二维无道头，不能把虚拟道序当线号。
   * 道头写入 int32 时非整数按四舍五入，见 traceHeaderRounding。
   */
  traceColumns?: ExportPathColumns;
  /**
   * 道头线号写值方式：il/xl 整数为 exact；path 分数线号四舍五入为 nearest；
   * traceOrdered（lineHeaderMode=zero）为 none（不写线号）。
   */
  traceHeaderRounding: 'exact' | 'nearest' | 'none';
}

/** 图片剖面：配准记录 + 原图像素 → 线号/TWT 的仿射（裁切与缩放的完整溯源）。 */
export interface ExportRegistration {
  registration: ImageRegistration;
  /** 原图像素 px → 横轴值：value = a·px + b */
  imagePixelToTrace: { a: number; b: number };
  /** 原图像素 py → 纵轴值：value = a·py + b */
  imagePixelToTwt: { a: number; b: number };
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
  /** 坐标尺度（v2+）：每像素/每道/每采样增量 + 像素↔物理值双向仿射；v1 文件无此字段 */
  scale: ExportScale;
  /** 任意测线剖面：逐道 (Inline, Xline)；il/xl 剖面由 traceAxis 直接给出线号 */
  pathColumns?: ExportPathColumns;
  /**
   * 仅 SEG-Y 来源：无可用 Inline/Crossline 道头的二维单测线。
   * true 时 traceAxis/scale.x 是物理道号（1..N），配对 SEG-Y 的 IL/XL 清零、按道序对应。
   */
  traceOrdered?: boolean;
  /** 图片剖面：配准记录与原图像素映射（裁切范围、标定点、原图尺寸） */
  registration?: ExportRegistration;
  /** 配对的 2D 剖面 SEG-Y 文件名（仅 SEG-Y 来源剖面；图片剖面无原始地震道，无此字段） */
  sgy?: string;
  /** 配对 SEG-Y 的格式与道/采样索引对齐信息（仅 SEG-Y 来源剖面，v4+） */
  sgyInfo?: SliceExportSegyInfo;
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
  '坐标尺度见 metadata.scale：scale.x.toValue / scale.y.toValue 直接把连续像素坐标换成线号/TWT' +
  '（value = a·x + b），scale.x.perPixel / scale.y.perPixel 是每像素增量（带符号，负 = 数值随像素递减），' +
  'scale.x.perDataStep / scale.y.perDataStep 是每道/每采样增量，scale.sampleIntervalMs 是纵向采样间隔；' +
  '反算（物理值 → 像素）用 scale.x.toPixel / scale.y.toPixel。' +
  '等价的两步公式（PNG 像素 → 物理值）：dataCol = (x - 0.5) * (dataCols - 1) / (width - 1) + 0.5，' +
  'trace = traceAxis[0] + (dataCol - 0.5) * (traceAxis[1] - traceAxis[0]) / (dataCols - 1)；' +
  'y 同理：dataRow = (y - 0.5) * (dataRows - 1) / (height - 1) + 0.5，' +
  'twt = yAxis[0] + (dataRow - 0.5) * (yAxis[1] - yAxis[0]) / (dataRows - 1)' +
  '（width==dataCols 时第一步为恒等，即 1 像素 = 1 道 × 1 采样）。' +
  '任意测线剖面（section.kind=path）的横轴值即道序号，四舍五入后取 pathColumns.inline/xline 的' +
  '下标即可还原该道的实际 (Inline, Xline)；图片剖面用 registration.imagePixelToTrace/Twt' +
  '把原图像素换成线号/TWT。';

/** 二维无 Inline/Crossline 道头时的额外坐标说明（v5+）。 */
const TRACE_ORDERED_NOTE =
  '本剖面为无 Inline/Crossline 道头的二维单测线：traceAxis/scale.x 是物理道号（1..N），' +
  'sectionCoords[][0] 即道号；配对 SEG-Y 按 trace 顺序一一对应，道头 189–196 的 Inline/Crossline ' +
  '字段清零，不能按 Inline/Xline 解读。';

/** 6 位小数取整：尺度参数可读又不丢精度。 */
const r6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * 单轴尺度：首/末像素中心值为 from/to，PNG 像素数 pixels，数据步数 dataSteps。
 * 像素中心在 i+0.5 → value = a·x + b 且 a = (to-from)/(pixels-1)、b = from - a/2，
 * 与 makePanelGeom 的 texel-center 契约、metadata.pixelCoord 里的公式完全等价，只是显式给出。
 */
export const axisScale = (
  label: string,
  unit: string,
  from: number,
  to: number,
  pixels: number,
  dataSteps: number,
): ExportAxisScale => {
  const n = Math.max(1, Math.round(pixels));
  const span = to - from;
  const a = n > 1 ? span / (n - 1) : 0;
  const b = from - a * 0.5;
  return {
    label,
    unit,
    from: r6(from),
    to: r6(to),
    pixels: n,
    dataSteps,
    perPixel: r6(a),
    perDataStep: dataSteps > 1 ? r6(span / (dataSteps - 1)) : 0,
    toValue: { a: r6(a), b: r6(b) },
    // value = a·x + b → x = (value - b)/a；退化轴（单像素）无法反算，给 0
    toPixel: a === 0 ? { a: 0, b: 0 } : { a: r6(1 / a), b: r6(-b / a) },
  };
};

/** 坐标尺度：横轴（Xline/Inline/道序号）+ 纵轴（TWT ms）+ 采样间隔 + 数据步的像素跨度。 */
export const buildExportScale = (
  sel: SectionSel,
  panel: Pick<SeismicPanelData, 'rows' | 'cols' | 'traceAxis' | 'yAxis'>,
  width: number,
  height: number,
  traceOrdered = false,
): ExportScale => {
  const x = axisScale(
    traceAxisLabel(sel, traceOrdered),
    traceOrdered || sel.kind === 'path' ? '道' : '线号',
    panel.traceAxis[0],
    panel.traceAxis[1],
    width,
    panel.cols,
  );
  const y = axisScale('TWT', 'ms', panel.yAxis[0], panel.yAxis[1], height, panel.rows);
  const pxPerStep = (px: number, steps: number): number =>
    px > 1 && steps > 1 ? r6((px - 1) / (steps - 1)) : 0;
  return {
    x,
    y,
    sampleIntervalMs: Math.abs(y.perDataStep),
    pixelsPerCol: pxPerStep(width, panel.cols),
    pixelsPerRow: pxPerStep(height, panel.rows),
  };
};

/** 两个（像素, 值）点的仿射：value = a·pixel + b。像素相同则退化为常数。 */
const affineOf = (p1: number, v1: number, p2: number, v2: number): { a: number; b: number } => {
  const a = p2 === p1 ? 0 : (v2 - v1) / (p2 - p1);
  return { a: r6(a), b: r6(v1 - a * p1) };
};

/** 图片剖面配准 → 导出用配准块：原图像素 → 线号/TWT 的仿射由两个标定点唯一确定。 */
export const registrationToExport = (reg: ImageRegistration): ExportRegistration => {
  const [c1, c2] = reg.calib;
  return {
    registration: reg,
    imagePixelToTrace: affineOf(c1.px, c1.x, c2.px, c2.x),
    imagePixelToTwt: affineOf(c1.py, c1.y, c2.py, c2.y),
  };
};

/** 任意测线剖面：从 X-Cols-Il / X-Cols-Xl 头解析逐道 (Inline, Xline)；非 path 剖面无此头 → undefined。 */
export const parsePathColumns = (
  headers: { get(name: string): string | null },
): ExportPathColumns | undefined => {
  const rawIl = headers.get('X-Cols-Il');
  const rawXl = headers.get('X-Cols-Xl');
  if (!rawIl || !rawXl) return undefined;
  const nums = (s: string): number[] => s.split(',').map(Number);
  const inline = nums(rawIl);
  const xline = nums(rawXl);
  if (!inline.length || inline.length !== xline.length) return undefined;
  if (![...inline, ...xline].every((v) => Number.isFinite(v))) return undefined;
  return { inline, xline };
};

/**
 * 生成 metadata.sgyInfo：把 JSON 的坐标尺度与配对 2D SEG-Y 的卷头/道头/道序/采样序对齐。
 * 与 server/segyWrite.ts 的写出约定一一对应；只有 SEG-Y 来源剖面（有 sgy 文件）才调用。
 */
export const buildSegyInfo = (
  sel: SectionSel,
  panel: Pick<SeismicPanelData, 'rows' | 'cols' | 'traceAxis' | 'yAxis'>,
  pathColumns?: ExportPathColumns,
  traceOrdered = false,
): SliceExportSegyInfo => {
  const cols = Math.max(1, panel.cols);
  const traceSpan = panel.traceAxis[1] - panel.traceAxis[0];
  const traceStep = cols > 1 ? traceSpan / (cols - 1) : 0;
  let traceColumns: ExportPathColumns | undefined;
  if (traceOrdered) {
    // 无真实线号：不输出 traceColumns，配对 SEG-Y 的 IL/XL 道头由写出器清零
    traceColumns = undefined;
  } else if (sel.kind === 'path') {
    // path 的 sectionCoords x 是道序号（列索引）；实际 Inline/Xline 看 pathColumns
    if (pathColumns) {
      traceColumns = { inline: [...pathColumns.inline], xline: [...pathColumns.xline] };
    }
  } else {
    const lineValues = Array.from({ length: cols }, (_, i) => r6(panel.traceAxis[0] + i * traceStep));
    traceColumns =
      sel.kind === 'il'
        ? { inline: new Array<number>(cols).fill(sel.pos), xline: lineValues }
        : { inline: lineValues, xline: new Array<number>(cols).fill(sel.pos) };
  }
  const msStep = panel.rows > 1 ? (panel.yAxis[1] - panel.yAxis[0]) / (panel.rows - 1) : 0;
  const allIntegral = traceColumns
    ? [...traceColumns.inline, ...traceColumns.xline].every((v) => Number.isInteger(v))
    : false;
  return {
    revision: 1,
    byteOrder: 'big-endian',
    formatCode: 1,
    sampleFormat: '4-byte IBM float',
    traceOrdered,
    lineHeaderMode: traceOrdered ? 'zero' : 'actual',
    traces: cols,
    samplesPerTrace: panel.rows,
    sampleIntervalUs: Math.max(1, Math.round(Math.abs(msStep) * 1000)),
    t0Ms: Math.round(panel.yAxis[0]),
    headerBytes: {
      inline: [189, 192],
      crossline: [193, 196],
      sampleCount: [115, 116],
      sampleInterval: [117, 118],
      delay: [109, 110],
    },
    traceIndexBase: 0,
    sampleIndexBase: 0,
    traceIndexFormula: traceOrdered
      ? 'traceOrdered: (traceX - traceAxis[0]) / scale.x.perDataStep (traceX = 1-based trace number)'
      : 'il/xl: (traceX - traceAxis[0]) / scale.x.perDataStep; path: traceX (0-based column index)',
    sampleIndexFormula: '(twt - yAxis[0]) / scale.sampleIntervalMs',
    ...(traceColumns ? { traceColumns } : {}),
    traceHeaderRounding: traceOrdered ? 'none' : sel.kind === 'path' || !allIntegral ? 'nearest' : 'exact',
  };
};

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

export const traceAxisLabel = (sel: SectionSel, traceOrdered = false): string =>
  traceOrdered ? '道号' : sel.kind === 'il' ? 'Xline' : sel.kind === 'xl' ? 'Inline' : '道序号';

/** 剖面人类可读名：Inline 1500 / Xline 2300 / 任意测线（N 路径点）。 */
export const sectionTitle = (sel: SectionSel, traceOrdered = false): string =>
  traceOrdered
    ? '二维单测线（道序）'
    : sel.kind === 'path'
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
  /** 任意测线剖面：逐道 (Inline, Xline)，来自 X-Cols-Il/X-Cols-Xl 头 */
  pathColumns?: ExportPathColumns;
  /** 图片剖面：配准记录（原图像素 → 线号/TWT 的溯源） */
  registration?: ImageRegistration;
  /** 配对的 2D 剖面 SEG-Y 文件名（仅 SEG-Y 来源剖面） */
  sgy?: string;
  /** 二维单测线无可用 Inline/Crossline 道头（来源由 X-Trace-Ordered 头或调用方传入） */
  traceOrdered?: boolean;
  render: string;
  now?: Date;
}

/** 构建一对导出的 JSON（FeatureCollection + metadata）。 */
export const buildSliceExportJson = (input: BuildSliceExportInput): SliceExportJson => {
  const { source, sourceFormat, sel, panel, annotations, imageName, render } = input;
  // path 剖面总是按道序号 + pathColumns 对齐；traceOrdered 仅用于 il/xl 单测线剖面
  const traceOrdered =
    sourceFormat === 'segy' && sel.kind !== 'path' && input.traceOrdered === true;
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
      traceAxisLabel: traceAxisLabel(sel, traceOrdered),
      yAxisLabel: 'TWT (ms)',
      scale: buildExportScale(sel, panel, width, height, traceOrdered),
      ...(input.pathColumns ? { pathColumns: input.pathColumns } : {}),
      ...(sourceFormat === 'segy' ? { traceOrdered } : {}),
      ...(input.registration ? { registration: registrationToExport(input.registration) } : {}),
      ...(input.sgy
        ? { sgy: input.sgy, sgyInfo: buildSegyInfo(sel, panel, input.pathColumns, traceOrdered) }
        : {}),
      pixelCoord: traceOrdered ? PIXEL_COORD_NOTE + TRACE_ORDERED_NOTE : PIXEL_COORD_NOTE,
      render,
      counts: { total: features.length, confirmed, draft: features.length - confirmed, byKind },
      exportedAt: (input.now ?? new Date()).toISOString(),
    },
    features,
  };
};

/** 一行尺度摘要（列表/预览共用）：`1 px = 1 Xline · 4 ms`；v1 文件无 scale 返回 null。 */
export const sliceScaleText = (m: { scale?: ExportScale | null }): string | null => {
  const s = m.scale;
  if (!s) return null;
  const fmt = (v: number): string => {
    const a = Math.abs(v);
    if (a === 0) return '0';
    if (a < 0.001) return v.toExponential(1);
    const digits = a < 1 ? 3 : a < 100 ? 2 : 1;
    return String(Number(v.toFixed(digits)));
  };
  return `1 px = ${fmt(s.x.perPixel)} ${s.x.label} · ${fmt(s.y.perPixel)} ms`;
};

/**
 * 取坐标尺度：v2 直接用 metadata.scale；v1 旧文件没有 scale，用端点值现算（同一公式），
 * 让老导出的预览也能画出尺标。早期图片剖面导出没记 dataCols/dataRows，此时 PNG 即数据网格
 * （其 pixelCoord 亦按 width-1 写明）。轴信息缺失/坏文件返回 null。
 */
export const resolveExportScale = (m: SliceExportMetadata): ExportScale | null => {
  if (m.scale) return m.scale;
  const finite = (...vs: unknown[]): boolean => vs.every((v) => Number.isFinite(Number(v)));
  const [t0, t1] = m.traceAxis ?? [];
  const [y0, y1] = m.yAxis ?? [];
  if (!m.section || !finite(t0, t1, y0, y1, m.width, m.height)) return null;
  if (Number(m.width) <= 0 || Number(m.height) <= 0) return null;
  const cols = Number(m.dataCols);
  const rows = Number(m.dataRows);
  return buildExportScale(
    m.section,
    {
      rows: Number.isFinite(rows) && rows > 0 ? rows : Number(m.height),
      cols: Number.isFinite(cols) && cols > 0 ? cols : Number(m.width),
      traceAxis: [Number(t0), Number(t1)],
      yAxis: [Number(y0), Number(y1)],
    },
    Number(m.width),
    Number(m.height),
    Boolean(m.traceOrdered),
  );
};

/** 尺标刻度：物理值 + 绘图区屏幕坐标（pos 相对绘图区左/上边界，像素）。 */
export interface RulerTick {
  value: number;
  pos: number;
  label: string;
}

const tickLabel = (v: number): string => String(Number(v.toFixed(3)));

/**
 * 把某轴在当前视窗内的刻度换算成绘图区屏幕坐标（预览尺标用）。
 * view = 当前 viewBox 的起点与跨度（用户坐标）；map = 用户坐标 → 屏幕（meet 适配后的缩放与留白）；
 * count = 期望刻度数；screenSize = 该方向绘图区像素尺寸（用于裁掉画外刻度）。
 */
export const axisRulerTicks = (
  axis: ExportAxisScale,
  view: { from: number; span: number },
  map: { scale: number; offset: number },
  count: number,
  screenSize: number,
): RulerTick[] => {
  if (!(map.scale > 0) || !(view.span > 0)) return [];
  const v0 = axis.toValue.a * view.from + axis.toValue.b;
  const v1 = axis.toValue.a * (view.from + view.span) + axis.toValue.b;
  const lo = Math.min(axis.from, axis.to);
  const hi = Math.max(axis.from, axis.to);
  const values = niceTicks(
    Math.min(v0, v1),
    Math.max(v0, v1),
    Math.max(2, Math.floor(count)),
  ).filter((t) => t >= lo - 1e-9 && t <= hi + 1e-9);
  const out: RulerTick[] = [];
  for (const value of values) {
    const pos = map.offset + (axis.toPixel.a * value + axis.toPixel.b - view.from) * map.scale;
    if (!Number.isFinite(pos) || pos < -0.5 || pos > screenSize + 0.5) continue;
    out.push({ value, pos, label: tickLabel(value) });
  }
  return out;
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
