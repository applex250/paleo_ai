/**
 * 阶段三 RBAC 基础自测（plan §7.2）：迁移、角色分配、项目成员、授权范围辅助。
 *
 * 运行：npm run test:authz   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-authz-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

const dbModule = await import('./db');
const auth = await import('./auth');
const authz = await import('./authz');

const { db, closeDb, listProjects, findProjectByName, addProject, addProjectMember, listProjectsForUser } =
  dbModule;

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

const tableCols = (table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

const userBy = (username: string): { id: number; role: string } =>
  db.prepare('SELECT id, role FROM users WHERE username = ?').get(username) as {
    id: number;
    role: string;
  };

let exitCode = 0;
try {
  // ---- 1. 迁移：表/列存在 ----
  assert.ok(tableCols('users').includes('role'), 'users.role 应存在');
  assert.ok(tableCols('danjing_dataset').includes('created_by'), 'danjing_dataset.created_by 应存在');
  assert.ok(listProjects().some((p) => p.name === '默认项目'), '应存在「默认项目」');

  // ---- 2. 角色分配：bootstrapAuth + ALLOW_DEV_SEED_USERS ----
  db.prepare('DELETE FROM users').run();
  setEnv({ NODE_ENV: undefined, ALLOW_DEV_SEED_USERS: 'true', SEED_USER: undefined });
  await auth.bootstrapAuth();
  restoreEnv();
  assert.equal(userBy('admin').role, 'admin', '默认 admin 应为 admin 角色');
  for (const u of ['user1', 'user2', 'user3', 'user4', 'user5']) {
    assert.equal(userBy(u).role, 'member', `${u} 应为 member 角色`);
  }
  // 显式 SEED_USER 默认 admin；显式 member 可第 4 段指定
  db.prepare('DELETE FROM users').run();
  setEnv({ ALLOW_DEV_SEED_USERS: undefined, SEED_USER: 'boss:Strong#1:负责人,staff:Strong#2:员工:member' });
  await auth.bootstrapAuth();
  restoreEnv();
  assert.equal(userBy('boss').role, 'admin', '显式 SEED_USER 默认 admin');
  assert.equal(userBy('staff').role, 'member', '显式 SEED_USER 第 4 段可指定 member');
  console.log('[authz] 迁移 + 角色分配 OK');

  // ---- 3. 项目成员 + 授权范围辅助 ----
  const adminId = userBy('boss').id;
  const memberId = userBy('staff').id;
  const projA = addProject('项目A', adminId);
  addProjectMember(projA.id, memberId, 'annotator');
  assert.ok(listProjectsForUser(memberId).includes('项目A'), 'staff 应为项目A 成员');
  assert.ok(!listProjectsForUser(memberId).includes('项目B'), 'staff 不是项目B 成员');
  assert.ok(findProjectByName('项目A') !== null);

  // admin 范围 = 全部
  const adminScope = authz.resolveProjectScope(adminId);
  assert.equal(adminScope.admin, true);
  assert.equal(authz.canAccessProject(adminScope, '任意项目'), true);
  assert.deepEqual(authz.projectScopeClause(adminScope), { sql: '', params: [] });

  // member 范围 = 所属项目（成员资格 → 角色）
  const memberScope = authz.resolveProjectScope(memberId);
  assert.equal(memberScope.admin, false);
  assert.deepEqual(memberScope.projects, ['项目A']);
  assert.equal(memberScope.memberships.get('项目A'), 'annotator', 'staff 在项目A 应为标注员');
  assert.equal(authz.canAccessProject(memberScope, '项目A'), true);
  assert.equal(authz.canAccessProject(memberScope, '项目B'), false);
  const clause = authz.projectScopeClause(memberScope);
  assert.match(clause.sql, /project IN \(\?\)/, 'member 应生成成员资格过滤（不再含 created_by）');
  assert.deepEqual(clause.params, ['项目A']);

  // 角色门槛：annotator 不能过 maintainer 校验，能过 annotator 校验；非成员 404。
  const deniedMaintainer = authz.checkProjectRole(memberScope, '项目A', 'maintainer');
  assert.equal(deniedMaintainer?.status, 403, 'annotator 请求可编辑操作应 403');
  assert.match(deniedMaintainer!.error, /可编辑/, '403 应带中文角色原因');
  assert.equal(authz.checkProjectRole(memberScope, '项目A', 'annotator'), null);
  assert.equal(authz.checkProjectRole(memberScope, '项目B', 'annotator')?.status, 404, '非成员应 404');

  // 无任何成员资格：恒假过滤片段
  db.prepare(
    `INSERT INTO users (username, password_hash, display_name, created_at, role, disabled, uid)
     VALUES ('guest', 'x:y', '访客', ?, 'member', 0, 'GUEST0001')`,
  ).run(new Date().toISOString());
  const guest = userBy('guest');
  const outsiderScope = authz.resolveProjectScope(guest.id);
  assert.equal(outsiderScope.admin, false);
  assert.deepEqual(authz.projectScopeClause(outsiderScope), { sql: ' AND 0', params: [] });
  assert.equal(authz.canAccessProject(outsiderScope, '项目A'), false);

  // uid：每个存量用户都有唯一短 ID
  const uidRows = db.prepare('SELECT uid FROM users WHERE uid IS NULL OR TRIM(uid) = \'\'').all() as unknown[];
  assert.equal(uidRows.length, 0, '所有用户都应有 uid');
  const uidCount = (db.prepare('SELECT COUNT(DISTINCT uid) AS c FROM users').get() as { c: number }).c;
  const userCount = (db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number }).c;
  assert.equal(uidCount, userCount, 'uid 应全平台唯一');
  console.log('[authz] 项目成员 + 授权范围 OK');

  console.log('authz.selftest: PASS');
} catch (error) {
  console.error('authz.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  restoreEnv();
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  // Windows 下 SQLite 句柄释放有延迟，重试清理
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
process.exitCode = exitCode;
