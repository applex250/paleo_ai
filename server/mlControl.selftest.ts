/** ML 控制面自测：快照、租约、取消、重试、恢复与幂等注册。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import * as XLSX from 'xlsx';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-ml-control-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');
process.env.ML_INTERNAL_TOKEN = 'ml-control-selftest-token';
const sha256 = (file: string): string =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function workbookBytes(well: string): Buffer {
  const curves: unknown[][] = [['井号', '深度', 'TVD', 'TVDSS', 'GR']];
  for (let index = 0; index < 32; index++) {
    const depth = 2000 + index * 0.125;
    curves.push([well, depth, depth, depth - 100, 60 + index]);
  }
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(curves), '测井曲线');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['井号', '道名', '顶深', '底深', '岩性'],
    [well, '岩性', 2000, 2004, '细砂岩'],
  ]), '岩性道');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['井号', '道名', '层号', '顶深', '底深'],
    [well, '组', '测试组', 2000, 2004],
    [well, '段', '测试段', 2000, 2004],
  ]), '地层单位道');
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ['井号', '道名', '层号', '顶深', '底深', '文本'],
    [well, '微相', null, 2000, 2004, '河口坝'],
  ]), '文本道');
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
}

const config = {
  formationGroup: '测试组',
  modelName: 'cnn',
  numFeats: ['GR'],
  epochs: 1,
  batchSize: 4,
  window: 16,
  stride: 8,
  device: 'cpu',
};

let server: import('node:http').Server | undefined;
let closeDatabase: (() => void) | undefined;
try {
  const { db, importDanjing, closeDb } = await import('./db');
  closeDatabase = closeDb;
  // 本测试用 mock req.user={id:1}（不走真实登录），需在库内建对应 admin 用户，
  // 以满足 RBAC（plan §7）的创建/访问校验。
  db.prepare(
    "INSERT OR IGNORE INTO users (id, username, password_hash, display_name, created_at, role) VALUES (1, 'selftest', 'x', 'selftest', ?, 'admin')",
  ).run(new Date().toISOString());
  const { mlInternalRouter, sweepMlLeases, trainingRouter } = await import('./ml');
  const ids: number[] = [];
  for (const well of ['CTRL-A', 'CTRL-B']) {
    const imported = importDanjing(workbookBytes(well), well, 'CONTROL');
    db.prepare('UPDATE danjing_dataset SET status=3 WHERE id=?').run(imported.id);
    ids.push(imported.id);
  }

  const app = express();
  app.use('/api/training', (req, _res, next) => {
    (req as any).user = { id: 1, username: 'selftest' };
    next();
  });
  app.use('/api/training', trainingRouter());
  app.use('/api/internal/ml', mlInternalRouter());
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;

  const call = async (url: string, body?: unknown, token = '') => {
    const response = await fetch(base + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { 'X-ML-Token': token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const responseText = await response.text();
    return { response, data: responseText ? JSON.parse(responseText) : null };
  };
  const internal = (url: string, body: unknown) =>
    call(url, body, process.env.ML_INTERNAL_TOKEN as string);
  const createJob = async (name: string): Promise<string> => {
    const created = await call('/api/training/jobs', {
      name,
      project: 'CONTROL',
      datasetIds: ids,
      config,
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.data));
    return String(created.data.id);
  };

  const denied = await call('/api/internal/ml/lease', { workerId: 'intruder' }, 'wrong-token');
  assert.equal(denied.response.status, 401);

  const immutableJob = await createJob('不可变快照');
  const sseAbort = new AbortController();
  const sse = await fetch(base + '/api/training/jobs/' + immutableJob + '/events', {
    signal: sseAbort.signal,
  });
  assert.equal(sse.status, 200);
  assert.match(String(sse.headers.get('content-type')), /text\/event-stream/);
  const sseChunk = await sse.body?.getReader().read();
  sseAbort.abort();
  const sseText = Buffer.from(sseChunk?.value ?? []).toString('utf8');
  assert.match(sseText, /event: ml-event/);
  assert.match(sseText, /训练任务已创建/);

  const initialDetail = await call('/api/training/jobs/' + immutableJob);
  assert.equal(initialDetail.response.status, 200);
  assert.equal(initialDetail.data.events.length, 1, '详情应一次带回初始事件');
  assert.equal(initialDetail.data.lastEventId, initialDetail.data.events[0].id);

  const insertHistoricalEvent = db.prepare(
    'INSERT INTO ml_job_events (job_id, kind, event_json, created_at) VALUES (?, ?, ?, ?)',
  );
  for (let index = 0; index < 170; index++) {
    insertHistoricalEvent.run(
      immutableJob,
      'training',
      JSON.stringify({ stage: 'cross_validation', message: `history-${index}` }),
      new Date().toISOString(),
    );
  }
  const historyDetail = await call('/api/training/jobs/' + immutableJob);
  assert.equal(historyDetail.data.events.length, 160, '详情只返回最近 160 条事件');
  assert.equal(historyDetail.data.events[0].message, 'history-10');
  assert.equal(historyDetail.data.events.at(-1).message, 'history-169');
  assert.equal(historyDetail.data.lastEventId, historyDetail.data.events.at(-1).id);

  const resumedAbort = new AbortController();
  const resumed = await fetch(base + '/api/training/jobs/' + immutableJob + '/events', {
    headers: { 'Last-Event-ID': String(historyDetail.data.lastEventId - 1) },
    signal: resumedAbort.signal,
  });
  const resumedChunk = await resumed.body?.getReader().read();
  resumedAbort.abort();
  const resumedText = Buffer.from(resumedChunk?.value ?? []).toString('utf8');
  assert.match(resumedText, /history-169/, 'SSE 重连应从 Last-Event-ID 之后续传');
  assert.doesNotMatch(resumedText, /history-168/, 'SSE 重连不得重复旧事件');

  const immutableRows = db.prepare(
    'SELECT dataset_id AS datasetId, file_hash AS fileHash, snapshot_file AS snapshotFile FROM training_job_datasets WHERE job_id=? ORDER BY dataset_id',
  ).all(immutableJob) as Array<{ datasetId: number; fileHash: string; snapshotFile: string }>;
  const source = path.join(process.env.DATA_DIR as string, 'danjing', String(ids[0]) + '.xlsx');
  const sourceBytes = fs.readFileSync(source);
  const snapshotHash = sha256(immutableRows[0].snapshotFile);
  assert.equal(snapshotHash, immutableRows[0].fileHash);
  fs.appendFileSync(source, Buffer.from('source-changed-after-submit'));
  assert.notEqual(sha256(source), snapshotHash);
  assert.equal(sha256(immutableRows[0].snapshotFile), snapshotHash);
  fs.writeFileSync(source, sourceBytes);

  const leased = await internal('/api/internal/ml/lease', { workerId: 'worker-a' });
  assert.equal(leased.data.job.id, immutableJob);
  assert.deepEqual(leased.data.job.labelMap, { 河口坝: 0 });
  const wrongHeartbeat = await internal('/api/internal/ml/jobs/' + immutableJob + '/heartbeat', {
    workerId: 'worker-b',
    stage: 'cross_validation',
    progress: 25,
  });
  assert.equal(wrongHeartbeat.response.status, 409);
  const heartbeat = await internal('/api/internal/ml/jobs/' + immutableJob + '/heartbeat', {
    workerId: 'worker-a',
    stage: 'cross_validation',
    progress: 25,
  });
  assert.equal(heartbeat.data.cancelRequested, false);

  const artifactDir = path.join(String(leased.data.job.workspace), 'artifacts');
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'model.pt'), Buffer.from('state-dict-placeholder'));
  fs.writeFileSync(path.join(artifactDir, 'metrics.json'), '{}', 'utf8');
  const result = {
    artifactDir,
    modelName: 'cnn',
    metrics: { meanAccuracy: 1 },
    manifest: { modelName: 'cnn', labelNames: { 0: '河口坝' } },
  };
  const completed = await internal('/api/internal/ml/jobs/' + immutableJob + '/complete', {
    workerId: 'worker-a',
    result,
  });
  assert.equal(completed.response.status, 200, JSON.stringify(completed.data));
  const duplicate = await internal('/api/internal/ml/jobs/' + immutableJob + '/complete', {
    workerId: 'worker-a',
    result,
  });
  assert.equal(duplicate.data.duplicate, true);
  const modelCount = db.prepare(
    'SELECT COUNT(*) AS count FROM model_versions WHERE training_job_id=?',
  ).get(immutableJob) as { count: number };
  assert.equal(Number(modelCount.count), 1);

  const queuedCancelJob = await createJob('排队取消');
  await call('/api/training/jobs/' + queuedCancelJob + '/cancel', {});
  assert.equal(
    (db.prepare('SELECT status FROM training_jobs WHERE id=?').get(queuedCancelJob) as any).status,
    'canceled',
  );

  fs.appendFileSync(source, Buffer.from('source-changed-before-retry'));
  const retried = await call('/api/training/jobs/' + queuedCancelJob + '/retry', {});
  assert.equal(retried.response.status, 201, JSON.stringify(retried.data));
  const retryId = String(retried.data.id);
  const retryRow = db.prepare(
    'SELECT retry_of AS retryOf, attempt FROM training_jobs WHERE id=?',
  ).get(retryId) as { retryOf: string; attempt: number };
  assert.equal(retryRow.retryOf, queuedCancelJob);
  assert.equal(retryRow.attempt, 2);
  const originalContract = db.prepare(
    'SELECT config_json AS configJson, label_map_json AS labelMapJson FROM training_jobs WHERE id=?',
  ).get(queuedCancelJob);
  const retryContract = db.prepare(
    'SELECT config_json AS configJson, label_map_json AS labelMapJson FROM training_jobs WHERE id=?',
  ).get(retryId);
  assert.deepEqual(retryContract, originalContract);
  const originalHashes = db.prepare(
    'SELECT file_hash AS fileHash FROM training_job_datasets WHERE job_id=? ORDER BY dataset_id',
  ).all(queuedCancelJob);
  const retryHashes = db.prepare(
    'SELECT file_hash AS fileHash FROM training_job_datasets WHERE job_id=? ORDER BY dataset_id',
  ).all(retryId);
  assert.deepEqual(retryHashes, originalHashes);
  fs.writeFileSync(source, sourceBytes);
  await call('/api/training/jobs/' + retryId + '/cancel', {});

  const legacyRetryJob = await createJob('历史全井重试阻止');
  await call('/api/training/jobs/' + legacyRetryJob + '/cancel', {});
  const legacyConfig = { ...config } as Record<string, unknown>;
  delete legacyConfig.formationGroup;
  db.prepare('UPDATE training_jobs SET config_json=? WHERE id=?')
    .run(JSON.stringify(legacyConfig), legacyRetryJob);
  const legacyRetry = await call('/api/training/jobs/' + legacyRetryJob + '/retry', {});
  assert.equal(legacyRetry.response.status, 409);
  assert.match(String(legacyRetry.data.error), /历史全井训练任务不能直接重试/);

  const activeCancelJob = await createJob('运行中取消');
  const activeLease = await internal('/api/internal/ml/lease', { workerId: 'worker-cancel' });
  assert.equal(activeLease.data.job.id, activeCancelJob);
  await call('/api/training/jobs/' + activeCancelJob + '/cancel', {});
  const cancelHeartbeat = await internal('/api/internal/ml/jobs/' + activeCancelJob + '/heartbeat', {
    workerId: 'worker-cancel',
    stage: 'cross_validation',
    progress: 40,
  });
  assert.equal(cancelHeartbeat.data.cancelRequested, true);
  await internal('/api/internal/ml/jobs/' + activeCancelJob + '/cancelled', {
    workerId: 'worker-cancel',
  });
  assert.equal(
    (db.prepare('SELECT status FROM training_jobs WHERE id=?').get(activeCancelJob) as any).status,
    'canceled',
  );

  const recoveryJob = await createJob('Worker 恢复');
  const oldLease = await internal('/api/internal/ml/lease', { workerId: 'worker-old' });
  assert.equal(oldLease.data.job.id, recoveryJob);
  db.prepare(
    "UPDATE training_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?",
  ).run(recoveryJob);
  assert.equal(sweepMlLeases(), 1);
  const recovered = db.prepare(
    'SELECT status, worker_id AS workerId FROM training_jobs WHERE id=?',
  ).get(recoveryJob) as { status: string; workerId: string | null };
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.workerId, null);
  const staleHeartbeat = await internal('/api/internal/ml/jobs/' + recoveryJob + '/heartbeat', {
    workerId: 'worker-old',
  });
  assert.equal(staleHeartbeat.response.status, 409);
  const newLease = await internal('/api/internal/ml/lease', { workerId: 'worker-new' });
  assert.equal(newLease.data.job.id, recoveryJob);
  await internal('/api/internal/ml/jobs/' + recoveryJob + '/cancelled', { workerId: 'worker-new' });

  console.log('mlControl.selftest: PASS');
} finally {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  closeDatabase?.();
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
