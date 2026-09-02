/**
 * 阶段二推理结果 CRUD 自测（plan §6.9）：删除/批量删除/摘要/队列容量覆盖/列表过滤。
 *
 * 场景：alice 拥有 2 个完成 + 1 个排队推理任务；bob 拥有 1 个完成。
 * 队列容量 kind 扩展（§6.7）用 in-process 函数级断言（隔离、可复现 resourceLimits 手法）。
 *
 * 注：§6.9#7 第二分句「活跃推理→POST 训练→429」与 §6.7「默认 training 仅统计 training_jobs」
 * 冲突；本测试遵循 §6.7（向后兼容），断言活跃推理不阻断默认 training 门。
 *
 * 运行：npm run test:prediction-crud   （隔离 DATA_DIR，端口 30993，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-pred-crud-'));
const dataDir = path.join(tempRoot, 'data01');
const dbPath = path.join(dataDir, 'metadata.db');
const port = 30993;
const base = `http://127.0.0.1:${port}`;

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
addProjectMember(projA.id, aliceId, 'member');

const predsRoot = path.join(dataDir, 'ml', 'predictions');
fs.mkdirSync(predsRoot, { recursive: true });
const ws = (sub: string): string => {
  const dir = path.join(predsRoot, sub);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'dummy.txt'), 'x');
  return dir;
};

// ---- §6.7 队列容量 kind 扩展：in-process 函数级（隔离）----
const { assertQueueCapacity } = await import('./mlCore');
process.env.ML_QUEUE_PER_USER = '1';
process.env.ML_DISK_BUDGET_GB = '0'; // 跳过磁盘预算，聚焦计数逻辑
const insActiveTrain = (id: string) =>
  db
    .prepare(
      `INSERT INTO training_jobs
       (id,name,project,config_json,label_map_json,status,stage,progress,created_by,created_at,updated_at,workspace)
       VALUES (?, 'q','项目A','{}','{}','preprocessing','x',0,?,?,?,'ws')`,
    )
    .run(id, aliceId, nowIso(), nowIso());
const insActivePred = (id: string) =>
  db
    .prepare(
      `INSERT INTO prediction_jobs
       (id,name,model_version_id,status,stage,progress,created_by,created_at,updated_at,workspace)
       VALUES (?, 'q','m','predicting','x',0,?,?,?,'ws')`,
    )
    .run(id, aliceId, nowIso(), nowIso());
// 活跃训练 → prediction 门阻断
insActiveTrain('qt1');
assert.throws(() => assertQueueCapacity(aliceId, undefined, 0, 'prediction'), /每用户最大活跃/);
db.prepare(`DELETE FROM training_jobs WHERE id='qt1'`).run();
// 活跃推理 → prediction 门阻断（统计 training+prediction）
insActivePred('qp1');
assert.throws(() => assertQueueCapacity(aliceId, undefined, 0, 'prediction'), /每用户最大活跃/);
// 活跃推理 → 默认 training 门不阻断（向后兼容：仅统计 training_jobs，§6.7）
assert.doesNotThrow(() => assertQueueCapacity(aliceId, '项目A', 0), '默认 training 门不应统计推理任务');
db.prepare(`DELETE FROM prediction_jobs WHERE id='qp1'`).run();
delete process.env.ML_QUEUE_PER_USER;
delete process.env.ML_DISK_BUDGET_GB;
console.log('[prediction-crud] §6.7 assertQueueCapacity kind 断言通过（in-process）');

// ---- HTTP 灯具：模型 + 数据集 + 推理任务 ----
// 模型（alice 各一）；model-q 的 manifest 为空 → formationGroup='' → 跳过 xlsx 范围校验，便于 429 测试
const insModel = (id: string, owner: number, manifest: string) =>
  db
    .prepare(
      `INSERT INTO model_versions
       (id,name,version,training_job_id,model_name,status,deployed,metrics_json,manifest_json,artifact_dir,created_by,created_at,tags,notes)
       VALUES (?, ?, 1, ?, 'cnn', '开发中', 0, '{}', ?, ?, ?, ?, '[]', '')`,
    )
    .run(id, id, `job-${id}`, manifest, path.join(predsRoot, id), owner, nowIso());
insModel('model-A', aliceId, '{"config":{"formation_group":"G"}}');
insModel('model-B', aliceId, '{"config":{"formation_group":"G"}}');
insModel('model-q', aliceId, '{}');
insModel('model-C', bobId, '{}');

// 单井数据集（alice 项目A）；429 测试用，formationGroup='' 不读 xlsx
db.prepare(
  `INSERT INTO danjing_dataset
     (id, name, format, size_bytes, created_at, stored_file, status, project, created_by, data_usage)
   VALUES (9001, 'dj-q', 'xlsx', 1, ?, '9001.xlsx', 3, '项目A', ?, 'inference')`,
).run(nowIso(), aliceId);

const doneSummary = {
  wellCount: 2,
  rowCount: 10,
  formationGroup: 'G',
  meanConfidence: 0.82,
  classCounts: { 河口坝: 6, 水下分流河道: 4 },
};
const insPred = (
  id: string,
  owner: number,
  modelId: string,
  name: string,
  status: string,
  resultJson: string,
) =>
  db
    .prepare(
      `INSERT INTO prediction_jobs
       (id,name,model_version_id,status,stage,progress,created_by,created_at,updated_at,workspace,result_json)
       VALUES (?, ?, ?, ?, ?, 100, ?, ?, ?, ?, ?)`,
    )
    .run(id, name, modelId, status, status === 'completed' ? 'done' : 'queued', owner, nowIso(), nowIso(), ws(id), resultJson);
insPred('pred-alice-done', aliceId, 'model-A', 'Alpha预测', 'completed', JSON.stringify({ summary: doneSummary }));
insPred('pred-alice-done2', aliceId, 'model-B', 'Bravo预测', 'completed', '{}');
insPred('pred-alice-queued', aliceId, 'model-A', 'Charlie预测', 'queued', '{}');
insPred('pred-bob', bobId, 'model-C', 'Bob预测', 'completed', '{}');
const workerCompleteWs = ws('pred-worker-complete');
const workerResultDir = path.join(workerCompleteWs, 'results');
const workerWorkbookDir = path.join(workerResultDir, 'workbooks');
fs.mkdirSync(workerWorkbookDir, { recursive: true });
const workerCsv = path.join(workerResultDir, 'prediction.csv');
const workerWorkbook = path.join(workerWorkbookDir, '9001.xlsx');
fs.writeFileSync(workerCsv, '井号,深度,预测微相\nW1,1,河道');
fs.writeFileSync(workerWorkbook, 'worker-result-workbook');
db.prepare(
  `INSERT INTO prediction_jobs
   (id,name,model_version_id,status,stage,progress,created_by,created_at,updated_at,
    workspace,worker_id,lease_expires_at)
   VALUES ('pred-worker-complete','Worker完成登记','model-A','predicting','predicting',80,?,?,?,?,?,?)`,
).run(
  aliceId,
  nowIso(),
  nowIso(),
  workerCompleteWs,
  'worker-test',
  new Date(Date.now() + 60_000).toISOString(),
);
db.prepare(
  `INSERT INTO prediction_job_datasets
   (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
   VALUES ('pred-worker-complete', 9001, 'W1', '项目A', 'worker-h', '9001.xlsx')`,
).run();
// pred-alice-done 关联事件 + 数据集（验证三表清理）
db.prepare(
  `INSERT INTO ml_job_events (job_id, kind, event_json, created_at) VALUES (?, 'prediction', '{}', ?)`,
).run('pred-alice-done', nowIso());
db.prepare(
  `INSERT INTO prediction_job_datasets (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
   VALUES (?, 9001, 'W1', '项目A', 'h', 's.xlsx')`,
).run('pred-alice-done');
// 推理展示结果副本：验证列表授权与任务删除时的文件/记录级联。
const editableResultPath = path.join(dataDir, 'danjing', '9101.xlsx');
fs.mkdirSync(path.dirname(editableResultPath), { recursive: true });
fs.writeFileSync(editableResultPath, 'editable-result');
db.prepare(
  `INSERT INTO danjing_dataset
     (id, name, format, size_bytes, created_at, stored_file, status, project, created_by,
      data_usage, source_job_id, source_dataset_id)
   VALUES (9101, 'W1', 'xlsx', 15, ?, '9101.xlsx', 3, '项目A', ?,
           'prediction_result', 'pred-alice-done', 9001)`,
).run(nowIso(), aliceId);

closeDb();

let exitCode = 0;
const children: ChildProcess[] = [];
const logs: string[] = [];
try {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    // ML_QUEUE_PER_USER=1：alice 已有 pred-alice-queued（活跃）→ POST 推理触发 429
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      SEED_USER: SEED,
      ML_QUEUE_PER_USER: '1',
      ML_INTERNAL_TOKEN: 'prediction-display-test-token',
    },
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
  const get = (p: string, cookie: string) => fetch(`${base}${p}`, { headers: { Cookie: cookie } });
  const jerr = (r: Response): Promise<{ error?: string; code?: string }> =>
    r.json() as Promise<{ error?: string; code?: string }>;
  const del = (id: string, cookie: string) =>
    fetch(`${base}/api/prediction/jobs/${id}`, { method: 'DELETE', headers: { Cookie: cookie } });
  const batchDel = (ids: unknown, cookie: string) =>
    fetch(`${base}/api/prediction/jobs/batch-delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ids }),
    });
  type JobList = { jobs: Array<{ id: string; name: string }>; total: number };
  const list = (query: Record<string, string>, cookie: string) =>
    fetch(`${base}/api/prediction/jobs?${new URLSearchParams(query).toString()}`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json() as Promise<JobList>);

  // Worker complete 无需启动 Python Worker：直接验证结果工作簿登记成可编辑单井文件。
  const completedByWorker = await fetch(
    `${base}/api/internal/ml/jobs/pred-worker-complete/complete`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-ML-Token': 'prediction-display-test-token',
      },
      body: JSON.stringify({
        workerId: 'worker-test',
        result: {
          resultCsv: workerCsv,
          workbooks: [workerWorkbook],
          summary: { wellCount: 1, rowCount: 1 },
        },
      }),
    },
  );
  assert.equal(completedByWorker.status, 200, await completedByWorker.text());
  const workerDisplay = await get('/api/prediction/results', alice);
  const workerDisplayBody = (await workerDisplay.json()) as { results: Array<{ id: number; jobId: string }> };
  const registeredWorkerResult = workerDisplayBody.results.find((item) => item.jobId === 'pred-worker-complete');
  assert.ok(registeredWorkerResult, 'Worker complete 应登记推理展示结果');
  const registeredDownload = await get(
    `/api/datasets/danjing/file?id=${registeredWorkerResult.id}`,
    alice,
  );
  assert.equal(registeredDownload.status, 200, '登记结果应可供预览/编辑器读取');
  assert.equal((await del('pred-worker-complete', alice)).status, 200, '登记结果任务可删除');

  // ---- 8. 列表过滤（baseline 稳定）----
  const all = await list({}, alice);
  assert.equal(all.total, 3, 'alice 应见 3 个推理任务（Alpha/Bravo/Charlie）');
  const qHit = await list({ q: 'Alpha' }, alice);
  assert.equal(qHit.total, 1);
  assert.equal(qHit.jobs[0]!.name, 'Alpha预测');
  const byStatus = await list({ status: 'completed' }, alice);
  assert.equal(byStatus.total, 2, 'status=completed 命中 2 个');
  assert.deepEqual(
    byStatus.jobs.map((j) => j.name).sort(),
    ['Alpha预测', 'Bravo预测'],
  );
  const byModel = await list({ modelVersionId: 'model-A' }, alice);
  assert.equal(byModel.total, 2, 'modelVersionId=model-A 命中 2 个');
  assert.deepEqual(
    byModel.jobs.map((j) => j.name).sort(),
    ['Alpha预测', 'Charlie预测'],
  );

  const displayResults = await get('/api/prediction/results', alice);
  assert.equal(displayResults.status, 200);
  const displayBody = (await displayResults.json()) as { results: Array<{ id: number; jobId: string }> };
  assert.equal(displayBody.results.length, 1, '推理展示仅返回有权访问的已登记结果');
  assert.equal(displayBody.results[0]!.id, 9101);
  assert.equal(displayBody.results[0]!.jobId, 'pred-alice-done');

  // ---- 6. summary ----
  const sumOk = await get('/api/prediction/jobs/pred-alice-done/summary', alice);
  assert.equal(sumOk.status, 200);
  const sumBody = (await sumOk.json()) as { summary: { wellCount: number } };
  assert.equal(sumBody.summary.wellCount, 2, 'summary 返回 wellCount');
  const sumQueued = await get('/api/prediction/jobs/pred-alice-queued/summary', alice);
  assert.equal(sumQueued.status, 404);
  assert.equal((await jerr(sumQueued)).error, '结果摘要不存在');
  const sumBob = await get('/api/prediction/jobs/pred-bob/summary', alice);
  assert.equal(sumBob.status, 404);
  assert.equal((await jerr(sumBob)).error, '任务不存在');

  // ---- 1. DELETE 完成任务 → 200；三表清零；workspace 消失 ----
  const doneWs = path.join(predsRoot, 'pred-alice-done');
  assert.equal(fs.existsSync(doneWs), true, '删除前 workspace 应存在');
  const dOk = await del('pred-alice-done', alice);
  assert.equal(dOk.status, 200, `DELETE 完成任务应 200（got ${dOk.status}）`);
  assert.deepEqual(await dOk.json(), { ok: true });
  assert.equal(fs.existsSync(doneWs), false, 'workspace 目录应消失');
  assert.equal(fs.existsSync(editableResultPath), false, '推理展示结果副本应随任务删除');
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  const cnt = (sql: string, param: string | number) =>
    (ro.prepare(sql).get(param) as { n: number }).n;
  assert.equal(cnt('SELECT COUNT(*) AS n FROM prediction_jobs WHERE id=?', 'pred-alice-done'), 0, 'prediction_jobs 行清零');
  assert.equal(cnt('SELECT COUNT(*) AS n FROM prediction_job_datasets WHERE job_id=?', 'pred-alice-done'), 0, 'prediction_job_datasets 行清零');
  assert.equal(cnt('SELECT COUNT(*) AS n FROM ml_job_events WHERE job_id=?', 'pred-alice-done'), 0, 'ml_job_events 行清零');
  assert.equal(cnt('SELECT COUNT(*) AS n FROM danjing_dataset WHERE source_job_id=?', 'pred-alice-done'), 0, '推理展示结果行清零');
  ro.close();

  // ---- 2. DELETE queued → 409 JOB_ACTIVE ----
  const dQueued = await del('pred-alice-queued', alice);
  assert.equal(dQueued.status, 409);
  assert.equal((await jerr(dQueued)).code, 'JOB_ACTIVE');

  // ---- 3. alice DELETE bob → 404 ----
  const dBob = await del('pred-bob', alice);
  assert.equal(dBob.status, 404);

  // ---- 4. batch-delete [完成, queued, bob的] ----
  const bRes = await batchDel(['pred-alice-done2', 'pred-alice-queued', 'pred-bob'], alice);
  assert.equal(bRes.status, 200, 'batch-delete 始终 200');
  const bBody = (await bRes.json()) as {
    results: Array<{ id: string; ok: boolean; code?: string; error?: string }>;
  };
  const byId = Object.fromEntries(bBody.results.map((r) => [r.id, r]));
  assert.equal(byId['pred-alice-done2']!.ok, true, '完成任务应删除成功');
  assert.equal(byId['pred-alice-queued']!.ok, false, 'queued 应失败');
  assert.equal(byId['pred-alice-queued']!.code, 'JOB_ACTIVE');
  assert.equal(byId['pred-bob']!.ok, false, '他人任务应失败');
  assert.equal(byId['pred-bob']!.error, '任务不存在');

  // ---- 5. batch-delete 非法 ids ----
  assert.equal((await batchDel('notarray', alice)).status, 400, '非数组 → 400');
  assert.equal((await batchDel([], alice)).status, 400, '空数组 → 400');
  assert.equal(
    (await batchDel(Array.from({ length: 101 }, (_, i) => `id${i}`), alice)).status,
    400,
    '101 个 → 400',
  );

  // ---- 7. 队列容量 HTTP：alice 已有活跃推理（pred-alice-queued）+ perUser=1 → POST 推理 429 ----
  const createPred = await fetch(`${base}/api/prediction/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Cookie: alice },
    body: JSON.stringify({ name: 'q', modelVersionId: 'model-q', datasetIds: [9001] }),
  });
  assert.equal(createPred.status, 429, `活跃推理已满 perUser → POST 推理应 429（got ${createPred.status}）`);

  // ---- 无 cookie → 401 ----
  assert.equal(
    (await fetch(`${base}/api/prediction/jobs/pred-alice-queued`, { method: 'DELETE' })).status,
    401,
    '无 cookie DELETE → 401',
  );

  console.log('predictionCrud.selftest: PASS');
} catch (error) {
  console.error('predictionCrud.selftest: FAIL');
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
