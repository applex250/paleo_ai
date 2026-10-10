// 对外推理 API 网关：/api/v1（外部调用）+ /api/api-keys（密钥管理）+ 监控聚合。
// 设计要点：
// - 推理复用现有 prediction_jobs 队列：把调用方 JSON 行合成为规范单井工作簿写入任务
//   workspace/input/，由 GPU Worker 执行——新上线模型天然可调，共用队列容量控制（429）。
// - 鉴权双通道：X-API-Key / Authorization: Bearer 密钥（外部），或浏览器会话（在线测试）。
//   密钥哈希用于鉴权，密钥值用于授权用户重复复制。
// - 每个请求（含 401/403 失败）写入 api_usage_log，供监控页聚合展示。
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as XLSX from 'xlsx';
import { db } from './db';
import { DEFAULT_ML_CONFIG, PREDICTION_ROOT, assertQueueCapacity, sha256File } from './mlCore';
import { insertEvent } from './ml';
import { getSession, readSessionToken } from './auth';
import { resolveProjectScope } from './authz';
import { SHEET_CATEGORY_LABEL } from '../shared/wellWorkbookSchema';

const now = (): string => new Date().toISOString();
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const parseJson = <T>(value: string | null | undefined, fallback: T): T => {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const TERMINAL_STATUS = new Set(['completed', 'failed', 'canceled']);

// 输入边界：井数沿用 ML_MAX_INPUT_DATASETS（与 UI 批量推理同限），行数另有上限防单请求过大。
const MAX_WELLS = Math.max(1, Math.trunc(Number(process.env.ML_MAX_INPUT_DATASETS ?? 50)));
const MAX_ROWS_PER_WELL = 100_000;
const MAX_TOTAL_ROWS = 200_000;
const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 120;
const MAX_KEYS_PER_USER = 20;

// ---------------------------------------------------------------------------
// 鉴权与用量记录
// ---------------------------------------------------------------------------

export interface V1Auth {
  type: 'apiKey' | 'session';
  keyId: number | null;
  keyName: string | null;
  userId: number;
}

const extractApiKey = (req: Request): string | null => {
  const headerKey = req.header('X-API-Key')?.trim();
  if (headerKey) return headerKey;
  const bearer = req.header('Authorization')?.trim() ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(bearer);
  return match ? match[1]!.trim() : null;
};

const v1Auth = (req: Request, res: Response, next: NextFunction): void => {
  const presented = extractApiKey(req);
  if (presented) {
    const key = db
      .prepare(
        `SELECT id, name, created_by AS createdBy, revoked_at AS revokedAt
         FROM api_keys WHERE key_hash = ?`,
      )
      .get(sha256(presented)) as
      | { id: number; name: string; createdBy: number; revokedAt: string | null }
      | undefined;
    if (!key) {
      res.status(401).json({ code: 'INVALID_API_KEY', error: 'API 密钥无效' });
      return;
    }
    if (key.revokedAt) {
      res.status(403).json({ code: 'REVOKED_API_KEY', error: 'API 密钥已删除' });
      return;
    }
    db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), key.id);
    res.locals.v1Auth = { type: 'apiKey', keyId: key.id, keyName: key.name, userId: key.createdBy };
    next();
    return;
  }
  // 无密钥头：回退浏览器会话（推理服务页「快速测试」复用同一端点，保证测试即真实链路）
  const token = readSessionToken(req);
  const user = token ? getSession(token) : null;
  if (!user) {
    res.status(401).json({ code: 'UNAUTHENTICATED', error: '缺少 API 密钥或登录会话' });
    return;
  }
  req.user = user;
  res.locals.v1Auth = { type: 'session', keyId: null, keyName: null, userId: user.id };
  next();
};

