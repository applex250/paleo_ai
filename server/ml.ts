import express, { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { db, deletePredictionResultDatasets, importDanjing } from './db';
import { DATA_DIR } from './util';
import {
  DEFAULT_ML_CONFIG,
  ML_ROOT,
  PREDICTION_ROOT,
  SUPPORTED_ML_MODELS,
  SUPPORTED_TRAIN_CURVES,
  TRAINING_ROOT,
  listFormationGroups,
  normalizeMlConfig,
  preflightTraining,
  readTrainingCoordinates,
  assertQueueCapacity,
  cleanOrphanSnapshots,
  linkSnapshot,
  selectDatasetRows,
  sha256File,
  snapshotDatasets,
  validatePredictionFormationScope,
  type MlDatasetRow,
  type MlPreflightResult,
  type MlTrainConfig,
} from './mlCore';
import {
  resolveProjectScope,
  canAccessProject,
  checkProjectRole,
  projectScopeClause,
  type ProjectScope,
} from './authz';

/**
 * 任务/模型行是否在用户访问范围内（v3：可见性 = 项目成员资格；系统管理员全见）。
 * 训练任务行自带 project 列；推理任务行无 project，改用 predictionJobProject 推导。
 */
const jobRowAccessible = (
  row: { createdBy?: unknown; project?: unknown },
  scope: ProjectScope,
): boolean => {
  if (scope.admin) return true;
  const p = row.project;
  return typeof p === 'string' && scope.projects.includes(p);
};

/** 推理任务的项目归属：取其输入数据集的首个项目（创建时全部输入同属可访问项目）。 */
const predictionJobProject = (id: string): string | null => {
  const row = db
    .prepare('SELECT project FROM prediction_job_datasets WHERE job_id = ? AND project IS NOT NULL LIMIT 1')
    .get(id) as { project?: string } | undefined;
  return row?.project ?? null;
};

/** 推理任务行可访问性（项目成员资格）。 */
const predictionJobAccessible = (
  row: Record<string, unknown>,
  scope: ProjectScope,
): boolean => {
  if (scope.admin) return true;
  const p = predictionJobProject(String(row.id));
  return p != null && scope.projects.includes(p);
};

/** 模型版本的项目归属（经其来源训练任务推导）。 */
const modelProject = (modelVersionId: string): string | null => {
  const row = db
    .prepare(
      `SELECT t.project AS project FROM model_versions m
       JOIN training_jobs t ON t.id = m.training_job_id WHERE m.id = ?`,
    )
    .get(modelVersionId) as { project?: string } | undefined;
  return row?.project ?? null;
};

/** 分页参数（plan §14.1）：limit 默认 100、上限 500；offset 默认 0。 */
const parsePagination = (req: Request): { limit: number; offset: number } => {
  const limit = Math.min(Math.max(Math.trunc(Number(req.query.limit ?? 100)) || 100, 1), 500);
  const offset = Math.max(Math.trunc(Number(req.query.offset ?? 0)) || 0, 0);
  return { limit, offset };
};

const LEASE_MS = 45_000;
const ACTIVE_TRAINING = [
  'preprocessing',
  'cross_validation',
  'final_training',
  'registering',
  'canceling',
];
const ACTIVE_PREDICTION = ['preprocessing', 'predicting', 'canceling'];

const now = (): string => new Date().toISOString();
const leaseUntil = (): string => new Date(Date.now() + LEASE_MS).toISOString();
const parseJson = <T>(value: string | null | undefined, fallback: T): T => {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};
const clampProgress = (value: unknown): number =>
  Math.max(0, Math.min(100, Number.isFinite(Number(value)) ? Number(value) : 0));

const stageStatus = (stage: string, kind: 'training' | 'prediction'): string => {
  if (kind === 'prediction') {
    if (stage === 'predicting') return 'predicting';
    if (stage === 'completed') return 'completed';
    return 'preprocessing';
  }
  if (stage === 'cross_validation') return 'cross_validation';
  if (stage === 'final_training') return 'final_training';
  if (stage === 'registering') return 'registering';
  return 'preprocessing';
};

const statusLabel: Record<string, string> = {
  queued: '排队中',
  preprocessing: '预处理中',
  cross_validation: '交叉验证中',
  final_training: '全量重训中',
  registering: '注册中',
  predicting: '推理中',
  completed: '已完成',
  failed: '失败',
  canceling: '取消中',
  canceled: '已取消',
};

/** 记录任务事件并唤醒 SSE 订阅者；apiGateway 创建 API 推理任务时复用。 */
export function insertEvent(jobId: string, kind: 'training' | 'prediction', event: unknown): void {
  db.prepare(
    'INSERT INTO ml_job_events (job_id, kind, event_json, created_at) VALUES (?, ?, ?, ?)',
  ).run(jobId, kind, JSON.stringify(event), now());
  notifyJobEvent(jobId); // plan §13.2.4：事件唤醒 SSE 订阅者，替代每连接每秒查 SQLite
}

// plan §13.2.4 SSE 事件总线：insertEvent → notifyJobEvent → 各 SSE 连接的 send()。
// 连接不再独立轮询数据库；仅保留低频 heartbeat 维持链路。
const sseSubscribers = new Map<string, Set<() => void>>();
const notifyJobEvent = (jobId: string): void => {
  const subs = sseSubscribers.get(jobId);
  if (subs) for (const fn of subs) fn();
};
const subscribeJobEvents = (jobId: string, fn: () => void): (() => void) => {
  let set = sseSubscribers.get(jobId);
  if (!set) {
    set = new Set();
    sseSubscribers.set(jobId, set);
  }
  set.add(fn);
  return () => {
    const s = sseSubscribers.get(jobId);
    if (s) {
      s.delete(fn);
      if (s.size === 0) sseSubscribers.delete(jobId);
    }
  };
}

function safeWorkspaceChild(workspace: string, candidate: string): string {
  const root = path.resolve(workspace);
  const resolved = path.resolve(candidate);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error('Worker 返回了任务目录之外的文件路径');
  }
  return resolved;
}

function begin(): void {
  db.exec('BEGIN IMMEDIATE');
}
function commit(): void {
  db.exec('COMMIT');
}
function rollback(): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // no active transaction
  }
}

interface CreateTrainingInput {
  name: string;
  project: string;
  config: MlTrainConfig;
  labelMap: Record<string, number>;
  /** 提交时使用的预检模式（strict/fast），随任务持久化，重试沿用。 */
  preflightMode: 'strict' | 'fast';
  createdBy: number;
  datasets: Array<
    MlDatasetRow & { wellName: string; snapshotFile: string; fileHash: string }
  >;
  retryOf?: string;
  attempt?: number;
}

function persistTrainingJob(input: CreateTrainingInput, workspace: string, id: string): void {
  const createdAt = now();
  begin();
  try {
    db.prepare(
      `INSERT INTO training_jobs
       (id, name, project, config_json, label_map_json, preflight_mode, status, stage, progress, latest_message,
        created_by, created_at, updated_at, workspace, retry_of, attempt)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, '等待 GPU Worker', ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.name,
      input.project,
      JSON.stringify(input.config),
      JSON.stringify(input.labelMap),
      input.preflightMode,
      input.createdBy,
      createdAt,
      createdAt,
      workspace,
      input.retryOf ?? null,
      input.attempt ?? 1,
    );
    const insertDataset = db.prepare(
      `INSERT INTO training_job_datasets
       (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const dataset of input.datasets) {
      insertDataset.run(
        id,
        dataset.id,
        dataset.wellName,
        dataset.project,
        dataset.fileHash,
        dataset.snapshotFile,
      );
    }
    insertEvent(id, 'training', {
      stage: 'queued',
      progress: 0,
      message: '训练任务已创建，等待 GPU Worker',
    });
    commit();
  } catch (error) {
    rollback();
    throw error;
  }
}

function createTrainingJob(
  name: string,
  project: string,
  datasetIds: number[],
  rawConfig: unknown,
  createdBy: number,
  preflightMode: 'strict' | 'fast' = 'strict',
): { id: string; preflight: MlPreflightResult } {
  const preflight = preflightTraining(project, datasetIds, rawConfig, { mode: preflightMode });
  if (!preflight.ok) return { id: '', preflight };
  const rows = selectDatasetRows(datasetIds, { project, completedOnly: true });
  const id = randomUUID();
  const workspace = path.join(TRAINING_ROOT, id);
  // 预检已为每口井解析出井号（preflight.ok ⇒ wells 覆盖全部 rows），
  // 快照阶段直接复用，无需再为取井号整本解析 XLSX。
  const wellById = new Map(preflight.wells.map((well) => [well.datasetId, well.wellName]));
  const datasets = snapshotDatasets(rows, path.join(workspace, 'input'), {
    wellNameById: wellById,
  });
  persistTrainingJob(
    {
      name: name.trim() || `单井微相训练-${new Date().toISOString().slice(0, 10)}`,
      project,
      config: preflight.config,
      labelMap: Object.fromEntries(preflight.labelNames.map((label, index) => [label, index])),
      preflightMode,
      createdBy,
      datasets: datasets.map((dataset) => ({
        ...dataset,
        wellName: wellById.get(dataset.id) ?? dataset.wellName,
      })),
    },
    workspace,
    id,
  );
  return { id, preflight };
}

function publicTrainingJob(row: Record<string, unknown>): Record<string, unknown> {
  const status = String(row.status ?? 'queued');
  return {
    ...row,
    statusLabel: statusLabel[status] ?? status,
    config: parseJson(String(row.configJson ?? '{}'), {}),
    labelMap: parseJson(String(row.labelMapJson ?? '{}'), {}),
    configJson: undefined,
    labelMapJson: undefined,
    cancelRequested: Boolean(row.cancelRequested),
  };
}

function trainingJobRow(id: string): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT id, name, project, config_json AS configJson, status, stage, progress,
              latest_message AS latestMessage, created_by AS createdBy,
              created_at AS createdAt, updated_at AS updatedAt, started_at AS startedAt,
              finished_at AS finishedAt, cancel_requested AS cancelRequested,
              attempt, retry_of AS retryOf, error, workspace,
              label_map_json AS labelMapJson,
              preflight_mode AS preflightMode,
              model_version_id AS modelVersionId
       FROM training_jobs WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  return row ?? null;
}

