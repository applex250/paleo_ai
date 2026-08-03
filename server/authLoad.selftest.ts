/**
 * 阶段二验收（plan §6.5）：50 并发错误登录不显著阻塞 /api/auth/me；
 * 未认证大请求体在读取前返回 401（不落盘）。
 *
 * 运行：npm run test:auth-load   （隔离 DATA_DIR）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-authload-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30993;
const base = `http://127.0.0.1:${port}`;

let exitCode = 0;
const children: ChildProcess[] = [];
try {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), SEED_USER: 'u:Strong#1:load' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  const logs: string[] = [];
  server.stderr?.on('data', (c) => logs.push(String(c)));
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
        return (await fetch(`${base}/api/auth/me`)).status === 401;
      } catch {
        return false;
      }
    },
    20_000,
    'boot',
  );

  // ---- 1. 50 并发错误登录 + 并发 /me：/me 不被显著阻塞 ----
  const wrongLogin = () =>
    fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'u', password: 'wrong' }),
    });
  const meStart = Date.now();
  const mePromise = fetch(`${base}/api/auth/me`);
  const loginResps = await Promise.all(Array.from({ length: 50 }, () => wrongLogin().catch(() => null)));
  const me = await mePromise;
  const meMs = Date.now() - meStart;
  assert.equal(me.status, 401, '/me 应 401（未登录）');
  assert.ok(meMs < 5000, `/me 在 50 并发登录期间被阻塞过久（${meMs}ms）`);
  const statuses = new Set(loginResps.filter(Boolean).map((r) => r!.status));
  // 错误登录应为 401（早期）或 429（限流），二者均合格
  for (const s of statuses) assert.ok(s === 401 || s === 429, `异常登录状态 ${s}`);
  assert.ok(statuses.has(429) || statuses.has(401), '50 并发错误登录应被处理（401/429）');
  console.log(`[auth-load] 50 并发错误登录：/me 耗时 ${meMs}ms（< 5s），登录状态 ${[...statuses].join('/')}`);

  // ---- 2. 未认证大请求体（20MB）→ 401 且不落盘（body 在鉴权前不被读取）----
  // 重启 server 以清空限流计数，避免被上面 50 次错误登录的退避干扰；改用新进程新端口。
  children[0]!.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 800));
  const port2 = 30994;
  const base2 = `http://127.0.0.1:${port2}`;
  const server2 = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port2), SEED_USER: 'u:Strong#1:load' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server2);
  server2.stderr?.on('data', (c) => logs.push(String(c)));
  await waitFor(
    async () => {
      try {
        return (await fetch(`${base2}/api/auth/me`)).status === 401;
      } catch {
        return false;
      }
    },
    20_000,
    'boot2',
  );
  const big = Buffer.alloc(20 * 1024 * 1024, 0);
  const up = await fetch(`${base2}/api/datasets/danjing?filename=a.xlsx`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: big,
  });
  assert.equal(up.status, 401, '未认证大请求体应 401');
  const danjingDir = path.join(dataDir, 'danjing');
  const stray = fs.existsSync(danjingDir) ? fs.readdirSync(danjingDir) : [];
  assert.deepEqual(stray, [], '未认证大请求体不应落盘（body 在鉴权前未读取）');

  console.log('authLoad.selftest: PASS');
} catch (error) {
  console.error('authLoad.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  for (const c of children.reverse()) if (!c.killed) c.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 800));
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
process.exitCode = exitCode;