/** 响应完成后异步落一条用量记录；失败不影响业务。 */
const usageLog = (req: Request, res: Response, next: NextFunction): void => {
  const startedAt = Date.now();
  res.on('finish', () => {
    try {
      const auth = res.locals.v1Auth as V1Auth | undefined;
      const meta = (res.locals.apiMeta ?? {}) as {
        modelVersionId?: string;
        jobId?: string;
        error?: string;
      };
      db.prepare(
        `INSERT INTO api_usage_log
         (api_key_id, auth_type, method, path, status_code, duration_ms,
          model_version_id, job_id, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        auth?.keyId ?? null,
        auth?.type ?? 'none',
        req.method,
        (req.originalUrl ?? req.url).split('?')[0]!,
        res.statusCode,
        Date.now() - startedAt,
        meta.modelVersionId ?? null,
        meta.jobId ?? null,
        meta.error ? String(meta.error).slice(0, 500) : null,
        now(),
      );
    } catch {
      /* 用量记录失败不影响业务响应 */
    }
  });
  next();
};

// ---------------------------------------------------------------------------
// 模型摘要与输入校验
// ---------------------------------------------------------------------------

interface ModelRow {
  id: string;
  name: string;
  version: string;
  model_name: string;
  status: string;
  deployed: number;
  metrics_json: string;
  manifest_json: string;
  created_at: string;
  created_by: number;
  /** v3：来源训练任务所属项目（对外推理按项目成员资格授权）。 */
  project: string | null;
}

// v3：模型对外可见性按「来源训练任务所属项目」授权，SELECT 附带 project 列。
const MODEL_SELECT = `SELECT m.id, m.name, m.version, m.model_name, m.status, m.deployed,
       m.metrics_json, m.manifest_json, m.created_at, m.created_by, t.project AS project
       FROM model_versions m JOIN training_jobs t ON t.id = m.training_job_id`;

const manifestInput = (
  manifestJson: string,
): {
  formationGroup: string;
  curves: string[];
  categoricalFields: string[];
  window: number;
  labels: string[];
} => {
  const manifest = parseJson<Record<string, any>>(manifestJson, {});
  const config = manifest?.config && typeof manifest.config === 'object' ? manifest.config : {};
  const curves = Array.isArray(config.num_feats)
    ? config.num_feats.map(String)
    : Array.isArray(config.numFeats)
      ? config.numFeats.map(String)
      : ['GR'];
  const labelNames =
    manifest?.labelNames && typeof manifest.labelNames === 'object' ? manifest.labelNames : {};
  return {
    formationGroup: String(
      manifest?.trainingScope?.name ?? config.formation_group ?? config.formationGroup ?? '',
    ).trim(),
    curves,
    // 所有当前模型都接收组/段/岩性 embedding；组由模型地层范围确定，段和岩性必须由调用方逐点提供。
    categoricalFields: ['段', '岩性'],
    window: Number(config.window ?? DEFAULT_ML_CONFIG.window),
    labels: Object.values(labelNames).map(String),
  };
};

const modelSummary = (row: ModelRow) => ({
  id: row.id,
  name: row.name,
  version: row.version,
  algorithm: row.model_name,
  status: row.status,
  createdAt: row.created_at,
  inputSchema: manifestInput(row.manifest_json),
  metrics: parseJson<Record<string, unknown>>(row.metrics_json, {}),
});

/** 规范化后的单井输入：深度升序 + 与 curves 对齐的数值列 + 逐点地质特征。 */
export interface NormalizedWell {
  name: string;
  depths: number[];
  values: number[][];
  segments: string[];
  lithologies: string[];
  dMin: number;
  dMax: number;
}

const nonEmptyText = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text : null;
};

const rowCategoricalValue = (
  row: Record<string, unknown>,
  names: string[],
): string | null => {
  for (const name of names) {
    const value = nonEmptyText(row[name]);
    if (value !== null) return value;
  }
  return null;
};

const validateWells = (
  body: Record<string, unknown>,
  curves: string[],
  windowSize: number,
): { wells: NormalizedWell[]; errors: string[] } => {
  const errors: string[] = [];
  const wellsRaw = Array.isArray(body.wells) ? body.wells : [];
  if (wellsRaw.length === 0) errors.push('wells 不能为空');
  if (wellsRaw.length > MAX_WELLS) errors.push(`井数 ${wellsRaw.length} 超过上限 ${MAX_WELLS}`);
  const wells: NormalizedWell[] = [];
  let totalRows = 0;
  const limit = Math.min(wellsRaw.length, MAX_WELLS);
  for (let i = 0; i < limit; i++) {
    const w = wellsRaw[i] as { wellName?: unknown; rows?: unknown } | null;
    const name = String(w?.wellName ?? '').trim() || `well-${i + 1}`;
    if (name.length > 64) {
      errors.push(`wells[${i}].wellName 过长（不超过 64 字符）`);
      continue;
    }
    const rowsRaw = Array.isArray(w?.rows) ? w.rows : [];
    if (rowsRaw.length === 0) {
      errors.push(`井 ${name}：rows 不能为空`);
      continue;
    }
    if (rowsRaw.length > MAX_ROWS_PER_WELL) {
      errors.push(`井 ${name}：行数 ${rowsRaw.length} 超过上限 ${MAX_ROWS_PER_WELL}`);
      continue;
    }
    totalRows += rowsRaw.length;
    const depths: number[] = [];
    const values: number[][] = [];
    const segments: string[] = [];
    const lithologies: string[] = [];
    let rowErrors = 0;
    for (let r = 0; r < rowsRaw.length; r++) {
      const row = rowsRaw[r];
      if (typeof row !== 'object' || row == null) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：须为对象`);
        rowErrors++;
        continue;
      }
      const rec = row as Record<string, unknown>;
      const depth = Number(rec['深度'] ?? rec['depth'] ?? rec['DEPTH']);
      if (!Number.isFinite(depth)) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：深度（深度/depth）缺失或非数值`);
        rowErrors++;
        continue;
      }
      const segment = rowCategoricalValue(rec, ['段', 'segment', 'member']);
      const lithology = rowCategoricalValue(rec, ['岩性', 'lithology', 'lith']);
      if (segment === null) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：段缺失或为空`);
        rowErrors++;
        continue;
      }
      if (lithology === null) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：岩性缺失或为空`);
        rowErrors++;
        continue;
      }
      if (segment.length > 128 || lithology.length > 128) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：段/岩性长度不能超过 128 字符`);
        rowErrors++;
        continue;
      }
      const vals: number[] = [];
      let badCurve: string | null = null;
      for (const c of curves) {
        const v = Number(rec[c]);
        if (!Number.isFinite(v)) {
          badCurve = c;
          break;
        }
        vals.push(v);
      }
      if (badCurve) {
        if (rowErrors < 3) errors.push(`井 ${name} 第 ${r + 1} 行：曲线 ${badCurve} 缺失或非数值`);
        rowErrors++;
        continue;
      }
      depths.push(depth);
      values.push(vals);
      // 先与深度/曲线保持同一索引，排序时一起移动，避免地质属性错配。
      segments.push(segment);
      lithologies.push(lithology);
    }
    if (rowErrors > 3) errors.push(`井 ${name}：另有 ${rowErrors - 3} 行数据无效（已省略）`);
    if (depths.length === 0) continue;
    // 深度升序排序（worker 展开时同样要求升序；等深/乱序会破坏切窗）
    const order = depths
      .map((d, idx) => [d, idx] as const)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const sortedDepths = order.map(([d]) => d);
    const sortedValues = order.map(([, idx]) => values[idx]!);
    const sortedSegments = order.map(([, idx]) => segments[idx]!);
    const sortedLithologies = order.map(([, idx]) => lithologies[idx]!);
    // 最长严格递增连续段须 ≥ window（与 worker 切窗要求对齐）
    let run = 1;
    let best = 1;
    for (let k = 1; k < sortedDepths.length; k++) {
      run = sortedDepths[k]! > sortedDepths[k - 1]! ? run + 1 : 1;
      if (run > best) best = run;
    }
    if (best < windowSize) {
      errors.push(`井 ${name}：连续递增深度点最多 ${best}，不足模型窗口 ${windowSize}`);
      continue;
    }
    wells.push({
      name,
      depths: sortedDepths,
      values: sortedValues,
      segments: sortedSegments,
      lithologies: sortedLithologies,
      dMin: sortedDepths[0]!,
      dMax: sortedDepths[sortedDepths.length - 1]!,
    });
  }
  if (totalRows > MAX_TOTAL_ROWS) errors.push(`总行数 ${totalRows} 超过上限 ${MAX_TOTAL_ROWS}`);
  return { wells, errors };
};

