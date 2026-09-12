import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as XLSX from 'xlsx';
import { db } from './db';
import { DATA_DIR } from './util';
import {
  REQUIRED_SHEET_CATEGORIES,
  classifySheetNames,
  collectWellNumbersFromMatrix,
  matchSheetCategory,
  normalizeHeaderCell,
  normalizeHeaders,
  type RequiredSheetCategory,
} from '../shared/wellWorkbookSchema';

const ML_REQUIRED_HEADERS: Record<RequiredSheetCategory, readonly string[]> = {
  measuredCurves: ['井号', '深度'],
  lithology: ['井号', '顶深', '底深', '岩性'],
  formation: ['井号', '道名', '层号', '顶深', '底深'],
  text: ['井号', '道名', '顶深', '底深', '文本'],
};

export const ML_ROOT = path.join(DATA_DIR, 'ml');
export const TRAINING_ROOT = path.join(ML_ROOT, 'jobs');
export const PREDICTION_ROOT = path.join(ML_ROOT, 'predictions');

export const SUPPORTED_ML_MODELS = [
  'cnn',
  'lstm',
  'cnnlstm',
  'transformer',
  'tcn',
  'tcn_bilstm',
  'tcn_bilstm_attn',
  'tcn_bilstm_markov',
] as const;

export const SUPPORTED_TRAIN_CURVES = [
  'CAL',
  'BS',
  'GR',
  'RXO',
  'RT',
  'AC',
  'TNPL',
  'DEN',
  'PE',
  'DT',
  'ZDEN',
] as const;

export type TrainingMode = 'cross_validation' | 'manual_split';

export interface MlTrainConfig {
  formationGroup: string;
  trainingMode: TrainingMode;
  validationDatasetIds: number[];
  modelName: string;
  numFeats: string[];
  epochs: number;
  lr: number;
  weightDecay: number;
  batchSize: number;
  window: number;
  stride: number;
  seed: number;
  device: 'cuda' | 'cpu';
  useLithSegFeatures: boolean;
  useClassWeights: boolean;
  lossMode: string;
  lambdaMap: number;
  lambdaCons: number;
  reproducibilityMode: 'strict' | 'fast';
  ampDtype: '' | 'bf16' | 'fp16';
}

export const DEFAULT_ML_CONFIG: MlTrainConfig = {
  formationGroup: '',
  trainingMode: 'cross_validation',
  validationDatasetIds: [],
  modelName: 'tcn_bilstm_markov',
  numFeats: ['GR'],
  epochs: 20,
  lr: 2e-3,
  weightDecay: 1e-4,
  batchSize: 16,
  window: 128,
  stride: 64,
  seed: 49,
  device: 'cuda',
  useLithSegFeatures: true,
  useClassWeights: false,
  lossMode: 'cls',
  lambdaMap: 0.05,
  lambdaCons: 0.02,
  reproducibilityMode: 'strict',
  ampDtype: '',
};

const finiteNumber = (value: unknown, fallback: number): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export function normalizeMlConfig(raw: unknown): MlTrainConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const trainingMode: TrainingMode = input.trainingMode === 'manual_split' ? 'manual_split' : 'cross_validation';
  const validationDatasetIds = Array.isArray(input.validationDatasetIds)
    ? [...new Set(input.validationDatasetIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : [];
  const config: MlTrainConfig = {
    formationGroup: String(input.formationGroup ?? DEFAULT_ML_CONFIG.formationGroup).trim(),
    trainingMode,
    validationDatasetIds,
    modelName: String(input.modelName ?? DEFAULT_ML_CONFIG.modelName).trim().toLowerCase(),
    numFeats: Array.isArray(input.numFeats)
      ? [...new Set(input.numFeats.map((x) => String(x).trim().toUpperCase()).filter(Boolean))]
      : [...DEFAULT_ML_CONFIG.numFeats],
    epochs: Math.trunc(finiteNumber(input.epochs, DEFAULT_ML_CONFIG.epochs)),
    lr: finiteNumber(input.lr, DEFAULT_ML_CONFIG.lr),
    weightDecay: finiteNumber(input.weightDecay, DEFAULT_ML_CONFIG.weightDecay),
    batchSize: Math.trunc(finiteNumber(input.batchSize, DEFAULT_ML_CONFIG.batchSize)),
    window: Math.trunc(finiteNumber(input.window, DEFAULT_ML_CONFIG.window)),
    stride: Math.trunc(finiteNumber(input.stride, DEFAULT_ML_CONFIG.stride)),
    seed: Math.trunc(finiteNumber(input.seed, DEFAULT_ML_CONFIG.seed)),
    device: input.device === 'cpu' ? 'cpu' : 'cuda',
    useLithSegFeatures: input.useLithSegFeatures !== false,
    useClassWeights: input.useClassWeights === true,
    lossMode: String(input.lossMode ?? DEFAULT_ML_CONFIG.lossMode).trim().toLowerCase(),
    lambdaMap: finiteNumber(input.lambdaMap, DEFAULT_ML_CONFIG.lambdaMap),
    lambdaCons: finiteNumber(input.lambdaCons, DEFAULT_ML_CONFIG.lambdaCons),
    reproducibilityMode: input.reproducibilityMode === 'fast' ? 'fast' : 'strict',
    ampDtype: input.ampDtype === 'bf16' ? 'bf16' : input.ampDtype === 'fp16' ? 'fp16' : '',
  };
  if (config.device === 'cpu') config.ampDtype = '';
  if (config.trainingMode === 'cross_validation') config.validationDatasetIds = [];
  if (!(SUPPORTED_ML_MODELS as readonly string[]).includes(config.modelName)) {
    throw new Error(`不支持的模型架构：${config.modelName}`);
  }
  if (
    config.numFeats.length === 0 ||
    config.numFeats.some((x) => !(SUPPORTED_TRAIN_CURVES as readonly string[]).includes(x))
  ) {
    throw new Error('训练特征曲线无效');
  }
  if (config.epochs < 1 || config.epochs > 500) throw new Error('Epoch 必须在 1..500');
  if (config.batchSize < 1 || config.batchSize > 1024) throw new Error('Batch 必须在 1..1024');
  if (config.window < 16 || config.window > 4096) throw new Error('窗口必须在 16..4096');
  if (config.stride < 1 || config.stride > config.window) throw new Error('步长必须在 1..窗口');
  if (!(config.lr > 0) || !(config.weightDecay >= 0)) throw new Error('学习率或权重衰减无效');
  validateTrainingResources(config); // plan §9.1：模型相关窗口/batch 上限、CPU 上限、显存预估
  return config;
}

// ---------- 训练资源边界（plan §9.1）----------
// 注意力模型窗口² 为 O(window²) 显存，需更严格上限；其余沿用通用上限。
const ATTENTION_MODELS = new Set(['transformer', 'tcn_bilstm_attn', 'tcn_bilstm_markov']);
const MODEL_WINDOW_CAPS: Record<string, number> = {
  transformer: 1024,
  tcn_bilstm_attn: 1024,
  tcn_bilstm_markov: 1024,
};
const MODEL_BATCH_CAPS: Record<string, number> = {
  transformer: 64,
  tcn_bilstm_attn: 64,
  tcn_bilstm_markov: 64,
};
// CPU 训练单独的更紧窗口/batch/epoch 上限（plan §9.1.5）。
const CPU_LIMITS = { window: 512, batchSize: 128, epochs: 50 };
// 各模型参数量级粗估（用于参数+优化器状态显存估算）。
const MODEL_PARAM_ESTIMATE: Record<string, number> = {
  cnn: 2e5,
  lstm: 1e6,
  cnnlstm: 1.2e6,
  transformer: 3e6,
  tcn: 8e5,
  tcn_bilstm: 1.5e6,
  tcn_bilstm_attn: 1.8e6,
  tcn_bilstm_markov: 2e6,
};

/** 估算单步训练峰值显存（字节）。保守按 fp32；注意力项 O(batch·window²)。 */
export function estimateTrainingVramBytes(cfg: MlTrainConfig): number {
  const dtypeBytes = 4;
  const { window, batchSize: batch } = cfg;
  let bytes = 0;
  if (ATTENTION_MODELS.has(cfg.modelName)) {
    // Q,K,V,attn 矩阵 + 缩放 + 反向梯度，保守 8 缓冲。
    bytes += batch * window * window * dtypeBytes * 8;
  }
  const featDim = cfg.numFeats.length + (cfg.useLithSegFeatures ? 5 : 0);
  bytes += batch * window * featDim * dtypeBytes * 12 * 2; // 激活×层(12)×梯度
  const baseParams = MODEL_PARAM_ESTIMATE[cfg.modelName] ?? 1e6;
  bytes += baseParams * dtypeBytes * 3; // 参数 + AdamW 两阶状态
  return Math.ceil(bytes * 1.2); // 安全系数
}

/** Worker 显存配额（GB），可经 ML_MAX_VRAM_GB 覆盖；默认 24（常见 GPU，偏保守）。 */
export const workerVramQuotaBytes = (): number =>
  Math.max(1, Number(process.env.ML_MAX_VRAM_GB ?? 24)) * 1024 ** 3;

/**
 * 校验训练资源边界：模型相关窗口/batch 上限、CPU 上限、显存预估超配额则拒绝（plan §9.1）。
 * 在任务入队前（normalizeMlConfig 末尾）调用，避免等待 CUDA OOM。违例抛错（→ 路由 400）。
 */
export function validateTrainingResources(cfg: MlTrainConfig): void {
  const windowCap = MODEL_WINDOW_CAPS[cfg.modelName] ?? 4096;
  if (cfg.window > windowCap) {
    throw new Error(`模型 ${cfg.modelName} 的窗口上限为 ${windowCap}（当前 ${cfg.window}）`);
  }
  const batchCap = MODEL_BATCH_CAPS[cfg.modelName] ?? 1024;
  if (cfg.batchSize > batchCap) {
    throw new Error(`模型 ${cfg.modelName} 的 batch 上限为 ${batchCap}（当前 ${cfg.batchSize}）`);
  }
  if (cfg.device === 'cpu') {
    if (cfg.window > CPU_LIMITS.window) {
      throw new Error(`CPU 训练窗口上限 ${CPU_LIMITS.window}（当前 ${cfg.window}）`);
    }
    if (cfg.batchSize > CPU_LIMITS.batchSize) {
      throw new Error(`CPU 训练 batch 上限 ${CPU_LIMITS.batchSize}（当前 ${cfg.batchSize}）`);
    }
    if (cfg.epochs > CPU_LIMITS.epochs) {
      throw new Error(`CPU 训练 epoch 上限 ${CPU_LIMITS.epochs}（当前 ${cfg.epochs}）`);
    }
  }
  if (cfg.device === 'cuda') {
    const est = estimateTrainingVramBytes(cfg);
    const quota = workerVramQuotaBytes();
    if (est > quota) {
      throw new Error(
        `预估显存 ${(est / 1024 ** 3).toFixed(2)} GiB 超过配额 ${(quota / 1024 ** 3).toFixed(0)} GiB` +
          `（可经 ML_MAX_VRAM_GB 调整），任务已拒绝`,
      );
    }
  }
}

/**
 * 队列容量与输入边界校验（plan §9.2 / §6.7）：每用户/每项目/全局活跃任务上限、单任务输入数据集数上限、
 * 磁盘预算预留。超限抛错（路由映射 429）。活跃 = 非 completed/failed/canceled。
 * 上限可经 ML_QUEUE_PER_USER / ML_QUEUE_PER_PROJECT / ML_QUEUE_GLOBAL /
 * ML_MAX_INPUT_DATASETS / ML_DISK_BUDGET_GB 覆盖。
 *
 * kind='prediction'（推理路由）时，userActive 与 globalActive 统计 = training_jobs + prediction_jobs 活跃数
 * （两者共用 GPU 队列）；默认 kind='training' 仅统计 training_jobs，保证既有训练调用点与
 * resourceLimits.selftest.ts 行为不变。每项目检查仅在传入 project 时执行（仅统计 training_jobs，
 * 因 prediction_jobs 无 project 列；预测路由不传 project）。
 */
export function assertQueueCapacity(
  createdBy: number,
  project?: string,
  datasetCount = 0,
  kind: 'training' | 'prediction' = 'training',
): void {
  const perUser = Math.max(1, Math.trunc(Number(process.env.ML_QUEUE_PER_USER ?? 4)));
  const perProject = Math.max(1, Math.trunc(Number(process.env.ML_QUEUE_PER_PROJECT ?? 8)));
  const global = Math.max(1, Math.trunc(Number(process.env.ML_QUEUE_GLOBAL ?? 16)));
  const maxInput = Math.max(1, Math.trunc(Number(process.env.ML_MAX_INPUT_DATASETS ?? 50)));
  const activeNotIn = "status NOT IN ('completed','failed','canceled')";

  if (datasetCount > maxInput) {
    throw new Error(`单任务输入数据集数 ${datasetCount} 超过上限 ${maxInput}（ML_MAX_INPUT_DATASETS）`);
  }

  // kind='prediction' 时 user/global 活跃数 = 训练 + 推理；否则仅训练（向后兼容）。
  const countActive = (table: string, whereUser: boolean): number =>
    (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${table} WHERE ${whereUser ? 'created_by = ? AND ' : ''}${activeNotIn}`,
        )
        .get(...(whereUser ? [createdBy] : [])) as { n: number }
    ).n;
  const userActive =
    kind === 'prediction'
      ? countActive('training_jobs', true) + countActive('prediction_jobs', true)
      : countActive('training_jobs', true);
  if (userActive >= perUser) {
    throw new Error(`已达每用户最大活跃任务数 ${perUser}（当前 ${userActive}），请等待已有任务结束`);
  }

  if (project) {
    const projActive = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM training_jobs WHERE project = ? AND ${activeNotIn}`)
        .get(project) as { n: number }
    ).n;
    if (projActive >= perProject) {
      throw new Error(`已达每项目最大活跃任务数 ${perProject}（项目 ${project}，当前 ${projActive}）`);
    }
  }

  const globalActive =
    kind === 'prediction'
      ? countActive('training_jobs', false) + countActive('prediction_jobs', false)
      : countActive('training_jobs', false);
  if (globalActive >= global) {
    throw new Error(`已达全局队列上限 ${global}（当前 ${globalActive}），请稍后重试`);
  }

  // 磁盘预算预留：可用空间不足则拒绝（避免训练把磁盘写满）。
  const budgetGb = Math.max(0, Number(process.env.ML_DISK_BUDGET_GB ?? 5));
  if (budgetGb > 0) {
    try {
      const stat = fs.statfsSync(DATA_DIR);
      const availBytes = stat.bavail * stat.bsize;
      if (availBytes < budgetGb * 1024 ** 3) {
        throw new Error(
          `可用磁盘 ${(availBytes / 1024 ** 3).toFixed(1)} GiB 低于预留预算 ${budgetGb} GiB（ML_DISK_BUDGET_GB）`,
        );
      }
    } catch (e) {
      if (e instanceof Error && e.message.includes('预留预算')) throw e;
      /* statfs 不可用则跳过磁盘校验 */
    }
  }
}

