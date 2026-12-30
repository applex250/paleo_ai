// 地震相 API 层（docs/seismic-facies-plan.md §10）：二进制剖面（X-* 自描述头）、
// 解析状态轮询、K-means、标注 CRUD。网络错误统一 .catch 兜底（safe 模式同 annotation.ts）。
import { apiFetch } from './http';
import type { ImageRegistration, RegInputPoint } from '../shared/seismicImage';
import { isSliceExportJson, type SliceExportJson } from '../seismic/annoGeoJson';
import type {
  CubeStatus,
  KmeansResult,
  SectionSel,
  SeismicAnnotation,
  SeismicInfo,
  SeismicPanelData,
} from '../seismic/types';

interface ApiResult {
  ok?: boolean;
  error?: string;
}

const safe = <T extends ApiResult>(p: Promise<T>): Promise<T> =>
  p.catch((): T => ({ ok: false, error: '网络错误，请重试' }) as T);

/** int16 二进制线协议解析（X-Rows/X-Cols/X-Scale/X-Signed/X-Trace-Axis/X-Time-Axis）。 */
export const fetchSeismicBin = async (url: string): Promise<SeismicPanelData> => {
  const r = await apiFetch(url);
  if (!r.ok) {
    const detail = await r.json().catch(() => null);
    throw new Error((detail as { error?: string } | null)?.error ?? `${url} -> ${r.status}`);
  }
  const buf = await r.arrayBuffer();
  const rows = Number(r.headers.get('X-Rows'));
  const cols = Number(r.headers.get('X-Cols'));
  const scale = Number(r.headers.get('X-Scale'));
  const trace = (r.headers.get('X-Trace-Axis') ?? '0,1').split(',').map(Number);
  const y = (r.headers.get('X-Time-Axis') ?? '0,1').split(',').map(Number);
  return {
    data: new Int16Array(buf),
    rows,
    cols,
    scale,
    signed: (r.headers.get('X-Signed') ?? '1') === '1',
    attr: r.headers.get('X-Attr') ?? 'raw',
    traceAxis: [trace[0], trace[1]],
    yAxis: [y[0], y[1]],
    headers: r.headers,
  };
};

export const fetchKmeans = async (
  name: string,
  params: string,
  k: number,
): Promise<KmeansResult> => {
  const r = await apiFetch(`/api/seismic/kmeans.bin?name=${encodeURIComponent(name)}&${params}&k=${k}`);
  if (!r.ok) {
    const detail = await r.json().catch(() => null);
    throw new Error((detail as { error?: string } | null)?.error ?? `kmeans -> ${r.status}`);
  }
  const buf = await r.arrayBuffer();
  return {
    labels: new Uint8Array(buf),
    rows: Number(r.headers.get('X-Rows')),
    cols: Number(r.headers.get('X-Cols')),
    k: Number(r.headers.get('X-K')),
    stats: JSON.parse(r.headers.get('X-Meta') ?? '[]'),
  };
};

export type CubeStatusResult = CubeStatus & ApiResult;

/** 解析状态（none/parsing 进度/ready 元数据/error 原因）。 */
export const getCubeStatus = (name: string): Promise<CubeStatusResult> =>
  safe(
    apiFetch(`/api/seismic/cubes?name=${encodeURIComponent(name)}`).then((r) =>
      r.json(),
    ) as Promise<CubeStatusResult>,
  );