// ---------------------------------------------------------------------------
// 工作簿合成与任务创建
// ---------------------------------------------------------------------------

/** 把逐点地质属性压缩为连续区间，供 Python 展开器按深度还原。 */
const pointValuesToIntervals = (depths: number[], values: string[]): Array<{ top: number; bottom: number; value: string }> => {
  const intervals: Array<{ top: number; bottom: number; value: string }> = [];
  if (depths.length === 0) return intervals;
  let start = 0;
  for (let i = 1; i <= depths.length; i++) {
    if (i < depths.length && values[i] === values[start]) continue;
    intervals.push({ top: depths[start]!, bottom: depths[i - 1]!, value: values[start]! });
    start = i;
  }
  return intervals;
};

/**
 * 把调用方 JSON 行合成为规范单井工作簿（四类 sheet 基名与 Python 展开器约定一致）。
 * 组由模型绑定的 formationGroup 覆盖；段、岩性则由调用方逐点输入并压缩为区间，绝不静默填「未知」。
 */
export const buildApiWellWorkbook = (
  well: NormalizedWell,
  curves: string[],
  formationGroup: string,
): Buffer => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['井号', '深度', ...curves],
      ...well.values.map((vals, i) => [well.name, well.depths[i], ...vals]),
    ]),
    SHEET_CATEGORY_LABEL.measuredCurves,
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['井号', '顶深', '底深', '岩性'],
      ...pointValuesToIntervals(well.depths, well.lithologies).map((interval) => [
        well.name, interval.top, interval.bottom, interval.value,
      ]),
    ]),
    SHEET_CATEGORY_LABEL.lithology,
  );
  const segmentIntervals = pointValuesToIntervals(well.depths, well.segments);
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['井号', '道名', '层号', '顶深', '底深'],
      [well.name, '组', formationGroup || 'ALL', well.dMin, well.dMax],
      ...segmentIntervals.map((interval) => [well.name, '段', interval.value, interval.top, interval.bottom]),
    ]),
    SHEET_CATEGORY_LABEL.formation,
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '层号', '顶深', '底深', '文本']]),
    SHEET_CATEGORY_LABEL.text,
  );
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};

