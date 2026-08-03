/**
 * 阶段二上传顺序自测（plan §6.4）：鉴权先于 body 解析、上传专用 raw parser、
 * 体积上限、并发上传限流。
 *
 * 运行：npm run test:upload   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Response } from 'express';
import { makeUploadLimiter } from './uploadLimiter';

const repo = process.cwd();

// makeUploadLimiter 单元所需的极简 Response 替身
class FakeRes {
  statusCode = 0;
  body: unknown = undefined;
  private listeners: Record<string, Array<() => void>> = {};
  status(c: number): this {
    this.statusCode = c;
    return this;
  }
  json(b: unknown): this {
    this.body = b;
    return this;
  }
  on(e: string, fn: () => void): void {
    (this.listeners[e] ??= []).push(fn);
  }
  emit(e: string): void {
    this.listeners[e]?.forEach((f) => f());
  }
}

let exitCode = 0;
const children: ChildProcess[] = [];
let tempRoot: string | null = null;
try {
  // ---- 1. makeUploadLimiter 单元（确定性，无服务器）----
  {
    const lim = makeUploadLimiter(1);
    const r1 = new FakeRes();
    let n1 = 0;
    lim({} as never, r1 as unknown as Response, () => (n1 += 1));
    assert.equal(n1, 1, '第一个上传应放行');
    assert.equal(r1.statusCode, 0, '放行不应改状态码');

    const r2 = new FakeRes();
    let n2 = 0;
    lim({} as never, r2 as unknown as Response, () => (n2 += 1));
    assert.equal(n2, 0, '超并发上限不应进入 next');
    assert.equal(r2.statusCode, 429, '超限应 429');
    assert.match(String((r2.body as { error: string }).error), /并发/, '429 中文错误');

    r1.emit('finish'); // 释放第一个占用
    const r3 = new FakeRes();
    let n3 = 0;
    lim({} as never, r3 as unknown as Response, () => (n3 += 1));
    assert.equal(n3, 1, '释放后应再次放行');
    console.log('[upload] makeUploadLimiter 单元 OK');
  }

  // ---- 2. 真实 server：鉴权先于 body、上传专用 parser、体积上限 ----
  {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-upload-'));
    const dataDir = path.join(tempRoot, 'data01');
    const port = 30990;
    const base = `http://127.0.0.1:${port}`;
    const logs: string[] = [];
    const record = (prefix: string, chunk: Buffer | string): void => {
      logs.push(
        ...String(chunk)
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => `[${prefix}] ${l}`),
      );
    };
    const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
      cwd: repo,
      env: {
        ...process.env,
        DATA_DIR: dataDir,
        PORT: String(port),
        SEED_USER: 'smoke:Smoke#Pass1',
        MAX_UPLOAD_MB: '2',
        MAX_CONCURRENT_UPLOADS: '4',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(server);
    server.stdout?.on('data', (c) => record('srv', c));
    server.stderr?.on('data', (c) => record('srv-err', c));

    const waitFor = async (fn: () => Promise<boolean>, t: number, label: string): Promise<void> => {
      const dl = Date.now() + t;
      while (Date.now() < dl) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 300));
      }
      throw new Error(`${label} timeout\n${logs.join('\n')}`);
    };

    await waitFor(
      async () => {
        try {
          const r = await fetch(`${base}/api/auth/me`);
          return r.status === 401;
        } catch {
          return false;
        }
      },
      20_000,
      'server boot',
    );

      // a. 未认证 GET /api/datasets → 401（鉴权全局优先）
      const ug = await fetch(`${base}/api/datasets?key=danjing`);
      assert.equal(ug.status, 401, '未认证 GET 应 401');

      // b. 未认证 POST（带小 body）→ 401 且不落盘（body 在鉴权前不应被读取/处理）
      const up = await fetch(`${base}/api/datasets/danjing?filename=a.xlsx`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: Buffer.alloc(1024, 0),
      });
      assert.equal(up.status, 401, '未认证 POST 应 401');
      const danjingDir = path.join(dataDir, 'danjing');
      const stray = fs.existsSync(danjingDir) ? fs.readdirSync(danjingDir) : [];
      assert.deepEqual(stray, [], '未认证上传不应落盘');

      // c. 登录
      const L = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'smoke', password: 'Smoke#Pass1' }),
      });
      assert.equal(L.status, 200, await L.text());
      const cookie = L.headers.get('set-cookie')!.split(';')[0];

      // d. 已认证 GET → 200（GET 不再经过 raw parser，移除全局 raw 后仍可用）
      const ag = await fetch(`${base}/api/datasets?key=danjing`, { headers: { Cookie: cookie } });
      assert.equal(ag.status, 200, '已认证 GET 应 200');

      // e. 已认证 POST 超过 2MB 上限 → 413
      const big = Buffer.alloc(3 * 1024 * 1024, 0);
      const ap = await fetch(`${base}/api/datasets/danjing?filename=a.xlsx`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', Cookie: cookie },
        body: big,
      });
      assert.equal(ap.status, 413, `超体积上限应 413，got ${ap.status}`);
      console.log('[upload] 鉴权先于 body + 体积上限 OK');
    // tempRoot 由最外层 finally 在子进程退出后统一清理（避免 DB 句柄未释放导致 EPERM）。
  }

  console.log('upload.selftest: PASS');
} catch (error) {
  console.error('upload.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  for (const c of children.reverse()) if (!c.killed) c.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 800));
  if (tempRoot) {
    // Windows 下子进程退出后句柄释放可能有延迟，重试几次。
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }
}
process.exitCode = exitCode;
