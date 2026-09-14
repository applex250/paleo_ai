import { apiFetch } from './http';
import type { TrainingJob, PredictionJob } from './ml';

// 终态状态集（用于"活跃任务"计数）
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'canceled']);

// 状态粗分类（用于"任务状态分布"）
const STATUS_BUCKETS: Array<{ status: string; label: string; match: Set<string> }> = [
  { status: 'running', label: '运行中', match: new Set(['queued', 'preprocessing', 'cross_validation', 'final_training', 'registering', 'predicting', 'canceling']) },
  { status: 'completed', label: '已完成', match: new Set(['completed']) },
  { status: 'failed', label: '失败', match: new Set(['failed']) },
  { status: 'canceled', label: '已取消', match: new Set(['canceled']) },
];

export interface DatasetFile {
  id?: number;
  filename: string;
  name: string;
  sizeText: string;
  sizeBytes?: number;
  /** 标注状态（0原始/1未完成/2工作中/3已完成）；地震来自 anno_status，切片暂无标注流程。 */
  status?: number;
}

export interface RecentActivity {
  id: string;
  kind: 'training' | 'prediction';
  name: string;
  project?: string;
  status: string;
  statusLabel: string;
  progress: number;
  createdAt: string;
}

export interface TrendPoint {
  date: string;
  label: string;
  training: number;
  prediction: number;
}

export interface StatusBucket {
  status: string;
  label: string;
  count: number;
}

/** 单个数据类型的标注进度：各状态数量 + 已完成率（无数据时 doneRate 为 0）。 */
export interface AnnoProgress {
  total: number;
  raw: number;
  unfinished: number;
  working: number;
  done: number;
  doneRate: number;
}

export interface DashboardOverview {
  loadedAt: string;
  activeJobs: number;
  activeTraining: number;
  activePrediction: number;
  totalJobs: number;
  totalTraining: number;
  totalPrediction: number;
  newJobsLast7Days: number;
  datasetBytes: number;
  datasetFileCount: number;
  datasetCountByType: { danjing: number; dizhen: number; qiepian: number };
  /** 单井「推理结果」数据集（完成的推理任务登记回 danjing 的结果工作簿）数量与体积。 */
  datasetResultCount: number;
  datasetResultBytes: number;
  /** 三类数据的标注进度（单井状态机 / 地震 anno_status / 切片暂无标注恒为原始）。 */
  annoProgress: { danjing: AnnoProgress; dizhen: AnnoProgress; qiepian: AnnoProgress };
  deployedModels: number;
  totalModels: number;
  trend7d: TrendPoint[];
  statusDist: StatusBucket[];
  recent: RecentActivity[];
}

const annoProgressOf = (files: DatasetFile[]): AnnoProgress => {
  const counts = { raw: 0, unfinished: 0, working: 0, done: 0 };
  for (const f of files) {
    const s = f.status ?? 0;
    if (s === 3) counts.done += 1;
    else if (s === 2) counts.working += 1;
    else if (s === 1) counts.unfinished += 1;
    else counts.raw += 1;
  }
  return {
    total: files.length,
    ...counts,
    doneRate: files.length ? counts.done / files.length : 0,
  };
};

const json = async <T>(response: Response): Promise<T> => {
  const data = (await response.json()) as T & { error?: string; errors?: string[] };
  if (!response.ok) {
    const message = data.error || data.errors?.join('；') || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
};

const fetchDatasets = async (key: string, usage?: string, project?: string): Promise<DatasetFile[]> => {
  const qs = new URLSearchParams({ key });
  if (usage) qs.set('usage', usage);
  if (project) qs.set('project', project);
  const data = await json<{ files: DatasetFile[] }>(
    await apiFetch(`/api/datasets?${qs.toString()}`),
  );
  return Array.isArray(data.files) ? data.files : [];
};

const dayKey = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
};

const buildTrend = (training: TrainingJob[], prediction: PredictionJob[]): TrendPoint[] => {
  const points: TrendPoint[] = [];
  const now = new Date();
  for (let i = 6; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    const date = dayKey(d.toISOString());
    points.push({ date, label: `${d.getMonth() + 1}/${d.getDate()}`, training: 0, prediction: 0 });
  }
  const indexByDate = new Map(points.map((p, i) => [p.date, i]));
  for (const job of training) {
    const i = indexByDate.get(dayKey(job.createdAt));
    if (i !== undefined) points[i].training += 1;
  }
  for (const job of prediction) {
    const i = indexByDate.get(dayKey(job.createdAt));
    if (i !== undefined) points[i].prediction += 1;
  }
  return points;
};