export interface MlDatasetRow {
  id: number;
  name: string;
  project: string;
  status: number;
  storedFile: string;
}

export function selectDatasetRows(
  ids: number[],
  options: {
    project?: string;
    completedOnly?: boolean;
    usage?: 'training' | 'inference';
  } = {},
): MlDatasetRow[] {
  const cleanIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (cleanIds.length === 0) return [];
  const placeholders = cleanIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT id, name, project, status, stored_file AS storedFile
       FROM danjing_dataset
       WHERE data_usage = ? AND id IN (${placeholders})`,
    )
    .all(options.usage ?? 'training', ...cleanIds) as unknown as MlDatasetRow[];
  return rows.filter((row) => {
    if (options.completedOnly && row.status !== 3) return false;
    if (options.project != null && row.project !== options.project) return false;
    return true;
  });
}

const sheetMatrix = (workbook: XLSX.WorkBook, name: string): unknown[][] =>
  XLSX.utils.sheet_to_json(workbook.Sheets[name], {
    header: 1,
    raw: true,
    defval: null,
    blankrows: false,
  }) as unknown[][];

const median = (values: number[]): number => {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export interface WellPreflightSummary {
  datasetId: number;
  datasetName: string;
  wellName: string;
  /** 以下曲线统计依赖「测井曲线」整表扫描；快速模式（fast）不解析曲线表 → 为 null，由 Worker 端校验兜底。 */
  rows: number | null;
  depthMin: number | null;
  depthMax: number | null;
  depthStepMedian: number | null;
  formationGroup: string;
  intervals: Array<{ top: number; bottom: number }>;
  selectedRows: number | null;
  windowCount: number | null;
  labels: string[];
}

export interface FormationGroupWellSummary {
  datasetId: number;
  datasetName: string;
  wellName: string;
  intervals: Array<{ top: number; bottom: number }>;
}

export interface FormationGroupOption {
  name: string;
  coveredWellCount: number;
  totalWellCount: number;
  available: boolean;
  wells: FormationGroupWellSummary[];
}

export interface FormationGroupsResult {
  groups: FormationGroupOption[];
  errors: string[];
}

/**
 * 预检模式：strict = S0–S3 全量（现状语义）；fast = 只跑 S0–S2，曲线级问题
 * 由 Worker 端 Python 校验（预处理后毫秒级、本来就要跑）兜底，不在提交时拦截。
 */
export type PreflightMode = 'strict' | 'fast';

/** 预检瀑布阶段：失败时记录被拦截的级别（ok=true 时为 'done'）。 */
export type PreflightStage = 'config' | 'files' | 'structure' | 'curves' | 'done';

export const PREFLIGHT_STAGE_LABEL: Record<PreflightStage, string> = {
  config: '配置与状态',
  files: '文件读取',
  structure: '轻量结构',
  curves: '曲线逐行校验',
  done: '完成',
};

export interface MlPreflightResult {
  ok: boolean;
  /** 本次请求使用的模式（缓存命中时为请求模式，条目按模式隔离/复用）。 */
  mode: PreflightMode;
  /** ok=false → 被拦截的阶段；ok=true → 'done'。 */
  stage: PreflightStage;
  config: MlTrainConfig;
  errors: string[];
  warnings: string[];
  wells: WellPreflightSummary[];
  labelNames: string[];
  trainingDatasetIds?: number[];
  validationDatasetIds?: number[];
}

export interface TrainingCoordinate {
  datasetId: number;
  datasetName: string;
  wellName: string;
  x: number;
  y: number;
}

const normalizeCoordinateAxis = (value: unknown): 'x' | 'y' | null => {
  const text = normalizeHeaderCell(value).toLowerCase().replace(/[\s_-]/g, '');
  if (text === 'x' || text === 'x坐标' || text === '坐标x' || text === '横坐标' || text === '东坐标' || text === '经度') return 'x';
  if (text === 'y' || text === 'y坐标' || text === '坐标y' || text === '纵坐标' || text === '北坐标' || text === '纬度') return 'y';
  return null;
};

const asFiniteCoordinate = (value: unknown): number | null => {
  if (value == null || String(value).trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

function parseCoordinateSheet(workbook: XLSX.WorkBook): { x: number; y: number } | null {
  const sheetName = findCoordinateSheetName(workbook.SheetNames);
  if (!sheetName) return null;
  const matrix = sheetMatrix(workbook, sheetName);
  let x: number | undefined;
  let y: number | undefined;
  // 支持常见的纵向格式：X | 数值；Y | 数值。
  for (const row of matrix) {
    const axis = normalizeCoordinateAxis(row?.[0]);
    const value = asFiniteCoordinate(row?.[1]);
    if (axis === 'x' && value !== null) x = value;
    if (axis === 'y' && value !== null) y = value;
  }
  // 也支持表头横向格式：X | Y，下一行分别为数值。
  const header = normalizeHeaders(matrix[0]);
  const xIndex = header.findIndex((value) => normalizeCoordinateAxis(value) === 'x');
  const yIndex = header.findIndex((value) => normalizeCoordinateAxis(value) === 'y');
  for (let index = 1; index < matrix.length; index++) {
    const row = matrix[index] ?? [];
    const nextX = asFiniteCoordinate(row[xIndex]);
    const nextY = asFiniteCoordinate(row[yIndex]);
    if (x === undefined && xIndex >= 0 && nextX !== null) x = nextX;
    if (y === undefined && yIndex >= 0 && nextY !== null) y = nextY;
  }
  return x !== undefined && y !== undefined ? { x, y } : null;
}

/** 在 sheet 名列表中定位「坐标」表（容忍首尾空白差异）。 */
const findCoordinateSheetName = (names: readonly string[]): string | null =>
  names.find((name) => normalizeHeaderCell(name) === '坐标') ?? null;

/** 复用同一份字节的轻量读取：拿表名不必反序列化任何 Sheet 内容。 */
const readSheetNames = (bytes: Buffer): readonly string[] => {
  try {
    return XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: [] }).SheetNames;
  } catch {
    return [];
  }
};

/**
 * 只解析「坐标」Sheet 的工作簿读取。
 *
 * `XLSX.read` 的 `sheets` 参数决定解析阶段要不要反序列化某张表，而非事后过滤。
 * 单井工作簿通常有 4–6 张表，其中「测井曲线」可达数万行（实测单口井约 850ms），
 * 而坐标校验只需要 2 行的「坐标」表 —— 这是本函数存在的唯一理由。
 *
 * 过滤会保留完整的 `SheetNames`（仅清空被过滤表的 `Sheets` 内容），因此一次读取
 * 即可同时得到表名与坐标数据。表名精确匹配失配（无此表或表名变体）时回退全量解析，
 * 保证与原有行为完全一致 —— `parseCoordinateSheet` 仍按规范化名查找。
 */
function readCoordinateWorkbook(bytes: Buffer): XLSX.WorkBook {
  try {
    const lean = XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: ['坐标'] });
    if (lean.Sheets['坐标']) return lean;
    return XLSX.read(bytes, { type: 'buffer', cellDates: false });
  } catch {
    return XLSX.read(bytes, { type: 'buffer', cellDates: false });
  }
}

/**
 * 轻量读取井号，避免为取一个井号而解析整本工作簿。
 *
 * 井号收录在各道 Sheet 的「井号」列中，**同一口井在所有道里取值一致**。因此按
 * 体积从小到大尝试（地层单位道 → 文本道 → 岩性道），命中即返回；关键是**最后才试
 * 测井曲线表** —— 它数万行、单口井约 800ms，而井号必然与其它道相同，无需为它付费。
 *
 * 全部失配（含结构异常、缺「井号」列的工作簿）时回退到 `workbookSheets` 走完整校验，
 * 保持与原有行为一致的报错能力。
 */
function readWellNameLightweight(
  row: MlDatasetRow,
  bytes: Buffer,
  errors: string[],
): string | null {
  const smallFirst: string[] = [];
  let curveSheet: string | null = null;
  for (const name of readSheetNames(bytes)) {
    const category = matchSheetCategory(name);
    if (category === 'measuredCurves') {
      curveSheet ??= name; // 大表：仅作最后兜底
      continue;
    }
    if (category) smallFirst.push(name);
  }
  const candidates = curveSheet ? [...smallFirst, curveSheet] : smallFirst;
  for (const sheetName of candidates) {
    try {
      const workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: [sheetName] });
      if (!workbook.Sheets[sheetName]) continue;
      for (const well of collectWellNumbersFromMatrix(sheetMatrix(workbook, sheetName))) return well;
    } catch {
      /* 单张表解析失败 → 试下一张 */
    }
  }
  const context = workbookSheets(row, errors, bytes);
  return context?.wellName ?? null;
}

export function readTrainingCoordinates(
  project: string,
  datasetIds: number[],
  // 可选：调用方已读入的文件字节（按数据集 ID）。传入时跳过磁盘读取——
  // preflightTraining 在手动划分模式下原本对每口井各读一遍完整文件（一遍算哈希、
  // 一遍取坐标），大文件下翻倍 I/O。
  buffers?: ReadonlyMap<number, Buffer>,
): { coordinates: TrainingCoordinate[]; errors: string[] } {
  const errors: string[] = [];
  const ids = [...new Set(datasetIds.filter((id) => Number.isInteger(id) && id > 0))];
  const rows = selectDatasetRows(ids, { project, completedOnly: true });
  if (!project.trim()) errors.push('项目不能为空');
  if (rows.length !== ids.length) errors.push('部分数据不存在、项目不匹配或标注尚未完成');
  const coordinates: TrainingCoordinate[] = [];
  for (const row of rows) {
    try {
      const preloaded = buffers?.get(row.id);
      const bytes = preloaded ?? fs.readFileSync(path.join(DATA_DIR, 'danjing', path.basename(row.storedFile)));
      // 坐标只依赖「坐标」表，井号取最小的一张道表；两者都不需要碰测井曲线表。
      const point = parseCoordinateSheet(readCoordinateWorkbook(bytes));
      if (!point) {
        errors.push(`${row.name}：缺少“坐标”Sheet，或坐标 Sheet 中没有有效的 X/Y 数值`);
        continue;
      }
      const contextErrors: string[] = [];
      const wellName = readWellNameLightweight(row, bytes, contextErrors);
      if (contextErrors.length) errors.push(...contextErrors);
      coordinates.push({
        datasetId: row.id,
        datasetName: row.name,
        wellName: wellName ?? row.name,
        ...point,
      });
    } catch (error) {
      errors.push(`${row.name}：无法读取坐标（${String(error)}）`);
    }
  }
  return { coordinates, errors };
}

interface NamedDepthInterval {
  name: string;
  top: number;
  bottom: number;
  order: number;
}

function parseNamedIntervals(
  matrix: unknown[][],
  trackName: string,
  valueHeader: string,
): NamedDepthInterval[] {
  const headers = normalizeHeaders(matrix[0]);
  const trackIndex = headers.indexOf('道名');
  const valueIndex = headers.indexOf(valueHeader);
  const topIndex = headers.indexOf('顶深');
  const bottomIndex = headers.indexOf('底深');
  if ([trackIndex, valueIndex, topIndex, bottomIndex].some((index) => index < 0)) return [];
  const intervals: NamedDepthInterval[] = [];
  for (let index = 1; index < matrix.length; index++) {
    const values = matrix[index] ?? [];
    if (normalizeHeaderCell(values[trackIndex]) !== trackName) continue;
    const name = normalizeHeaderCell(values[valueIndex]);
    const top = Number(values[topIndex]);
    const bottom = Number(values[bottomIndex]);
    if (!name || !Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= top) continue;
    intervals.push({ name, top, bottom, order: index });
  }
  return intervals.sort((a, b) => a.top - b.top || a.order - b.order);
}

function intervalValueAtDepth(intervals: NamedDepthInterval[], depth: number): string | null {
  // plan §11.3：二分查找（intervals 已按 top 排序），替代逐区间线性扫描。
  // bisect_right：找最后一个 top <= depth 的候选，倒序检查 depth <= bottom。
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (intervals[mid]!.top <= depth) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1; i >= 0; i--) {
    if (depth <= intervals[i]!.bottom) return intervals[i]!.name;
  }
  return null;
}

function countWindows(depths: number[], window: number, stride: number): number {
  if (depths.length < window) return 0;
  const sorted = [...depths].sort((a, b) => a - b);
  const positiveDiffs = sorted.slice(1).map((depth, index) => depth - sorted[index]).filter((x) => x > 0);
  const expectedStep = median(positiveDiffs);
  const gapThreshold = Number.isFinite(expectedStep) ? expectedStep * 1.5 + 1e-9 : Number.POSITIVE_INFINITY;
  let total = 0;
  let sequenceLength = 1;
  const flush = () => {
    if (sequenceLength >= window) total += Math.floor((sequenceLength - window) / stride) + 1;
  };
  for (let index = 1; index < sorted.length; index++) {
    if (sorted[index] - sorted[index - 1] > gapThreshold) {
      flush();
      sequenceLength = 1;
    } else {
      sequenceLength++;
    }
  }
  flush();
  return total;
}

function workbookSheets(
  row: MlDatasetRow,
  errors: string[],
  // 可选：调用方已读入的文件字节。传入时跳过磁盘读取（哈希与解析共用同一次 read，
  // 消除大文件的重复全量读）；不传时行为与原先完全一致。
  buf?: Buffer,
): {
  workbook: XLSX.WorkBook;
  actualSheets: Map<RequiredSheetCategory, string>;
  /** 表名 → 已转换矩阵。同一份工作簿内每张表只转换一次，供调用方直接复用。 */
  matrices: Map<string, unknown[][]>;
  wellName: string;
} | null {
  let bytes: Buffer | null = buf ?? null;
  if (!bytes) {
    const filePath = path.join(DATA_DIR, 'danjing', path.basename(row.storedFile));
    if (!fs.existsSync(filePath)) {
      errors.push(`${row.name}：源文件不存在`);
      return null;
    }
    try {
      bytes = fs.readFileSync(filePath);
    } catch (error) {
      errors.push(`${row.name}：无法读取 XLSX（${String(error)}）`);
      return null;
    }
  }
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false });
  } catch (error) {
    errors.push(`${row.name}：无法读取 XLSX（${String(error)}）`);
    return null;
  }
  // sheet_to_json 对「测井曲线」（数万行）单次约 90–110ms。本函数原先对同一张表重复转换
  // （表头校验一次、收集井号一次），调用方 inspectWorkbook 再转一次 —— 单井合计 11 次，
  // 其中「测井曲线」被转 3 次。改为经 matrixOf 取用，单井降为 4 次（每表一次）。
  const matrices = new Map<string, unknown[][]>();
  const matrixOf = (name: string): unknown[][] => {
    let matrix = matrices.get(name);
    if (!matrix) {
      matrix = sheetMatrix(workbook, name);
      matrices.set(name, matrix);
    }
    return matrix;
  };
  const classified = classifySheetNames(workbook.SheetNames);
  const actualSheets = new Map<RequiredSheetCategory, string>();
  for (const category of REQUIRED_SHEET_CATEGORIES) {
    const matches = classified.byCategory[category] ?? [];
    if (matches.length !== 1) {
      errors.push(`${row.name}：${category} 分类 Sheet 数量应为 1，实际为 ${matches.length}`);
      continue;
    }
    actualSheets.set(category, matches[0]);
    const matrix = matrixOf(matches[0]);
    const headerSet = new Set(normalizeHeaders(matrix[0]));
    const missing = ML_REQUIRED_HEADERS[category].filter((header) => !headerSet.has(header));
    if (missing.length) errors.push(`${row.name}/${matches[0]}：缺少表头 ${missing.join('、')}`);
  }
  if (actualSheets.size !== REQUIRED_SHEET_CATEGORIES.length) return null;
  const allWells = new Set<string>();
  for (const sheetName of actualSheets.values()) {
    for (const well of collectWellNumbersFromMatrix(matrixOf(sheetName))) allWells.add(well);
  }
  if (allWells.size !== 1) {
    errors.push(`${row.name}：工作簿必须且只能包含一口井，检测到 ${[...allWells].join('、') || '0 口'}`);
  }
  return { workbook, actualSheets, matrices, wellName: [...allWells][0] ?? row.name };
}

/**
 * S2 轻量结构检查的中间产物：只解析地层/文本/岩性等小表（每张几行～几十行），
 * 完全不反序列化「测井曲线」大表（数万行、单井 ~100ms+）。formationIntervals /
 * faciesIntervals / smallWellSet 随结果带出，供 S3 曲线扫描复用，避免重复读取。
 */
interface LightWellInspection {
  datasetId: number;
  datasetName: string;
  wellName: string;
  /** 全部小表收集到的井号集合（S3 合并曲线表井号后复检「一井一文件」）。 */
  smallWellSet: Set<string>;
  /** 目标地层组的有序区间（top 升序）。 */
  selectedIntervals: Array<{ top: number; bottom: number }>;
  formationIntervals: NamedDepthInterval[];
  faciesIntervals: NamedDepthInterval[];
  /** 标签集按「微相区间 ∩ 目标地层组区间 ≠ ∅」近似（真实标签 ⊆ 此集合：
   * 曲线扫描只会因采样缺口删标签，不会新增），供覆盖检查在解析曲线前先行拦截。 */
  labels: string[];
}

/**
 * S2：轻量结构检查（小表 only）。
 *
 * 只解析除「测井曲线」外的必需表：Sheet 分类数量、小表表头、一井一文件、
 * 目标地层组存在、微相标签集提取。测井曲线的分类计数仅看 Sheet 名（零解析），
 * 其表头校验与逐行扫描推迟到 S3（strict 模式）或 Worker 端（fast 模式）。
 *
 * 过滤读取失败（表名变体等异常文件）时回退整本解析，保证报错能力与旧实现一致。
 */
function inspectWellLight(
  row: MlDatasetRow,
  config: MlTrainConfig,
  errors: string[],
  bytes: Buffer,
): LightWellInspection | null {
  const names = readSheetNames(bytes);
  const classified = classifySheetNames(names);
  const smallSheets = new Map<Exclude<RequiredSheetCategory, 'measuredCurves'>, string>();
  let curveSheetName: string | null = null;
  let categoryComplete = true;
  for (const category of REQUIRED_SHEET_CATEGORIES) {
    const matches = classified.byCategory[category] ?? [];
    if (matches.length !== 1) {
      errors.push(`${row.name}：${category} 分类 Sheet 数量应为 1，实际为 ${matches.length}`);
      categoryComplete = false;
      continue;
    }
    if (category === 'measuredCurves') curveSheetName = matches[0];
    else smallSheets.set(category, matches[0]);
  }
  if (!categoryComplete || !curveSheetName) return null;

  const smallNames = [...smallSheets.values()];
  let workbook: XLSX.WorkBook;
  try {
    // sheets 过滤：反序列化阶段跳过曲线大表（保留完整 SheetNames，仅清空其内容）。
    const lean = XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: smallNames });
    const usable = [...smallSheets.values()].every((name) => lean.Sheets[name]);
    workbook = usable ? lean : XLSX.read(bytes, { type: 'buffer', cellDates: false });
  } catch {
    workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false });
  }

  const formationSheet = smallSheets.get('formation') as string;
  const textSheet = smallSheets.get('text') as string;
  const wellSheetNames = [...smallSheets.values()];
  const matrixOf = (name: string): unknown[][] => sheetMatrix(workbook, name);
  for (const [category, sheetName] of smallSheets) {
    const headerSet = new Set(normalizeHeaders(matrixOf(sheetName)[0]));
    const missing = ML_REQUIRED_HEADERS[category].filter((header) => !headerSet.has(header));
    if (missing.length) errors.push(`${row.name}/${sheetName}：缺少表头 ${missing.join('、')}`);
  }

  const smallWellSet = new Set<string>();
  for (const sheetName of wellSheetNames) {
    for (const well of collectWellNumbersFromMatrix(matrixOf(sheetName))) smallWellSet.add(well);
  }
  // 曲线表井号在 S3 复检；fast 模式下若仅曲线表混入他井，Worker 展开时会失败。
  if (smallWellSet.size !== 1) {
    errors.push(`${row.name}：工作簿必须且只能包含一口井，检测到 ${[...smallWellSet].join('、') || '0 口'}`);
  }

  const formationIntervals = parseNamedIntervals(matrixOf(formationSheet), '组', '层号');
  const selectedIntervals = formationIntervals
    .filter((interval) => interval.name === config.formationGroup)
    .map(({ top, bottom }) => ({ top, bottom }));
  if (selectedIntervals.length === 0) {
    errors.push(`${row.name}：不存在地层组“${config.formationGroup}”`);
  }

  const faciesIntervals = parseNamedIntervals(matrixOf(textSheet), '微相', '文本');
  const labels = new Set<string>();
  for (const facies of faciesIntervals) {
    const overlaps = selectedIntervals.some(
      ({ top, bottom }) => Math.max(top, facies.top) <= Math.min(bottom, facies.bottom),
    );
    if (overlaps) labels.add(facies.name);
  }
  if (labels.size === 0 && selectedIntervals.length > 0) {
    errors.push(`${row.name}：地层组“${config.formationGroup}”没有可训练的“微相”标签`);
  }

  return {
    datasetId: row.id,
    datasetName: row.name,
    wellName: [...smallWellSet][0] ?? row.name,
    smallWellSet,
    selectedIntervals,
    formationIntervals,
    faciesIntervals,
    labels: [...labels].sort((a, b) => a.localeCompare(b, 'zh-CN')),
  };
}

/**
 * S3：曲线逐行校验（strict 模式）。只反序列化「测井曲线」一张表，复用 S2 带出的
 * 地层/微相区间与井号集合。错误文案与旧 inspectWorkbook 逐字一致。
 */
function inspectWellCurves(
  row: MlDatasetRow,
  config: MlTrainConfig,
  light: LightWellInspection,
  errors: string[],
  warnings: string[],
  bytes: Buffer,
): WellPreflightSummary | null {
  const names = readSheetNames(bytes);
  const curveSheet = names.find((name) => matchSheetCategory(name) === 'measuredCurves') ?? null;
  if (!curveSheet) {
    errors.push(`${row.name}：measuredCurves 分类 Sheet 数量应为 1，实际为 0`);
    return null;
  }
  let workbook: XLSX.WorkBook;
  try {
    const lean = XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: [curveSheet] });
    workbook = lean.Sheets[curveSheet] ? lean : XLSX.read(bytes, { type: 'buffer', cellDates: false });
  } catch {
    workbook = XLSX.read(bytes, { type: 'buffer', cellDates: false });
  }
  const curveMatrix = sheetMatrix(workbook, curveSheet);
  const curveHeaders = normalizeHeaders(curveMatrix[0]);
  const headerSet = new Set(curveHeaders);
  const missingHeaders = ML_REQUIRED_HEADERS.measuredCurves.filter((header) => !headerSet.has(header));
  if (missingHeaders.length) {
    errors.push(`${row.name}/${curveSheet}：缺少表头 ${missingHeaders.join('、')}`);
  }
  const allWells = new Set([...light.smallWellSet, ...collectWellNumbersFromMatrix(curveMatrix)]);
  if (allWells.size !== 1) {
    errors.push(`${row.name}：工作簿必须且只能包含一口井，检测到 ${[...allWells].join('、') || '0 口'}`);
  }

  const depthIndex = curveHeaders.indexOf('深度');
  const featureIndexes = config.numFeats.map((feature) => [feature, curveHeaders.indexOf(feature)] as const);
  for (const [feature, index] of featureIndexes) {
    if (index < 0) errors.push(`${row.name}：缺少选定训练曲线 ${feature}`);
  }
  if (depthIndex < 0 || featureIndexes.some(([, index]) => index < 0)) return null;

  const { formationIntervals, faciesIntervals, selectedIntervals } = light;
  const scopedDepths: number[] = [];
  const labelledDepths: number[] = [];
  const labels = new Set<string>();
  let invalidCurveRows = 0;
  for (let index = 1; index < curveMatrix.length; index++) {
    const values = curveMatrix[index] ?? [];
    if (normalizeHeaderCell(values[depthIndex]) === '深度') continue;
    const depth = Number(values[depthIndex]);
    if (!Number.isFinite(depth)) continue;
    if (intervalValueAtDepth(formationIntervals, depth) !== config.formationGroup) continue;
    scopedDepths.push(depth);
    const label = intervalValueAtDepth(faciesIntervals, depth);
    if (!label) continue;
    labelledDepths.push(depth);
    labels.add(label);
    for (const [, featureIndex] of featureIndexes) {
      const value = values[featureIndex];
      if (value == null || String(value).trim() === '' || !Number.isFinite(Number(value))) {
        invalidCurveRows++;
        break;
      }
    }
  }
  if (scopedDepths.length === 0 && selectedIntervals.length > 0) {
    errors.push(`${row.name}：地层组“${config.formationGroup}”与测井曲线没有有效深度交集`);
  }
  if (labels.size === 0) {
    errors.push(`${row.name}：地层组“${config.formationGroup}”没有可训练的“微相”标签`);
  }
  const windowCount = countWindows(labelledDepths, config.window, config.stride);
  if (windowCount === 0) {
    errors.push(`${row.name}：地层组“${config.formationGroup}”有效连续深度点不足窗口 ${config.window}`);
  }
  if (invalidCurveRows > 0) {
    errors.push(`${row.name}：地层组“${config.formationGroup}”内 ${invalidCurveRows} 行选定训练曲线为空或非数值`);
  }
  const diffs: number[] = [];
  let duplicateCount = 0;
  let descending = false;
  for (let index = 1; index < scopedDepths.length; index++) {
    const diff = scopedDepths[index] - scopedDepths[index - 1];
    if (diff === 0) duplicateCount++;
    if (diff < 0) descending = true;
    if (diff > 0) diffs.push(diff);
  }
  if (descending) errors.push(`${row.name}：测井曲线深度不是升序`);
  if (duplicateCount > 0) errors.push(`${row.name}：存在 ${duplicateCount} 个重复深度点`);
  const depthStepMedian = median(diffs);
  if (Number.isFinite(depthStepMedian) && Math.abs(depthStepMedian - 0.125) > 0.001) {
    warnings.push(`${row.name}：深度采样中位步长 ${depthStepMedian.toFixed(4)}m，与建议 0.125m 不一致`);
  }

  return {
    datasetId: row.id,
    datasetName: row.name,
    wellName: light.wellName,
    rows: labelledDepths.length,
    depthMin: labelledDepths.length ? Math.min(...labelledDepths) : Number.NaN,
    depthMax: labelledDepths.length ? Math.max(...labelledDepths) : Number.NaN,
    depthStepMedian,
    formationGroup: config.formationGroup,
    intervals: selectedIntervals,
    selectedRows: labelledDepths.length,
    windowCount,
    labels: [...labels].sort((a, b) => a.localeCompare(b, 'zh-CN')),
  };
}

// ---------- 地层组缓存（空间换时间） ----------
// 背景：Training 页每次勾选井都调 formation-groups；旧实现对每个选中数据集同步整本解析
// XLSX（实测单文件 0.8–1.9s，阻塞事件循环），只为提取「地层单位道」里几十行区间。
// 方案：按「文件内容 sha256」为键把每口井的地层提取结果缓存到磁盘 JSON + 进程内 LRU。
// 源 xlsx 永远只读；标注保存/区间写入改变文件内容 → 哈希变 → 旧条目自然失效。
const FORMATION_CACHE_DIR = path.join(ML_ROOT, 'formation-cache');
const FORMATION_CACHE_SCHEMA_VERSION = 1;
const FORMATION_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const FORMATION_CACHE_EVICT_EVERY = 32;
const FORMATION_LRU_MAX = 64;
let formationCacheWrites = 0;

interface FormationCacheEntry {
  schemaVersion: number;
  wellName: string;
  /** 有序「组」区间（top 升序，保序去重前已由 parseNamedIntervals 排序）。 */
  intervals: Array<{ name: string; top: number; bottom: number }>;
  /**
   * 去掉「数据集名」前缀后的完整错误片段（保留原分隔符「：」/「/」），
   * 组装时以当前 row.name 重新拼接 → 与旧实现逐字一致，且同内容不同名可复用缓存。
   */
  errors: string[];
}

const formationLru = new Map<string, FormationCacheEntry>(); // hash → entry（插入序即 LRU 序）
const formationInFlight = new Map<string, Promise<FormationCacheEntry | null>>();

const lruGet = (hash: string): FormationCacheEntry | undefined => {
  const hit = formationLru.get(hash);
  if (hit) {
    formationLru.delete(hash);
    formationLru.set(hash, hit); // 触碰移到队尾
  }
  return hit;
};
const lruPut = (hash: string, entry: FormationCacheEntry): void => {
  formationLru.delete(hash);
  formationLru.set(hash, entry);
  while (formationLru.size > FORMATION_LRU_MAX) {
    const oldest = formationLru.keys().next().value as string | undefined;
    if (oldest == null) break;
    formationLru.delete(oldest);
  }
};

// 结构提取（miss 时执行一次）：语义与旧 listFormationGroups 内联逻辑完全一致——
// workbookSheets 的全部错误（结构/表头/多井）与「组」区间都保留；错误仅去掉数据集名前缀入缓存。
function computeFormationEntry(row: MlDatasetRow, buf: Buffer): FormationCacheEntry {
  const scratchErrors: string[] = [];
  const context = workbookSheets(row, scratchErrors, buf);
  const strip = (msg: string): string => (
    row.name && msg.startsWith(row.name) ? msg.slice(row.name.length) : msg
  );
  const errors = scratchErrors.map(strip);
  if (!context) {
    return {
      schemaVersion: FORMATION_CACHE_SCHEMA_VERSION,
      wellName: row.name,
      intervals: [],
      errors,
    };
  }
  const formationSheet = context.actualSheets.get('formation') as string;
  const intervals = parseNamedIntervals(sheetMatrix(context.workbook, formationSheet), '组', '层号');
  if (intervals.length === 0) errors.push('：地层单位道没有有效的“组”区间');
  return {
    schemaVersion: FORMATION_CACHE_SCHEMA_VERSION,
    wellName: context.wellName,
    intervals: intervals.map(({ name, top, bottom }) => ({ name, top, bottom })),
    errors,
  };
}

async function readFormationCacheEntry(
  row: MlDatasetRow,
): Promise<FormationCacheEntry | null> {
  // 读一次文件：哈希与（miss 时的）解析共用同一份字节。
  const filePath = path.join(DATA_DIR, 'danjing', path.basename(row.storedFile));
  let buf: Buffer;
  try {
    buf = await fs.promises.readFile(filePath);
  } catch {
    // 与旧 workbookSheets 的「源文件不存在」文案一致（组装时拼前缀）。
    return {
      schemaVersion: FORMATION_CACHE_SCHEMA_VERSION,
      wellName: row.name,
      intervals: [],
      errors: ['：源文件不存在'],
    };
  }
  const hash = createHash('sha256').update(buf).digest('hex');
  const lruHit = lruGet(hash);
  if (lruHit) return lruHit;

  // 并发去重：同一文件的并行请求共享一次解析。
  let inflight = formationInFlight.get(hash);
  if (!inflight) {
    inflight = (async () => {
      const cacheFile = path.join(FORMATION_CACHE_DIR, `${hash}.json`);
      // 磁盘命中（需 schema 版本匹配；损坏/版本不符视同 miss）。
      try {
        const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as FormationCacheEntry;
        if (raw && raw.schemaVersion === FORMATION_CACHE_SCHEMA_VERSION) {
          return raw;
        }
      } catch {
        /* 损坏条目 → 重算 */
      }
      const entry = computeFormationEntry(row, buf);
      if (entry) {
        try {
          fs.mkdirSync(FORMATION_CACHE_DIR, { recursive: true });
          fs.writeFileSync(cacheFile, JSON.stringify(entry));
          formationCacheWrites += 1;
          if (formationCacheWrites % FORMATION_CACHE_EVICT_EVERY === 0) {
            evictStaleCacheDir(FORMATION_CACHE_DIR, FORMATION_CACHE_TTL_MS);
          }
        } catch {
          /* 缓存写入失败不影响结果 */
        }
      }
      return entry;
    })();
    formationInFlight.set(hash, inflight);
    inflight.finally(() => formationInFlight.delete(hash)).catch(() => {});
  }
  const entry = await inflight;
  if (entry) lruPut(hash, entry);
  return entry;
}

/** 标注完成（status→3）后预热某数据集的地层缓存；失败静默（下次请求 miss 兜底）。 */
export async function warmFormationCache(datasetId: number): Promise<void> {
  const rows = selectDatasetRows([datasetId]);
  if (rows.length === 0) return;
  await readFormationCacheEntry(rows[0]!).catch(() => {});
}

export async function listFormationGroups(
  project: string,
  datasetIds: number[],
): Promise<FormationGroupsResult> {
  const errors: string[] = [];
  const ids = [...new Set(datasetIds.filter((id) => Number.isInteger(id) && id > 0))];
  const rows = selectDatasetRows(ids, { project, completedOnly: true });
  if (!project.trim()) errors.push('项目不能为空');
  if (rows.length !== ids.length) errors.push('部分数据不存在、项目不匹配或标注尚未完成');
  // 并行提取（异步 readFile + 缓存命中路径不再阻塞事件循环；miss 解析仍同步 CPU，但每内容至多一次）。
  const perWell = (
    await Promise.all(
      rows.map(async (row) => {
        const entry = await readFormationCacheEntry(row);
        if (!entry) return null;
        for (const fragment of entry.errors) {
          errors.push(`${row.name}${fragment}`); // 重新拼前缀 → 与旧文案逐字一致
        }
        // 与旧行为一致：结构失败/无区间的井不产出分组（空 groups 在后续 filter 中天然不可见）。
        const groups = new Map<string, Array<{ top: number; bottom: number }>>();
        for (const interval of entry.intervals) {
          const list = groups.get(interval.name) ?? [];
          list.push({ top: interval.top, bottom: interval.bottom });
          groups.set(interval.name, list);
        }
        return { row, wellName: entry.wellName, groups };
      }),
    )
  ).filter((item): item is NonNullable<typeof item> => Boolean(item));
  const names = [...new Set(perWell.flatMap((item) => [...item.groups.keys()]))]
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return {
    errors,
    groups: names.map((name) => {
      const wells = perWell
        .filter((item) => item.groups.has(name))
        .map((item) => ({
          datasetId: item.row.id,
          datasetName: item.row.name,
          wellName: item.wellName,
          intervals: item.groups.get(name) ?? [],
        }));
      return {
        name,
        coveredWellCount: wells.length,
        totalWellCount: ids.length,
        available: ids.length >= 2 && wells.length === ids.length,
        wells,
      };
    }),
  };
}

// 推理范围校验缓存：推理任务创建对每个输入井整本解析 XLSX（地层区间 + 曲线深度扫描），
// 结果由「文件内容 + 地层组 + 曲线集 + 窗口」完全决定 → 按内容哈希缓存到磁盘 + 进程内 LRU。
// 文件被标注保存修改 → 哈希变 → 自动失效。键不含数据集名：缓存的是去掉名前缀的错误片段，
// 组装时以当前 row.name 重新拼接（与 formation-cache 同一模式）。
const PREDICTION_SCOPE_CACHE_DIR = path.join(ML_ROOT, 'prediction-scope-cache');
const PREDICTION_SCOPE_SCHEMA_VERSION = 1;
const PREDICTION_SCOPE_LRU_MAX = 64;
let predictionScopeCacheWrites = 0;
const predictionScopeLru = new Map<string, string[]>(); // cacheKey → 错误片段（插入序即 LRU 序）

const predictionScopeLruGet = (key: string): string[] | undefined => {
  const hit = predictionScopeLru.get(key);
  if (hit) {
    predictionScopeLru.delete(key);
    predictionScopeLru.set(key, hit);
  }
  return hit;
};
const predictionScopeLruPut = (key: string, fragments: string[]): void => {
  predictionScopeLru.delete(key);
  predictionScopeLru.set(key, fragments);
  while (predictionScopeLru.size > PREDICTION_SCOPE_LRU_MAX) {
    const oldest = predictionScopeLru.keys().next().value as string | undefined;
    if (oldest == null) break;
    predictionScopeLru.delete(oldest);
  }
};

/** miss 时执行一次的实质校验；返回去掉「数据集名」前缀的错误片段。 */
function computePredictionScopeFragments(
  row: MlDatasetRow,
  buf: Buffer,
  formationGroup: string,
  numFeats: string[],
  window: number,
): string[] {
  const scratch: string[] = [];
  const context = workbookSheets(row, scratch, buf);
  const strip = (msg: string): string => (
    row.name && msg.startsWith(row.name) ? msg.slice(row.name.length) : msg
  );
  const fragments = scratch.map(strip);
  if (!context) return fragments;
  // 复用 workbookSheets 已转换的矩阵（每表仅一次 sheet_to_json；旧实现又对
  // 地层表和曲线表各重复转换了一次，单井多花 ~200ms）。
  const matrixOf = (name: string): unknown[][] =>
    context.matrices.get(name) ?? sheetMatrix(context.workbook, name);

  const formationSheet = context.actualSheets.get('formation') as string;
  const formationIntervals = parseNamedIntervals(matrixOf(formationSheet), '组', '层号');
  if (!formationIntervals.some((interval) => interval.name === formationGroup)) {
    fragments.push(`：不存在模型要求的地层组“${formationGroup}”`);
    return fragments;
  }
  const curveSheet = context.actualSheets.get('measuredCurves') as string;
  const matrix = matrixOf(curveSheet);
  const headers = normalizeHeaders(matrix[0]);
  const depthIndex = headers.indexOf('深度');
  const featureIndexes = numFeats.map((feature) => [feature, headers.indexOf(feature)] as const);
  const missing = featureIndexes.filter(([, index]) => index < 0).map(([feature]) => feature);
  if (depthIndex < 0 || missing.length > 0) {
    fragments.push(`：缺少模型推理曲线 ${missing.join('、') || '深度'}`);
    return fragments;
  }
  const depths: number[] = [];
  let invalid = 0;
  for (let index = 1; index < matrix.length; index++) {
    const values = matrix[index] ?? [];
    const depth = Number(values[depthIndex]);
    if (!Number.isFinite(depth) || intervalValueAtDepth(formationIntervals, depth) !== formationGroup) continue;
    depths.push(depth);
    if (featureIndexes.some(([, featureIndex]) => {
      const value = values[featureIndex];
      return value == null || String(value).trim() === '' || !Number.isFinite(Number(value));
    })) invalid++;
  }
  if (countWindows(depths, window, window) === 0) {
    fragments.push(`：地层组“${formationGroup}”有效连续深度点不足窗口 ${window}`);
  }
  if (invalid > 0) {
    fragments.push(`：地层组“${formationGroup}”内 ${invalid} 行模型曲线为空或非数值`);
  }
  return fragments;
}

export function validatePredictionFormationScope(
  rows: MlDatasetRow[],
  formationGroup: string,
  numFeats: string[],
  window: number,
): string[] {
  if (!formationGroup) return [];
  const errors: string[] = [];
  for (const row of rows) {
    const filePath = path.join(DATA_DIR, 'danjing', path.basename(row.storedFile));
    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      // 与旧路径经 workbookSheets 产生的「源文件不存在」文案一致。
      errors.push(`${row.name}：源文件不存在`);
      continue;
    }
    const hash = createHash('sha256').update(buf).digest('hex');
    const cacheKey = createHash('sha256')
      .update(JSON.stringify([PREDICTION_SCOPE_SCHEMA_VERSION, hash, formationGroup, numFeats, window]))
      .digest('hex');
    let fragments = predictionScopeLruGet(cacheKey);
    if (!fragments) {
      try {
        const raw = JSON.parse(
          fs.readFileSync(path.join(PREDICTION_SCOPE_CACHE_DIR, `${cacheKey}.json`), 'utf8'),
        ) as unknown;
        if (Array.isArray(raw)) fragments = raw.map(String);
      } catch {
        /* 损坏条目 → 重算 */
      }
    }
    if (!fragments) {
      fragments = computePredictionScopeFragments(row, buf, formationGroup, numFeats, window);
      try {
        fs.mkdirSync(PREDICTION_SCOPE_CACHE_DIR, { recursive: true });
        fs.writeFileSync(path.join(PREDICTION_SCOPE_CACHE_DIR, `${cacheKey}.json`), JSON.stringify(fragments));
        predictionScopeCacheWrites += 1;
        if (predictionScopeCacheWrites % PREFLIGHT_CACHE_EVICT_EVERY === 0) {
          evictStaleCacheDir(PREDICTION_SCOPE_CACHE_DIR, PREFLIGHT_CACHE_TTL_MS);
        }
      } catch {
        /* 缓存写入失败不影响结果 */
      }
    }
    predictionScopeLruPut(cacheKey, fragments);
    for (const fragment of fragments) errors.push(`${row.name}${fragment}`); // 重新拼前缀 → 与旧文案逐字一致
  }
  return errors;
}

// 预检缓存（plan §12.1）：按 文件 SHA-256 + 配置摘要 + 预检/Schema 版本 持久化到磁盘 JSON。
// 文件修改/标注保存（改 <id>.xlsx）/Schema 升级 → 文件哈希或版本变化 → 自动失效（不命中）。
const PREFLIGHT_CACHE_DIR = path.join(ML_ROOT, 'preflight-cache');
// 6：条目结构变更 —— 增加 mode/stage 字段（strict/fast 分级预检），wells 曲线统计可空。
const PRECHECK_SCHEMA_VERSION = 6;
// 缓存条目没有引用关系，只能靠时间淘汰：默认保留 14 天，每 32 次写入顺带清扫一次过期文件，
// 避免 preflight-cache / formation-cache 目录随组合数无限增长。
const PREFLIGHT_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const PREFLIGHT_CACHE_EVICT_EVERY = 32;
let preflightCacheWrites = 0;
const evictStaleCacheDir = (dir: string, ttlMs: number): void => {
  try {
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - ttlMs;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue;
      const p = path.join(dir, f);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch {
        /* 单个条目清理失败忽略 */
      }
    }
  } catch {
    /* 清理失败不影响主流程 */
  }
};
const evictStalePreflightCache = (): void =>
  evictStaleCacheDir(PREFLIGHT_CACHE_DIR, PREFLIGHT_CACHE_TTL_MS);

/**
 * 预检缓存键所用的配置子集 —— 只含**预检真正读取**的字段。
 *
 * 预检结果由这些字段完全决定：
 * - `formationGroup` / `numFeats` / `window` / `stride` → 逐井 `WellPreflightSummary`
 * - `trainingMode` / `validationDatasetIds` → 微相覆盖校验与训练/验证集划分
 * - `dataOnly` → 是否跳过上述覆盖校验
 *
 * 其余字段（`modelName`/`epochs`/`lr`/`weightDecay`/`batchSize`/`seed`/`device`/
 * `useLithSegFeatures`/`useClassWeights`/`lossMode`/`lambdaMap`/`lambdaCons`/
 * `reproducibilityMode`/`ampDtype`）只影响训练阶段，与预检无关。原先键整个 `config`，
 * 导致改一个 `epochs` 也要把全部工作簿重解析一遍（19 口井实测约 16s）。
 *
 * ⚠️ 数组字段按原顺序入键（不排序）：`numFeats` 的顺序决定报错文案顺序，
 * `validationDatasetIds` 的顺序决定结果里该字段的顺序，排序会改变输出。
 *
 * 注意：`mode`（strict/fast）**不入键** —— 两种模式共享同一键位、后写覆盖，
 * 命中规则见 preflightTraining 内的条目复用判断（严格通过 ⊇ 快速通过）。
 */
const preflightCacheKeyOf = (config: MlTrainConfig, dataOnly: boolean): string =>
  JSON.stringify([
    dataOnly,
    config.formationGroup,
    config.trainingMode,
    config.validationDatasetIds,
    config.numFeats,
    config.window,
    config.stride,
  ]);

/** 缓存条目能否服务当前请求模式的判断（条目已按内容寻址，数据必然一致）。 */
const preflightCacheEntryUsable = (
  entry: MlPreflightResult,
  mode: PreflightMode,
): boolean => {
  if (entry.mode === mode) return true;
  if (mode === 'fast' && entry.mode === 'strict') {
    // 严格条目失败于 S0–S2 → 与快速检查完全同集，可直接复用；
    // 失败于 S3（curves）→ 快速模式本不查曲线，不能把曲线错误喂给快速请求。
    return entry.ok || entry.stage !== 'curves';
  }
  return false; // 快速条目不能服务严格请求（缺曲线级结果）
};

/**
 * 训练预检：四级瀑布（便宜 → 昂贵），任一级发现错误立即返回、不再执行后续级别。
 *
 * - S0 `config`   配置边界与数据集状态（纯 SQL，零文件 IO）
 * - S1 `files`    源文件读取 + 哈希 + 预检缓存命中（缓存命中是最快的路径）
 * - S2 `structure` 轻量结构（只读地层/文本/坐标等小表）：井号、地层组、标签集、
 *                  微相覆盖检查、手动划分坐标 —— fast 模式到此为止
 * - S3 `curves`   曲线逐行校验（整表反序列化 + 行扫描）：仅 strict 模式执行
 *
 * fast 模式跳过的曲线级检查（空值/窗口数/深度序）由 Worker 端 Python 校验兜底
 * （预处理后毫秒级、全量严格、本来就要跑），失败时点从「提交被拒」变为
 * 「任务启动后预处理完成即失败」，训练质量不受影响。
 */
export function preflightTraining(
  project: string,
  datasetIds: number[],
  rawConfig: unknown,
  options: { dataOnly?: boolean; mode?: PreflightMode } = {},
): MlPreflightResult {
  const mode: PreflightMode = options.mode === 'fast' ? 'fast' : 'strict';
  const config = normalizeMlConfig(rawConfig);
  const dataOnly = options.dataOnly === true;
  const errors: string[] = [];
  const warnings: string[] = [];
  const validationIds = new Set(config.validationDatasetIds);
  const ids = [...new Set(datasetIds.filter((id) => Number.isInteger(id) && id > 0))];
  const trainingIds = ids.filter((id) => !validationIds.has(id));
  const fail = (stage: PreflightStage): MlPreflightResult => ({
    ok: false,
    mode,
    stage,
    config,
    errors: [...errors],
    warnings: [...warnings],
    wells: [],
    labelNames: [],
    trainingDatasetIds: trainingIds,
    validationDatasetIds: [...validationIds],
  });

  // ---- S0 配置与状态（零文件 IO）----
  if (!project.trim()) errors.push('项目不能为空');
  if (ids.length < 2) errors.push('至少选择 2 口已完成标注井');
  if (!config.formationGroup) errors.push('必须选择一个地层组');
  if (!dataOnly && config.trainingMode === 'manual_split') {
    if (validationIds.size === 0) errors.push('手动划分模式至少选择 1 口验证井');
    if ([...validationIds].some((id) => !ids.includes(id))) errors.push('验证井必须来自当前选择的训练井');
    if (validationIds.size >= ids.length) errors.push('训练集至少需要保留 1 口井');
  }
  const rows = selectDatasetRows(ids, { project, completedOnly: true });
  if (rows.length !== ids.length) errors.push('部分数据不存在、项目不匹配或标注尚未完成');
  if (errors.length) return fail('config');

  // ---- S1 文件读取与缓存 ----
  // 读一次文件：哈希、（缓存未命中时的）解析共用同一份字节。
  const rowBuffers = new Map<number, Buffer>();
  for (const row of rows) {
    try {
      const fp = path.join(DATA_DIR, 'danjing', path.basename(row.storedFile));
      rowBuffers.set(row.id, fs.readFileSync(fp));
    } catch (error) {
      errors.push(`${row.name}：${(error as NodeJS.ErrnoException)?.code === 'ENOENT' ? '源文件不存在' : `无法读取 XLSX（${String(error)}）`}`);
    }
  }
  if (errors.length) return fail('files');
  const fileHashes = rows
    .map((row) => createHash('sha256').update(rowBuffers.get(row.id)!).digest('hex'))
    .sort();
  // 键只取预检真正读取的配置子集（见 preflightCacheKeyOf）：改模型超参不再击穿缓存。
  const keyMaterial = `${PRECHECK_SCHEMA_VERSION}|${project}|${fileHashes.join(',')}|${preflightCacheKeyOf(config, dataOnly)}`;
  const keyHash = createHash('sha256').update(keyMaterial).digest('hex');
  const cacheFile = path.join(PREFLIGHT_CACHE_DIR, `${keyHash}.json`);
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as MlPreflightResult;
      if (cached && typeof cached.mode === 'string' && typeof cached.stage === 'string' && preflightCacheEntryUsable(cached, mode)) {
        // 键不含超参，缓存里的 config 可能是旧值 → 必须换成本次的。
        // 该结果会被原样持久化进训练任务（ml.ts 用 preflight.config），不能留下旧超参。
        return { ...cached, mode, config };
      }
    } catch {
      /* 损坏的缓存条目 → 落到重新计算 */
    }
  }

  // ---- S2 轻量结构（小表 only；fast 模式的最后一级）----
  const lights = rows
    .map((row) => inspectWellLight(row, config, errors, rowBuffers.get(row.id)!))
    .filter((x): x is LightWellInspection => Boolean(x));
  const duplicateWellNames = lights
    .map((x) => x.wellName)
    .filter((name, index, all) => all.indexOf(name) !== index);
  if (duplicateWellNames.length) errors.push(`选择中存在重复井号：${[...new Set(duplicateWellNames)].join('、')}`);

  // 覆盖检查（S2 用小表近似的标签集 ⊇ 曲线扫描的精确标签集，只可能多报不可能漏报；
  // strict 在 S3 后会用精确标签集复检一次）。
  const runCoverageChecks = (
    wellSummaries: Array<{ datasetId: number; wellName: string; labels: string[] }>,
  ): void => {
    if (dataOnly) return;
    if (config.trainingMode === 'cross_validation') {
      for (const well of wellSummaries) {
        const trainLabels = new Set(
          wellSummaries.filter((x) => x.datasetId !== well.datasetId).flatMap((x) => x.labels),
        );
        const missing = well.labels.filter((label) => !trainLabels.has(label));
        if (missing.length) errors.push(`${well.wellName} 含其他训练井未覆盖的微相：${missing.join('、')}`);
      }
    } else {
      const trainLabels = new Set(
        wellSummaries.filter((x) => !validationIds.has(x.datasetId)).flatMap((x) => x.labels),
      );
      const validationLabels = new Set(
        wellSummaries.filter((x) => validationIds.has(x.datasetId)).flatMap((x) => x.labels),
      );
      const missing = [...validationLabels].filter((label) => !trainLabels.has(label));
      if (missing.length) errors.push(`验证集包含训练集未覆盖的微相：${missing.join('、')}`);
    }
  };
  runCoverageChecks(lights);
  if (!dataOnly && config.trainingMode === 'manual_split') {
    errors.push(...readTrainingCoordinates(project, ids, rowBuffers).errors);
  }
  if (errors.length) return fail('structure');

  if (mode === 'fast') {
    // 快速模式结果：曲线统计字段为 null（未解析曲线表），由前端显示占位、Worker 端校验兜底。
    const wells: WellPreflightSummary[] = lights.map((light) => ({
      datasetId: light.datasetId,
      datasetName: light.datasetName,
      wellName: light.wellName,
      rows: null,
      depthMin: null,
      depthMax: null,
      depthStepMedian: null,
      formationGroup: config.formationGroup,
      intervals: light.selectedIntervals,
      selectedRows: null,
      windowCount: null,
      labels: light.labels,
    }));
    const result: MlPreflightResult = {
      ok: true,
      mode,
      stage: 'done',
      config,
      errors: [],
      warnings: [],
      wells,
      labelNames: [...new Set(wells.flatMap((well) => well.labels))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
      trainingDatasetIds: trainingIds,
      validationDatasetIds: [...validationIds],
    };
    writePreflightCache(cacheFile, result);
    return result;
  }

  // ---- S3 曲线逐行校验（strict only）----
  const lightById = new Map(lights.map((light) => [light.datasetId, light]));
  const wells = rows
    .map((row) => {
      const light = lightById.get(row.id);
      return light
        ? inspectWellCurves(row, config, light, errors, warnings, rowBuffers.get(row.id)!)
        : null;
    })
    .filter((x): x is WellPreflightSummary => Boolean(x));
  // 精确标签集复检：S2 的近似集只可能偏大，这里收敛到曲线扫描结果，保证与
  // 「全量收集所有错误」的旧语义最终一致（同一数据不会因模式不同而漏判）。
  runCoverageChecks(wells);
  if (errors.length) return fail('curves');

  const result: MlPreflightResult = {
    ok: true,
    mode,
    stage: 'done',
    config,
    errors: [],
    warnings: [...warnings],
    wells,
    labelNames: [...new Set(wells.flatMap((well) => well.labels))].sort((a, b) => a.localeCompare(b, 'zh-CN')),
    trainingDatasetIds: trainingIds,
    validationDatasetIds: [...validationIds],
  };
  writePreflightCache(cacheFile, result);
  return result;
}

/** 失败结果同样缓存（键含文件哈希，数据被修复后自动失效）；写失败不影响预检结果。 */
function writePreflightCache(cacheFile: string, result: MlPreflightResult): void {
  try {
    fs.mkdirSync(PREFLIGHT_CACHE_DIR, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(result));
    preflightCacheWrites += 1;
    if (preflightCacheWrites % PREFLIGHT_CACHE_EVICT_EVERY === 0) evictStalePreflightCache();
  } catch {
    /* 缓存写入失败不影响预检结果 */
  }
}

export function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// 内容寻址快照存储（plan §12.2）：相同内容只存一份 canonical，任务输入目录硬链接到它，
// 重复创建任务时新增磁盘接近 0（§12.3），而非每次复制全部 XLSX。
const SNAPSHOT_STORE = path.join(ML_ROOT, 'snapshots');

/** 内容寻址：返回 canonical 路径与 sha256；相同内容命中既有 canonical，不重复复制。 */
export function ensureCanonicalSnapshot(sourcePath: string): { canonical: string; hash: string } {
  // 读一次文件：哈希与（miss 时的）canonical 落盘共用同一份字节。
  const bytes = fs.readFileSync(sourcePath);
  const hash = createHash('sha256').update(bytes).digest('hex');
  return { canonical: ensureCanonicalFromHash(hash, bytes), hash };
}

/** 已持有文件字节与哈希时的 canonical 写入（调用方保证 hash 与 bytes 一致）。 */
function ensureCanonicalFromHash(hash: string, bytes: Buffer): string {
  fs.mkdirSync(SNAPSHOT_STORE, { recursive: true });
  const canonical = path.join(SNAPSHOT_STORE, `${hash}.xlsx`);
  if (!fs.existsSync(canonical)) {
    // 原子写入：临时文件 → rename（引用建立前 canonical 即已就绪，§12.2.4）。
    const tmp = `${canonical}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, bytes);
    try {
      fs.renameSync(tmp, canonical);
    } catch {
      // 跨进程/并发竞争：rename 失败则直接写目标，并清理临时文件。
      if (!fs.existsSync(canonical)) fs.writeFileSync(canonical, bytes);
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }
  return canonical;
}