function predictionJobRow(id: string): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT id, name, model_version_id AS modelVersionId, status, stage, progress,
              latest_message AS latestMessage, created_by AS createdBy,
              created_at AS createdAt, updated_at AS updatedAt, started_at AS startedAt,
              finished_at AS finishedAt, cancel_requested AS cancelRequested,
              error, workspace, result_json AS resultJson
       FROM prediction_jobs WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...row,
    statusLabel: statusLabel[String(row.status)] ?? row.status,
    cancelRequested: Boolean(row.cancelRequested),
    result: parseJson(String(row.resultJson ?? ''), null),
    resultJson: undefined,
  };
}

interface JobEventRow {
  id: number;
  kind: string;
  eventJson: string;
  createdAt: string;
}

const publicJobEvent = (row: JobEventRow): Record<string, unknown> => ({
  id: row.id,
  kind: row.kind,
  createdAt: row.createdAt,
  ...parseJson(row.eventJson, {}),
});

const recentJobEvents = (jobId: string, limit = 160): JobEventRow[] => (
  db
    .prepare(
      `SELECT id, kind, event_json AS eventJson, created_at AS createdAt
       FROM (
         SELECT id, kind, event_json, created_at
         FROM ml_job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?
       ) ORDER BY id ASC`,
    )
    .all(jobId, limit) as unknown as JobEventRow[]
);

function streamEvents(req: Request, res: Response, jobId: string): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  const queryAfter = Math.max(0, Math.trunc(Number(req.query.after ?? 0)) || 0);
  const headerAfter = Math.max(0, Math.trunc(Number(req.get('Last-Event-ID') ?? 0)) || 0);
  let lastId = Math.max(queryAfter, headerAfter);
  const writeRows = (rows: JobEventRow[]): void => {
    for (const row of rows) {
      lastId = row.id;
      res.write(`id: ${row.id}\n`);
      res.write(`event: ml-event\n`);
      res.write(`data: ${JSON.stringify(publicJobEvent(row))}\n\n`);
    }
  };
  const send = (): void => {
    // 单次查询上限 500；抽干循环避免积压 >500 时剩余事件被扣留到下一次
    // notifyJobEvent 才补发（长时间无新事件的场景会表现为「进度卡住」）。
    for (;;) {
      const rows = db
        .prepare(
          `SELECT id, kind, event_json AS eventJson, created_at AS createdAt
           FROM ml_job_events WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT 500`,
        )
        .all(jobId, lastId) as unknown as JobEventRow[];
      writeRows(rows);
      if (rows.length < 500) break;
    }
  };
  // 无游标的消费者（例如推理详情）只回放最近事件；带游标的训练详情仅接收增量。
  if (lastId === 0) writeRows(recentJobEvents(jobId));
  else send();
  // plan §13.2.4：事件驱动——insertEvent 经 notifyJobEvent 唤醒本连接的 send()，
  // 不再每秒独立查 SQLite；heartbeat 仅维持链路（25s，不查库）。
  const unsubscribe = subscribeJobEvents(jobId, send);
  const timer = setInterval(() => res.write(': heartbeat\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(timer);
    unsubscribe();
  });
}

const saveTrainingSettings = (userId: number, config: MlTrainConfig): void => {
  // 项目、训练井、地层组和本次手动划分都属于任务上下文，不作为跨任务默认值保存。
  // 新任务始终默认进入交叉验证，避免恢复已删除/已变更数据集的验证井 ID。
  const persisted = {
    ...config,
    formationGroup: '',
    trainingMode: 'cross_validation' as const,
    validationDatasetIds: [],
  };
  db.prepare(
    `INSERT INTO training_settings (user_id, config_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at`,
  ).run(userId, JSON.stringify(persisted), now());
};

