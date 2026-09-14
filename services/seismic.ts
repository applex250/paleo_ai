// 地震相 API 层（docs/seismic-facies-plan.md §10）：二进制剖面（X-* 自描述头）、
// 解析状态轮询、K-means、标注 CRUD。网络错误统一 .catch 兜底（safe 模式同 annotation.ts）。
import { apiFetch } from './http';
import type {
  CubeStatus,
  KmeansResult,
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