const createApiPredictionJob = (
  auth: V1Auth,
  model: ModelRow,
  wells: NormalizedWell[],
  curves: string[],
  formationGroup: string,
): string => {
  const id = randomUUID();
  const workspace = path.join(PREDICTION_ROOT, id);
  const inputDir = path.join(workspace, 'input');
  fs.mkdirSync(inputDir, { recursive: true });
  const entries = wells.map((well, i) => {
    const fileName = `api-well-${i + 1}.xlsx`;
    const filePath = path.join(inputDir, fileName);
    fs.writeFileSync(filePath, buildApiWellWorkbook(well, curves, formationGroup));
    return { fileName, well, fileHash: sha256File(filePath) };
  });
  const createdAt = now();
  const jobName = `API-${auth.keyName ?? '会话'}-${createdAt.slice(0, 10)}`;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `INSERT INTO prediction_jobs
       (id, name, model_version_id, status, stage, progress, latest_message,
        created_by, created_at, updated_at, workspace)
       VALUES (?, ?, ?, 'queued', 'queued', 0, '等待 GPU Worker', ?, ?, ?, ?)`,
    ).run(id, jobName, model.id, auth.userId, createdAt, createdAt, workspace);
    // dataset_id 用负数序号（-1、-2…）：prediction_job_datasets 主键为 (job_id, dataset_id)，
    // 多井若共用 0 会违反唯一约束（曾致多井 500）；负数亦永不与 danjing_dataset 的正整数 ID 冲突。
    const stmt = db.prepare(
      `INSERT INTO prediction_job_datasets
       (job_id, dataset_id, well_name, project, file_hash, snapshot_file)
       VALUES (?, ?, ?, 'api', ?, ?)`,
    );
    entries.forEach((e, idx) => stmt.run(id, -(idx + 1), e.well.name, e.fileHash, e.fileName));
    insertEvent(id, 'prediction', { stage: 'queued', progress: 0, message: 'API 推理任务已创建' });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return id;
};

// ---------------------------------------------------------------------------
// 结果组装
// ---------------------------------------------------------------------------

interface PredictionJobRow {
  id: string;
  model_version_id: string;
  status: string;
  stage: string;
  progress: number;
  latestMessage: string | null;
  error: string | null;
  resultJson: string | null;
  createdBy: number;
}

const loadPredictionJob = (id: string): PredictionJobRow | undefined =>
  db
    .prepare(
      `SELECT id, model_version_id, status, stage, progress, latest_message AS latestMessage,
              error, result_json AS resultJson, created_by AS createdBy
       FROM prediction_jobs WHERE id = ?`,
    )
    .get(id) as PredictionJobRow | undefined;

/** 解析 worker 产出的 prediction.csv 为精简 JSON 行（井号/深度/微相/置信度）。 */
const readResultPredictions = (resultJson: string | null): Array<Record<string, unknown>> => {
  const result = parseJson<Record<string, any>>(resultJson, {});
  const csvPath = result?.resultCsv ? String(result.resultCsv) : '';
  if (!csvPath || !fs.existsSync(csvPath)) return [];
  try {
    const wb = XLSX.read(fs.readFileSync(csvPath), { type: 'buffer', cellDates: false });
    const sheet = wb.Sheets[wb.SheetNames[0]!];
    if (!sheet) return [];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { raw: true, defval: null });
    return rows.map((r) => ({
      wellName: r['井号'] ?? null,
      depth: r['深度'] ?? null,
      label: r['预测微相'] ?? null,
      confidence: r['预测置信度'] ?? null,
    }));
  } catch {
    return [];
  }
};

const predictionResponse = (job: PredictionJobRow): Record<string, unknown> => {
  const model = db
    .prepare('SELECT id, name, version, model_name AS algorithm FROM model_versions WHERE id = ?')
    .get(job.model_version_id) as
    | { id: string; name: string; version: string; algorithm: string }
    | undefined;
  const base: Record<string, unknown> = {
    jobId: job.id,
    status: job.status,
    modelVersionId: job.model_version_id,
    model: model ?? null,
  };
  if (job.status === 'completed') {
    const result = parseJson<Record<string, any>>(job.resultJson, {});
    base.summary = result?.summary ?? null;
    base.predictions = readResultPredictions(job.resultJson);
    return base;
  }
  base.error = job.error ?? job.latestMessage ?? null;
  return base;
};

