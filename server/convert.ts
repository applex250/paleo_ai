import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { convertCore, type ConvertResult, type SourceFormat } from './convertCore';

const workerPath = fileURLToPath(new URL('./convert.worker.ts', import.meta.url));

export type { ConvertResult, SourceFormat };

/**
 * XLS/XLSX 校验（及 xls→xlsx）在 worker 线程做（CPU 密集，不阻塞主线程），
 * worker 异常时三道降级到同步 convertCore。
 * 每次请求 new 一个 worker 并在结束时 terminate（无状态、无并发竞态）。
 * 注意：降级同步若也失败（如校验不通过/数据损坏），则 reject 让路由返回 400/500，
 * 绝不抛未捕获异常崩进程。
 */
export async function runConvert(
  buf: Uint8Array,
  format: SourceFormat,
): Promise<ConvertResult> {
  return new Promise<ConvertResult>((resolve, reject) => {
    let settled = false;

    const syncFallback = (reason: string, w: Worker | null) => {
      if (settled) return;
      settled = true;
      if (w) {
        w.removeAllListeners();
        w.terminate().catch(() => {});
      }
      console.warn(`[convert] ${reason}，降级同步`);
      try {
        resolve(convertCore(buf, format));
      } catch (e) {
        reject(e as Error); // 校验/转换失败 → 路由转 400/500，不崩进程
      }
    };

    let w: Worker;
    try {
      // execArgv 让子线程也走 tsx 加载器（否则 Node 原生 worker 不认 .ts）
      // resourceLimits 限制 worker 堆上限（plan §8.1.2 内存边界，防异常工作簿撑爆内存）
      w = new Worker(workerPath, {
        execArgv: ['--import', 'tsx'],
        resourceLimits: { maxOldGenerationSizeMb: 1024, maxYoungGenerationSizeMb: 256 },
      });
    } catch (e) {
      return syncFallback(`worker spawn 失败: ${(e as Error)?.message ?? e}`, null); // 降级①spawn 抛错
    }
    const t = setTimeout(() => syncFallback('worker 超时 30s', w), 30000); // 降级③超时
    w.once('message', (out: ConvertResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      w.removeAllListeners();
      w.terminate().catch(() => {});
      // postMessage 可能把 Uint8Array 还原成普通对象 / Buffer；统一成 Uint8Array
      const bytes =
        out?.bytes instanceof Uint8Array
          ? out.bytes
          : new Uint8Array(out?.bytes as ArrayLike<number>);
      resolve({
        bytes,
        converted: Boolean(out?.converted),
        wellName: String(out?.wellName ?? ''),
      });
    });
    w.once('error', (e: Error) => syncFallback(`worker error: ${e?.message ?? e}`, w)); // 降级②运行错
    w.once('messageerror', (e: Error) => syncFallback(`messageerror: ${e?.message ?? e}`, w));
    // 不 transfer 入参：保留主线程 buf 供 fallback 使用（克隆副本开销可忽略）
    w.postMessage({ buf, format });
  });
}
