// 地震相模块类型（仅前端、纯类型，零运行时依赖——结构仿 welllog/types.ts）。
// 线协议与存储契约见 docs/seismic-facies-plan.md：小端 int16，amplitude = raw × scale。

export interface SeismicPanelData {
  data: Int16Array;
  rows: number;
  cols: number;
  scale: number;
  signed: boolean;
  attr: string;
  traceAxis: [number, number];
  yAxis: [number, number]; // TWT ms
  headers: Headers;
}

/** 当前剖面选择：主测线 / 联络测线 / 任意折线。 */
export type SectionSel =
  | { kind: 'il' | 'xl'; pos: number }
  | { kind: 'path'; points: Array<[number, number]> };

export type ShapeTool = 'point' | 'line' | 'polygon';
/** edit=顶点编辑：选中多边形拖顶点，公共边界联动，撤销/重做（仅标注模式）。 */
export type CanvasTool = ShapeTool | 'view' | 'edit' | 'roi';

/** 剖面标注存储行（GET /api/seismic/annotations）。 */
export interface SeismicAnnotation {
  id: number;
  filename: string;
  kind: ShapeTool | 'roi';
  section: SectionSel;
  pts: Array<[number, number]>; // [traceX, twtMs]
  sf: Record<string, string> | null;
  confidence: number | null;
  certainty: string | null;
  status: 'draft' | 'confirmed';
  description: string | null;
  createdBy: number;
  createdAt: string;
  updatedAt: string | null;
}

export interface KmeansSuggest {
  amplitude: string;
  frequency: string;
  continuity: string;
}

export interface KmeansClass {
  cls: number;
  pixels: number;
  amp: number;
  freq: number;
  cont: number;
  suggest: KmeansSuggest;
}

export interface KmeansResult {
  labels: Uint8Array;
  rows: number;
  cols: number;
  k: number;
  stats: KmeansClass[];
}

/** 三维视图几何（GET /api/seismic/info）。 */
export interface SeismicInfo {
  ilines: [number, number];
  xlines: [number, number];
  n_samples: number;
  t_range_ms: [number, number];
  dt_ms: number;
  scatter: boolean;
  n_traces: number;
  format: string;
  /** 2d=二维单测线（仅一条剖面）；3d=三维体数据 */
  dimension: '2d' | '3d';
  /** 二维 SEG-Y 无可用 Inline/Crossline 道头：横轴为道序号（1..n_traces） */
  traceOrdered: boolean;
}

/** 解析任务状态（GET/POST /api/seismic/cubes）。 */
export interface CubeStatus {
  status: 'none' | 'parsing' | 'ready' | 'error';
  progress: number;
  meta: {
    ilines?: number[];
    xlines?: number[];
    nIl?: number;
    nXl?: number;
    nSamp?: number;
    dtMs?: number;
    formatName?: string;
    scatter?: boolean;
    dimension?: '2d' | '3d';
    traceOrdered?: boolean;
  } | null;
  error: string | null;
}

/** 二维剖面配准草稿点（图片导入功能）：像素为数值，横/纵轴值为输入框字符串，
 *  「配准确认」时统一解析并走 shared/seismicImage.ts 的共享校验。 */
export interface RegDraftPt {
  px: number;
  py: number;
  x: string;
  y: string;
}
