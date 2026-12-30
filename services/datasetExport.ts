// 数据标注页：单井数据 / 地震数据原始文件的批量 ZIP 下载。
// 服务端按项目成员范围逐条鉴权，ZIP 内为扁平文件（单井为友好名 .xlsx，地震为原始文件名）。
import { apiFetch } from './http';

export type DatasetBatchKey = 'danjing' | 'dizhen';

export interface DatasetBatchZipResult {
  ok?: boolean;
  error?: string;
  blob?: Blob;
  filename?: string;
  count?: number;
}

export const downloadDatasetBatchZip = async (input: {
  key: DatasetBatchKey;
  ids?: number[];
  names?: string[];
}): Promise<DatasetBatchZipResult> => {
  try {
    const r = await apiFetch('/api/datasets/batch/zip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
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
      filename: m?.[1] ?? `${input.key}-export.zip`,
      count: Number(r.headers.get('X-Batch-Count')) || (input.ids?.length ?? input.names?.length ?? 0),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '网络错误，请重试' };
  }
};
