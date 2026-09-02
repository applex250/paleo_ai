/**
 * 单井 ML 全链路自测（使用隔离 DATA_DIR，不接触 data01/ 业务数据）。
 *
 * 运行：npm run test:ml-flow
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-ml-flow-'));
const dataDir = path.join(tempRoot, 'data01');
const fakeRoot = path.join(tempRoot, 'fake-source');
const port = 30991;
const token = 'ml-flow-selftest-token';
const base = `http://127.0.0.1:${port}`;
const logs: string[] = [];
const children: ChildProcess[] = [];

const sha256 = (file: string): string =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const record = (prefix: string, chunk: Buffer | string): void => {
  const lines = String(chunk)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => `[${prefix}] ${line}`);
  logs.push(...lines);
  if (logs.length > 160) logs.splice(0, logs.length - 160);
};

const waitFor = async (
  fn: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`${label} timeout\n${logs.join('\n')}`);
};

const request = async (
  url: string,
  init: RequestInit = {},
  cookie = '',
): Promise<Response> =>
  fetch(base + url, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(init.headers ?? {}),
    },
  });

let cookie = '';
try {
  fs.mkdirSync(fakeRoot, { recursive: true });
  const generated = spawnSync('python', ['-m', 'src.scripts.make_fake_wells'], {
    cwd: fakeRoot,
    env: { ...process.env, PYTHONPATH: path.join(repo, 'ml') },
    encoding: 'utf8',
  });
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);

  process.env.DATA_DIR = dataDir;
  const { db, importDanjing, closeDb } = await import('./db');
  const sourceFiles = ['FAKE-A1.xlsx', 'FAKE-B2.xlsx', 'FAKE-C3.xlsx'].map((name) =>
    path.join(fakeRoot, 'data', 'raw_xlsx', name),
  );
  const datasetIds: number[] = [];
  const inferenceDatasetIds: number[] = [];
  for (const source of sourceFiles) {
    const imported = importDanjing(fs.readFileSync(source), path.basename(source, '.xlsx'), 'SMOKE');
    db.prepare('UPDATE danjing_dataset SET status=3 WHERE id=?').run(imported.id);
    datasetIds.push(imported.id);
    const inference = importDanjing(
      fs.readFileSync(source),
      path.basename(source, '.xlsx'),
      'SMOKE',
      null,
      { dataUsage: 'inference' },
    );
    inferenceDatasetIds.push(inference.id);
  }
  closeDb();
  const sourcePath = path.join(dataDir, 'danjing', `${datasetIds[0]}.xlsx`);
  const sourceBytes = fs.readFileSync(sourcePath);
  const sourceHash = sha256(sourcePath);

  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      PORT: String(port),
      ML_INTERNAL_TOKEN: token,
      SEED_USER: 'admin:changeme123:管理员',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  server.stdout?.on('data', (chunk) => record('server', chunk));
  server.stderr?.on('data', (chunk) => record('server-err', chunk));

  await waitFor(async () => {
    try {
      const response = await fetch(`${base}/api/auth/me`);
      return response.status === 401;
    } catch {
      return false;
    }
  }, 20_000, 'server start');

  const login = await request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'changeme123' }),
  });
  assert.equal(login.status, 200, await login.text());
  cookie = login.headers.get('set-cookie')?.split(';')[0] ?? '';
  assert.ok(cookie, 'login cookie missing');

  const worker = spawn('python', ['ml/worker.py'], {
    cwd: repo,
    env: {
      ...process.env,
      PYTHONPATH: path.join(repo, 'ml'),
      ML_PLATFORM_URL: base,
      ML_INTERNAL_TOKEN: token,
      ML_WORKER_ID: 'selftest-worker',
      ML_POLL_SECONDS: '0.3',
      ML_HEARTBEAT_SECONDS: '0.5',
      ML_CUDA_MEMORY_FRACTION: '0.8',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(worker);
  worker.stdout?.on('data', (chunk) => record('worker', chunk));
  worker.stderr?.on('data', (chunk) => record('worker-err', chunk));

  const config = {
    formationGroup: '恩平组',
    modelName: 'cnn',
    numFeats: ['GR'],
    epochs: 1,
    batchSize: 32,
    window: 128,
    stride: 64,
    seed: 49,
    device: process.env.ML_FLOW_DEVICE === 'cpu' ? 'cpu' : 'cuda',
    useLithSegFeatures: true,
    useClassWeights: false,
    lossMode: 'cls',
    lr: 0.002,
    weightDecay: 0.0001,
    lambdaMap: 0.05,
    lambdaCons: 0.02,
    reproducibilityMode: 'strict',
    ampDtype: '',
  };
  const groupOptions = await request(
    '/api/training/formation-groups',
    { method: 'POST', body: JSON.stringify({ project: 'SMOKE', datasetIds }) },
    cookie,
  );
  const groupOptionsText = await groupOptions.text();
  assert.equal(groupOptions.status, 200, groupOptionsText);
  const groupOptionsBody = JSON.parse(groupOptionsText) as any;
  assert.equal(groupOptionsBody.groups.find((item: any) => item.name === '恩平组')?.available, true);
  const preflight = await request(
    '/api/training/preflight',
    { method: 'POST', body: JSON.stringify({ project: 'SMOKE', datasetIds, config }) },
    cookie,
  );
  assert.equal(preflight.status, 200, await preflight.text());

  const cancelCreated = await request(
    '/api/training/jobs',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'ML 运行中取消自测',
        project: 'SMOKE',
        datasetIds,
        config: { ...config, epochs: 20 },
      }),
    },
    cookie,
  );
  const cancelCreatedText = await cancelCreated.text();
  assert.equal(cancelCreated.status, 201, cancelCreatedText);
  const cancelTrainingId = String(JSON.parse(cancelCreatedText).id);
  await waitFor(async () => {
    const response = await request(`/api/training/jobs/${cancelTrainingId}`, {}, cookie);
    const body = (await response.json()) as any;
    if (body.job.status === 'failed') throw new Error(`cancel fixture failed: ${body.job.error}`);
    return !['queued', 'canceled'].includes(body.job.status);
  }, 30_000, 'running training before cancel');
  const cancelResponse = await request(
    `/api/training/jobs/${cancelTrainingId}/cancel`,
    { method: 'POST' },
    cookie,
  );
  assert.equal(cancelResponse.status, 200, await cancelResponse.text());
  await waitFor(async () => {
    const response = await request(`/api/training/jobs/${cancelTrainingId}`, {}, cookie);
    const body = (await response.json()) as any;
    if (body.job.status === 'failed') throw new Error(`cancel failed: ${body.job.error}`);
    return body.job.status === 'canceled';
  }, 30_000, 'running training cancellation');

  config.reproducibilityMode = 'fast';
  config.ampDtype = config.device === 'cuda' ? 'bf16' : '';
  const created = await request(
    '/api/training/jobs',
    {
      method: 'POST',
      body: JSON.stringify({ name: 'ML 全链路自测', project: 'SMOKE', datasetIds, config }),
    },
    cookie,
  );
  const createdText = await created.text();
  assert.equal(created.status, 201, createdText);
  const createdBody = JSON.parse(createdText) as any;
  const trainingId = String(createdBody.id);
  assert.equal(createdBody.preflight.config.reproducibilityMode, 'fast');
  assert.equal(createdBody.preflight.config.ampDtype, config.ampDtype);
  const persistedTraining = await request(`/api/training/jobs/${trainingId}`, {}, cookie);
  const persistedTrainingBody = (await persistedTraining.json()) as any;
  assert.equal(persistedTraining.status, 200);
  assert.equal(persistedTrainingBody.job.config.reproducibilityMode, 'fast');
  assert.equal(persistedTrainingBody.job.config.ampDtype, config.ampDtype);
  fs.appendFileSync(sourcePath, Buffer.from('source-mutated-after-training-submit'));
  assert.notEqual(sha256(sourcePath), sourceHash);
  let modelVersionId = '';
  await waitFor(async () => {
    const response = await request(`/api/training/jobs/${trainingId}`, {}, cookie);
    if (!response.ok) return false;
    const body = (await response.json()) as any;
    const status = body.job.status;
    if (status === 'failed') throw new Error(`training failed: ${body.job.error}\n${logs.join('\n')}`);
    if (status === 'completed') {
      modelVersionId = body.job.modelVersionId;
      return true;
    }
    return false;
  }, 180_000, 'training completion');
  assert.ok(modelVersionId, 'model version was not registered');
  const modelDetailResponse = await request('/api/models/' + modelVersionId, {}, cookie);
  assert.equal(modelDetailResponse.status, 200);
  const modelDetail = (await modelDetailResponse.json()) as any;
  assert.equal(modelDetail.model.manifest.modelName, 'cnn');
  assert.equal(modelDetail.model.manifest.config.reproducibility_mode, 'fast');
  assert.equal(modelDetail.model.manifest.config.amp_dtype, config.ampDtype);
  assert.deepEqual(modelDetail.model.manifest.trainingScope, { type: 'formation_group', name: '恩平组' });
  assert.equal(modelDetail.model.manifest.dataSummary.formationGroup, '恩平组');
  assert.equal(modelDetail.model.manifest.dataSummary.wellScopes.length, 3);
  assert.ok(['cuda', 'cpu'].includes(modelDetail.model.manifest.runtime.device));
  if (process.env.ML_FLOW_REQUIRE_CUDA === '1') {
    assert.equal(modelDetail.model.manifest.runtime.device, 'cuda');
  }
  assert.ok(modelDetail.model.manifest.runtime.python);
  assert.ok(modelDetail.model.manifest.runtime.torch);
  if (modelDetail.model.manifest.runtime.device === 'cuda') {
    assert.ok(modelDetail.model.manifest.runtime.cudaDeviceName);
    assert.ok(modelDetail.model.manifest.runtime.cudaRuntimeVersion);
    assert.ok(modelDetail.model.manifest.runtime.cudnnVersion);
    assert.equal(modelDetail.model.manifest.runtime.cudaMemoryFraction, 0.8);
    assert.ok(modelDetail.model.manifest.runtime.cudaMemoryLimitBytes > 0);
    assert.ok(
      modelDetail.model.manifest.runtime.cudaMemoryLimitBytes
        < modelDetail.model.manifest.runtime.cudaTotalMemoryBytes,
    );
    assert.ok(modelDetail.model.manifest.runtime.cudaPeakMemoryAllocatedBytes > 0);
    assert.ok(
      modelDetail.model.manifest.runtime.cudaPeakMemoryReservedBytes
        <= modelDetail.model.manifest.runtime.cudaMemoryLimitBytes,
    );
  }
  assert.equal(modelDetail.model.manifest.dataSnapshot.length, 3);
  assert.ok(modelDetail.model.manifest.dataSnapshot.every((item: any) => item.fileHash));
  assert.equal(modelDetail.model.manifest.dataSnapshot[0].fileHash, sourceHash);
  const completedTraining = await request(`/api/training/jobs/${trainingId}`, {}, cookie);
  const completedTrainingBody = (await completedTraining.json()) as any;
  assert.equal(completedTraining.status, 200);
  assert.deepEqual(
    modelDetail.model.manifest.faciesMap,
    completedTrainingBody.job.labelMap,
    'C3 label map differs from the immutable job contract',
  );
  for (const file of ['manifest.json', 'metrics.json', 'fold_metrics.csv', 'model.pt']) {
    const artifact = await request(
      `/api/models/${modelVersionId}/download?file=${encodeURIComponent(file)}`,
      {},
      cookie,
    );
    const bytes = await artifact.arrayBuffer();
    assert.equal(artifact.status, 200, `${file}: ${Buffer.from(bytes).toString('utf8')}`);
    assert.ok(bytes.byteLength > 0, `${file} is empty`);
  }
  assert.ok(logs.some((line) => line.includes('device=cuda') || line.includes('device=cpu')));
  assert.ok(logs.some((line) => line.includes('Epoch 1/1')));
  fs.writeFileSync(sourcePath, sourceBytes);
  assert.equal(sha256(sourcePath), sourceHash);

  const prediction = await request(
    '/api/prediction/jobs',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'ML 推理自测',
        modelVersionId,
        datasetIds: [inferenceDatasetIds[0]],
      }),
    },
    cookie,
  );
  const predictionText = await prediction.text();
  assert.equal(prediction.status, 201, predictionText);
  const predictionId = String(JSON.parse(predictionText).id);
  let predictionWorkbook = '';
  await waitFor(async () => {
    const response = await request(`/api/prediction/jobs/${predictionId}`, {}, cookie);
    const body = (await response.json()) as any;
    if (body.job.status === 'failed') throw new Error(`prediction failed: ${body.job.error}`);
    if (body.job.status !== 'completed') return false;
    predictionWorkbook = path.basename(String(body.job.result?.workbooks?.[0] ?? ''));
    return true;
  }, 90_000, 'prediction completion');

  const csv = await request(`/api/prediction/jobs/${predictionId}/download?file=csv`, {}, cookie);
  const csvBytes = await csv.arrayBuffer();
  assert.equal(csv.status, 200, Buffer.from(csvBytes).toString('utf8'));
  assert.ok(csvBytes.byteLength > 100, 'prediction CSV is empty');
  assert.ok(predictionWorkbook, 'prediction workbook missing');
  const workbookDownload = await request(
    `/api/prediction/jobs/${predictionId}/download?file=${encodeURIComponent(predictionWorkbook)}`,
    {},
    cookie,
  );
  const workbookBytes = await workbookDownload.arrayBuffer();
  assert.equal(workbookDownload.status, 200);
  assert.ok(workbookBytes.byteLength > 100, 'prediction workbook is empty');
  const resultList = await request('/api/prediction/results', {}, cookie);
  const resultListBody = (await resultList.json()) as { results: Array<{ id: number; jobId: string }> };
  assert.equal(resultList.status, 200);
  assert.equal(resultListBody.results.filter((item) => item.jobId === predictionId).length, 1);
  const resultFile = await request(
    `/api/datasets/danjing/file?id=${resultListBody.results.find((item) => item.jobId === predictionId)!.id}`,
    {},
    cookie,
  );
  assert.equal(resultFile.status, 200, 'registered editable prediction result missing');
  const predictionReload = await request(
    '/api/prediction/jobs',
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'ML 模型重载推理自测',
        modelVersionId,
        datasetIds: [inferenceDatasetIds[0]],
      }),
    },
    cookie,
  );
  const predictionReloadText = await predictionReload.text();
  assert.equal(predictionReload.status, 201, predictionReloadText);
  const predictionReloadId = String(JSON.parse(predictionReloadText).id);
  await waitFor(async () => {
    const response = await request(
      '/api/prediction/jobs/' + predictionReloadId,
      {},
      cookie,
    );
    const body = (await response.json()) as any;
    if (body.job.status === 'failed') {
      throw new Error('reloaded prediction failed: ' + body.job.error);
    }
    return body.job.status === 'completed';
  }, 90_000, 'reloaded prediction completion');
  const csvReload = await request(
    '/api/prediction/jobs/' + predictionReloadId + '/download?file=csv',
    {},
    cookie,
  );
  const csvReloadBytes = await csvReload.arrayBuffer();
  assert.equal(csvReload.status, 200);
  assert.deepEqual(
    Buffer.from(csvReloadBytes),
    Buffer.from(csvBytes),
    'reloaded model prediction changed for the same snapshot',
  );
  assert.equal(
    sha256(sourcePath),
    sourceHash,
    'source workbook was modified',
  );
  console.log('mlFlow.selftest: PASS');
} catch (error) {
  console.error('mlFlow.selftest: FAIL');
  console.error(error);
  console.error(logs.join('\n'));
  process.exitCode = 1;
} finally {
  for (const child of children.reverse()) {
    if (!child.killed) child.kill('SIGINT');
  }
  await new Promise((resolve) => setTimeout(resolve, 800));
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