export const trainingRouter = (): Router => {
  const router = Router();
  router.use(express.json({ limit: '2mb' }));

  router.get('/options', (_req, res) =>
    res.json({
      models: SUPPORTED_ML_MODELS,
      curves: SUPPORTED_TRAIN_CURVES,
      defaults: DEFAULT_ML_CONFIG,
    }),
  );

  // 每个账号一份最近训练参数；不存在时返回 null，由前端使用系统默认值。
  router.get('/settings', (req, res) => {
    const row = db
      .prepare('SELECT config_json AS configJson, updated_at AS updatedAt FROM training_settings WHERE user_id = ?')
      .get(req.user!.id) as { configJson: string; updatedAt: string } | undefined;
    if (!row) return res.json({ config: null, updatedAt: null });
    try {
      return res.json({ config: normalizeMlConfig(JSON.parse(row.configJson)), updatedAt: row.updatedAt });
    } catch {
      // 旧版本或手工损坏的记录不阻塞新建任务，按无记录处理。
      return res.json({ config: null, updatedAt: null });
    }
  });

  router.get('/eligible', (req, res) => {
    const project = String(req.query.project ?? '').trim();
    const scope = resolveProjectScope(req.user!.id);
    if (project && !canAccessProject(scope, project)) {
      return res.json({ datasets: [] }); // 无权项目不返回数据（不暴露存在性）
    }
    const { sql, params } = projectScopeClause(scope);
    const rows = db
      .prepare(
        `SELECT id, name, project, status, stored_file AS storedFile, created_at AS createdAt
         FROM danjing_dataset
         WHERE data_usage = 'training' AND status = 3 AND (? = '' OR project = ?)${sql}
         ORDER BY project, id DESC`,
      )
      .all(project, project, ...params);
    return res.json({ datasets: rows });
  });

  router.post('/formation-groups', async (req, res) => {
    try {
      const project = String(req.body?.project ?? '').trim();
      const scope = resolveProjectScope(req.user!.id);
      const denied = checkProjectRole(scope, project, 'maintainer');
      if (denied) {
        return res.status(denied.status).json({ groups: [], errors: [denied.error] });
      }
      const datasetIds = Array.isArray(req.body?.datasetIds)
        ? req.body.datasetIds.map(Number)
        : [];
      const result = await listFormationGroups(project, datasetIds);
      return res.status(result.errors.length ? 400 : 200).json(result);
    } catch (error) {
      return res.status(400).json({ groups: [], errors: [String(error)] });
    }
  });

  router.post('/coordinates', (req, res) => {
    try {
      const project = String(req.body?.project ?? '').trim();
      const scope = resolveProjectScope(req.user!.id);
      const denied = checkProjectRole(scope, project, 'maintainer');
      if (denied) {
        return res.status(denied.status).json({ coordinates: [], errors: [denied.error] });
      }
      const datasetIds = Array.isArray(req.body?.datasetIds)
        ? req.body.datasetIds.map(Number)
        : [];
      const result = readTrainingCoordinates(project, datasetIds);
      return res.status(result.errors.length ? 400 : 200).json(result);
    } catch (error) {
      return res.status(400).json({ coordinates: [], errors: [String(error)] });
    }
  });

  router.post('/preflight', (req, res) => {
    try {
      const project = String(req.body?.project ?? '').trim();
      const scope = resolveProjectScope(req.user!.id);
      const denied = checkProjectRole(scope, project, 'maintainer');
      if (denied) {
        return res.status(denied.status).json({ ok: false, errors: [denied.error], warnings: [], wells: [] });
      }
      const datasetIds = Array.isArray(req.body?.datasetIds)
        ? req.body.datasetIds.map(Number)
        : [];
      const result = preflightTraining(project, datasetIds, req.body?.config, {
        dataOnly: req.body?.dataOnly === true,
        mode: req.body?.preflightMode === 'fast' ? 'fast' : 'strict',
      });
      return res.status(result.ok ? 200 : 400).json(result);
    } catch (error) {
      return res.status(400).json({ ok: false, errors: [String(error)], warnings: [], wells: [] });
    }
  });

  router.post('/jobs', (req, res) => {
    try {
      const project = String(req.body?.project ?? '').trim();
      const scope = resolveProjectScope(req.user!.id);
      const denied = checkProjectRole(scope, project, 'maintainer');
      if (denied) {
        return res.status(denied.status).json({ error: denied.error });
      }
      const datasetIds = Array.isArray(req.body?.datasetIds)
        ? req.body.datasetIds.map(Number)
        : [];
      try {
        // 去重后再计数：重复 ID 不应放大「单任务输入数据集数」。
        assertQueueCapacity(req.user!.id, project, new Set(datasetIds).size); // plan §9.2
      } catch (qe) {
        return res.status(429).json({ error: qe instanceof Error ? qe.message : String(qe) });
      }
      const created = createTrainingJob(
        String(req.body?.name ?? ''),
        project,
        datasetIds,
        req.body?.config,
        req.user?.id as number,
        req.body?.preflightMode === 'fast' ? 'fast' : 'strict',
      );
      if (!created.preflight.ok) return res.status(400).json(created.preflight);
      // 只有任务真正创建成功才覆盖该账号的上一次设置；预检不会改变持久化记录。
      saveTrainingSettings(req.user!.id, created.preflight.config);
      return res.status(201).json({ ok: true, id: created.id, preflight: created.preflight });
    } catch (error) {
      return res.status(400).json({ ok: false, error: String(error) });
    }
  });

  router.get('/jobs', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const { sql, params } = projectScopeClause(scope, 'j.project');
    const projectFilter = String(req.query.project ?? '').trim();
    const pCond = projectFilter ? ` AND (? = '' OR j.project = ?)` : '';
    const pParams = projectFilter ? [projectFilter, projectFilter] : [];
    const { limit, offset } = parsePagination(req);
    const rows = db
      .prepare(
        `SELECT j.id, j.name, j.project, j.config_json AS configJson, j.status, j.stage,
                j.progress, j.latest_message AS latestMessage, j.created_at AS createdAt,
                j.started_at AS startedAt, j.finished_at AS finishedAt, j.attempt,
                j.retry_of AS retryOf, j.error, j.model_version_id AS modelVersionId,
                j.preflight_mode AS preflightMode,
                COUNT(d.dataset_id) AS datasetCount
         FROM training_jobs j
         LEFT JOIN training_job_datasets d ON d.job_id = j.id
         WHERE 1=1${pCond}${sql}
         GROUP BY j.id ORDER BY j.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...pParams, ...params, limit, offset) as Array<Record<string, unknown>>;
    const total = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM training_jobs j WHERE 1=1${pCond}${sql}`)
        .get(...pParams, ...params) as { n: number }
    ).n;
    const jobs = rows.map(publicTrainingJob);
    if (!scope.admin) jobs.forEach((j) => { delete (j as Record<string, unknown>).traceback; }); // §9.3.6 traceback 仅管理员
    return res.json({ jobs, total, limit, offset });
  });

  router.get('/jobs/:id/events', (req, res) => {
    const row = trainingJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !jobRowAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    streamEvents(req, res, req.params.id);
  });

  router.get('/jobs/:id', (req, res) => {
    const row = trainingJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !jobRowAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    const datasets = db
      .prepare(
        `SELECT dataset_id AS datasetId, well_name AS wellName, project, file_hash AS fileHash
         FROM training_job_datasets WHERE job_id = ? ORDER BY dataset_id`,
      )
      .all(req.params.id);
    const { limit: mLimit, offset: mOffset } = parsePagination(req);
    const metrics = (
      db
        .prepare(
          `SELECT id, scope, fold_index AS foldIndex, well_name AS wellName, epoch,
                  metrics_json AS metricsJson, created_at AS createdAt
           FROM training_metrics WHERE job_id = ? ORDER BY id LIMIT ? OFFSET ?`,
        )
        .all(req.params.id, mLimit, mOffset) as Array<Record<string, unknown>>
    ).map((metric) => ({
      ...metric,
      metrics: parseJson(String(metric.metricsJson), {}),
      metricsJson: undefined,
    }));
    const metricsTotal = (
      db
        .prepare('SELECT COUNT(*) AS n FROM training_metrics WHERE job_id = ?')
        .get(req.params.id) as { n: number }
    ).n;
    const eventRows = recentJobEvents(req.params.id);
    const events = eventRows.map(publicJobEvent);
    const lastEventId = eventRows.at(-1)?.id ?? 0;
    const jobDetail = publicTrainingJob(row);
    if (!scope.admin) delete (jobDetail as Record<string, unknown>).traceback; // §9.3.6 traceback 仅管理员
    return res.json({
      job: jobDetail,
      datasets,
      metrics,
      events,
      lastEventId,
      metricsTotal,
      metricsLimit: mLimit,
      metricsOffset: mOffset,
    });
  });

  router.post('/jobs/:id/cancel', (req, res) => {
    const row = trainingJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !jobRowAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    const denied = checkProjectRole(scope, String(row.project ?? ''), 'maintainer');
    if (denied) return res.status(denied.status).json({ error: denied.error });
    const status = String(row.status);
    if (['completed', 'failed', 'canceled'].includes(status)) {
      return res.status(409).json({ error: '当前状态不能取消' });
    }
    const updatedAt = now();
    if (status === 'queued') {
      db.prepare(
        `UPDATE training_jobs SET status='canceled', stage='canceled', progress=0,
          latest_message='排队任务已取消', cancel_requested=1, updated_at=?, finished_at=? WHERE id=?`,
      ).run(updatedAt, updatedAt, req.params.id);
    } else {
      db.prepare(
        `UPDATE training_jobs SET status='canceling', stage='canceling',
          latest_message='正在等待 Worker 安全取消', cancel_requested=1, updated_at=? WHERE id=?`,
      ).run(updatedAt, req.params.id);
    }
    insertEvent(req.params.id, 'training', {
      stage: status === 'queued' ? 'canceled' : 'canceling',
      message: status === 'queued' ? '排队任务已取消' : '已发送取消请求',
    });
    return res.json({ ok: true });
  });

  router.post('/jobs/:id/retry', (req, res) => {
    const original = trainingJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!original || !jobRowAccessible(original, scope)) return res.status(404).json({ error: '任务不存在' });
    const denied = checkProjectRole(scope, String(original.project ?? ''), 'maintainer');
    if (denied) return res.status(denied.status).json({ error: denied.error });
    if (!['failed', 'canceled'].includes(String(original.status))) {
      return res.status(409).json({ error: '只有失败或已取消任务可以重试' });
    }
    const originalConfig = normalizeMlConfig(parseJson(String(original.configJson ?? '{}'), {}));
    if (!originalConfig.formationGroup) {
      return res.status(409).json({ error: '历史全井训练任务不能直接重试，请新建任务并选择地层组' });
    }
    const sourceDatasets = db
      .prepare(
        `SELECT dataset_id AS id, well_name AS wellName, project, file_hash AS fileHash,
                snapshot_file AS snapshotFile
         FROM training_job_datasets WHERE job_id = ? ORDER BY dataset_id`,
      )
      .all(req.params.id) as Array<{
      id: number;
      wellName: string;
      project: string;
      fileHash: string;
      snapshotFile: string;
    }>;
    // 重试同样占用 GPU 队列，必须与新建任务一样过容量检查（plan §9.2），
    // 否则反复重试可绕过每用户/每项目/全局活跃上限。
    try {
      assertQueueCapacity(
        Number(original.createdBy),
        String(original.project),
        sourceDatasets.length,
      );
    } catch (qe) {
      return res.status(429).json({ error: qe instanceof Error ? qe.message : String(qe) });
    }
    const id = randomUUID();
    const workspace = path.join(TRAINING_ROOT, id);
    const inputDir = path.join(workspace, 'input');
    fs.mkdirSync(inputDir, { recursive: true });
    const datasets = sourceDatasets.map((dataset) => {
      if (!fs.existsSync(dataset.snapshotFile)) {
        throw new Error(`重试源快照不存在：dataset ${dataset.id}（原任务工作区可能已被清理）`);
      }
      // 先校验源快照哈希，再硬链接到新任务输入目录（同 inode，0 复制字节；
      // 不支持硬链接的文件系统回退复制）。原先「先复制再对副本重新哈希」
      // 对每个快照多读一遍全文件，重试 19 口井时翻倍耗时。
      if (sha256File(dataset.snapshotFile) !== dataset.fileHash) {
        throw new Error(`重试快照哈希不一致：dataset ${dataset.id}`);
      }
      const snapshotFile = path.join(inputDir, `${dataset.id}.xlsx`);
      linkSnapshot(dataset.snapshotFile, snapshotFile);
      return {
        id: dataset.id,
        name: dataset.wellName,
        project: dataset.project,
        status: 3,
        storedFile: path.basename(snapshotFile),
        wellName: dataset.wellName,
        fileHash: dataset.fileHash,
        snapshotFile,
      };
    });
    persistTrainingJob(
      {
        name: `${String(original.name)}（重试）`,
        project: String(original.project),
        config: originalConfig,
        labelMap: parseJson(String(original.labelMapJson ?? '{}'), {}),
        // 重试沿用原任务的预检模式：原任务以 fast 提交（曲线校验由 Worker 兜底），
        // 重试不应突然升级为 strict 把用户挡在提交外。
        preflightMode: original.preflightMode === 'fast' ? 'fast' : 'strict',
        createdBy: Number(original.createdBy),
        datasets,
        retryOf: req.params.id,
        attempt: Number(original.attempt ?? 1) + 1,
      },
      workspace,
      id,
    );
    return res.status(201).json({ ok: true, id });
  });

  return router;
};