/** 在任务输入目录建立到 canonical 的硬链接；不支持硬链接（跨文件系统）时回退复制。 */
export function linkSnapshot(canonical: string, target: string): void {
  try {
    fs.linkSync(canonical, target);
  } catch {
    fs.copyFileSync(canonical, target);
  }
}

/**
 * 清理无引用的 canonical 快照（plan §12.2.5）：删除其 hash 不被任何
 * training_job_datasets / prediction_job_datasets file_hash 引用的 canonical。安全（仅删孤儿）。
 */
export function cleanOrphanSnapshots(): { removed: string[]; kept: number; total: number } {
  if (!fs.existsSync(SNAPSHOT_STORE)) return { removed: [], kept: 0, total: 0 };
  const referenced = new Set<string>();
  for (const t of ['training_job_datasets', 'prediction_job_datasets']) {
    const rows = db.prepare(`SELECT DISTINCT file_hash AS h FROM ${t}`).all() as Array<{ h?: string }>;
    for (const r of rows) if (r.h) referenced.add(r.h);
  }
  const removed: string[] = [];
  let kept = 0;
  for (const f of fs.readdirSync(SNAPSHOT_STORE)) {
    if (!f.endsWith('.xlsx')) continue;
    const hash = f.replace(/\.xlsx$/, '');
    if (referenced.has(hash)) {
      kept += 1;
      continue;
    }
    try {
      fs.unlinkSync(path.join(SNAPSHOT_STORE, f));
      removed.push(hash);
    } catch {
      /* 忽略删除失败 */
    }
  }
  return { removed, kept, total: kept + removed.length };
}

