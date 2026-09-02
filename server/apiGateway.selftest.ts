/**
 * 对外推理 API 网关自测：密钥管理、/api/v1 鉴权与校验、用量记录、监控聚合、工作簿合成。
 *
 * 场景：admin + alice(member) + bob(member)；alice 有已上线/未上线模型各一，bob 有已上线模型。
 * 断言：
 *  1. 密钥：创建/列表/删除；无效与已删除密钥分别 401/403。
 *  2. /api/v1/models：RBAC 过滤（member 仅见本人已上线）+ inputSchema 摘要。
 *  3. /api/v1/predict：缺曲线 400、未上线 404、他人模型 403、窗口不足 400、
 *     合法输入 + waitTimeoutSeconds=1 → 202 + jobId（无 Worker，任务保持排队）。
 *  4. /api/v1/predictions/:id：非终态状态载荷；他人任务 404。
 *  5. 会话回退：浏览器 Cookie 可调 /api/v1（在线测试同链路）。
 *  6. 用量记录与监控聚合：401 也落库；admin 可见密钥明细，member 不可见。
 *  7. 合成工作簿：sheet 分类与表头符合 shared/wellWorkbookSchema + Python 展开器约定。
 *
 * 运行：npm run test:api-gateway   （隔离 DATA_DIR，端口 30995，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as XLSX from 'xlsx';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-api-gateway-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30995;
const base = `http://127.0.0.1:${port}`;

process.env.DATA_DIR = dataDir;
const { db, closeDb, addProject, addProjectMember } = await import('./db');
const auth = await import('./auth');

const nowIso = () => new Date().toISOString();
const SEED = 'admin:Strong#1:管理员,alice:Strong#2:工程师A:member,bob:Strong#3:工程师B:member';
process.env.SEED_USER = SEED;
process.env.ALLOW_DEV_SEED_USERS = '';
await auth.bootstrapAuth();
const u = (name: string): number =>
  (db.prepare('SELECT id FROM users WHERE username = ?').get(name) as { id: number }).id;
const aliceId = u('alice');
const bobId = u('bob');
const projA = addProject('项目A', u('admin'));
addProjectMember(projA.id, aliceId, 'member');

// alice：已上线（带真实 manifest 输入结构）+ 未上线；bob：已上线。
const jobsRoot = path.join(dataDir, 'ml', 'jobs');
fs.mkdirSync(jobsRoot, { recursive: true });
const artifact = (id: string): string => {
  const dir = path.join(jobsRoot, `art-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'model.pt'), 'dummy-pt-bytes');
  return dir;
};
const insJob = (id: string, owner: number): void => {
  db.prepare(
    `INSERT INTO training_jobs
     (id,name,project,config_json,label_map_json,status,stage,progress,created_by,created_at,updated_at,workspace)
     VALUES (?, ?, '项目A', '{}', '{}', 'completed', 'done', 100, ?, ?, ?, ?)`,
  ).run(id, `job-${id}`, owner, nowIso(), nowIso(), path.join(jobsRoot, id));
};
insJob('job-alice-dep', aliceId);
insJob('job-alice-nodep', aliceId);
insJob('job-bob-dep', bobId);

const manifestJson = JSON.stringify({
  modelName: 'cnn',
  config: { num_feats: ['GR', 'RT'], window: 8, formation_group: '沙一组' },
  labelNames: { 0: '微相A', 1: '微相B', 2: '微相C' },
  trainingScope: { name: '沙一组' },
});
const insModel = (id: string, owner: number, trainJob: string, deployed: boolean): void => {
  db.prepare(
    `INSERT INTO model_versions
     (id,name,version,training_job_id,model_name,status,deployed,metrics_json,manifest_json,
      artifact_dir,created_by,created_at,tags,notes)
     VALUES (?, ?, 'v1', ?, 'cnn', '已验证', ?, '{"meanAccuracy":0.91,"meanMacroF1":0.88}', ?, ?, ?, ?, '[]', '')`,
  ).run(id, `模型-${id}`, trainJob, deployed ? 1 : 0, manifestJson, artifact(id), owner, nowIso());
};
insModel('model-alice-dep', aliceId, 'job-alice-dep', true);
insModel('model-alice-nodep', aliceId, 'job-alice-nodep', false);
insModel('model-bob-dep', bobId, 'job-bob-dep', true);

closeDb();

// ---- 7. 工作簿合成（纯函数，进程内验证）----
const { buildApiWellWorkbook } = await import('./apiGateway');
const { classifySheetNames } = await import('../shared/wellWorkbookSchema');
const well = {
  name: 'W-1',
  depths: [1000, 1000.125, 1000.25, 1000.375, 1000.5, 1000.625, 1000.75, 1000.875],
  values: Array.from({ length: 8 }, (_, i) => [80 + i, 12 + i]),
  segments: ['段A', '段A', '段A', '段A', '段B', '段B', '段B', '段B'],
  lithologies: ['细砂岩', '细砂岩', '细砂岩', '细砂岩', '泥岩', '泥岩', '泥岩', '泥岩'],
  dMin: 1000,
  dMax: 1000.875,
};
{
  const buf = buildApiWellWorkbook(well, ['GR', 'RT'], '沙一组');
  const wb = XLSX.read(buf, { type: 'buffer' });
  const classified = classifySheetNames(wb.SheetNames);
  for (const cat of ['measuredCurves', 'lithology', 'formation', 'text'] as const) {
    assert.equal(classified.byCategory[cat]?.length, 1, `合成工作簿应恰含一个 ${cat} sheet`);
  }
  const curves = XLSX.utils.sheet_to_json<number[]>(wb.Sheets['测井曲线']!, { header: 1, raw: true });
  assert.deepEqual(curves[0], ['井号', '深度', 'GR', 'RT'], '曲线 sheet 表头应为 井号/深度/曲线列');
  assert.equal(curves.length, 9, '8 行数据 + 表头');
  assert.equal(String(curves[1]![0]), 'W-1', '数据行应带井号');
  const strat = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['地层单位道']!, { header: 1, raw: true });
  assert.equal(String(strat[1]![1]), '组', '地层行道名应为 组');
  assert.equal(String(strat[1]![2]), '沙一组', '地层行层号应为模型地层组');
  assert.equal(Number(strat[1]![3]), 1000, '顶深应为最小深度');
  assert.equal(Number(strat[1]![4]), 1000.875, '底深应为最大深度');
  assert.equal(String(strat[2]![1]), '段', '地层行应保留段道');
  assert.equal(String(strat[2]![2]), '段A', '段区间应保留段名');
  assert.equal(String(strat[3]![2]), '段B', '第二个段区间应保留段名');
  const lith = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['岩性道']!, { header: 1, raw: true });
  assert.equal(String(lith[1]![3]), '细砂岩', '岩性区间应保留岩性');
  assert.equal(String(lith[2]![3]), '泥岩', '第二个岩性区间应保留岩性');
}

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
  const record = (p: string, c: Buffer | string): void => {
    logs.push(
      ...String(c)
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => `[${p}] ${l}`),
    );
  };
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
    return r.headers.get('set-cookie')!.split(';')[0]!;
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
  const json = async <T>(r: Response): Promise<T> => (await r.json()) as T;

  // ---- 1. 未认证 / 无效密钥 ----
  assert.equal((await fetch(`${base}/api/v1/models`)).status, 401, '无凭据应 401');
  assert.equal(
    (await fetch(`${base}/api/v1/models`, { headers: { 'X-API-Key': 'ak_invalid' } })).status,
    401,
    '无效密钥应 401',
  );

  // ---- 2. 密钥创建与列表 ----
  const keyCreate = await json<{ id: number; key: string; keyPrefix: string; notice?: string }>(
    await fetch(`${base}/api/api-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: alice },
      body: JSON.stringify({ name: '生产调用' }),
    }),
  );
  assert.match(keyCreate.key, /^ak_[0-9a-f]{48}$/, '密钥格式 ak_+48hex');
  const adminKeyCreate = await json<{ id: number; key: string }>(
    await fetch(`${base}/api/api-keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Cookie: admin },
      body: JSON.stringify({ name: '运维密钥' }),
    }),
  );
  assert.equal(
    (await fetch(`${base}/api/api-keys`, { method: 'POST', headers: { 'content-type': 'application/json', Cookie: alice }, body: JSON.stringify({ name: '' }) })).status,
    400,
    '空名称应 400',
  );
  const aliceKeys = await json<{ keys: Array<{ id: number; name: string; key: string; callCount: number }> }>(
    await fetch(`${base}/api/api-keys`, { headers: { Cookie: alice } }),
  );
  assert.equal(aliceKeys.keys.length, 1, 'alice 应只见自己的密钥');
  assert.equal(aliceKeys.keys[0]!.name, '生产调用');
  assert.equal(aliceKeys.keys[0]!.key, keyCreate.key, '列表应返回完整密钥，供后续重复复制');

  const aliceKey = keyCreate.key;
  const adminKey = adminKeyCreate.key;
  const withKey = (key: string): Record<string, string> => ({ 'X-API-Key': key });

  // ---- 3. GET /api/v1/models：RBAC + inputSchema ----
  const aliceModels = await json<{
    models: Array<{ id: string; inputSchema: { curves: string[]; categoricalFields: string[]; window: number; formationGroup: string; labels: string[] }; metrics: Record<string, unknown> }>;
  }>(await fetch(`${base}/api/v1/models`, { headers: withKey(aliceKey) }));
  assert.equal(aliceModels.models.length, 1, 'member 密钥仅见本人已上线模型');
  assert.equal(aliceModels.models[0]!.id, 'model-alice-dep');
  assert.deepEqual(aliceModels.models[0]!.inputSchema.curves, ['GR', 'RT'], 'inputSchema.curves 来自 manifest');
  assert.deepEqual(aliceModels.models[0]!.inputSchema.categoricalFields, ['段', '岩性'], 'inputSchema 声明必需的分类特征');
  assert.equal(aliceModels.models[0]!.inputSchema.window, 8);
  assert.equal(aliceModels.models[0]!.inputSchema.formationGroup, '沙一组');
  assert.equal(aliceModels.models[0]!.inputSchema.labels.length, 3);
  const adminModels = await json<{ models: Array<{ id: string }> }>(
    await fetch(`${base}/api/v1/models`, { headers: withKey(adminKey) }),
  );
  assert.equal(adminModels.models.length, 2, 'admin 密钥可见全部已上线模型');

  // ---- 4. POST /api/v1/predict：校验分支 ----
  const predict = (body: unknown, headers: Record<string, string>) =>
    fetch(`${base}/api/v1/predict`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const goodRows = Array.from({ length: 20 }, (_, i) => ({
    深度: 2000 + i * 0.125,
    GR: 80 + (i % 5),
    RT: 10 + (i % 3),
    段: i < 10 ? '段A' : '段B',
    岩性: i < 10 ? '细砂岩' : '泥岩',
  }));
  type Err = { code?: string; error?: string };

  let r = await predict({ modelVersionId: 'model-alice-dep', wells: [{ wellName: 'W1', rows: goodRows.map((x) => ({ 深度: x.深度, GR: x.GR })) }] }, withKey(aliceKey));
  assert.equal(r.status, 400, '缺少 RT 列应 400');
  assert.equal((await json<Err>(r)).code, 'INVALID_INPUT');

  r = await predict({ modelVersionId: 'model-alice-dep', wells: [{ wellName: 'W1', rows: goodRows.map((x) => ({ 深度: x.深度, GR: x.GR, RT: x.RT, 岩性: x.岩性 })) }] }, withKey(aliceKey));
  assert.equal(r.status, 400, '缺少 段 列应 400');
  assert.match(String((await json<Err>(r)).error), /段缺失/);

  r = await predict({ modelVersionId: 'model-alice-dep', wells: [{ wellName: 'W1', rows: goodRows.map((x) => ({ 深度: x.深度, GR: x.GR, RT: x.RT, 段: x.段 })) }] }, withKey(aliceKey));
  assert.equal(r.status, 400, '缺少 岩性 列应 400');
  assert.match(String((await json<Err>(r)).error), /岩性缺失/);

  r = await predict({ modelVersionId: 'model-alice-nodep', wells: [{ wellName: 'W1', rows: goodRows }] }, withKey(aliceKey));
  assert.equal(r.status, 404, '未上线模型应 404');
  assert.equal((await json<Err>(r)).code, 'MODEL_NOT_FOUND');

  r = await predict({ modelVersionId: 'model-bob-dep', wells: [{ wellName: 'W1', rows: goodRows }] }, withKey(aliceKey));
  assert.equal(r.status, 403, '他人模型应 403');
  assert.equal((await json<Err>(r)).code, 'MODEL_FORBIDDEN');

  r = await predict({ modelVersionId: 'model-alice-dep', wells: [{ wellName: 'W1', rows: goodRows.slice(0, 4) }] }, withKey(aliceKey));
  assert.equal(r.status, 400, '窗口不足应 400');

  // ---- 5. 合法输入 → 202（无 Worker，1s 超时后返回轮询信息）----
  r = await predict(
    { modelVersionId: 'model-alice-dep', waitTimeoutSeconds: 1, wells: [{ wellName: 'W1', rows: goodRows }] },
    withKey(aliceKey),
  );
  assert.equal(r.status, 202, '无 Worker 时 1s 等待超时应 202');
  const accepted = await json<{ jobId: string; status: string; pollUrl: string }>(r);
  assert.ok(accepted.jobId, '202 应带 jobId');
  assert.equal(accepted.status, 'queued');
  assert.equal(accepted.pollUrl, `/api/v1/predictions/${accepted.jobId}`);

  // 多井（≥2 口）曾因 prediction_job_datasets 主键冲突触发 500，此处回归覆盖
  r = await predict(
    {
      modelVersionId: 'model-alice-dep', waitTimeoutSeconds: 1,
      wells: [
        { wellName: 'MW-1', rows: goodRows },
        { wellName: 'MW-2', rows: goodRows.slice().reverse().map((row) => ({ ...row, 深度: Number(row.深度) + 500 })) },
      ],
    },
    withKey(aliceKey),
  );
  assert.equal(r.status, 202, '多井合法输入不应 500');
  const multi = await json<{ jobId: string }>(r);
  assert.ok(multi.jobId, '多井 202 应带 jobId');

  // 任务对创建者可见（API 任务进入常规推理列表，name 带 API- 前缀）
  const aliceJobs = await json<{ jobs: Array<{ id: string; name: string }> }>(
    await fetch(`${base}/api/prediction/jobs?limit=10`, { headers: { Cookie: alice } }),
  );
  const apiJob = aliceJobs.jobs.find((j) => j.id === accepted.jobId);
  assert.ok(apiJob, 'API 推理任务应出现在创建者任务列表');
  assert.ok(apiJob!.name.startsWith('API-'), '任务名应带 API- 前缀');

  // ---- 6. GET /api/v1/predictions/:id ----
  r = await fetch(`${base}/api/v1/predictions/${accepted.jobId}`, { headers: withKey(aliceKey) });
  assert.equal(r.status, 200);
  const polled = await json<{ jobId: string; status: string; progress: number }>(r);
  assert.equal(polled.jobId, accepted.jobId);
  assert.equal(polled.status, 'queued');
  assert.equal(
    (await fetch(`${base}/api/v1/predictions/${accepted.jobId}`, { headers: withKey(adminKey) })).status,
    200,
    'admin 密钥可查任意任务',
  );
  assert.equal(
    (await fetch(`${base}/api/v1/predictions/not-exist`, { headers: withKey(aliceKey) })).status,
    404,
  );

  // ---- 7. 会话回退（在线测试同链路）----
  r = await predict({ modelVersionId: 'model-alice-dep', waitTimeoutSeconds: 1, wells: [{ wellName: 'W2', rows: goodRows }] }, { Cookie: alice });
  assert.equal(r.status, 202, '浏览器会话应可调 /api/v1/predict');

  // ---- 8. 删除密钥：前端列表隐藏，但旧密钥立即失效 ----
  const list2 = await json<{ keys: Array<{ id: number; callCount: number }> }>(
    await fetch(`${base}/api/api-keys`, { headers: { Cookie: alice } }),
  );
  assert.ok(list2.keys[0]!.callCount >= 3, '密钥调用计数应随请求增长');
  const deletedId = list2.keys[0]!.id;
  const deleted = await fetch(`${base}/api/api-keys/${deletedId}`, {
    method: 'DELETE',
    headers: { Cookie: alice },
  });
  assert.equal(deleted.status, 200, '本人可删除密钥');
  const listAfterDelete = await json<{ keys: Array<{ id: number }> }>(
    await fetch(`${base}/api/api-keys`, { headers: { Cookie: alice } }),
  );
  assert.ok(!listAfterDelete.keys.some((key) => key.id === deletedId), '删除的密钥不得返回给前端');
  r = await predict({ modelVersionId: 'model-alice-dep', wells: [{ wellName: 'W1', rows: goodRows }] }, withKey(aliceKey));
  assert.equal(r.status, 403, '已删除密钥应 403');
  assert.equal((await json<Err>(r)).code, 'REVOKED_API_KEY');

  // ---- 9. 监控聚合 ----
  const monAdmin = await json<{
    api: {
      totals24h: { calls: number; errors: number; avgLatencyMs: number | null };
      perKey: Array<{ id: number }>;
      recent: Array<{ path: string; keyName?: string; authType: string }>;
      admin: boolean;
    };
    events: Array<{ jobId: string; kind: string }>;
    queues: { prediction: { queued: number } };
  }>(await fetch(`${base}/api/ops/monitoring`, { headers: { Cookie: admin } }));
  assert.ok(monAdmin.api.totals24h.calls >= 12, '用量记录应覆盖全部 /api/v1 请求（含 401/403）');
  assert.ok(monAdmin.api.totals24h.errors >= 4, '失败请求应计入 errors');
  assert.ok(monAdmin.api.admin === true);
  assert.ok(monAdmin.api.perKey.length >= 1, 'admin 可见未删除的密钥明细');
  assert.ok(!monAdmin.api.perKey.some((key) => key.id === deletedId), '已删除密钥不得出现在监控明细');
  assert.ok(
    monAdmin.api.recent.some((x) => x.path === '/api/v1/models' && x.authType === 'none'),
    '401 未认证请求也应留痕',
  );
  assert.ok(monAdmin.events.some((e) => e.kind === 'prediction'), '事件流应包含 API 推理任务事件');
  assert.equal(monAdmin.queues.prediction.queued, 3, '无 Worker 时三个 API 推理任务（单井/多井/会话）应排队中');

  const monAlice = await json<{ api: { perKey: unknown[]; admin: boolean } }>(
    await fetch(`${base}/api/ops/monitoring`, { headers: { Cookie: alice } }),
  );
  assert.equal(monAlice.api.admin, false, 'member 请求应标记非 admin');
  assert.equal(monAlice.api.perKey.length, 0, 'member 不应看到密钥明细');

  console.log('[api-gateway.selftest] 全部断言通过 ✓');
} catch (e) {
  exitCode = 1;
  console.error('[api-gateway.selftest] 失败:', e);
  console.error(logs.join('\n'));
} finally {
  for (const c of children) c.kill();
  await new Promise((r) => setTimeout(r, 500));
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    /* Windows 下文件占用则保留临时目录 */
  }
}
process.exit(exitCode);