// plan §5：模型 CRUD 列与序列化。tags 存 JSON 字符串，输出为 string[]；notes 为字符串。
// v3：模型可见性/操作按其来源训练任务的项目授权，序列化补 project 字段。
const MODEL_SELECT_COLS = `m.id, m.name, m.version, m.training_job_id AS trainingJobId, m.model_name AS modelName,
  m.status, m.deployed, m.metrics_json AS metricsJson, m.manifest_json AS manifestJson,
  m.tags, m.notes, m.created_by AS createdBy, m.created_at AS createdAt, t.project AS project`;
const VALID_MODEL_STATUSES = ['开发中', '已验证', '已废弃'];

function serializeModel(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    deployed: Boolean(row.deployed),
    metrics: parseJson(String(row.metricsJson), {}),
    manifest: parseJson(String(row.manifestJson), {}),
    tags: parseJson<string[]>(String(row.tags ?? '[]'), []),
    notes: String(row.notes ?? ''),
    metricsJson: undefined,
    manifestJson: undefined,
  };
}

/** plan §5.3：逐字段校验 PATCH 输入，返回 { sets, params } 或错误响应（null 表示已 res 过）。 */
function buildModelPatchSets(
  body: Record<string, unknown>,
  res: Response,
): { sets: string[]; params: Array<string | number> } | null {
  const sets: string[] = [];
  const params: Array<string | number> = [];
  if (body.name !== undefined) {
    const name = String(body.name).trim();
    if (name.length < 1 || name.length > 80) {
      res.status(400).json({ code: 'INVALID_NAME', error: '模型名称需为 1-80 个字符' });
      return null;
    }
    sets.push('name = ?');
    params.push(name);
  }
  if (body.status !== undefined) {
    const status = String(body.status);
    if (!VALID_MODEL_STATUSES.includes(status)) {
      res
        .status(400)
        .json({ code: 'INVALID_STATUS', error: '非法模型状态，仅支持：开发中/已验证/已废弃' });
      return null;
    }
    sets.push('status = ?');
    params.push(status);
  }
  if (body.deployed !== undefined) {
    if (typeof body.deployed !== 'boolean') {
      res.status(400).json({ code: 'INVALID_DEPLOYED', error: 'deployed 需为布尔值' });
      return null;
    }
    sets.push('deployed = ?');
    params.push(body.deployed ? 1 : 0);
  }
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) || body.tags.length > 10) {
      res
        .status(400)
        .json({ code: 'INVALID_TAGS', error: '标签需为不超过 10 个、每个 1-20 字符的字符串' });
      return null;
    }
    const cleaned: string[] = [];
    for (const tag of body.tags) {
      const s = String(tag).trim();
      if (s.length < 1 || s.length > 20) {
        res
          .status(400)
          .json({ code: 'INVALID_TAGS', error: '标签需为不超过 10 个、每个 1-20 字符的字符串' });
        return null;
      }
      if (!cleaned.includes(s)) cleaned.push(s); // 去重
    }
    sets.push('tags = ?');
    params.push(JSON.stringify(cleaned));
  }
  if (body.notes !== undefined) {
    const notes = String(body.notes);
    if (notes.length > 500) {
      res.status(400).json({ code: 'INVALID_NOTES', error: '备注不能超过 500 字符' });
      return null;
    }
    sets.push('notes = ?');
    params.push(notes);
  }
  return { sets, params };
}

export const modelRouter = (): Router => {
  const router = Router();
  router.use(express.json({ limit: '2mb' }));

  // plan §5.5：动态 where 组装——q/status/deployed/tag/project 过滤 + 白名单 sort/order；全部参数化。
  // v3：非系统管理员按「来源训练任务所属项目」的成员资格过滤。
  router.get('/', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const conds: string[] = [];
    const params: Array<number | string> = [];
    if (!scope.admin) {
      if (scope.projects.length === 0) {
        conds.push('0');
      } else {
        const ph = scope.projects.map(() => '?').join(',');
        conds.push(`t.project IN (${ph})`);
        params.push(...scope.projects);
      }
    }
    const q = String(req.query.q ?? '').trim();
    if (q) {
      conds.push('m.name LIKE ?');
      params.push(`%${q}%`);
    }
    const status = String(req.query.status ?? '').trim();
    if (status) {
      conds.push('m.status = ?');
      params.push(status);
    }
    const deployed = String(req.query.deployed ?? '');
    if (deployed === '0' || deployed === '1') {
      conds.push('m.deployed = ?');
      params.push(deployed);
    }
    const tag = String(req.query.tag ?? '').trim();
    if (tag) {
      conds.push('m.tags LIKE ?');
      params.push(`%"${tag}"%`);
    }
    const projectFilter = String(req.query.project ?? '').trim();
    if (projectFilter) {
      conds.push('t.project = ?');
      params.push(projectFilter);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const sortMap: Record<string, string> = { created_at: 'm.created_at', name: 'm.name' };
    const sortCol = sortMap[String(req.query.sort)] ?? 'm.created_at'; // 列名仅取白名单
    const order = String(req.query.order).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const { limit, offset } = parsePagination(req);
    const rows = db
      .prepare(
        `SELECT ${MODEL_SELECT_COLS} FROM model_versions m
         JOIN training_jobs t ON t.id = m.training_job_id ${where}
         ORDER BY ${sortCol} ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    const total = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM model_versions m JOIN training_jobs t ON t.id = m.training_job_id ${where}`,
        ).get(...params) as { n: number }
    ).n;
    return res.json({ models: rows.map(serializeModel), total, limit, offset });
  });
  router.get('/:id/download', (req, res) => {
    const row = db
      .prepare('SELECT artifact_dir AS artifactDir FROM model_versions WHERE id = ?')
      .get(req.params.id) as { artifactDir?: string } | undefined;
    const scope = resolveProjectScope(req.user!.id);
    if (!row?.artifactDir || !canAccessProject(scope, modelProject(req.params.id)))
      return res.status(404).json({ error: '模型不存在' });
    const file = String(req.query.file ?? 'manifest.json');
    if (!['manifest.json', 'metrics.json', 'fold_metrics.csv', 'model.pt'].includes(file)) {
      return res.status(400).json({ error: '不允许下载该文件' });
    }
    const target = path.join(row.artifactDir, file);
    if (!fs.existsSync(target)) return res.status(404).json({ error: '产物不存在' });
    return res.download(target, file);
  });
  router.get('/:id', (req, res) => {
    const row = db
      .prepare(
        `SELECT ${MODEL_SELECT_COLS} FROM model_versions m
         JOIN training_jobs t ON t.id = m.training_job_id WHERE m.id = ?`,
      )
      .get(req.params.id) as Record<string, unknown> | undefined;
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !canAccessProject(scope, modelProject(req.params.id))) {
      return res.status(404).json({ error: '模型不存在' });
    }
    return res.json({ model: serializeModel(row) });
  });

  // plan §5.3：PATCH 重命名/备注/状态/上线开关/标签。逐字段校验，动态拼 SET，全部参数化。
  // v3：编辑模型需「可编辑」及以上角色。
  router.patch('/:id', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const exists = db
      .prepare('SELECT 1 AS ok FROM model_versions WHERE id = ?')
      .get(req.params.id) as { ok?: number } | undefined;
    if (!exists || !canAccessProject(scope, modelProject(req.params.id))) {
      return res.status(404).json({ error: '模型不存在' });
    }
    const denied = checkProjectRole(scope, modelProject(req.params.id), 'maintainer');
    if (denied) return res.status(denied.status).json({ error: denied.error });
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const built = buildModelPatchSets(body, res);
    if (!built) return; // 校验失败已 res
    if (built.sets.length === 0) {
      return res.status(400).json({ code: 'EMPTY_PATCH', error: '没有需要更新的字段' });
    }
    built.params.push(req.params.id);
    db.prepare(`UPDATE model_versions SET ${built.sets.join(', ')} WHERE id = ?`).run(...built.params);
    const updated = db
      .prepare(
        `SELECT ${MODEL_SELECT_COLS} FROM model_versions m
         JOIN training_jobs t ON t.id = m.training_job_id WHERE m.id = ?`,
      )
      .get(req.params.id) as Record<string, unknown>;
    return res.json({ ok: true, model: serializeModel(updated) });
  });

  // plan §5.4：保护式 DELETE——已上线/被推理引用 → 409；先磁盘后 DB；artifact_dir 须在 TRAINING_ROOT 下。
  // 级联：模型删除时同步删除其来源训练任务（训练队列记录）及指标/事件/数据集引用/任务工作区。
  // 模型由训练任务注册且 training_job_id UNIQUE（1:1），不存在多模型共享一个任务的情形。
  // v3：删除模型需「可编辑」及以上角色。
  router.delete('/:id', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const row = db
      .prepare(
        'SELECT id, artifact_dir AS artifactDir, deployed, training_job_id AS trainingJobId FROM model_versions WHERE id = ?',
      )
      .get(req.params.id) as
      | { id: string; artifactDir: string; deployed: number; trainingJobId?: string }
      | undefined;
    if (!row || !canAccessProject(scope, modelProject(req.params.id))) {
      return res.status(404).json({ error: '模型不存在' });
    }
    const denied = checkProjectRole(scope, modelProject(req.params.id), 'maintainer');
    if (denied) return res.status(denied.status).json({ error: denied.error });
    if (Number(row.deployed) === 1) {
      return res.status(409).json({ code: 'MODEL_DEPLOYED', error: '模型已上线，请先下线再删除' });
    }
    const refN = (
      db
        .prepare('SELECT COUNT(*) AS n FROM prediction_jobs WHERE model_version_id = ?')
        .get(req.params.id) as { n: number }
    ).n;
    if (refN > 0) {
      return res.status(409).json({
        code: 'MODEL_REFERENCED',
        references: refN,
        error: `模型被 ${refN} 条推理结果引用，请先删除对应推理结果`,
      });
    }
    // 安全校验：artifact_dir 必须位于 TRAINING_ROOT 之下才允许删除（plan §13.5）。
    const root = path.resolve(TRAINING_ROOT);
    const dir = path.resolve(String(row.artifactDir));
    if (!dir.startsWith(root + path.sep)) {
      return res.status(500).json({ error: '模型产物目录异常，已中止删除' });
    }
    // 先磁盘后 DB：fs 失败则整体中止、DB 不动（plan §5.4/§13.6）。
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      return res.status(500).json({ error: `删除模型产物失败：${String(e)}` });
    }
    // 级联删除来源训练任务：训练队列记录 + 指标 + 事件 + 数据集引用（事务）。
    const trainingJobId = row.trainingJobId ?? null;
    let jobWorkspace: string | null = null;
    if (trainingJobId) {
      const job = db
        .prepare('SELECT workspace AS w FROM training_jobs WHERE id = ?')
        .get(trainingJobId) as { w?: string } | undefined;
      jobWorkspace = job?.w ?? null;
    }
    begin();
    try {
      if (trainingJobId) {
        db.prepare('DELETE FROM training_metrics WHERE job_id = ?').run(trainingJobId);
        db.prepare('DELETE FROM training_job_datasets WHERE job_id = ?').run(trainingJobId);
        db.prepare('DELETE FROM ml_job_events WHERE job_id = ?').run(trainingJobId);
        // 子重试任务的 retry_of 指向被删任务 → 置空，避免悬挂引用。
        db.prepare('UPDATE training_jobs SET retry_of = NULL WHERE retry_of = ?').run(trainingJobId);
        db.prepare('DELETE FROM training_jobs WHERE id = ?').run(trainingJobId);
      }
      db.prepare('DELETE FROM model_versions WHERE id = ?').run(req.params.id);
      commit();
    } catch (error) {
      rollback();
      return res.status(500).json({ error: `删除模型记录失败：${String(error)}` });
    }
    // 任务工作区清理：仅当位于 TRAINING_ROOT 之下时执行（plan §13.5）；
    // 失败不回滚已提交的 DB 删除（与推理任务删除一致）。
    if (
      jobWorkspace &&
      path.resolve(jobWorkspace).startsWith(path.resolve(TRAINING_ROOT) + path.sep)
    ) {
      try {
        fs.rmSync(jobWorkspace, { recursive: true, force: true });
      } catch {
        /* workspace 缺失/占用则忽略 */
      }
    }
    try {
      cleanOrphanSnapshots(); // 回收删除数据集引用后产生的孤儿 canonical 快照（plan §12.2.5）
    } catch {
      /* 快照清理失败不影响删除结果 */
    }
    return res.json({ ok: true, deletedTrainingJobId: trainingJobId });
  });
  return router;
};