const buildStatusDist = (training: TrainingJob[], prediction: PredictionJob[]): StatusBucket[] => {
  const counts = new Map<string, number>();
  const all = [...training, ...prediction];
  for (const bucket of STATUS_BUCKETS) counts.set(bucket.status, 0);
  for (const job of all) {
    const bucket = STATUS_BUCKETS.find((b) => b.match.has(job.status));
    if (bucket) counts.set(bucket.status, (counts.get(bucket.status) ?? 0) + 1);
  }
  return STATUS_BUCKETS.map((b) => ({ status: b.status, label: b.label, count: counts.get(b.status) ?? 0 }));
};

const buildRecent = (training: TrainingJob[], prediction: PredictionJob[]): RecentActivity[] => {
  const items: RecentActivity[] = [
    ...training.map((j) => ({
      id: j.id,
      kind: 'training' as const,
      name: j.name,
      project: j.project,
      status: j.status,
      statusLabel: j.statusLabel,
      progress: j.progress,
      createdAt: j.createdAt,
    })),
    ...prediction.map((j) => ({
      id: j.id,
      kind: 'prediction' as const,
      name: j.name,
      project: undefined,
      status: j.status,
      statusLabel: j.statusLabel,
      progress: j.progress,
      createdAt: j.createdAt,
    })),
  ];
  return items
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 3);
};

export const fetchDashboardOverview = async (project?: string): Promise<DashboardOverview> => {
  // 单井需拉两份：training（训练语料，标注进度按它统计）+ prediction_result
  // （完成的推理任务登记回 danjing 的结果工作簿——数据总量必须计入，否则越推理漏得越多）。
  // project：全局项目选择器选定后按项目过滤（v3）；未传 = 全部可见数据。
  const pQs = project ? `&project=${encodeURIComponent(project)}` : '';
  const [trainingRes, predictionRes, danjing, danjingResults, dizhen, qiepian, deployedRes, allModelsRes] =
    await Promise.all([
      json<{ jobs: TrainingJob[]; total: number }>(
        await apiFetch(`/api/training/jobs?limit=500${pQs}`),
      ),
      json<{ jobs: PredictionJob[]; total: number }>(
        await apiFetch(`/api/prediction/jobs?limit=500${pQs}`),
      ),
      fetchDatasets('danjing', undefined, project),
      fetchDatasets('danjing', 'prediction_result', project),
      fetchDatasets('dizhen', undefined, project),
      fetchDatasets('qiepian', undefined, project),
      json<{ total: number }>(await apiFetch(`/api/models?deployed=1&limit=1${pQs}`)),
      json<{ total: number }>(await apiFetch(`/api/models?limit=1${pQs}`)),
    ]);

  const training = trainingRes.jobs ?? [];
  const prediction = predictionRes.jobs ?? [];
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  const newJobsLast7Days =
    training.filter((j) => now - new Date(j.createdAt).getTime() < sevenDaysMs).length +
    prediction.filter((j) => now - new Date(j.createdAt).getTime() < sevenDaysMs).length;
  const activeTraining = training.filter((j) => !TERMINAL_STATUSES.has(j.status)).length;
  const activePrediction = prediction.filter((j) => !TERMINAL_STATUSES.has(j.status)).length;
  const datasetResultBytes = danjingResults.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0);
  // 总量含推理结果副本；标注进度只按训练语料统计（推理结果由模型生成，非人工标注）。
  const allFiles = [...danjing, ...danjingResults, ...dizhen, ...qiepian];

  return {
    loadedAt: new Date().toISOString(),
    activeJobs: activeTraining + activePrediction,
    activeTraining,
    activePrediction,
    totalJobs: (trainingRes.total ?? training.length) + (predictionRes.total ?? prediction.length),
    totalTraining: trainingRes.total ?? training.length,
    totalPrediction: predictionRes.total ?? prediction.length,
    newJobsLast7Days,
    datasetBytes: allFiles.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0),
    datasetFileCount: allFiles.length,
    datasetCountByType: { danjing: danjing.length, dizhen: dizhen.length, qiepian: qiepian.length },
    datasetResultCount: danjingResults.length,
    datasetResultBytes,
    annoProgress: {
      danjing: annoProgressOf(danjing),
      dizhen: annoProgressOf(dizhen),
      qiepian: annoProgressOf(qiepian),
    },
    deployedModels: deployedRes.total ?? 0,
    totalModels: allModelsRes.total ?? 0,
    trend7d: buildTrend(training, prediction),
    statusDist: buildStatusDist(training, prediction),
    recent: buildRecent(training, prediction),
  };
};

// 字节数 → 可读大小（与后端 formatBytes 一致）
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
};

// ISO 时间 → 相对时间（"刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期"）
export const formatRelativeTime = (iso: string): string => {
  const diff = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(diff)) return '';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}`;
};

// 加载时间 → "HH:mm"
export const formatLoadedTime = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
};
