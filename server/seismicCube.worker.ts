// 地震体 worker（地震相功能 §6.1）：CPU 密集任务不阻塞主线程。
// 任务类型：parse（sha1 + SEG-Y → cube.f32 构建）、kmeans（剖面无监督分类）。
// 运行于 worker_threads，由 server/seismicCube.ts 按需 spawn。
import { parentPort } from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import { buildCube, CubeReader, sha1File } from './segyCore.ts';
import { kmeansSection, type KmeansOutcome } from './seismicKmeans.ts';

export interface ParseMsg {
  type: 'parse';
  sgyPath: string;
  cacheRoot: string;
}
export interface KmeansMsg {
  type: 'kmeans';
  cacheDir: string;
  section: { kind: 'il'; pos: number } | { kind: 'xl'; pos: number } | { kind: 'path'; points: Array<[number, number]> };
  k: number;
  seed: number;
}
export type WorkerMsg = ParseMsg | KmeansMsg;

if (parentPort) {
  parentPort.on('message', (msg: WorkerMsg) => {
    const port = parentPort!;
    if (msg.type === 'parse') {
      try {
        const sha1 = sha1File(msg.sgyPath);
        const cacheDir = path.join(msg.cacheRoot, sha1);
        const meta = buildCube(msg.sgyPath, cacheDir, (frac) => {
          port.postMessage({ type: 'progress', value: frac });
        });
        port.postMessage({ type: 'done', sha1, meta });
      } catch (e) {
        port.postMessage({ type: 'error', error: e instanceof Error ? e.message : String(e) });
      }
      return;
    }
    // kmeans
    try {
      const reader = new CubeReader(msg.cacheDir);
      let outcome: KmeansOutcome;
      if (msg.section.kind === 'path') {
        const { section } = reader.pathSection(msg.section.points);
        outcome = kmeansSection(section, reader.meta.dtMs, msg.k, msg.seed);
      } else {
        const section =
          msg.section.kind === 'il'
            ? reader.inlineSection(msg.section.pos)
            : reader.xlineSection(msg.section.pos);
        outcome = kmeansSection(section, reader.meta.dtMs, msg.k, msg.seed);
      }
      reader.close();
      port.postMessage({ type: 'done', outcome });
    } catch (e) {
      port.postMessage({ type: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  });
}