// plan §6.2：推理任务保护式删除（事务删行 → 提交 → 删 workspace → 回收孤儿快照）。
// v3：可删除者 = 任务创建者本人 或 项目「可编辑」及以上（annotateOnly 由调用方传入控制）。
const PREDICTION_TERMINAL = ['completed', 'failed', 'canceled'];
type PredictionDeleteResult =
  | { ok: true }
  | { ok: false; status: number; code?: string; error: string };
function deletePredictionJobCascade(
  id: string,
  scope: ProjectScope,
  requesterId: number,
): PredictionDeleteResult {
  const row = predictionJobRow(id);
  if (!row || !predictionJobAccessible(row, scope)) {
    return { ok: false, status: 404, error: '任务不存在' };
  }
  const project = predictionJobProject(id);
  const isCreator = Number(row.createdBy) === requesterId;
  if (!isCreator) {
    const denied = checkProjectRole(scope, project, 'maintainer');
    if (denied) return { ok: false, status: denied.status, error: denied.error };
  }
  if (!PREDICTION_TERMINAL.includes(String(row.status))) {
    return { ok: false, status: 409, code: 'JOB_ACTIVE', error: '任务仍在进行，请先取消' };
  }
  begin();
  try {
    db.prepare('DELETE FROM ml_job_events WHERE job_id = ?').run(id);
    db.prepare('DELETE FROM prediction_job_datasets WHERE job_id = ?').run(id);
    db.prepare('DELETE FROM prediction_jobs WHERE id = ?').run(id);
    commit();
  } catch (error) {
    rollback();
    throw error; // 路由映射 500
  }
  // 推理展示使用的可编辑结果副本与任务同生命周期。
  deletePredictionResultDatasets(id);
  // workspace 清理：仅当位于 PREDICTION_ROOT 之下时执行（plan §13.5）。
  const workspace = String(row.workspace ?? '');
  if (workspace && path.resolve(workspace).startsWith(path.resolve(PREDICTION_ROOT) + path.sep)) {
    try {
      fs.rmSync(workspace, { recursive: true, force: true });
    } catch {
      /* workspace 缺失/占用则忽略，不回滚已提交的 DB 删除 */
    }
  }
  try {
    cleanOrphanSnapshots(); // plan §12.2.5：回收删除后产生的孤儿 canonical 快照
  } catch {
    /* 快照清理失败不影响删除结果 */
  }
  return { ok: true };
}

