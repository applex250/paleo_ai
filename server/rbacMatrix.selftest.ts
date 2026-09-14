/**
 * 阶段三 RBAC 路由矩阵自测（plan §7.3/§7.4）：跨用户/跨项目隔离。
 *
 * 场景：admin 全可见；alice 属项目A；bob 属项目B。
 * 各自拥有一个训练任务/模型/推理任务（直接插库，不走完整管线）。
 * 断言：list 仅见自己（member）；他人资源 detail/cancel/download 返回 404（不泄露存在性）；
 * 在无权项目下创建任务返回 403。
 *
 * 运行：npm run test:rbac   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-rbac-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30991;
const base = `http://127.0.0.1:${port}`;

// 进程内建库：用户、项目、成员、任务/模型/推理 各两份（alice/bob 各一）。
process.env.DATA_DIR = dataDir;
const { db, closeDb, addProject, addProjectMember } = await import('./db');
const auth = await import('./auth');

const nowIso = () => new Date().toISOString();
const SEED = 'admin:Strong#1:管理员,alice:Strong#2: alice:member,bob:Strong#3:bob:member';
process.env.SEED_USER = SEED;
process.env.ALLOW_DEV_SEED_USERS = ''; // 显式 SEED_USER 即可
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

const ws = (sub: string) => path.join(tempRoot, sub);
// 训练任务（completed，便于只验证可见性/404，cancel 先做权限校验再校验状态）
const insJob = (id: string, owner: number, project: string) =>
  db
    .prepare(
      `INSERT INTO training_jobs
       (id,name,project,config_json,label_map_json,status,stage,progress,created_by,created_at,updated_at,workspace)
       VALUES (?, ?, ?, '{}', '{}', 'completed', 'done', 100, ?, ?, ?, ?)`,
    )
    .run(id, `job-${id}`, project, owner, nowIso(), nowIso(), ws(id));
insJob('job-alice', aliceId, '项目A');
insJob('job-bob', bobId, '项目B');
// 模型（created_by 区分）
const insModel = (id: string, owner: number, trainJob: string) =>
  db
    .prepare(
      `INSERT INTO model_versions
       (id,name,version,training_job_id,model_name,status,deployed,metrics_json,manifest_json,artifact_dir,created_by,created_at)
       VALUES (?, ?, 1, ?, 'cnn', '开发中', 0, '{}', '{}', ?, ?, ?)`,
    )
    .run(id, `model-${id}`, trainJob, ws(id), owner, nowIso());
insModel('model-alice', aliceId, 'job-alice');
insModel('model-bob', bobId, 'job-bob');
// 推理任务（created_by 区分）
const insPred = (id: string, owner: number, modelId: string) =>
  db
    .prepare(
      `INSERT INTO prediction_jobs
       (id,name,model_version_id,status,stage,progress,created_by,created_at,updated_at,workspace,result_json)
       VALUES (?, ?, ?, 'completed', 'done', 100, ?, ?, ?, ?, '{}')`,
    )
    .run(id, `pred-${id}`, modelId, owner, nowIso(), nowIso(), ws(id));
insPred('pred-alice', aliceId, 'model-alice');
insPred('pred-bob', bobId, 'model-bob');
// v3：推理任务可见性经输入数据集所属项目推导，补登记数据集行
const insPredDs = (jobId: string, project: string) =>
  db
    .prepare(
      `INSERT INTO prediction_job_datasets (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
       VALUES (?, 1, 'w', ?, 'h', 's.xlsx')`,
    )
    .run(jobId, project);
insPredDs('pred-alice', '项目A');
insPredDs('pred-bob', '项目B');
// 单井数据（created_by + project 区分）
const insDj = (id: number, owner: number, project: string) =>
  db
    .prepare(
      `INSERT INTO danjing_dataset (id, name, format, size_bytes, created_at, stored_file, status, project, created_by)
       VALUES (?, ?, 'xlsx', 1, ?, ?, 3, ?, ?)`,
    )
    .run(id, `dj-${id}`, nowIso(), `${id}.xlsx`, project, owner);
insDj(1001, aliceId, '项目A');
insDj(1002, bobId, '项目B');
// 地震数据（file_dataset 元数据，§7.2：owner + project 区分）
const insFile = (category: string, filename: string, owner: number, project: string) =>
  db
    .prepare(
      `INSERT INTO file_dataset (category, filename, project, created_by, size_bytes, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    )
    .run(category, filename, project, owner, nowIso());
insFile('dizhen', 'dz-alice.segy', aliceId, '项目A');
insFile('dizhen', 'dz-bob.segy', bobId, '项目B');
// 预设地震标注状态=已完成：HTTP 段断言列表接口透出真实 anno_status（作业总览聚合依赖）。
db.prepare(`UPDATE file_dataset SET anno_status = 3 WHERE filename = 'dz-alice.segy'`).run();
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

  const admin = await login('admin', 'Strong#1');
  const alice = await login('alice', 'Strong#2');
  const bob = await login('bob', 'Strong#3');

  const get = (p: string, cookie: string) =>
    fetch(`${base}${p}`, { headers: { Cookie: cookie } });

  // ---- 训练任务：list / detail / cancel ----
  const aliceJobs = (await (await get('/api/training/jobs', alice)).json()) as {
    jobs: { id: string }[];
  };
  const bobJobs = (await (await get('/api/training/jobs', bob)).json()) as { jobs: { id: string }[] };
  const adminJobs = (await (await get('/api/training/jobs', admin)).json()) as {
    jobs: { id: string }[];
  };
  assert.deepEqual(
    aliceJobs.jobs.map((j) => j.id),
    ['job-alice'],
    'alice 仅见自己项目A 的任务',
  );
  assert.deepEqual(
    bobJobs.jobs.map((j) => j.id),
    ['job-bob'],
    'bob 仅见自己项目B 的任务',
  );
  assert.equal(adminJobs.jobs.length, 2, 'admin 见全部');

  assert.equal((await get('/api/training/jobs/job-bob', alice)).status, 404, 'alice 访问 bob 任务 → 404');
  assert.equal((await get('/api/training/jobs/job-alice', bob)).status, 404, 'bob 访问 alice 任务 → 404');
  assert.equal(
    (await get('/api/training/jobs/job-bob', alice)).status,
    404,
    'alice 访问 bob 任务（404 而非 403，不泄露存在性）',
  );
  // cancel 先做权限校验：跨用户任务的 completed 任务也应 404（而非 409 状态冲突）
  const cancelCross = await fetch(`${base}/api/training/jobs/job-bob/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: alice },
  });
  assert.equal(cancelCross.status, 404, 'alice 取消 bob 任务 → 404');

  // ---- 在无权项目下创建任务 → 403 ----
  const createForeign = await fetch(`${base}/api/training/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: alice },
    body: JSON.stringify({ name: 'x', project: '项目B', datasetIds: [], config: {} }),
  });
  assert.equal(createForeign.status, 404, 'alice 在项目B 创建任务 → 404（v3：非成员不暴露存在性）');

  // ---- 模型：list / detail ----
  const aliceModels = (await (await get('/api/models', alice)).json()) as {
    models: { id: string }[];
  };
  assert.deepEqual(
    aliceModels.models.map((m) => m.id),
    ['model-alice'],
    'alice 仅见自己项目A 的模型',
  );
  assert.equal((await get('/api/models/model-bob', alice)).status, 404, 'alice 访问 bob 模型 → 404');
  assert.equal(
    (await get('/api/models/model-bob/download?file=manifest.json', alice)).status,
    404,
    'alice 下载 bob 模型 → 404',
  );

  // ---- 推理：list / detail ----
  const alicePreds = (await (await get('/api/prediction/jobs', alice)).json()) as {
    jobs: { id: string }[];
  };
  assert.deepEqual(
    alicePreds.jobs.map((j) => j.id),
    ['pred-alice'],
    'alice 仅见自己项目A 的推理任务',
  );
  assert.equal((await get('/api/prediction/jobs/pred-bob', alice)).status, 404, 'alice 访问 bob 推理 → 404');

  // ---- 单井数据：list / 下载 / 删除 ----
  const aliceDs = (await (await get('/api/datasets?key=danjing', alice)).json()) as {
    files: { id: number }[];
  };
  const bobDs = (await (await get('/api/datasets?key=danjing', bob)).json()) as {
    files: { id: number }[];
  };
  assert.deepEqual(
    aliceDs.files.map((f) => f.id),
    [1001],
    'alice 仅见自己项目A 的单井数据',
  );
  assert.deepEqual(
    bobDs.files.map((f) => f.id),
    [1002],
    'bob 仅见自己项目B 的单井数据',
  );
  assert.equal(
    (await get('/api/datasets/danjing/file?id=1002', alice)).status,
    404,
    'alice 下载 bob 单井数据 → 404',
  );
  const delCross = await fetch(`${base}/api/datasets/danjing?id=1002`, {
    method: 'DELETE',
    headers: { Cookie: alice },
  });
  assert.equal(delCross.status, 404, 'alice 删除 bob 单井数据 → 404');
  // 地震数据（file_dataset 元数据，§7.2）：member 仅见所属项目的文件；跨用户下载 → 404。
  const aliceDz = (await (await get('/api/datasets?key=dizhen', alice)).json()) as {
    files: { filename: string; status?: number; statusLabel?: string; sizeBytes?: number }[];
  };
  const bobDz = (await (await get('/api/datasets?key=dizhen', bob)).json()) as {
    files: { filename: string }[];
  };
  assert.deepEqual(
    aliceDz.files.map((f) => f.filename),
    ['dz-alice.segy'],
    'alice 仅见自己项目A 的地震数据',
  );
  assert.deepEqual(
    aliceDz.files.map((f) => f.filename),
    ['dz-alice.segy'],
    'alice 仅见自己项目A 的地震数据',
  );
  // 列表须透出真实 anno_status 与 sizeBytes（作业总览聚合标注进度/数据总量依赖此字段），
  // 防回归为硬编码 status=0。
  assert.equal(aliceDz.files[0].status, 3, '地震列表应透出 anno_status=3（已完成）');
  assert.equal(aliceDz.files[0].statusLabel, '已完成');
  assert.ok((aliceDz.files[0].sizeBytes ?? 0) > 0, '地震列表应包含 sizeBytes（数据总量聚合用）');
  assert.equal(
    (await get('/api/datasets/dizhen/file?name=dz-bob.segy', alice)).status,
    404,
    'alice 下载 bob 地震数据 → 404（不泄露存在性）',
  );

  // ---- 模型/推理 CRUD 跨用户（plan §9）：新增 PATCH/DELETE/batch-delete 同样遵循「无权=404」----
  const patchModelBob = await fetch(`${base}/api/models/model-bob`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', Cookie: alice },
    body: JSON.stringify({ name: 'hack' }),
  });
  assert.equal(patchModelBob.status, 404, 'alice PATCH bob 模型 → 404');
  const delModelBob = await fetch(`${base}/api/models/model-bob`, {
    method: 'DELETE',
    headers: { Cookie: alice },
  });
  assert.equal(delModelBob.status, 404, 'alice DELETE bob 模型 → 404');
  const delPredBob = await fetch(`${base}/api/prediction/jobs/pred-bob`, {
    method: 'DELETE',
    headers: { Cookie: alice },
  });
  assert.equal(delPredBob.status, 404, 'alice DELETE bob 推理 → 404');
  const batchDel = await fetch(`${base}/api/prediction/jobs/batch-delete`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: alice },
    body: JSON.stringify({ ids: ['pred-bob'] }),
  });
  assert.equal(batchDel.status, 200, 'batch-delete 始终 200');
  const batchDelBody = (await batchDel.json()) as { results: Array<{ id: string; ok: boolean }> };
  assert.equal(batchDelBody.results[0]!.ok, false, 'batch-delete 他人任务该项 ok:false');

  console.log('rbacMatrix.selftest: PASS');
} catch (error) {
  console.error('rbacMatrix.selftest: FAIL');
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
