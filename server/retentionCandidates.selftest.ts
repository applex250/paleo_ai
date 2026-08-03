/**
 * 阶段十保留策略自测（plan §14.2/§14.3）：dryRun 候选识别正确——
 * 超期终态任务入选；仍被模型引用的排除；未超期排除。
 *
 * 运行：npm run test:retention   （隔离 DATA_DIR）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const repo = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-retention-'));
const dataDir = path.join(tempRoot, 'data01');
const port = 30992;
const base = `http://127.0.0.1:${port}`;

process.env.DATA_DIR = dataDir;
const { db, closeDb } = await import('./db');
const auth = await import('./auth');
const SEED = 'admin:Strong#1:管理员';
process.env.SEED_USER = SEED;
await auth.bootstrapAuth();
const adminId = (db.prepare('SELECT id FROM users WHERE username=?').get('admin') as { id: number }).id;

const daysAgo = (d: number): string => new Date(Date.now() - d * 86_400_000).toISOString();
const insJob = (id: string, status: string, finishedAt: string, workspace: string) =>
  db
    .prepare(
      `INSERT INTO training_jobs
       (id,name,project,config_json,label_map_json,status,stage,progress,created_by,created_at,updated_at,finished_at,workspace)
       VALUES (?, ?, 'RET', '{}', '{}', ?, 'done', 100, ?, ?, ?, ?, ?)`,
    )
    .run(id, id, status, adminId, finishedAt, finishedAt, finishedAt, workspace);
// 超期已完成（应入选）
insJob('job-old-done', 'completed', daysAgo(400), path.join(tempRoot, 'w1'));
// 超期已完成 但被模型引用（应排除）
insJob('job-model-ref', 'completed', daysAgo(400), path.join(tempRoot, 'w2'));
db.prepare(
  `INSERT INTO model_versions (id,name,version,training_job_id,model_name,status,deployed,metrics_json,manifest_json,artifact_dir,created_by,created_at)
   VALUES ('mv1','m','1','job-model-ref','cnn','开发中',0,'{}','{}',?, ?, ?)`,
).run(path.join(tempRoot, 'mv1'), adminId, daysAgo(400));
// 未超期已完成（应排除）
insJob('job-recent', 'completed', daysAgo(10), path.join(tempRoot, 'w3'));
// 超期失败（应入选，failed>30 天）
insJob('job-failed-old', 'failed', daysAgo(40), path.join(tempRoot, 'w4'));
closeDb();

let exitCode = 0;
const children: ChildProcess[] = [];
try {
  const server = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    cwd: repo,
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), SEED_USER: SEED },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(server);
  const logs: string[] = [];
  server.stdout?.on('data', (c) => logs.push(String(c)));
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
  const L = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Strong#1' }),
  });
  const cookie = L.headers.get('set-cookie')!.split(';')[0];

  const dry = await fetch(`${base}/api/ops/retention/cleanup`, {
    method: 'POST',
    headers: { Cookie: cookie },
  });
  assert.equal(dry.status, 200);
  const body = (await dry.json()) as { dryRun: boolean; candidates: Array<{ id: string }> };
  assert.equal(body.dryRun, true, '默认应 dryRun');
  const ids = body.candidates.map((c) => c.id).sort();
  assert.deepEqual(
    ids,
    ['job-failed-old', 'job-old-done'],
    `候选应为超期未引用的 job-old-done + job-failed-old，got ${JSON.stringify(ids)}`,
  );
  console.log('retentionCandidates.selftest: PASS');
} catch (error) {
  console.error('retentionCandidates.selftest: FAIL');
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