// ---------------------------------------------------------------------------
// 对外路由 /api/v1
// ---------------------------------------------------------------------------

export const externalV1Router = (): Router => {
  const router = Router();
  router.use(usageLog);
  router.use(v1Auth); // 鉴权在 body 解析之前：未认证请求不读主体（对齐 /api/datasets 约定）
  router.use(express.json({ limit: '10mb' }));

  router.get('/models', (_req, res) => {
    const auth = res.locals.v1Auth as V1Auth;
    const scope = resolveProjectScope(auth.userId);
    const rows = (
      scope.admin
        ? db
            .prepare(`${MODEL_SELECT} WHERE m.deployed = 1 ORDER BY m.created_at DESC`)
            .all()
        : scope.projects.length === 0
          ? []
          : db
              .prepare(
                `${MODEL_SELECT} WHERE m.deployed = 1 AND t.project IN (${scope.projects.map(() => '?').join(',')}) ORDER BY m.created_at DESC`,
              )
              .all(...scope.projects)
    ) as unknown as ModelRow[];
    const models = rows.map(modelSummary);
    return res.json({
      total: models.length,
      models,
      note: '仅返回已上线模型；密钥可见/可调用范围为持有人所属项目的模型',
    });
  });

  router.post('/predict', async (req, res) => {
    const auth = res.locals.v1Auth as V1Auth;
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      // 模型解析：latest（缺省）= 最新上线；指定 id 时必须存在且已上线
      const ref = String(body.modelVersionId ?? 'latest').trim() || 'latest';
      const model = (
        ref === 'latest'
          ? db
              .prepare(`${MODEL_SELECT} WHERE m.deployed = 1 ORDER BY m.created_at DESC LIMIT 1`)
              .get()
          : db.prepare(`${MODEL_SELECT} WHERE m.id = ?`).get(ref)
      ) as ModelRow | undefined;
      if (!model || !model.deployed) {
        res.locals.apiMeta = { error: 'MODEL_NOT_FOUND' };
        return res.status(404).json({
          code: 'MODEL_NOT_FOUND',
          error:
            ref === 'latest'
              ? '当前没有已上线的模型，请先在「模型注册与版本」页上线模型'
              : '模型不存在或未上线（仅已上线模型可调用）',
        });
      }
      const scope = resolveProjectScope(auth.userId);
      if (!scope.admin && !(typeof model.project === 'string' && scope.projects.includes(model.project))) {
        res.locals.apiMeta = { modelVersionId: model.id, error: 'MODEL_FORBIDDEN' };
        return res.status(403).json({
          code: 'MODEL_FORBIDDEN',
          error: '无权调用该模型（仅模型所属项目成员或管理员）',
        });
      }
      res.locals.apiMeta = { modelVersionId: model.id };
      const input = manifestInput(model.manifest_json);
      const { wells, errors } = validateWells(body, input.curves, input.window);
      if (errors.length > 0) {
        res.locals.apiMeta = { modelVersionId: model.id, error: 'INVALID_INPUT' };
        return res.status(400).json({
          code: 'INVALID_INPUT',
          error: errors.slice(0, 20).join('；'),
          errorCount: errors.length,
        });
      }
      try {
        assertQueueCapacity(auth.userId, undefined, wells.length, 'prediction');
      } catch (qe) {
        res.locals.apiMeta = { modelVersionId: model.id, error: 'QUEUE_FULL' };
        return res
          .status(429)
          .json({ code: 'QUEUE_FULL', error: qe instanceof Error ? qe.message : String(qe) });
      }
      const jobId = createApiPredictionJob(auth, model, wells, input.curves, input.formationGroup);
      res.locals.apiMeta = { modelVersionId: model.id, jobId };
      // 同步等待：轮询至终态或超时；客户端断开即停止等待（任务继续，可凭 jobId 轮询）。
      // 注意不能用 req 的 'close'（body 读毕即触发，并不代表断连）；
      // res 的 'close' 在响应未完成（!writableEnded）时触发才是真正的客户端断开。
      const waitSeconds = Math.min(
        Math.max(Math.trunc(Number(body.waitTimeoutSeconds ?? DEFAULT_WAIT_SECONDS)) || DEFAULT_WAIT_SECONDS, 1),
        MAX_WAIT_SECONDS,
      );
      const deadline = Date.now() + waitSeconds * 1000;
      let disconnected = false;
      res.on('close', () => {
        if (!res.writableEnded) disconnected = true;
      });
      while (Date.now() < deadline && !disconnected) {
        await sleep(1_000);
        const job = loadPredictionJob(jobId);
        if (!job) break;
        if (TERMINAL_STATUS.has(job.status)) return res.json(predictionResponse(job));
      }
      if (disconnected) return; // 连接已断开，无法也无需响应
      const job = loadPredictionJob(jobId);
      return res.status(202).json({
        jobId,
        status: job?.status ?? 'queued',
        progress: job?.progress ?? 0,
        latestMessage: job?.latestMessage ?? null,
        pollAfterMs: 2_000,
        pollUrl: `/api/v1/predictions/${jobId}`,
        message: '推理仍在进行，请稍后轮询 pollUrl 获取结果',
      });
    } catch (error) {
      // 500 兜底：响应不泄露内部细节，但真实异常必须落服务端日志便于排查
      console.error('[api-gateway] /predict 处理失败:', error);
      res.locals.apiMeta = { error: 'INTERNAL' };
      return res.status(500).json({ code: 'INTERNAL', error: '服务内部错误' });
    }
  });

  router.get('/predictions/:id', (req, res) => {
    const auth = res.locals.v1Auth as V1Auth;
    const job = loadPredictionJob(req.params.id);
    const scope = resolveProjectScope(auth.userId);
    // v3：任务可见性 = 输入数据集所属项目的成员资格。
    const jobProject = job
      ? (db
          .prepare(
            'SELECT project FROM prediction_job_datasets WHERE job_id = ? AND project IS NOT NULL LIMIT 1',
          )
          .get(job.id) as { project?: string } | undefined)?.project ?? null
      : null;
    if (!job || (!scope.admin && !(typeof jobProject === 'string' && scope.projects.includes(jobProject)))) {
      return res.status(404).json({ code: 'JOB_NOT_FOUND', error: '推理任务不存在' });
    }
    res.locals.apiMeta = { modelVersionId: job.model_version_id, jobId: job.id };
    if (!TERMINAL_STATUS.has(job.status)) {
      return res.json({
        jobId: job.id,
        status: job.status,
        progress: job.progress,
        latestMessage: job.latestMessage ?? null,
      });
    }
    return res.json(predictionResponse(job));
  });

  return router;
};

