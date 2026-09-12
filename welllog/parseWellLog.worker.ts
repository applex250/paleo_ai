// 单井 XLSX 解析 Worker：XLSX.read + 逐表 sheet_to_json + transformWellLog 全部在
// 工作线程完成（数万行「测井曲线」单次解析 1-3s，放主线程会冻结整个 UI——
// 滚轮/拖拽/弹窗全部无响应）。主线程只接收结构化克隆后的 WellLogData。
// 协议：{id, buf, name} 入（buf 转移零拷贝）；{id, ok, data|error} 出，按 id 关联。
import * as XLSX from 'xlsx';
import { transformWellLog } from './transform';
import type { WellLogData } from './types';

export interface ParseWellLogIn {
  id: number;
  buf: ArrayBuffer;
  name: string;
}

export type ParseWellLogOut =
  | { id: number; ok: true; data: WellLogData }
  | { id: number; ok: false; error: string };

// 不引用 webworker lib（项目 lib 为 DOM）：以最小结构化类型访问 worker 全局。
const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<ParseWellLogIn>) => void) | null;
  postMessage(msg: ParseWellLogOut): void;
};

ctx.onmessage = (event: MessageEvent<ParseWellLogIn>): void => {
  const { id, buf, name } = event.data;
  try {
    const wb = XLSX.read(buf, { type: 'array' });
    const sheets: Record<string, unknown[][]> = {};
    for (const sn of wb.SheetNames) {
      sheets[sn] = XLSX.utils.sheet_to_json(wb.Sheets[sn], {
        header: 1,
        raw: true,
        defval: null,
      }) as unknown[][];
    }
    const data = transformWellLog(sheets, name);
    ctx.postMessage({ id, ok: true, data });
  } catch (e) {
    ctx.postMessage({ id, ok: false, error: e instanceof Error ? e.message : String(e) });
  }
};