export const predictionRouter = (): Router => {
  const router = Router();
  router.use(express.json({ limit: '2mb' }));

  // 推理展示：仅返回已登记的结果工作簿；按任务分组由前端完成。
  router.get('/results', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const { sql, params } = projectScopeClause(scope, 'd.project', 'd.created_by');
    const rows = db
      .prepare(
        `SELECT d.id, d.name, d.size_bytes AS sizeBytes, d.created_at AS createdAt,
                d.project, d.source_dataset_id AS sourceDatasetId,
                p.id AS jobId, p.name AS jobName, p.finished_at AS finishedAt,
                p.model_version_id AS modelVersionId,
                m.name AS modelName, m.version AS modelVersion
         FROM danjing_dataset d
         JOIN prediction_jobs p ON p.id = d.source_job_id
         LEFT JOIN model_versions m ON m.id = p.model_version_id
         WHERE d.data_usage = 'prediction_result' AND p.status = 'completed'${sql}
         ORDER BY p.finished_at DESC, d.id ASC`,
      )
      .all(...params);
    return res.json({ results: rows });
  });

  router.post('/jobs', (req, res) => {
    try {
      const scope = resolveProjectScope(req.user!.id);
      const modelVersionId = String(req.body?.modelVersionId ?? '').trim();
      const model = db
        .prepare('SELECT id, artifact_dir AS artifactDir, manifest_json AS manifestJson FROM model_versions WHERE id = ?')
        .get(modelVersionId) as { id: string; artifactDir: string; manifestJson: string } | undefined;
      if (!model) return res.status(400).json({ error: '模型版本不存在' });
      // v3：发起推理是「标注员」及以上能力——模型对其所属项目成员开放。
      if (!canAccessProject(scope, modelProject(modelVersionId))) {
        return res.status(403).json({ error: '无法使用：你不是该模型所属项目的成员' });
      }
      const datasetIds = Array.isArray(req.body?.datasetIds)
        ? req.body.datasetIds.map(Number)
        : [];
      const rows = selectDatasetRows(datasetIds, { usage: 'inference' });
      if (rows.length === 0 || rows.length !== new Set(datasetIds).size) {
        return res.status(400).json({ error: '部分单井数据不存在' });
      }
      for (const r of rows) {
        if (!canAccessProject(scope, (r as { project?: string }).project)) {
          return res.status(403).json({ error: '无权使用部分单井数据' });
        }
      }
      const manifest = parseJson<Record<string, any>>(model.manifestJson, {});
      const manifestConfig = manifest.config && typeof manifest.config === 'object' ? manifest.config : {};
      const formationGroup = String(
        manifest.trainingScope?.name ?? manifestConfig.formation_group ?? manifestConfig.formationGroup ?? '',
      ).trim();
      const numFeats = Array.isArray(manifestConfig.num_feats)
        ? manifestConfig.num_feats.map(String)
        : Array.isArray(manifestConfig.numFeats) ? manifestConfig.numFeats.map(String) : ['GR'];
      const window = Number(manifestConfig.window ?? DEFAULT_ML_CONFIG.window);
      const scopeErrors = validatePredictionFormationScope(rows, formationGroup, numFeats, window);
      if (scopeErrors.length > 0) return res.status(400).json({ error: scopeErrors.join('；') });
      // plan §6.7：队列容量覆盖推理任务。单独 try/catch 映射 429，不被外层兜底 catch→400 吞掉。
      try {
        assertQueueCapacity(req.user!.id, undefined, datasetIds.length, 'prediction');
      } catch (qe) {
        return res.status(429).json({ error: qe instanceof Error ? qe.message : String(qe) });
      }
      const id = randomUUID();
      const workspace = path.join(PREDICTION_ROOT, id);
      const snapshots = snapshotDatasets(rows, path.join(workspace, 'input'));
      const createdAt = now();
      begin();
      try {
        db.prepare(
          `INSERT INTO prediction_jobs
           (id, name, model_version_id, status, stage, progress, latest_message,
            created_by, created_at, updated_at, workspace)
           VALUES (?, ?, ?, 'queued', 'queued', 0, '等待 GPU Worker', ?, ?, ?, ?)`,
        ).run(
          id,
          String(req.body?.name ?? '').trim() || `单井批量推理-${createdAt.slice(0, 10)}`,
          modelVersionId,
          req.user!.id,
          createdAt,
          createdAt,
          workspace,
        );
        const stmt = db.prepare(
          `INSERT INTO prediction_job_datasets
           (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const item of snapshots) {
          stmt.run(id, item.id, item.wellName, item.project, item.fileHash, item.snapshotFile);
        }
        insertEvent(id, 'prediction', { stage: 'queued', progress: 0, message: '推理任务已创建' });
        commit();
      } catch (error) {
        rollback();
        throw error;
      }
      return res.status(201).json({ ok: true, id });
    } catch (error) {
      return res.status(400).json({ error: String(error) });
    }
  });

  router.get('/jobs', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    // plan §6.5：动态 where——q/status/modelVersionId/project 过滤；全部参数化。
    // v3：可见性 = 输入数据集所属项目的成员资格（经 prediction_job_datasets 推导）。
    const conds: string[] = [];
    const params: Array<number | string> = [];
    if (!scope.admin) {
      if (scope.projects.length === 0) {
        conds.push('0');
      } else {
        const ph = scope.projects.map(() => '?').join(',');
        conds.push(
          `EXISTS (SELECT 1 FROM prediction_job_datasets pd WHERE pd.job_id = prediction_jobs.id AND pd.project IN (${ph}))`,
        );
        params.push(...scope.projects);
      }
    }
    const q = String(req.query.q ?? '').trim();
    if (q) {
      conds.push('name LIKE ?');
      params.push(`%${q}%`);
    }
    const status = String(req.query.status ?? '').trim();
    if (status) {
      conds.push('status = ?');
      params.push(status);
    }
    const modelVersionId = String(req.query.modelVersionId ?? '').trim();
    if (modelVersionId) {
      conds.push('model_version_id = ?');
      params.push(modelVersionId);
    }
    const projectFilter = String(req.query.project ?? '').trim();
    if (projectFilter) {
      conds.push(
        'EXISTS (SELECT 1 FROM prediction_job_datasets pd2 WHERE pd2.job_id = prediction_jobs.id AND pd2.project = ?)',
      );
      params.push(projectFilter);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const { limit, offset } = parsePagination(req);
    // 单查询取全列并在内存做序列化（与 predictionJobRow 输出完全一致），
    // 替代旧的「先查 id 再逐行 predictionJobRow」N+1 模式（limit=500 时多达 501 次查询）。
    const rows = db
      .prepare(
        `SELECT id, name, model_version_id AS modelVersionId, status, stage, progress,
                latest_message AS latestMessage, created_by AS createdBy,
                created_at AS createdAt, updated_at AS updatedAt, started_at AS startedAt,
                finished_at AS finishedAt, cancel_requested AS cancelRequested,
                error, workspace, result_json AS resultJson
         FROM prediction_jobs ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;
    const total = (
      db.prepare(`SELECT COUNT(*) AS n FROM prediction_jobs ${where}`).get(...params) as { n: number }
    ).n;
    const jobs = rows.map((row) => ({
      ...row,
      statusLabel: statusLabel[String(row.status)] ?? row.status,
      cancelRequested: Boolean(row.cancelRequested),
      result: parseJson(String(row.resultJson ?? ''), null),
      resultJson: undefined,
    }));
    return res.json({ jobs, total, limit, offset });
  });
  // plan §6.4：批量删除——ids 须为 1-100 个字符串数组；逐项独立成败，始终 200。
  router.post('/jobs/batch-delete', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const ids = req.body?.ids;
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 100 ||
      ids.some((x) => typeof x !== 'string')
    ) {
      return res.status(400).json({ error: 'ids 需为 1-100 个任务 ID 的数组' });
    }
    const results = ids.map((id) => {
      try {
        const r = deletePredictionJobCascade(id, scope, req.user!.id);
        return r.ok
          ? { id, ok: true }
          : { id, ok: false, ...(r.code ? { code: r.code } : {}), error: r.error };
      } catch (e) {
        return { id, ok: false, error: String(e) };
      }
    });
    return res.json({ ok: true, results });
  });
  router.get('/jobs/:id/events', (req, res) => {
    const row = predictionJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !predictionJobAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    streamEvents(req, res, req.params.id);
  });
  router.get('/jobs/:id/download', (req, res) => {
    const row = predictionJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !predictionJobAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    const result = row.result as Record<string, unknown> | null;
    const file = String(req.query.file ?? 'csv');
    if (file === 'csv') {
      const target = result?.resultCsv ? String(result.resultCsv) : '';
      if (!target || !fs.existsSync(target)) return res.status(404).json({ error: '结果不存在' });
      return res.download(target, 'prediction.csv');
    }
    const workbooks = Array.isArray(result?.workbooks) ? result.workbooks.map(String) : [];
    const target = workbooks.find((candidate) => path.basename(candidate) === path.basename(file));
    if (!target || !fs.existsSync(target)) return res.status(404).json({ error: '结果不存在' });
    return res.download(target, path.basename(target));
  });
  router.get('/jobs/:id', (req, res) => {
    const row = predictionJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !predictionJobAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    const datasets = db
      .prepare(
        `SELECT dataset_id AS datasetId, well_name AS wellName, project, file_hash AS fileHash
         FROM prediction_job_datasets WHERE job_id = ? ORDER BY dataset_id`,
      )
      .all(req.params.id);
    return res.json({ job: row, datasets });
  });
  // plan §6.3：删除推理任务（保护式，终态才可删）。复用共享 helper。
  router.delete('/jobs/:id', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    try {
      const r = deletePredictionJobCascade(req.params.id, scope, req.user!.id);
      if (r.ok) return res.json({ ok: true });
      return res.status(r.status).json(r.code ? { code: r.code, error: r.error } : { error: r.error });
    } catch (e) {
      return res.status(500).json({ error: String(e) });
    }
  });
  // plan §6.6：结果摘要——读 result.summary（worker 已写入，§6.8 含 perWell）。
  router.get('/jobs/:id/summary', (req, res) => {
    const row = predictionJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !predictionJobAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    const result = row.result as Record<string, unknown> | null;
    if (!result || !result.summary) return res.status(404).json({ error: '结果摘要不存在' });
    return res.json({ summary: result.summary });
  });
  router.post('/jobs/:id/cancel', (req, res) => {
    const row = predictionJobRow(req.params.id);
    const scope = resolveProjectScope(req.user!.id);
    if (!row || !predictionJobAccessible(row, scope)) return res.status(404).json({ error: '任务不存在' });
    // v3：取消 = 任务创建者本人 或 项目「可编辑」及以上。
    if (Number(row.createdBy) !== req.user!.id) {
      const denied = checkProjectRole(scope, predictionJobProject(req.params.id), 'maintainer');
      if (denied) return res.status(denied.status).json({ error: denied.error });
    }
    const status = String(row.status);
    if (['completed', 'failed', 'canceled'].includes(status)) {
      return res.status(409).json({ error: '当前状态不能取消' });
    }
    const at = now();
    if (status === 'queued') {
      db.prepare(
        `UPDATE prediction_jobs SET status='canceled', stage='canceled', cancel_requested=1,
         latest_message='排队任务已取消', updated_at=?, finished_at=? WHERE id=?`,
      ).run(at, at, req.params.id);
    } else {
      db.prepare(
        `UPDATE prediction_jobs SET status='canceling', stage='canceling', cancel_requested=1,
         latest_message='正在等待 Worker 安全取消', updated_at=? WHERE id=?`,
      ).run(at, req.params.id);
    }
    insertEvent(req.params.id, 'prediction', { stage: 'canceling', message: '已发送取消请求' });
    return res.json({ ok: true });
  });
  return router;
};

// plan §9.3.2/§9.3.4：支持每 Worker 独立凭据与令牌轮换——ML_INTERNAL_TOKEN(S) 可为逗号分隔集合，
// 每个 Worker 持其一；轮换时更新集合并重启 Worker。生产仍禁用默认 'dev-ml-token'。
const validInternalTokens = (): Set<string> => {
  const raw = `${process.env.ML_INTERNAL_TOKEN ?? ''},${process.env.ML_INTERNAL_TOKENS ?? ''}`;
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
};
const DEFAULT_INTERNAL_TOKEN = 'dev-ml-token';