// ---------------------------------------------------------------------------
// 密钥管理 /api/api-keys（会话鉴权，由 index.ts 挂载 requireAuth）
// ---------------------------------------------------------------------------

export const apiKeyMgmtRouter = (): Router => {
  const router = Router();
  router.use(express.json({ limit: '64kb' }));

  router.get('/', (req, res) => {
    const scope = resolveProjectScope(req.user!.id);
    const cutoff = new Date(Date.now() - 24 * 3600_000).toISOString();
    const rows = (
      scope.admin
        ? db
            .prepare(
              `SELECT k.id, k.name, k.key_prefix AS keyPrefix, k.created_by AS createdBy,
                      u.username AS createdByUsername, k.created_at AS createdAt,
                      k.last_used_at AS lastUsedAt, k.revoked_at AS revokedAt,
                      k.key_value AS key
               FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
               WHERE k.revoked_at IS NULL ORDER BY k.id DESC`,
            )
            .all()
        : db
            .prepare(
              `SELECT k.id, k.name, k.key_prefix AS keyPrefix, k.created_by AS createdBy,
                      u.username AS createdByUsername, k.created_at AS createdAt,
                      k.last_used_at AS lastUsedAt, k.revoked_at AS revokedAt,
                      k.key_value AS key
               FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
               WHERE k.created_by = ? AND k.revoked_at IS NULL ORDER BY k.id DESC`,
            )
            .all(req.user!.id)
    ) as Array<{
      id: number;
      name: string;
      keyPrefix: string;
      createdBy: number;
      createdByUsername: string | null;
      createdAt: string;
      lastUsedAt: string | null;
      revokedAt: string | null;
      key: string;
    }>;
    // 两次聚合查询替代逐密钥 COUNT（旧实现每个密钥 2 条 SQL；admin 视图含全部用户密钥时放大明显）。
    const countsAll = new Map<number, number>();
    for (const r of db
      .prepare(
        'SELECT api_key_id AS k, COUNT(*) AS c FROM api_usage_log WHERE api_key_id IS NOT NULL GROUP BY api_key_id',
      )
      .all() as Array<{ k: number; c: number }>) {
      countsAll.set(r.k, r.c);
    }
    const counts24 = new Map<number, number>();
    for (const r of db
      .prepare(
        'SELECT api_key_id AS k, COUNT(*) AS c FROM api_usage_log WHERE api_key_id IS NOT NULL AND created_at >= ? GROUP BY api_key_id',
      )
      .all(cutoff) as Array<{ k: number; c: number }>) {
      counts24.set(r.k, r.c);
    }
    const keys = rows.map((r) => ({
      ...r,
      revoked: Boolean(r.revokedAt),
      callCount: countsAll.get(r.id) ?? 0,
      callCount24h: counts24.get(r.id) ?? 0,
    }));
    return res.json({ keys });
  });

  router.post('/', (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name || name.length > 64) {
      return res.status(400).json({ error: '密钥名称不能为空且不超过 64 字符' });
    }
    const active = (
      db
        .prepare('SELECT COUNT(*) AS n FROM api_keys WHERE created_by = ? AND revoked_at IS NULL')
        .get(req.user!.id) as { n: number }
    ).n;
    if (active >= MAX_KEYS_PER_USER) {
      return res.status(400).json({ error: `每用户最多 ${MAX_KEYS_PER_USER} 个有效密钥` });
    }
    const key = `ak_${randomBytes(24).toString('hex')}`;
    const createdAt = now();
    const result = db
      .prepare(
        'INSERT INTO api_keys (name, key_prefix, key_hash, key_value, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(name, key.slice(0, 10), sha256(key), key, req.user!.id, createdAt) as {
      lastInsertRowid: number | bigint;
    };
    return res.status(201).json({
      id: Number(result.lastInsertRowid),
      name,
      key,
      keyPrefix: key.slice(0, 10),
      createdAt,
      notice: '密钥已生成，可随时在推理服务页复制',
    });
  });

  router.delete('/:id', (req, res) => {
    if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: 'invalid id' });
    const scope = resolveProjectScope(req.user!.id);
    const row = db
      .prepare('SELECT id, created_by AS createdBy FROM api_keys WHERE id = ? AND revoked_at IS NULL')
      .get(Number(req.params.id)) as
      | { id: number; createdBy: number }
      | undefined;
    if (!row || (!scope.admin && Number(row.createdBy) !== req.user!.id)) {
      return res.status(404).json({ error: '密钥不存在' });
    }
    db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now(), row.id);
    return res.json({ ok: true });
  });

  return router;
};

