/**
 * 阶段一模型 CRUD 自测（plan §5.6）：PATCH/保护式 DELETE/列表过滤。
 *
 * 场景：admin 全可见；alice 拥有 4 个模型（PATCH/DELETE/被引用/已上线 各一）；bob 拥有 1 个。
 * 断言：见 plan §5.6（9 组）。
 *
 * 运行：npm run test:model-crud   （隔离 DATA_DIR，端口 30992，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-model-crud-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30992;
const base = `http://127.0.0.1:${port}`;

// 进程内建库：用户、项目、训练任务+指标、模型（artifact_dir 指向真实临时目录，含 model.pt）、推理引用。
process.env.DATA_DIR = dataDir;
const { db, closeDb, addProject, addProjectMember } = await import('./db');
const auth = await import('./auth');

const nowIso = () => new Date().toISOString();
const SEED = 'admin:Strong#1:管理员,alice:Strong#2: alice:member,bob:Strong#3:bob:member';
process.env.SEED_USER = SEED;
process.env.ALLOW_DEV_SEED_USERS = '';
await auth.bootstrapAuth();
const u = (name: string) =>
  (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
const adminId = u('admin');
const aliceId = u('alice');
const bobId = u('bob');
const projA = addProject('项目A', adminId);
const projB = addProject('项目B', adminId);
addProjectMember(projA.id, aliceId, 'member');
addProjectMember(projB.id, bobId, 'member');

const jobsRoot = path.join(dataDir, 'ml', 'jobs');
fs.mkdirSync(jobsRoot, { recursive: true });
// artifact_dir 必须位于 TRAINING_ROOT（data01/ml/jobs）之下，DELETE 才会真正回收磁盘。
const artifact = (id: string): string => {
  const dir = path.join(jobsRoot, `art-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'model.pt'), 'dummy-pt-bytes');
  return dir;
};

const insJob = (id: string, owner: number, project: string) =>
  db
    .prepare(
      `INSERT INTO training_jobs
       (id,name,project,config_json,label_map_json,status,stage,progress,created_by,created_at,updated_at,workspace)
       VALUES (?, ?, ?, '{}', '{}', 'completed', 'done', 100, ?, ?, ?, ?)`,
    )
    .run(id, `job-${id}`, project, owner, nowIso(), nowIso(), path.join(jobsRoot, id));
insJob('job-alice', aliceId, '项目A');
insJob('job-deployed', aliceId, '项目A');
insJob('job-referenced', aliceId, '项目A');
insJob('job-delete', aliceId, '项目A');
insJob('job-bob', bobId, '项目B');

// 训练指标 + 任务事件：DELETE 模型后须随训练任务级联删除
db.prepare(
  `INSERT INTO ml_job_events (job_id, kind, event_json, created_at) VALUES ('job-delete', 'training', '{}', ?)`,
).run(nowIso());
const insMetric = (jobId: string) =>
  db
    .prepare(
      `INSERT INTO training_metrics (job_id, scope, fold_index, well_name, epoch, metrics_json, created_at)
       VALUES (?, 'fold', 0, 'W1', 1, '{"macro_f1":0.5}', ?)`,
    )
    .run(jobId, nowIso());
insMetric('job-alice');
insMetric('job-delete');

const insModel = (
  id: string,
  owner: number,
  trainJob: string,
  name: string,
  status: string,
  deployed: boolean,
  tags: string[],
  notes: string,
) =>
  db
    .prepare(
      `INSERT INTO model_versions
       (id,name,version,training_job_id,model_name,status,deployed,metrics_json,manifest_json,artifact_dir,created_by,created_at,tags,notes)
       VALUES (?, ?, 1, ?, 'cnn', ?, ?, '{}', '{}', ?, ?, ?, ?, ?)`,
    )
    .run(id, name, trainJob, status, deployed ? 1 : 0, artifact(id), owner, nowIso(), JSON.stringify(tags), notes);
insModel('model-alice', aliceId, 'job-alice', 'Alpha', '开发中', false, ['标签A'], '');
insModel('model-deployed', aliceId, 'job-deployed', 'Bravo', '已验证', true, ['部署'], '已上线模型');
insModel('model-referenced', aliceId, 'job-referenced', 'Charlie', '开发中', false, ['实验'], '');
insModel('model-delete', aliceId, 'job-delete', 'Delta', '开发中', false, [], '');
insModel('model-bob', bobId, 'job-bob', 'BobM', '开发中', false, [], '');

// model-referenced 被一条推理结果引用
db.prepare(
  `INSERT INTO prediction_jobs
   (id,name,model_version_id,status,stage,progress,created_by,created_at,updated_at,workspace,result_json)
   VALUES (?, 'pred-ref', ?, 'completed', 'done', 100, ?, ?, ?, ?, '{}')`,
).run('pred-ref', 'model-referenced', aliceId, nowIso(), nowIso(), path.join(dataDir, 'ml', 'predictions', 'pred-ref'));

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
  const login = async (username: string, password: string): Promise<string> => {
    const r = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(r.status, 200, `${username} login failed`);
    return r.headers.get('set-cookie')!.split(';')[0];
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
    'server boot',
  );

  const alice = await login('alice', 'Strong#2');
  const admin = await login('admin', 'Strong#1');

  const get = (p: string, cookie: string) => fetch(`${base}${p}`, { headers: { Cookie: cookie } });
  const list = (query: Record<string, string>, cookie: string) =>
    fetch(`${base}/api/models?${new URLSearchParams(query).toString()}`, { headers: { Cookie: cookie } }).then((r) =>
      r.json() as Promise<{ models: Array<Record<string, unknown>>; total: number; limit: number; offset: number }>,
    );
  const patch = (id: string, body: unknown, cookie: string) =>
    fetch(`${base}/api/models/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
  const del = (id: string, cookie: string) =>
    fetch(`${base}/api/models/${id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  type ErrBody = { code?: string; references?: number; error?: string };
  const errBody = (r: Response): Promise<ErrBody> => r.json() as Promise<ErrBody>;

  // ---- 8. 列表过滤（在变异前先做，baseline 稳定）----
  const all = await list({}, alice);
  assert.equal(all.total, 4, 'alice 应见 4 个模型（Alpha/Bravo/Charlie/Delta）');
  assert.ok(Array.isArray(all.models[0]!.tags), '列表模型应暴露 tags 数组');
  assert.equal(typeof all.models[0]!.notes, 'string', '列表模型应暴露 notes 字符串');

  const qHit = await list({ q: 'Bravo' }, alice);
  assert.equal(qHit.total, 1, 'q=Bravo 命中 1 个');
  assert.equal(qHit.models[0]!.name, 'Bravo');
  const qMiss = await list({ q: 'zzznotexist' }, alice);
  assert.equal(qMiss.total, 0, 'q=zzznotexist 不命中');

  const byStatus = await list({ status: '已验证' }, alice);
  assert.equal(byStatus.total, 1, 'status=已验证 命中 1 个');
  assert.equal(byStatus.models[0]!.name, 'Bravo');

  const byDeployed = await list({ deployed: '1' }, alice);
  assert.equal(byDeployed.total, 1, 'deployed=1 命中 1 个');
  assert.equal(byDeployed.models[0]!.name, 'Bravo');

  const byTag = await list({ tag: '实验' }, alice);
  assert.equal(byTag.total, 1, 'tag=实验 命中 1 个');
  assert.equal(byTag.models[0]!.name, 'Charlie');

  const sorted = await list({ sort: 'name', order: 'asc' }, alice);
  assert.deepEqual(
    sorted.models.map((m) => m.name),
    ['Alpha', 'Bravo', 'Charlie', 'Delta'],
    'sort=name&order=asc 顺序正确',
  );

  // admin 见全部 5 个
  const adminAll = await list({}, admin);
  assert.equal(adminAll.total, 5, 'admin 见全部 5 个模型');

  // ---- 1. PATCH 重命名 + 备注 + 标签；deployed 切换 ----
  const r1 = await patch('model-alice', { name: 'Alpha改', notes: '测试备注', tags: ['新标签', '另一'] }, alice);
  assert.equal(r1.status, 200, `PATCH 重命名应 200（got ${r1.status}）`);
  const r1b = (await r1.json()) as { model: Record<string, unknown> };
  assert.equal(r1b.model.name, 'Alpha改');
  assert.equal(r1b.model.notes, '测试备注');
  assert.deepEqual(r1b.model.tags, ['新标签', '另一']);
  const detail = (await (await get('/api/models/model-alice', alice)).json()) as { model: Record<string, unknown> };
  assert.equal(detail.model.name, 'Alpha改', 'GET 详情可见新名称');
  assert.equal(detail.model.notes, '测试备注', 'GET 详情可见新备注');
  assert.deepEqual(detail.model.tags, ['新标签', '另一'], 'GET 详情可见新标签');
  const r1c = await patch('model-alice', { deployed: true }, alice);
  assert.equal(r1c.status, 200, 'PATCH deployed 应 200');
  const r1d = (await (await get('/api/models/model-alice', alice)).json()) as { model: Record<string, unknown> };
  assert.equal(r1d.model.deployed, true, 'deployed 切换生效');

  // ---- 2. PATCH 非法输入 ----
  const badStatus = await patch('model-alice', { status: '无效状态' }, alice);
  assert.equal(badStatus.status, 400);
  assert.equal((await errBody(badStatus)).code, 'INVALID_STATUS');
  const empty = await patch('model-alice', {}, alice);
  assert.equal(empty.status, 400);
  assert.equal((await errBody(empty)).code, 'EMPTY_PATCH');
  const tooManyTags = await patch('model-alice', { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, alice);
  assert.equal(tooManyTags.status, 400);
  assert.equal((await errBody(tooManyTags)).code, 'INVALID_TAGS');

  // ---- 3. alice PATCH bob 的模型 → 404 ----
  const crossPatch = await patch('model-bob', { name: 'hack' }, alice);
  assert.equal(crossPatch.status, 404, 'alice PATCH bob 模型 → 404');

  // ---- 4. DELETE 已上线模型 → 409 MODEL_DEPLOYED ----
  const dDeployed = await del('model-deployed', alice);
  assert.equal(dDeployed.status, 409);
  assert.equal((await errBody(dDeployed)).code, 'MODEL_DEPLOYED');

  // ---- 5. DELETE 被引用模型 → 409 MODEL_REFERENCED references=1 ----
  const dRef = await del('model-referenced', alice);
  assert.equal(dRef.status, 409);
  const dRefBody = await errBody(dRef);
  assert.equal(dRefBody.code, 'MODEL_REFERENCED');
  assert.equal(dRefBody.references, 1);

  // ---- 6. DELETE 成功路径（级联删除对应训练任务/训练队列记录）----
  const deltaDir = path.join(jobsRoot, 'art-model-delete');
  assert.equal(fs.existsSync(deltaDir), true, '删除前 artifact 目录应存在');
  const dOk = await del('model-delete', alice);
  assert.equal(dOk.status, 200, `DELETE 成功应 200（got ${dOk.status}）`);
  const dOkBody = (await dOk.json()) as { ok: boolean; deletedTrainingJobId: string | null };
  assert.equal(dOkBody.ok, true);
  assert.equal(dOkBody.deletedTrainingJobId, 'job-delete', '响应应带回被级联删除的训练任务 id');
  assert.equal((await get('/api/models/model-delete', alice)).status, 404, '模型 DB 行应消失');
  assert.equal(fs.existsSync(deltaDir), false, 'artifact 目录应被删除');
  // 训练队列同步删除：任务详情 → 404；列表不再包含该任务
  assert.equal(
    (await get('/api/training/jobs/job-delete', alice)).status,
    404,
    '对应训练任务行应级联删除',
  );
  const jobsList = (await (await get('/api/training/jobs?limit=500', alice)).json()) as {
    jobs: Array<{ id: string }>;
  };
  assert.ok(
    !jobsList.jobs.some((j) => j.id === 'job-delete'),
    '训练队列列表不再包含 job-delete',
  );
  // 卫星数据级联清零：metrics / events（只读连接直查库）
  const ro = new DatabaseSync(path.join(dataDir, 'metadata.db'), { readOnly: true });
  const cnt = (sql: string, p: string) => (ro.prepare(sql).get(p) as { n: number }).n;
  assert.equal(cnt('SELECT COUNT(*) AS n FROM training_metrics WHERE job_id = ?', 'job-delete'), 0, '训练指标应级联删除');
  assert.equal(cnt('SELECT COUNT(*) AS n FROM ml_job_events WHERE job_id = ?', 'job-delete'), 0, '任务事件应级联删除');
  assert.equal(cnt('SELECT COUNT(*) AS n FROM training_job_datasets WHERE job_id = ?', 'job-delete'), 0, '任务数据集引用应级联删除');
  ro.close();

  // ---- 7. alice DELETE bob 的模型 → 404 ----
  const crossDel = await del('model-bob', alice);
  assert.equal(crossDel.status, 404, 'alice DELETE bob 模型 → 404');

  // ---- 9. 未带 cookie → 401 ----
  const noCookiePatch = await fetch(`${base}/api/models/model-alice`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x' }),
  });
  assert.equal(noCookiePatch.status, 401, '无 cookie PATCH → 401');
  const noCookieDel = await fetch(`${base}/api/models/model-alice`, { method: 'DELETE' });
  assert.equal(noCookieDel.status, 401, '无 cookie DELETE → 401');

  console.log('modelCrud.selftest: PASS');
} catch (error) {
  console.error('modelCrud.selftest: FAIL');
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