// 常时（timing-safe）比较：对固定长度 sha256 摘要做 timingSafeEqual，避免逐字节提前返回泄露前缀。
const tokenEquals = (a: string, b: string): boolean => {
  if (a.length === 0 || b.length === 0) return false;
  const da = createHash('sha256').update(a).digest();
  const dbb = createHash('sha256').update(b).digest();
  return timingSafeEqual(da, dbb);
};

const internalAuth = (req: Request, res: Response, next: NextFunction): void => {
  const tokens = validInternalTokens();
  const usingDefault =
    tokens.size === 0 || (tokens.size === 1 && tokens.has(DEFAULT_INTERNAL_TOKEN));
  if (process.env.NODE_ENV === 'production' && usingDefault) {
    res.status(503).json({ error: '生产环境未配置 ML_INTERNAL_TOKEN(S)' });
    return;
  }
  const set = tokens.size > 0 ? tokens : new Set([DEFAULT_INTERNAL_TOKEN]);
  const presented = req.header('X-ML-Token') ?? '';
  if (!presented || ![...set].some((t) => tokenEquals(t, presented))) {
    res.status(401).json({ error: 'invalid ML token' });
    return;
  }
  next();
};

function findOwnedJob(id: string, workerId: string): { kind: 'training' | 'prediction'; row: any } {
  const training = db.prepare('SELECT * FROM training_jobs WHERE id = ?').get(id) as any;
  if (training) {
    if (training.worker_id !== workerId) throw new Error('Worker 不持有该训练任务租约');
    return { kind: 'training', row: training };
  }
  const prediction = db.prepare('SELECT * FROM prediction_jobs WHERE id = ?').get(id) as any;
  if (prediction) {
    if (prediction.worker_id !== workerId) throw new Error('Worker 不持有该推理任务租约');
    return { kind: 'prediction', row: prediction };
  }
  throw new Error('任务不存在');
}

