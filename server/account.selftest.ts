/**
 * 账号系统自测：邀请码注册 + 管理员用户/邀请码/项目管理 API + 禁用/改密语义。
 *
 * 覆盖：
 * - 校验助手单元断言（validateUsername / validatePassword / normalizeInviteCode）
 * - 注册：错码/过期码/用尽码 → 403；弱口令/短用户名/重名 → 400；成功 → 建号 + 自动登录
 * - 邀请码：admin 创建/列表/吊销；member 创建 → 403；未登录 → 401
 * - 用户管理：改角色/禁用/启用/重置密码；自我保护（不能改自己角色/禁用自己）
 * - 禁用语义：登录 403、存量会话立即失效；改密后旧密码失效
 * - 项目与成员：创建项目、增删成员
 *
 * 运行：npm run test:account   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-account-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30993;
const base = `http://127.0.0.1:${port}`;

process.env.DATA_DIR = dataDir;
const { db, closeDb } = await import('./db');
const auth = await import('./auth');

const nowIso = () => new Date().toISOString();
const SEED = 'admin:Strong#1:管理员:admin';
process.env.SEED_USER = SEED;
process.env.ALLOW_DEV_SEED_USERS = '';
await auth.bootstrapAuth();

// ---- 单元断言：校验助手 ----
assert.equal(auth.validateUsername('ab'), null, '两位用户名合法');
assert.ok(auth.validateUsername('a') !== null, '一位用户名非法');
assert.equal(auth.validateUsername('用户甲'), null, '中文用户名合法');
assert.equal(auth.validateUsername('a-b_c9'), null, '含 -/_ 用户名合法');
assert.ok(auth.validateUsername('has space') !== null, '含空格用户名非法');
assert.equal(auth.validatePassword('Strong#1'), null, '强口令合法');
assert.ok(auth.validatePassword('12345678') !== null, '纯数字口令非法');
assert.ok(auth.validatePassword('abcdefgh') !== null, '纯字母口令非法');
assert.ok(auth.validatePassword('short1') !== null, '过短口令非法');
assert.ok(auth.validatePassword('12345') !== null, '弱口令黑名单非法');
assert.equal(auth.normalizeInviteCode('inv-abcd-12'), 'INVABCD12', '邀请码规范化：大写去分隔符');

// 预置数据：过期邀请码（API 无法创建过期码，直接插库）。
const adminId = (db.prepare(`SELECT id FROM users WHERE username = 'admin'`).get() as { id: number }).id;
db.prepare(
  `INSERT INTO invite_codes (code, note, role, max_uses, used_count, expires_at, created_by, created_at)
   VALUES ('EXPIREDCODE', '过期测试', 'member', 1, 0, ?, ?, ?)`,
).run(new Date(Date.now() - 60_000).toISOString(), adminId, nowIso());
closeDb();

let exitCode = 0;
const children: ChildProcess[] = [];
const logs: string[] = [];
try {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), SEED_USER: SEED },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  const record = (p: string, c: Buffer | string) =>
    logs.push(
      ...String(c)
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => `[${p}] ${l}`),
    );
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
  const json = (method: string, p: string, cookie: string | null, body?: unknown): Promise<Response> =>
    fetch(`${base}${p}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    } as RequestInit);

  await waitFor(
    async () => {
      try {
        return (await fetch(`${base}/api/auth/me`)).status === 401;
      } catch {
        return false;
      }
    },
    20_000,
    'server boot',
  );

  const login = async (username: string, password: string): Promise<Response> =>
    json('POST', '/api/auth/login', null, { username, password });

  // ---- 管理员登录，/me 带 role ----
  const adminLogin = await login('admin', 'Strong#1');
  assert.equal(adminLogin.status, 200, 'admin 登录成功');
  const admin = adminLogin.headers.get('set-cookie')!.split(';')[0];
  const meBody = (await (await json('GET', '/api/auth/me', admin)).json()) as { user: { role: string } };
  assert.equal(meBody.user.role, 'admin', '/me 返回 role=admin');

  // ---- 注册：非法输入 ----
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'x', password: 'Newbie#123', inviteCode: 'WHATEVER' })).status, 400, '过短用户名 → 400');
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'newbie', password: '12345', inviteCode: 'WHATEVER' })).status, 400, '弱口令 → 400');
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'newbie', password: 'Newbie#123', inviteCode: 'WRONGCODE' })).status, 403, '错误邀请码 → 403');
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'newbie', password: 'Newbie#123', inviteCode: 'EXPIREDCODE' })).status, 403, '过期邀请码 → 403');

  // ---- 管理员创建一次性邀请码 → 注册成功（自动登录）----
  const created = await json('POST', '/api/admin/invites', admin, { note: '新同事', maxUses: 1 });
  assert.equal(created.status, 201, '创建邀请码 201');
  const { invite } = (await created.json()) as { invite: { code: string; maxUses: number; status: string } };
  assert.equal(invite.maxUses, 1, '默认一次性');
  assert.equal(invite.status, 'valid', '新码状态 valid');

  const reg = await json('POST', '/api/auth/register', null, {
    username: 'Newbie', // 大小写混合：应规范化为 newbie
    password: 'Newbie#123',
    displayName: '新同学',
    inviteCode: invite.code.toLowerCase().replace(/^(.{5})(.+)$/, '$1-$2'), // 小写 + 分隔符输入
  });
  assert.equal(reg.status, 200, '邀请码注册成功');
  const regCookie = reg.headers.get('set-cookie')!.split(';')[0];
  const regBody = (await reg.json()) as { user: { username: string; displayName: string; role: string } };
  assert.equal(regBody.user.username, 'newbie', '用户名规范化为小写');
  assert.equal(regBody.user.role, 'member', '注册默认 member');
  const newbieMe = (await (await json('GET', '/api/auth/me', regCookie)).json()) as { user: { username: string; role: string } };
  assert.equal(newbieMe.user.username, 'newbie', '注册后自动登录（cookie 可用）');

  // 用尽的码不能再用；重名不能注册
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'other1', password: 'Other#123', inviteCode: invite.code })).status, 403, '用尽的邀请码 → 403');
  const created2 = await json('POST', '/api/admin/invites', admin, { maxUses: 5 });
  const code2 = ((await created2.json()) as { invite: { code: string } }).invite.code;
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'NEWBIE', password: 'Other#123', inviteCode: code2 })).status, 400, '用户名占用（大小写不敏感）→ 400');

  // ---- 权限：member / 未登录不能访问 /api/admin ----
  assert.equal((await json('GET', '/api/admin/users', regCookie)).status, 403, 'member 访问 /api/admin → 403');
  assert.equal((await json('POST', '/api/admin/invites', regCookie, {})).status, 403, 'member 创建邀请码 → 403');
  assert.equal((await json('GET', '/api/admin/users', null)).status, 401, '未登录访问 /api/admin → 401');

  // ---- 邀请码授予 admin 角色 + 降级 ----
  const createdAdmin = await json('POST', '/api/admin/invites', admin, { role: 'admin', maxUses: 1 });
  const adminCode = ((await createdAdmin.json()) as { invite: { code: string } }).invite.code;
  const regAdmin = await json('POST', '/api/auth/register', null, { username: 'admin2', password: 'Admin2#123', inviteCode: adminCode });
  assert.equal(regAdmin.status, 200, 'admin 邀请码注册成功');
  assert.equal(((await regAdmin.json()) as { user: { role: string } }).user.role, 'admin', '邀请码授予 admin');

  const usersBody = (await (await json('GET', '/api/admin/users', admin)).json()) as {
    users: Array<{ id: number; username: string; role: string; disabled: number; projects: Array<{ name: string }> }>;
  };
  const newbieRow = usersBody.users.find((u) => u.username === 'newbie');
  const admin2Row = usersBody.users.find((u) => u.username === 'admin2');
  assert.ok(newbieRow && admin2Row, '用户列表含注册用户');
  assert.deepEqual(
    newbieRow!.projects.map((p) => p.name),
    [],
    '新注册用户默认不属于任何项目',
  );

  // admin2 → member（此时仍有 admin 可用，应成功）
  assert.equal((await json('PATCH', `/api/admin/users/${admin2Row!.id}`, admin, { role: 'member' })).status, 200, '降级 admin2 → member 成功');

  // ---- 自我保护 ----
  assert.equal((await json('PATCH', `/api/admin/users/${adminId}`, admin, { role: 'member' })).status, 400, '不能修改自己的角色');
  assert.equal((await json('PATCH', `/api/admin/users/${adminId}`, admin, { disabled: 1 })).status, 400, '不能禁用自己');
  // 唯一管理员降级保护：先把自己禁用不可行（自我保护已拦截），用 admin2 已降级后的场景验证 enabledAdminCount 逻辑
  // （admin2 已是 member，此时系统仅剩 admin 一名可用管理员，降级/禁用路径均被自我保护或 400 拦截）

  // ---- 修改密码 ----
  assert.equal((await json('POST', '/api/auth/change-password', regCookie, { oldPassword: 'Wrong#000', newPassword: 'Newbie#456' })).status, 403, '旧密码错误 → 403');
  assert.equal((await json('POST', '/api/auth/change-password', regCookie, { oldPassword: 'Newbie#123', newPassword: '456' })).status, 400, '新密码不合法 → 400');
  assert.equal((await json('POST', '/api/auth/change-password', regCookie, { oldPassword: 'Newbie#123', newPassword: 'Newbie#123' })).status, 400, '新旧密码相同 → 400');
  assert.equal((await json('POST', '/api/auth/change-password', regCookie, { oldPassword: 'Newbie#123', newPassword: 'Newbie#456' })).status, 200, '改密成功');
  assert.equal((await login('newbie', 'Newbie#123')).status, 401, '旧密码失效');
  assert.equal((await login('newbie', 'Newbie#456')).status, 200, '新密码可登录');

  // ---- 禁用：存量会话立即失效 + 登录 403 ----
  const reLogin = await login('newbie', 'Newbie#456');
  const newbieCookie2 = reLogin.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await json('PATCH', `/api/admin/users/${newbieRow!.id}`, admin, { disabled: 1 })).status, 200, '禁用用户成功');
  assert.equal((await json('GET', '/api/auth/me', newbieCookie2)).status, 401, '禁用后存量会话失效');
  const disabledLogin = await login('newbie', 'Newbie#456');
  assert.equal(disabledLogin.status, 403, '禁用账户登录 → 403');
  assert.ok(((await disabledLogin.json()) as { error: string }).error.includes('禁用'), '禁用提示文案');

  // ---- 重新启用 + 管理员重置密码 ----
  assert.equal((await json('PATCH', `/api/admin/users/${newbieRow!.id}`, admin, { disabled: 0 })).status, 200, '重新启用');
  assert.equal((await json('POST', `/api/admin/users/${newbieRow!.id}/reset-password`, admin, { newPassword: 'Newbie#789' })).status, 200, '重置密码');
  assert.equal((await json('POST', `/api/admin/users/${newbieRow!.id}/reset-password`, admin, { newPassword: '12345' })).status, 400, '重置为弱口令 → 400');
  assert.equal((await login('newbie', 'Newbie#789')).status, 200, '重置后的密码可登录');

  // ---- 邀请码列表与吊销 ----
  const invitesBody = (await (await json('GET', '/api/admin/invites', admin)).json()) as {
    invites: Array<{ code: string; status: string; usedCount: number }>;
  };
  assert.ok(invitesBody.invites.some((i) => i.code === invite.code && i.status === 'exhausted'), '列表含已用尽码');
  assert.ok(invitesBody.invites.some((i) => i.code === 'EXPIREDCODE' && i.status === 'expired'), '列表含过期码');
  const created3 = await json('POST', '/api/admin/invites', admin, { maxUses: 1 });
  const code3 = ((await created3.json()) as { invite: { code: string } }).invite.code;
  assert.equal((await json('DELETE', `/api/admin/invites/${code3}`, admin)).status, 200, '吊销邀请码');
  assert.equal((await json('POST', '/api/auth/register', null, { username: 'other2', password: 'Other#123', inviteCode: code3 })).status, 403, '吊销后的码 → 403');
  assert.equal((await json('DELETE', `/api/admin/invites/${code3}`, admin)).status, 404, '重复吊销 → 404');

  // ---- 项目自助管理（v3：/api/projects 人人可建 + uid + 工友）----
  const newbieRelogin = await login('newbie', 'Newbie#789');
  const newbieCookie = newbieRelogin.headers.get('set-cookie')!.split(';')[0];
  const newbieMe2 = (await (await json('GET', '/api/auth/me', newbieCookie)).json()) as {
    user: { uid: string };
  };
  assert.match(newbieMe2.user.uid, /^[A-Z0-9]{8}$/, '用户应带 8 位唯一短 ID');

  // 普通用户自建项目（全局唯一名）
  const projCreated = await json('POST', '/api/projects', newbieCookie, {
    name: '测试项目X',
    description: '描述',
  });
  assert.equal(projCreated.status, 201, '普通用户创建项目');
  const proj = ((await projCreated.json()) as { project: { id: number; name: string } }).project;
  assert.equal((await json('POST', '/api/projects', newbieCookie, { name: '测试项目X' })).status, 409, '重复项目名 → 409');
  assert.equal((await json('POST', '/api/projects', newbieCookie, { name: ' ' })).status, 400, '空项目名 → 400');
  const myList = (await (await json('GET', '/api/projects', newbieCookie)).json()) as {
    projects: Array<{ id: number; role: string }>;
  };
  assert.equal(myList.projects.find((p) => p.id === proj.id)?.role, 'owner', '创建者是所有者');

  // admin 自建项目并按 uid 把 newbie 加为「标注员」
  const adminProj = await json('POST', '/api/projects', admin, { name: '管理项目Y' });
  assert.equal(adminProj.status, 201, '创建项目Y');
  const projY = ((await adminProj.json()) as { project: { id: number } }).project;
  assert.equal((await json('GET', `/api/users/lookup?uid=${newbieMe2.user.uid}`, admin)).status, 200, '按 uid 查找用户');
  assert.equal(
    (await json('POST', `/api/projects/${projY.id}/members`, admin, { uid: newbieMe2.user.uid, role: 'annotator' })).status,
    201,
    '按 uid 添加成员',
  );
  const detail = (await (await json('GET', `/api/projects/${projY.id}`, newbieCookie)).json()) as {
    myRole: string;
    members: Array<{ username: string; role: string }>;
  };
  assert.equal(detail.myRole, 'annotator', 'newbie 在项目Y 为标注员');
  assert.ok(detail.members.some((m) => m.username === 'newbie'), '成员列表含 newbie');
  assert.equal(
    (await json('PATCH', `/api/projects/${projY.id}`, newbieCookie, { name: '改名尝试' })).status,
    403,
    '标注员改名 → 403（带中文原因）',
  );
  const contacts = (await (await json('GET', '/api/contacts', admin)).json()) as {
    contacts: Array<{ username: string }>;
  };
  assert.ok(contacts.contacts.some((c) => c.username === 'newbie'), '按 uid 加成员自动存入工友通讯录');
  assert.equal((await json('POST', `/api/projects/${projY.id}/leave`, newbieCookie)).status, 200, '成员退出项目');
  assert.equal((await json('GET', `/api/projects/${projY.id}`, newbieCookie)).status, 404, '退出后不可见（不暴露存在性）');
  assert.equal((await json('DELETE', `/api/projects/${projY.id}`, admin)).status, 200, '删除空项目');

  // 所有者改名（事务性）+ 删除
  assert.equal((await json('PATCH', `/api/projects/${proj.id}`, newbieCookie, { name: '测试项目Z' })).status, 200, '所有者改名');
  assert.equal((await json('DELETE', `/api/projects/${proj.id}`, newbieCookie)).status, 200, '删除自己的空项目');

  console.log('account.selftest: PASS');
} catch (error) {
  console.error('account.selftest: FAIL');
  console.error(error);
  console.error(logs.join('\n'));
  exitCode = 1;
} finally {
  for (const c of children.reverse()) if (!c.killed) c.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 800));
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}
process.exitCode = exitCode;