/**
 * 历史快照迁移（plan §12.2.6）：把已存在任务的 snapshot_file 纳入内容寻址存储（populate canonical）。
 * 幂等（ensureCanonicalSnapshot 命中既有 canonical 即 no-op），可重复执行；不改动既有任务输入文件，
 * 仅让既有快照的 hash 进入 canonical 库，便于后续去重/孤儿清理统计。回滚：不删除原 snapshot_file。
 */
export function migrateLegacySnapshots(): { migrated: number; skipped: number } {
  let migrated = 0;
  let skipped = 0;
  for (const t of ['training_job_datasets', 'prediction_job_datasets']) {
    const rows = db.prepare(`SELECT snapshot_file AS f FROM ${t}`).all() as Array<{ f?: string }>;
    for (const r of rows) {
      if (!r.f || !fs.existsSync(r.f)) {
        skipped += 1;
        continue;
      }
      try {
        ensureCanonicalSnapshot(r.f);
        migrated += 1;
      } catch {
        skipped += 1;
      }
    }
  }
  return { migrated, skipped };
}

export function snapshotDatasets(
  rows: MlDatasetRow[],
  inputDir: string,
  options: { wellNameById?: ReadonlyMap<number, string> } = {},
): Array<MlDatasetRow & { wellName: string; snapshotFile: string; fileHash: string }> {
  fs.mkdirSync(inputDir, { recursive: true });
  return rows.map((row) => {
    const source = path.join(DATA_DIR, 'danjing', path.basename(row.storedFile));
    // 读一次源文件：哈希、canonical 落盘与井号提取共用同一份字节。
    // 旧实现对每口井整本解析 XLSX 取井号（「测井曲线」数万行，单井约 1s，
    // 19 口井训练/推理建任务时全部阻塞事件循环）——现在只在没有预检井号时
    // 走轻量路径（先小表、最后才兜底测井曲线表），或由调用方直接传入井号。
    const bytes = fs.readFileSync(source);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const canonical = ensureCanonicalFromHash(hash, bytes); // §12.2 内容寻址去重
    const target = path.join(inputDir, `${row.id}.xlsx`);
    linkSnapshot(canonical, target); // 硬链接：0 额外字节；跨 fs 回退复制
    const override = options.wellNameById?.get(row.id);
    const wellName = override ?? readWellNameLightweight(row, bytes, []) ?? row.name;
    return {
      ...row,
      wellName,
      snapshotFile: target,
      fileHash: hash,
    };
  });
}