export const mlInternalRouter = (): Router => {
  const router = Router();
  router.use(express.json({ limit: '10mb' }));
  router.use(internalAuth);

  router.post('/lease', (req, res) => {
    const workerId = String(req.body?.workerId ?? '').trim();
    if (!workerId) return res.status(400).json({ error: 'workerId required' });
    // 空闲快速路径：每个 Worker 每 ML_POLL_SECONDS(默认 3s) 轮询一次，绝大多数轮询无任务。
    // 原实现上来就 BEGIN IMMEDIATE 拿写锁——N 个空闲 Worker 也会持续与前端写请求
    // （标注保存/心跳/任务状态更新）争抢 SQLite 单写者锁。先无锁探测，确有排队任务
    // 才进入领租事务；探测与事务间的竞态由事务内的 `AND status='queued'` 条件兜底。
    const hasQueued =
      (db
        .prepare(`SELECT 1 AS x FROM training_jobs WHERE status = 'queued' LIMIT 1`)
        .get() as { x?: number } | undefined) != null ||
      (db
        .prepare(`SELECT 1 AS x FROM prediction_jobs WHERE status = 'queued' LIMIT 1`)
        .get() as { x?: number } | undefined) != null;
    if (!hasQueued) return res.json({ job: null });
    begin();
    try {
      const training = db
        .prepare(`SELECT * FROM training_jobs WHERE status='queued' ORDER BY created_at LIMIT 1`)
        .get() as any;
      if (training) {
        const at = now();
        db.prepare(
          `UPDATE training_jobs SET status='preprocessing', stage='starting', progress=0,
           latest_message='Worker 已领取任务', worker_id=?, lease_expires_at=?,
           started_at=COALESCE(started_at, ?), updated_at=? WHERE id=? AND status='queued'`,
        ).run(workerId, leaseUntil(), at, at, training.id);
        commit();
        const datasets = db
          .prepare(
            `SELECT dataset_id AS datasetId, well_name AS wellName, file_hash AS fileHash,
                    snapshot_file AS snapshotFile
             FROM training_job_datasets WHERE job_id=? ORDER BY dataset_id`,
          )
          .all(training.id);
        return res.json({
          job: {
            id: training.id,
            kind: 'training',
            name: training.name,
            project: training.project,
            config: parseJson(training.config_json, {}),
            labelMap: parseJson(training.label_map_json, {}),
            workspace: training.workspace,
            datasets,
          },
        });
      }
      const prediction = db
        .prepare(`SELECT * FROM prediction_jobs WHERE status='queued' ORDER BY created_at LIMIT 1`)
        .get() as any;
      if (prediction) {
        const model = db
          .prepare('SELECT artifact_dir AS artifactDir FROM model_versions WHERE id=?')
          .get(prediction.model_version_id) as { artifactDir: string } | undefined;
        if (!model) throw new Error('推理任务关联模型不存在');
        const at = now();
        db.prepare(
          `UPDATE prediction_jobs SET status='preprocessing', stage='starting', progress=0,
           latest_message='Worker 已领取任务', worker_id=?, lease_expires_at=?,
           started_at=COALESCE(started_at, ?), updated_at=? WHERE id=? AND status='queued'`,
        ).run(workerId, leaseUntil(), at, at, prediction.id);
        commit();
        return res.json({
          job: {
            id: prediction.id,
            kind: 'prediction',
            name: prediction.name,
            workspace: prediction.workspace,
            modelVersionId: prediction.model_version_id,
            modelArtifactDir: model.artifactDir,
          },
        });
      }
      commit();
      return res.json({ job: null });
    } catch (error) {
      rollback();
      return res.status(409).json({ error: String(error) });
    }
  });

  router.post('/jobs/:id/heartbeat', (req, res) => {
    try {
      const workerId = String(req.body?.workerId ?? '');
      const owned = findOwnedJob(req.params.id, workerId);
      const table = owned.kind === 'training' ? 'training_jobs' : 'prediction_jobs';
      // 终态保护：Worker 的心跳线程最长可在 complete/fail 之后仍滞留一次请求
      //（close() 只 join 5s，urlopen 超时 30s）。没有该条件时，迟到心跳会把
      // 已完成任务覆盖回训练中的 stage/progress。更新 0 行说明租约已失效 → 409。
      const updated = db.prepare(
        `UPDATE ${table} SET lease_expires_at=?, stage=?, progress=?, updated_at=?
         WHERE id=? AND worker_id=? AND status NOT IN ('completed','failed','canceled')`,
      ).run(
        leaseUntil(),
        String(req.body?.stage ?? owned.row.stage),
        clampProgress(req.body?.progress ?? owned.row.progress),
        now(),
        req.params.id,
        workerId,
      );
      if (updated.changes === 0) throw new Error('任务已结束或租约已失效，心跳不再受理');
      return res.json({ ok: true, cancelRequested: Boolean(owned.row.cancel_requested) });
    } catch (error) {
      return res.status(409).json({ error: String(error) });
    }
  });

  router.post('/jobs/:id/event', (req, res) => {
    try {
      const workerId = String(req.body?.workerId ?? '');
      const owned = findOwnedJob(req.params.id, workerId);
      const stage = String(req.body?.stage ?? owned.row.stage);
      const table = owned.kind === 'training' ? 'training_jobs' : 'prediction_jobs';
      // 终态保护：与 heartbeat 同因。迟到事件若照常执行，会把 completed/failed 任务
      // 的 status 按 stage 重新写回运行态（模型已注册却被拉回 cross_validation）。
      const updated = db.prepare(
        `UPDATE ${table} SET status=?, stage=?, progress=?, latest_message=?,
         lease_expires_at=?, updated_at=?
         WHERE id=? AND worker_id=? AND status NOT IN ('completed','failed','canceled')`,
      ).run(
        owned.row.cancel_requested ? 'canceling' : stageStatus(stage, owned.kind),
        stage,
        clampProgress(req.body?.progress ?? owned.row.progress),
        String(req.body?.message ?? owned.row.latest_message ?? ''),
        leaseUntil(),
        now(),
        req.params.id,
        workerId,
      );
      if (updated.changes === 0) throw new Error('任务已结束或租约已失效，事件不再受理');
      const event = { ...req.body };
      delete event.workerId;
      insertEvent(req.params.id, owned.kind, event);
      if (owned.kind === 'training' && req.body?.metric && typeof req.body.metric === 'object') {
        const metric = req.body.metric as Record<string, unknown>;
        db.prepare(
          `INSERT INTO training_metrics
           (job_id, scope, fold_index, well_name, epoch, metrics_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          req.params.id,
          String(metric.scope ?? 'metric'),
          metric.foldIndex == null ? null : Number(metric.foldIndex),
          metric.wellName == null ? null : String(metric.wellName),
          metric.epoch == null ? null : Number(metric.epoch),
          JSON.stringify(metric),
          now(),
        );
      }
      return res.json({ ok: true });
    } catch (error) {
      return res.status(409).json({ error: String(error) });
    }
  });

  router.post('/jobs/:id/complete', (req, res) => {
    try {
      const workerId = String(req.body?.workerId ?? '');
      const owned = findOwnedJob(req.params.id, workerId);
      const result = req.body?.result as Record<string, unknown> | undefined;
      if (!result) throw new Error('缺少任务结果');
      const at = now();
      if (owned.kind === 'training') {
        if (owned.row.model_version_id) {
          return res.json({ ok: true, modelVersionId: owned.row.model_version_id, duplicate: true });
        }
        const artifactDir = safeWorkspaceChild(owned.row.workspace, String(result.artifactDir ?? ''));
        const manifest =
          result.manifest && typeof result.manifest === 'object'
            ? ({ ...(result.manifest as Record<string, unknown>) } as Record<string, unknown>)
            : {};
        const datasets = db
          .prepare(
            `SELECT dataset_id AS datasetId, well_name AS wellName, project,
                    file_hash AS fileHash FROM training_job_datasets WHERE job_id=? ORDER BY dataset_id`,
          )
          .all(req.params.id);
        manifest.dataSnapshot = datasets;
        const manifestPath = path.join(artifactDir, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
        const modelVersionId = randomUUID();
        const version = `v${at.replace(/[-:TZ.]/g, '').slice(0, 14)}`;
        begin();
        try {
          db.prepare(
            `INSERT INTO model_versions
             (id, name, version, training_job_id, model_name, status, deployed,
              metrics_json, manifest_json, artifact_dir, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, '开发中', 0, ?, ?, ?, ?, ?)`,
          ).run(
            modelVersionId,
            owned.row.name,
            version,
            req.params.id,
            String(result.modelName ?? manifest.modelName ?? 'unknown'),
            JSON.stringify(result.metrics ?? {}),
            JSON.stringify(manifest),
            artifactDir,
            owned.row.created_by,
            at,
          );
          db.prepare(
            `UPDATE training_jobs SET status='completed', stage='completed', progress=100,
             latest_message='训练完成，模型已注册', finished_at=?, updated_at=?,
             lease_expires_at=NULL, model_version_id=? WHERE id=? AND worker_id=?`,
          ).run(at, at, modelVersionId, req.params.id, workerId);
          insertEvent(req.params.id, 'training', {
            stage: 'completed',
            progress: 100,
            message: '训练完成，模型已注册',
            modelVersionId,
          });
          commit();
        } catch (error) {
          rollback();
          throw error;
        }
        return res.json({ ok: true, modelVersionId });
      }
      const resultCsv = safeWorkspaceChild(owned.row.workspace, String(result.resultCsv ?? ''));
      const workbooks = Array.isArray(result.workbooks)
        ? result.workbooks.map((item) => safeWorkspaceChild(owned.row.workspace, String(item)))
        : [];
      // 平台批量推理的输入快照名为正整数数据 ID；API 临时井使用 api-well-*，不进入推理展示。
      const inputs = db
        .prepare(
          `SELECT dataset_id AS datasetId, well_name AS wellName, project
           FROM prediction_job_datasets WHERE job_id = ? AND dataset_id > 0`,
        )
        .all(req.params.id) as Array<{ datasetId: number; wellName: string | null; project: string | null }>;
      const byId = new Map(inputs.map((item) => [item.datasetId, item]));
      // complete 重试或上一次登记中断时，先清理该任务可能残留的结果副本。
      deletePredictionResultDatasets(req.params.id);
      const resultDatasets: Array<{
        id: number;
        sourceDatasetId: number;
        wellName: string;
        project: string;
      }> = [];
      try {
        for (const workbook of workbooks) {
          const sourceDatasetId = Number(path.basename(workbook, path.extname(workbook)));
          const input = byId.get(sourceDatasetId);
          if (!input || !fs.existsSync(workbook)) continue;
          const wellName = String(input.wellName ?? '').trim() || `单井-${sourceDatasetId}`;
          const project = String(input.project ?? '').trim() || '未分组';
          const registered = importDanjing(
            fs.readFileSync(workbook),
            wellName,
            project,
            Number(owned.row.created_by),
            {
              dataUsage: 'prediction_result',
              status: 3,
              sourceJobId: req.params.id,
              sourceDatasetId,
            },
          );
          resultDatasets.push({ id: registered.id, sourceDatasetId, wellName, project });
        }
      } catch (error) {
        deletePredictionResultDatasets(req.params.id);
        throw error;
      }
      const safeResult = { ...result, resultCsv, workbooks, resultDatasets };
      db.prepare(
        `UPDATE prediction_jobs SET status='completed', stage='completed', progress=100,
         latest_message='批量推理完成', result_json=?, finished_at=?, updated_at=?,
         lease_expires_at=NULL WHERE id=? AND worker_id=?`,
      ).run(JSON.stringify(safeResult), at, at, req.params.id, workerId);
      insertEvent(req.params.id, 'prediction', {
        stage: 'completed', progress: 100, message: '批量推理完成', summary: result.summary,
      });
      return res.json({ ok: true });
    } catch (error) {
      return res.status(409).json({ error: String(error) });
    }
  });

  router.post('/jobs/:id/fail', (req, res) => {
    try {
      const workerId = String(req.body?.workerId ?? '');
      const owned = findOwnedJob(req.params.id, workerId);
      const table = owned.kind === 'training' ? 'training_jobs' : 'prediction_jobs';
      const at = now();
      db.prepare(
        `UPDATE ${table} SET status='failed', stage='failed', latest_message='任务失败',
         error=?, traceback=?, finished_at=?, updated_at=?, lease_expires_at=NULL
         WHERE id=? AND worker_id=?`,
      ).run(
        String(req.body?.error ?? 'unknown error').slice(0, 10_000),
        String(req.body?.traceback ?? '').slice(0, 50_000),
        at,
        at,
        req.params.id,
        workerId,
      );
      insertEvent(req.params.id, owned.kind, {
        stage: 'failed', message: String(req.body?.error ?? '任务失败'),
      });
      return res.json({ ok: true });
    } catch (error) {
      return res.status(409).json({ error: String(error) });
    }
  });

  router.post('/jobs/:id/cancelled', (req, res) => {
    try {
      const workerId = String(req.body?.workerId ?? '');
      const owned = findOwnedJob(req.params.id, workerId);
      const table = owned.kind === 'training' ? 'training_jobs' : 'prediction_jobs';
      const at = now();
      db.prepare(
        `UPDATE ${table} SET status='canceled', stage='canceled', latest_message='任务已取消',
         finished_at=?, updated_at=?, lease_expires_at=NULL WHERE id=? AND worker_id=?`,
      ).run(at, at, req.params.id, workerId);
      insertEvent(req.params.id, owned.kind, { stage: 'canceled', message: '任务已取消' });
      return res.json({ ok: true });
    } catch (error) {
      return res.status(409).json({ error: String(error) });
    }
  });

  return router;
};

export function sweepMlLeases(): number {
  const cutoff = now();
  let changed = 0;
  begin();
  try {
    const training = db
      .prepare(
        `SELECT id, cancel_requested AS cancelRequested FROM training_jobs
         WHERE status IN (${ACTIVE_TRAINING.map(() => '?').join(',')})
           AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      )
      .all(...ACTIVE_TRAINING, cutoff) as Array<{ id: string; cancelRequested: number }>;
    for (const job of training) {
      if (job.cancelRequested) {
        db.prepare(
          `UPDATE training_jobs SET status='canceled', stage='canceled', finished_at=?,
           latest_message='Worker 租约过期，取消完成', worker_id=NULL, lease_expires_at=NULL,
           updated_at=? WHERE id=?`,
        ).run(cutoff, cutoff, job.id);
      } else {
        db.prepare(
          `UPDATE training_jobs SET status='queued', stage='queued',
           latest_message='Worker 租约过期，任务已重新排队', worker_id=NULL,
           lease_expires_at=NULL, updated_at=? WHERE id=?`,
        ).run(cutoff, job.id);
      }
      changed++;
    }
    const prediction = db
      .prepare(
        `SELECT id, cancel_requested AS cancelRequested FROM prediction_jobs
         WHERE status IN (${ACTIVE_PREDICTION.map(() => '?').join(',')})
           AND lease_expires_at IS NOT NULL AND lease_expires_at < ?`,
      )
      .all(...ACTIVE_PREDICTION, cutoff) as Array<{ id: string; cancelRequested: number }>;
    for (const job of prediction) {
      if (job.cancelRequested) {
        db.prepare(
          `UPDATE prediction_jobs SET status='canceled', stage='canceled', finished_at=?,
           latest_message='Worker 租约过期，取消完成', worker_id=NULL, lease_expires_at=NULL,
           updated_at=? WHERE id=?`,
        ).run(cutoff, cutoff, job.id);
      } else {
        db.prepare(
          `UPDATE prediction_jobs SET status='queued', stage='queued',
           latest_message='Worker 租约过期，任务已重新排队', worker_id=NULL,
           lease_expires_at=NULL, updated_at=? WHERE id=?`,
        ).run(cutoff, job.id);
      }
      changed++;
    }
    commit();
    return changed;
  } catch (error) {
    rollback();
    throw error;
  }
}

fs.mkdirSync(ML_ROOT, { recursive: true });
