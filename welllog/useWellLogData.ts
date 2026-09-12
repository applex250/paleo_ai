// 按 fileId 拉取单井 xlsx → 解析（Worker 优先，主线程回退）→ transformWellLog → WellLogData。
// ⚡ 必须用 apiFetch（带 cookie），否则 /api/datasets/danjing/file 401 跳登录。
// ⚡ 按 fileId 模块级 LRU 缓存：重开同一文件即时返回，不重复下载/解析；
//   上限 8 条——每口井的曲线数组可达数 MB，无限缓存在连续浏览多口井后会撑爆标签页内存。
// ⚡ 解析在 Web Worker 执行（主线程不再冻结）；Worker 不可用/启动失败时回退主线程。
// ⚡ 同一 fileId 的并发加载共享同一次请求（预览与编辑同时挂载不重复下载）。
// ⚡ 解析后收集微相/亚相/相名称，POST /facies-colors 登记并附 faciesColors 再渲染。

import { useEffect, useState } from 'react';
import * as XLSX from 'xlsx';
import { apiFetch } from '../services/http';
import { resolveFaciesColors } from '../services/annotation';
import { collectFaciesNames } from './config';
import { transformWellLog } from './transform';
import type { WellLogData } from './types';
import type { ParseWellLogOut } from './parseWellLog.worker';

const CACHE_MAX = 8;
const cache = new Map<number, WellLogData>(); // 插入序即 LRU 序

const cacheGet = (fileId: number): WellLogData | undefined => {
  const hit = cache.get(fileId);
  if (hit) {
    cache.delete(fileId);
    cache.set(fileId, hit); // 触碰移到队尾
  }
  return hit;
};

const cachePut = (fileId: number, data: WellLogData): void => {
  cache.delete(fileId);
  cache.set(fileId, data);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value as number | undefined;
    if (oldest == null) break;
    cache.delete(oldest);
  }
};

/** 保存成功后失效预览缓存，下次打开重新拉取/解析。 */
export function invalidateWellLogCache(fileId: number): void {
  cache.delete(fileId);
}

export interface WellLogDataState {
  data: WellLogData | null;
  loading: boolean;
  error: string | null;
}

/** 确保井数据携带已登记的 faciesColors（失败时附空表，渲染走安全灰）。 */
async function attachFaciesColors(well: WellLogData): Promise<WellLogData> {
  const names = collectFaciesNames(well);
  if (names.length === 0) {
    return { ...well, faciesColors: well.faciesColors ?? {} };
  }
  const res = await resolveFaciesColors(names);
  if (res.ok && res.colors) {
    return { ...well, faciesColors: { ...well.faciesColors, ...res.colors } };
  }
  // 网络/服务失败：仍可预览，沉积相用安全灰
  return { ...well, faciesColors: well.faciesColors ?? {} };
}

// ---------- 解析 Worker 管理（进程内单例；崩溃后自动重建） ----------
let worker: Worker | null = null;
let nextReqId = 1;
const pendingReqs = new Map<number, { resolve: (d: WellLogData) => void; reject: (e: Error) => void }>();

const getWorker = (): Worker | null => {
  if (worker) return worker;
  try {
    const w = new Worker(new URL('./parseWellLog.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<ParseWellLogOut>): void => {
      const msg = e.data;
      const pending = pendingReqs.get(msg.id);
      if (!pending) return;
      pendingReqs.delete(msg.id);
      if (msg.ok) pending.resolve(msg.data);
      else pending.reject(new Error(msg.error));
    };
    w.onerror = (): void => {
      // Worker 脚本加载失败/崩溃：拒绝在途请求并复位，下次调用尝试重建。
      for (const pending of pendingReqs.values()) {
        pending.reject(new Error('解析 Worker 异常，请关闭后重新打开该文件'));
      }
      pendingReqs.clear();
      w.terminate();
      if (worker === w) worker = null;
    };
    worker = w;
    return w;
  } catch {
    return null; // 环境不支持 module worker（极端场景）→ 调用方主线程回退
  }
};

/** 走 Worker 解析（buf 转移零拷贝）；Worker 不可用返回 null（调用方回退主线程）。 */
const parseViaWorker = (buf: ArrayBuffer, name: string): Promise<WellLogData> | null => {
  const w = getWorker();
  if (!w) return null;
  const id = nextReqId++;
  return new Promise<WellLogData>((resolve, reject) => {
    pendingReqs.set(id, { resolve, reject });
    w.postMessage({ id, buf, name }, [buf]);
  });
};

/** 主线程回退解析（与 Worker 内逻辑一致）。 */
const parseOnMainThread = (buf: ArrayBuffer, name: string): WellLogData => {
  const wb = XLSX.read(buf, { type: 'array' });
  const sheets: Record<string, unknown[][]> = {};
  for (const sn of wb.SheetNames) {
    sheets[sn] = XLSX.utils.sheet_to_json(wb.Sheets[sn], {
      header: 1,
      raw: true,
      defval: null,
    }) as unknown[][];
  }
  return transformWellLog(sheets, name);
};

// fileId → 在途加载 Promise：预览与编辑同时挂载同一文件时共享一次下载+解析。
const inFlight = new Map<number, Promise<WellLogData>>();

const loadWell = async (fileId: number, name: string): Promise<WellLogData> => {
  const res = await apiFetch(`/api/datasets/danjing/file?id=${fileId}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  // Worker 优先；启动失败（null）才回退主线程。Worker 运行期崩溃由 reject 上抛为错误态。
  const viaWorker = parseViaWorker(buf, name);
  const well = viaWorker ? await viaWorker : parseOnMainThread(buf, name);
  return attachFaciesColors(well);
};

export function useWellLogData(fileId: number | null, name?: string): WellLogDataState {
  const [data, setData] = useState<WellLogData | null>(() =>
    fileId != null ? cacheGet(fileId) ?? null : null,
  );
  const [loading, setLoading] = useState<boolean>(() => fileId != null && !cache.has(fileId));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (fileId == null) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    const cached = cacheGet(fileId);
    if (cached) {
      setData(cached);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);

    const existing = inFlight.get(fileId);
    const load = existing ?? loadWell(fileId, name ?? String(fileId));
    if (!existing) inFlight.set(fileId, load);

    load
      .then((well) => {
        if (cancelled) return;
        cachePut(fileId, well);
        setData(well);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      })
      .finally(() => {
        if (inFlight.get(fileId) === load) inFlight.delete(fileId);
      });

    // 不 abort 在途下载：in-flight Promise 会被后续挂载复用（StrictMode 双挂载、
    // 预览/编辑同文件），绑定单次挂载的 signal 会让下一个消费者吃到 AbortError
    // （「signal is aborted without reason」）。卸载只丢弃本次结果，下载完成后进 LRU 缓存。
    return () => {
      cancelled = true;
    };
  }, [fileId, name]);

  return { data, loading, error };
}
