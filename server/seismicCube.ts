// 地震 worker 封装（地震相功能 §6.1）：解析与 K-means 在 worker_threads 运行，
// 模式仿 convert.ts（worker 失败不崩进程；解析无超时——GB 级文件需数十秒）。
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { CubeMeta } from './segyCore';
import type { KmeansOutcome, KmeansClassStat } from './seismicKmeans';

const workerPath = fileURLToPath(new URL('./seismicCube.worker.ts', import.meta.url));

const spawnWorker = (): Worker =>
  new Worker(workerPath, {
    execArgv: ['--import', 'tsx'],
    resourceLimits: { maxOldGenerationSizeMb: 3072, maxYoungGenerationSizeMb: 512 },
  });

export interface ParseDone {
  sha1: string;
  meta: CubeMeta;
}

/** SEG-Y → cube 解析（worker 内完成 sha1 + 构建）。onProgress 由 worker 消息驱动。 */
export const runParse = (
  sgyPath: string,
  cacheRoot: string,
  onProgress?: (frac: number) => void,
): Promise<ParseDone> =>
  new Promise<ParseDone>((resolve, reject) => {
    let settled = false;
    let w: Worker;
    try {
      w = spawnWorker();
    } catch (e) {
      reject(new Error(`worker spawn 失败: ${(e as Error)?.message ?? e}`));
      return;
    }
    w.on('message', (m: { type: string; value?: number; sha1?: string; meta?: CubeMeta; error?: string }) => {
      if (m.type === 'progress' && m.value !== undefined) {
        onProgress?.(m.value);
        return;
      }
      if (m.type === 'done' && m.sha1 && m.meta) {
        settled = true;
        w.removeAllListeners();
        w.terminate().catch(() => {});
        resolve({ sha1: m.sha1, meta: m.meta });
      } else if (m.type === 'error') {
        settled = true;
        w.removeAllListeners();
        w.terminate().catch(() => {});
        reject(new Error(m.error ?? '解析失败'));
      }
    });
    w.once('error', (e: Error) => {
      if (settled) return;
      settled = true;
      w.terminate().catch(() => {});
      reject(new Error(`worker error: ${e?.message ?? e}`));
    });
    w.once('messageerror', (e: Error) => {
      if (settled) return;
      settled = true;
      w.terminate().catch(() => {});
      reject(new Error(`messageerror: ${e?.message ?? e}`));
    });
    w.postMessage({ type: 'parse', sgyPath, cacheRoot });
  });

export interface KmeansSpec {
  kind: 'il' | 'xl' | 'path';
  pos?: number;
  points?: Array<[number, number]>;
}

/** K-means 分类（worker），带磁盘缓存（<cacheDir>/kmeans/<key>.bin|json）。 */
export const runKmeans = (
  cacheDir: string,
  spec: KmeansSpec,
  k: number,
  seed: number,
): Promise<KmeansOutcome> =>
  new Promise<KmeansOutcome>((resolve, reject) => {
    const kmDir = path.join(cacheDir, 'kmeans');
    const key = crypto
      .createHash('sha1')
      .update(JSON.stringify({ spec, k, seed }))
      .digest('hex')
      .slice(0, 20);
    const binPath = path.join(kmDir, `${key}.bin`);
    const jsonPath = path.join(kmDir, `${key}.json`);
    try {
      const meta = JSON.parse(fs.readFileSync(jsonPath, 'utf-8')) as {
        rows: number;
        cols: number;
        stats: KmeansClassStat[];
      };
      const labels = new Uint8Array(fs.readFileSync(binPath));
      resolve({ labels, rows: meta.rows, cols: meta.cols, stats: meta.stats });
      return;
    } catch { /* 未命中缓存 → 计算 */ }

    let settled = false;
    let w: Worker;
    try {
      w = spawnWorker();
    } catch (e) {
      reject(new Error(`worker spawn 失败: ${(e as Error)?.message ?? e}`));
      return;
    }
    const fail = (msg: string): void => {
      if (settled) return;
      settled = true;
      w.removeAllListeners();
      w.terminate().catch(() => {});
      reject(new Error(msg));
    };
    const t = setTimeout(() => fail('kmeans 计算超时 180s'), 180000);
    w.on('message', (m: { type: string; outcome?: KmeansOutcome; error?: string }) => {
      if (m.type !== 'done' || !m.outcome) {
        if (m.type === 'error') fail(m.error ?? 'kmeans 失败');
        return;
      }
      settled = true;
      clearTimeout(t);
      w.removeAllListeners();
      w.terminate().catch(() => {});
      try {
        fs.mkdirSync(kmDir, { recursive: true });
        fs.writeFileSync(binPath, m.outcome.labels);
        fs.writeFileSync(
          jsonPath,
          JSON.stringify({ rows: m.outcome.rows, cols: m.outcome.cols, stats: m.outcome.stats }),
        );
      } catch { /* 缓存写失败不影响结果 */ }
      resolve(m.outcome);
    });
    w.once('error', (e: Error) => fail(`worker error: ${e?.message ?? e}`));
    w.once('messageerror', (e: Error) => fail(`messageerror: ${e?.message ?? e}`));
    const section =
      spec.kind === 'path'
        ? { kind: 'path' as const, points: spec.points ?? [] }
        : { kind: spec.kind as 'il' | 'xl', pos: spec.pos ?? 0 };
    w.postMessage({ type: 'kmeans', cacheDir, section, k, seed });
  });