/** 触发解析（幂等：parsing 中返回当前状态，ready 且缓存完好直接复用）。 */
export const startParseCube = (name: string): Promise<CubeStatusResult & ApiResult> =>
  safe(
    apiFetch('/api/seismic/cubes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }).then((r) => r.json()) as Promise<CubeStatusResult & ApiResult>,
  );

export interface SeismicInfoResult extends ApiResult {
  info?: SeismicInfo;
}

export const getSeismicInfo = (name: string): Promise<SeismicInfoResult> =>
  safe(
    apiFetch(`/api/seismic/info?name=${encodeURIComponent(name)}`)
      .then((r) => r.json())
      .then(
        (d: Partial<SeismicInfo> & ApiResult): SeismicInfoResult =>
          d.ilines && d.xlines ? { info: d as SeismicInfo } : { error: d.error ?? '获取失败' },
      ),
  );

// ---- 标注 CRUD ----

export const listSeismicAnnotations = (
  name: string,
): Promise<ApiResult & { rows?: SeismicAnnotation[] }> =>
  safe(
    apiFetch(`/api/seismic/annotations?name=${encodeURIComponent(name)}`).then(async (r) => {
      // 服务端成功直接返回数组（无 {ok} 包裹）
      const rows = (await r.json()) as SeismicAnnotation[] | { error?: string };
      if (Array.isArray(rows)) return { ok: true, rows };
      return { ok: false, error: rows.error ?? `加载失败 (${r.status})` };
    }),
  );

export interface SeismicAnnotationInput {
  name: string;
  kind: 'point' | 'line' | 'polygon' | 'roi';
  section: unknown;
  pts: Array<[number, number]>;
  sf?: Record<string, string> | null;
  confidence?: number;
  certainty?: string;
  status?: 'draft' | 'confirmed';
  description?: string;
}

export const createSeismicAnnotation = (
  payload: SeismicAnnotationInput,
): Promise<ApiResult & { id?: number }> =>
  safe(
    apiFetch('/api/seismic/annotations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => r.json()),
  );

export interface SeismicAnnotationPatch {
  sf?: Record<string, string>;
  confidence?: number;
  certainty?: string;
  status?: 'draft' | 'confirmed';
  description?: string | null;
  pts?: Array<[number, number]>;
}

export const patchSeismicAnnotation = (
  id: number,
  patch: SeismicAnnotationPatch,
): Promise<ApiResult> =>
  safe(
    apiFetch(`/api/seismic/annotations/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).then((r) => r.json()),
  );

export const deleteSeismicAnnotation = (id: number): Promise<ApiResult> =>
  safe(apiFetch(`/api/seismic/annotations/${id}`, { method: 'DELETE' }).then((r) => r.json()));

// ---- 数据标注页·地震数据页签 ----

export interface SeismicOverviewFile {
  filename: string;
  name: string;
  ext: string;
  sizeText: string;
  date: string;
  project?: string;
  annoStatus: number; // 0原始/1未完成/2工作中/3已完成（对齐单井状态机）
  /** segy=SEG-Y（二维单测线或三维体数据）；image=PNG/JPG 剖面图片（配准后按二维剖面标注） */
  format?: 'segy' | 'image';
  /** 图片是否已完成二维剖面配准（仅 format=image 时有意义） */
  registered?: boolean;
  /** 已配准的测线信息（仅 format=image 且已配准时返回） */
  regInfo?: { kind: 'il' | 'xl'; pos: number };
  cube: { status: 'none' | 'parsing' | 'ready' | 'error'; progress: number; error: string | null };
  annoCounts: { total: number; confirmed: number; draft: number };
}

export const getSeismicOverview = (
  project?: string,
): Promise<ApiResult & { files?: SeismicOverviewFile[] }> =>
  safe(
    apiFetch(`/api/seismic/overview${project ? `?project=${encodeURIComponent(project)}` : ''}`)
      .then(async (r) => {
        const d = (await r.json()) as { files?: SeismicOverviewFile[]; error?: string };
        if (Array.isArray(d.files)) return { ok: true, files: d.files };
        return { ok: false, error: d.error ?? `加载失败 (${r.status})` };
      }),
  );

export const patchSeismicAnnoStatus = (
  name: string,
  status: 1 | 2 | 3,
): Promise<ApiResult> =>
  safe(
    apiFetch('/api/seismic/anno-status', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, status }),
    }).then((r) => r.json()),
  );

// ---- 剖面图片（PNG/JPG）+ 二维剖面配准 ----

/** 原图内联地址（<img src> / new Image() 直连，cookie 鉴权）。 */
export const seismicImageUrl = (name: string): string =>
  `/api/seismic/img?name=${encodeURIComponent(name)}`;

export const getSeismicImageReg = (
  name: string,
): Promise<ApiResult & { reg?: ImageRegistration | null }> =>
  safe(
    apiFetch(`/api/seismic/registration?name=${encodeURIComponent(name)}`).then(async (r) => {
      const d = (await r.json()) as { reg?: ImageRegistration | null; error?: string };
      if (!r.ok) return { ok: false, error: d.error ?? `加载失败 (${r.status})` };
      return { ok: true, reg: d.reg ?? null };
    }),
  );

export interface ImageRegInput {
  kind: 'il' | 'xl';
  pos: number;
  imgW: number;
  imgH: number;
  /** 前 2 个为标定点（带 x/y），后 2 个（可选）为裁切点（仅 px/py） */
  pts: RegInputPoint[];
}

/** 配准确认：服务端重算校验后落库（重复提交 = 重新配准覆盖）。 */
export const putSeismicImageReg = (
  name: string,
  input: ImageRegInput,
): Promise<ApiResult & { reg?: ImageRegistration }> =>
  safe(
    apiFetch('/api/seismic/registration', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, ...input }),
    }).then((r) => r.json()),
  );

export const deleteSeismicImageReg = (name: string): Promise<ApiResult> =>
  safe(
    apiFetch(`/api/seismic/registration?name=${encodeURIComponent(name)}`, { method: 'DELETE' })
      .then((r) => r.json()),
  );

// ---- 切片数据：标注导出对（PNG + GeoJSON mask）----

export interface SliceExportPair {
  /** 基名（png/json 去扩展名） */
  name: string;
  png: string;
  json: string;
  /** 配对的 2D 剖面 SEG-Y（仅 SEG-Y 来源剖面；图片剖面/旧导出可能没有） */
  sgy?: string;
  project?: string;
  date: string;
  sizeText: string;
  /** JSON 元数据可解析（坏文件仍可下载/删除，但不可预览） */
  ok: boolean;
  source?: string;
  sourceFormat?: 'segy' | 'image';
  section?: SectionSel;
  /** 二维无 Inline/Crossline 道头（v5+）：横轴为道号 */
  traceOrdered?: boolean;
  width?: number;
  height?: number;
  /** 坐标尺度摘要（v2+ 导出才有；v1 旧文件无 scale） */
  scaleText?: string;
  counts?: { total: number; confirmed: number; draft: number; byKind: Record<string, number> };
  exportedAt?: string;
}

export const listSliceExports = (
  project?: string,
): Promise<ApiResult & { pairs?: SliceExportPair[] }> =>
  safe(
    apiFetch(`/api/seismic/exports${project ? `?project=${encodeURIComponent(project)}` : ''}`)
      .then(async (r) => {
        const d = (await r.json()) as { pairs?: SliceExportPair[]; error?: string };
        if (Array.isArray(d.pairs)) return { ok: true, pairs: d.pairs };
        return { ok: false, error: d.error ?? `加载失败 (${r.status})` };
      }),
  );

/**
 * 批量导出选中的标注结果：POST /api/seismic/exports/zip → ZIP Blob。
 * 每条结果为一个文件夹（<基名>/<基名>.png、.json、存在则 .sgy）；服务端逐文件鉴权并流式打包。
 */
export const downloadSliceExportsZip = (
  names: string[],
): Promise<ApiResult & { blob?: Blob; filename?: string; count?: number }> =>
  apiFetch('/api/seismic/exports/zip', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ names }),
  })
    .then(async (r) => {
      if (!r.ok) {
        let error = `批量导出失败（HTTP ${r.status}）`;
        try {
          const d = (await r.json()) as { error?: string };
          if (d?.error) error = d.error;
        } catch {
          /* 非 JSON 错误保留状态码 */
        }
        return { ok: false, error };
      }
      const blob = await r.blob();
      const cd = r.headers.get('Content-Disposition') ?? '';
      const m = /filename="([^"]+)"/i.exec(cd);
      return {
        ok: true,
        blob,
        filename: m?.[1] ?? 'seismic-annotation-results.zip',
        count: Number(r.headers.get('X-Batch-Count')) || names.length,
      };
    })
    .catch((e): ApiResult & { blob?: Blob } => ({
      ok: false,
      error: e instanceof Error ? e.message : '网络错误，请重试',
    }));

/** 切片文件地址（<img> 直连 / 下载；attachment 头不影响 <img> 渲染）。 */
export const sliceFileUrl = (name: string): string =>
  `/api/datasets/qiepian/file?name=${encodeURIComponent(name)}`;

export const deleteSliceFile = (name: string): Promise<ApiResult> =>
  safe(
    apiFetch(`/api/datasets/qiepian?name=${encodeURIComponent(name)}`, { method: 'DELETE' }).then(
      async (r) => {
        if (r.ok) return { ok: true };
        const d = (await r.json().catch(() => null)) as { error?: string } | null;
        return { ok: false, error: d?.error ?? `删除失败 (${r.status})` };
      },
    ),
  );

/** 读取导出 JSON（预览用）；结构不合法返回 null。 */
export const fetchSliceExportJson = async (name: string): Promise<SliceExportJson | null> => {
  try {
    const r = await apiFetch(sliceFileUrl(name));
    if (!r.ok) return null;
    const d: unknown = await r.json();
    return isSliceExportJson(d) ? d : null;
  } catch {
    return null;
  }
};