// ---------------------------------------------------------------------------
// 监控聚合（GET /api/ops/monitoring）
// ---------------------------------------------------------------------------

export interface MonitoringSystemInput {
  diskBytes: { data: number; mlSnapshots: number; preflightCache: number };
  uploadConcurrency: number;
  taskDurationMs: { trainingAvg: number | null; predictionAvg: number | null };
  eventLoopLagMs: number;
  uptimeSeconds: number;
}

/** 单次聚合监控页所需的全部数据（系统部分由调用方传入，此处负责任务/API/事件聚合）。 */
export const buildMonitoringOverview = (
  input: MonitoringSystemInput,
  opts: { admin: boolean },
): Record<string, unknown> => {
  const cutoff24h = new Date(Date.now() - 24 * 3600_000).toISOString();
  const statusCounts = (table: string): Record<string, number> => {
    const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM ${table} GROUP BY status`).all() as Array<{
      status: string;
      n: number;
    }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r.n;
    return out;
  };
  const queueDepth = (table: string): { queued: number; active: number } => {
    const q = (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE status = 'queued'`).get() as { n: number }
    ).n;
    const a = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE status NOT IN ('completed','failed','canceled') AND status != 'queued'`)
        .get() as { n: number }
    ).n;
    return { queued: q, active: a };
  };
  const created24h = (table: string): number =>
    (
      db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE created_at >= ?`).get(cutoff24h) as {
        n: number;
      }
    ).n;

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS calls,
              SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errors,
              AVG(duration_ms) AS avgLatency
       FROM api_usage_log WHERE created_at >= ?`,
    )
    .get(cutoff24h) as { calls: number; errors: number | null; avgLatency: number | null };
  const hourly = db
    .prepare(
      `SELECT substr(created_at, 1, 13) AS hourKey, COUNT(*) AS calls,
              SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS errors,
              AVG(duration_ms) AS avgLatency
       FROM api_usage_log WHERE created_at >= ? GROUP BY hourKey ORDER BY hourKey`,
    )
    .all(cutoff24h) as Array<{
    hourKey: string;
    calls: number;
    errors: number | null;
    avgLatency: number | null;
  }>;
  const perModel = db
    .prepare(
      `SELECT l.model_version_id AS modelVersionId, m.name, COUNT(*) AS calls
       FROM api_usage_log l LEFT JOIN model_versions m ON m.id = l.model_version_id
       WHERE l.model_version_id IS NOT NULL
       GROUP BY l.model_version_id ORDER BY calls DESC LIMIT 20`,
    )
    .all() as Array<{ modelVersionId: string; name: string | null; calls: number }>;
  // 密钥明细仅管理员可见（避免普通成员看到他人密钥使用情况）
  const perKey = opts.admin
    ? (db
        .prepare(
          `SELECT k.id, k.name, k.key_prefix AS keyPrefix, k.revoked_at AS revokedAt,
                  COUNT(l.id) AS calls, MAX(l.created_at) AS lastUsedAt
           FROM api_keys k LEFT JOIN api_usage_log l ON l.api_key_id = k.id
           WHERE k.revoked_at IS NULL
           GROUP BY k.id ORDER BY k.id DESC`,
        )
        .all() as Array<{
        id: number;
        name: string;
        keyPrefix: string;
        revokedAt: string | null;
        calls: number;
        lastUsedAt: string | null;
      }>)
    : [];
  const recent = (
    opts.admin
      ? db
          .prepare(
            `SELECT l.id, l.created_at AS createdAt, l.auth_type AS authType, k.name AS keyName,
                    l.method, l.path, l.status_code AS statusCode, l.duration_ms AS durationMs,
                    l.model_version_id AS modelVersionId, m.name AS modelName, l.job_id AS jobId, l.error
             FROM api_usage_log l
             LEFT JOIN api_keys k ON k.id = l.api_key_id AND k.revoked_at IS NULL
             LEFT JOIN model_versions m ON m.id = l.model_version_id
             ORDER BY l.id DESC LIMIT 50`,
          )
          .all()
      : db
          .prepare(
            `SELECT l.id, l.created_at AS createdAt, l.auth_type AS authType,
                    l.method, l.path, l.status_code AS statusCode, l.duration_ms AS durationMs,
                    l.model_version_id AS modelVersionId, m.name AS modelName, l.job_id AS jobId
             FROM api_usage_log l
             LEFT JOIN model_versions m ON m.id = l.model_version_id
             ORDER BY l.id DESC LIMIT 50`,
          )
          .all()
  ) as Array<Record<string, unknown>>;
  const events = (
    db
      .prepare(
        `SELECT e.id, e.job_id AS jobId, e.kind, e.event_json AS eventJson,
                e.created_at AS createdAt,
                COALESCE(t.name, p.name, substr(e.job_id, 1, 8)) AS jobName
         FROM ml_job_events e
         LEFT JOIN training_jobs t ON e.kind = 'training' AND t.id = e.job_id
         LEFT JOIN prediction_jobs p ON e.kind = 'prediction' AND p.id = e.job_id
         ORDER BY e.id DESC LIMIT 60`,
      )
      .all() as Array<{
      id: number;
      jobId: string;
      kind: string;
      eventJson: string;
      createdAt: string;
      jobName: string;
    }>
  ).map((e) => {
    const parsed = parseJson<Record<string, unknown>>(e.eventJson, {});
    return {
      id: e.id,
      jobId: e.jobId,
      kind: e.kind,
      jobName: e.jobName,
      stage: parsed.stage ?? null,
      progress: parsed.progress ?? null,
      message: parsed.message ?? null,
      createdAt: e.createdAt,
    };
  });

  const calls = Number(totals?.calls ?? 0);
  const errors = Number(totals?.errors ?? 0);
  return {
    system: {
      ...input,
      uploadedAt: now(),
    },
    queues: {
      training: queueDepth('training_jobs'),
      prediction: queueDepth('prediction_jobs'),
    },
    jobs: {
      training: {
        statusCounts: statusCounts('training_jobs'),
        created24h: created24h('training_jobs'),
        avgDurationMs: input.taskDurationMs.trainingAvg,
      },
      prediction: {
        statusCounts: statusCounts('prediction_jobs'),
        created24h: created24h('prediction_jobs'),
        avgDurationMs: input.taskDurationMs.predictionAvg,
      },
    },
    api: {
      totals24h: {
        calls,
        errors,
        errorRate: calls > 0 ? errors / calls : 0,
        avgLatencyMs: totals?.avgLatency != null ? Math.round(Number(totals.avgLatency)) : null,
      },
      // 仅返回有数据的桶（hourStart 为该小时 UTC 起始 ISO）；
      // 连续 24 小时横轴由前端按本地时区补零构造，避免稀疏轴与时区错位。
      hourly: hourly.map((h) => ({
        hourStart: new Date(`${h.hourKey}:00:00.000Z`).toISOString(),
        calls: Number(h.calls),
        errors: Number(h.errors ?? 0),
        avgLatencyMs: h.avgLatency != null ? Math.round(Number(h.avgLatency)) : 0,
      })),
      perModel,
      perKey,
      recent,
      admin: opts.admin,
    },
    events,
    generatedAt: now(),
  };
};
