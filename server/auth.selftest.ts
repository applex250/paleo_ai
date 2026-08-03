/**
 * 阶段二认证自测（plan §6）：异步 scrypt、默认账户治理、登录限流、不泄露用户名。
 *
 * 运行：npm run test:auth   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-auth-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

const { db, closeDb } = await import('./db');
const auth = await import('./auth');

const clearUsers = (): void => {
  db.prepare('DELETE FROM users').run();
  auth.loginThrottle.reset();
};

const saveEnv = { ...process.env };
const setEnv = (over: Record<string, string | undefined>): void => {
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};
const restoreEnv = (): void => {
  for (const k of Object.keys(process.env)) if (!(k in saveEnv)) delete process.env[k];
  for (const [k, v] of Object.entries(saveEnv)) process.env[k] = v;
};

let exitCode = 0;
try {
  // ---- 1. 异步 scrypt 往返 ----
  {
    const stored = await auth.hashPassword('s3cret-pw');
    assert.ok(await auth.verifyPassword('s3cret-pw', stored), 'verify 正确密码应通过');
    assert.ok(!(await auth.verifyPassword('wrong-pw', stored)), 'verify 错误密码应拒绝');
    assert.ok(stored.includes(':'), '哈希格式 salt:hash');
    console.log('[auth] 异步 scrypt 往返 OK');
  }

  // ---- 2. LoginThrottle（注入时钟，确定性）----
  {
    let clock = 1_000_000;
    const t = new auth.LoginThrottle({ now: () => clock });
    // IP 速率上限：20/min（仅计 IP，不挂用户名，隔离 IP 计数器）
    for (let i = 0; i < 20; i++) t.recordFailure('1.2.3.4', undefined);
    let gate = t.check('1.2.3.4', undefined);
    assert.equal(gate.allowed, false, '20 次/min 后应限流');
    assert.ok(gate.retryAfterSec > 0, '应给出 Retry-After');
    clock += 61_000; // 超过 IP 窗口
    gate = t.check('1.2.3.4', undefined);
    assert.equal(gate.allowed, true, 'IP 窗口过后应放行');
    // 成功清零
    t.recordSuccess('1.2.3.4', undefined);
    assert.equal(t.check('1.2.3.4', undefined).allowed, true, '成功后立即放行');

    // 用户名上限：10/15min —— 用户计数跟随用户名跨 IP；无关 IP+用户不受影响
    const t2 = new auth.LoginThrottle({ now: () => clock });
    for (let i = 0; i < 10; i++) t2.recordFailure('9.9.9.9', 'Target');
    assert.equal(t2.check('9.9.9.9', 'Target').allowed, false, '用户名 10 次/15min 后应限流');
    assert.equal(t2.check('8.8.8.8', 'Target').allowed, false, '同一用户名换 IP 仍受限（用户计数跨 IP）');
    assert.equal(t2.check('8.8.8.8', 'Fresh').allowed, true, '无关 IP+用户名不受影响');

    // 指数退避：阈值 5
    const tb = new auth.LoginThrottle({ now: () => clock, backoffThreshold: 5, baseBackoffSec: 2 });
    for (let i = 0; i < 5; i++) tb.recordFailure('7.7.7.7', undefined);
    let b = tb.check('7.7.7.7', undefined);
    assert.equal(b.allowed, false, '连续 5 次后应触发退避');
    assert.ok(b.retryAfterSec >= 2 && b.retryAfterSec <= 3, `第 5 次退避 ≈2s，got ${b.retryAfterSec}`);
    clock += 2_000; // 退避窗口过后放行
    assert.equal(tb.check('7.7.7.7', undefined).allowed, true, '退避窗口过后放行');
    tb.recordFailure('7.7.7.7', undefined); // consecutive=6
    b = tb.check('7.7.7.7', undefined);
    assert.equal(b.allowed, false, '连续 6 次退避加长');
    assert.ok(b.retryAfterSec >= 4, `第 6 次退避 ≥4s，got ${b.retryAfterSec}`);
    console.log('[auth] LoginThrottle 速率上限 + 指数退避 OK');
  }

  // ---- 3. bootstrapAuth 默认账户治理 ----
  {
    // 生产：无管理员配置 → 拒绝启动
    clearUsers();
    setEnv({ NODE_ENV: 'production', SEED_USER: undefined, ADMIN_USERNAME: undefined, ADMIN_PASSWORD: undefined, ALLOW_DEV_SEED_USERS: undefined });
    await assert.rejects(() => auth.bootstrapAuth(), /拒绝使用默认账户启动/, '生产无管理员应抛错');

    // 生产：显式弱口令 → 拒绝
    clearUsers();
    setEnv({ NODE_ENV: 'production', SEED_USER: 'admin:changeme123' });
    await assert.rejects(() => auth.bootstrapAuth(), /禁止弱口令/, '生产弱口令应抛错');

    // 生产：强口令显式 seed → 创建
    clearUsers();
    setEnv({ NODE_ENV: 'production', SEED_USER: 'ops:Strong#Pass1' });
    await auth.bootstrapAuth();
    const prodUsers = db.prepare('SELECT username FROM users').all() as Array<{ username: string }>;
    assert.deepEqual(prodUsers.map((u) => u.username), ['ops'], '生产强口令 seed 仅建指定账户');

    // 开发：无 ALLOW_DEV_SEED_USERS → 不建默认 user1-5
    clearUsers();
    setEnv({ NODE_ENV: undefined, ALLOW_DEV_SEED_USERS: undefined, SEED_USER: undefined });
    await auth.bootstrapAuth();
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n, 0, '开发默认不建弱口令账户');

    // 开发：ALLOW_DEV_SEED_USERS=true → 建 user1-5 + admin
    clearUsers();
    setEnv({ ALLOW_DEV_SEED_USERS: 'true', SEED_USER: undefined });
    await auth.bootstrapAuth();
    const devUsers = (db.prepare('SELECT username FROM users ORDER BY username').all() as Array<{ username: string }>).map((u) => u.username);
    assert.ok(devUsers.includes('admin') && devUsers.includes('user1') && devUsers.includes('user5'), 'ALLOW_DEV_SEED_USERS 建默认账户');

    // 显式 SEED_USER（开发）→ 创建
    clearUsers();
    setEnv({ ALLOW_DEV_SEED_USERS: undefined, SEED_USER: 'bob:Secret#123' });
    await auth.bootstrapAuth();
    const bob = db.prepare('SELECT username FROM users').get() as { username: string } | undefined;
    assert.equal(bob?.username, 'bob', '显式 SEED_USER 创建对应用户');
    console.log('[auth] bootstrapAuth 默认账户治理 OK');
  }
  restoreEnv();

  // ---- 4. 登录：不泄露用户名 + 限流（mini auth server）----
  {
    clearUsers();
    setEnv({ SEED_USER: 'selftest:Sup3rSecret!:自测' });
    await auth.bootstrapAuth();
    restoreEnv();
    auth.loginThrottle.reset();

    const app = express();
    app.use(express.json());
    app.use('/api/auth', auth.authRouter());
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const login = (username: string, password: string) =>
      fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });

    try {
      // 不泄露用户名：不存在 vs 密码错 → 同状态同文案
      auth.loginThrottle.reset();
      const wrong = await login('selftest', 'definitely-wrong');
      const ghost = await login('does-not-exist', 'definitely-wrong');
      assert.equal(wrong.status, 401);
      assert.equal(ghost.status, 401);
      assert.deepEqual(await wrong.json(), await ghost.json(), '不存在与密码错响应必须一致');

      // 正确登录 → 200 + cookie
      auth.loginThrottle.reset();
      const ok = await login('selftest', 'Sup3rSecret!');
      assert.equal(ok.status, 200, await ok.text());
      assert.ok(ok.headers.get('set-cookie'), '应下发会话 cookie');
      const cookie = ok.headers.get('set-cookie')!.split(';')[0];
      const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
      assert.equal(me.status, 200);

      // 限流：连续失败后退避 → 429 + Retry-After
      auth.loginThrottle.reset();
      for (let i = 0; i < 5; i++) {
        const r = await login('selftest', 'bad');
        assert.equal(r.status, 401, `前 5 次失败应 401（第 ${i + 1} 次）`);
      }
      const blocked = await login('selftest', 'bad');
      assert.equal(blocked.status, 429, '第 6 次应被退避限流');
      assert.ok(blocked.headers.get('retry-after'), '429 应带 Retry-After');
      console.log('[auth] 登录不泄露用户名 + 限流 OK');
    } finally {
      server.close();
    }
  }

  console.log('auth.selftest: PASS');
} catch (error) {
  console.error('auth.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  restoreEnv();
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
process.exitCode = exitCode;
