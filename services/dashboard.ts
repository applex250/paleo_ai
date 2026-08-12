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
  deployedModels: number;
  totalModels: number;
  trend7d: TrendPoint[];
  statusDist: StatusBucket[];
  recent: RecentActivity[];
}

const json = async <T>(response: Response): Promise<T> => {
  const data = (await response.json()) as T & { error?: string; errors?: string[] };
  if (!response.ok) {
    const message = data.error || data.errors?.join('；') || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
};

const fetchDatasets = async (key: string): Promise<DatasetFile[]> => {
  const data = await json<{ files: DatasetFile[] }>(
    await apiFetch(`/api/datasets?key=${encodeURIComponent(key)}`),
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

export const fetchDashboardOverview = async (): Promise<DashboardOverview> => {
  const [trainingRes, predictionRes, danjing, dizhen, qiepian, deployedRes, allModelsRes] =
    await Promise.all([
      json<{ jobs: TrainingJob[]; total: number }>(
        await apiFetch('/api/training/jobs?limit=500'),
      ),
      json<{ jobs: PredictionJob[]; total: number }>(
        await apiFetch('/api/prediction/jobs?limit=500'),
      ),
      fetchDatasets('danjing'),
      fetchDatasets('dizhen'),
      fetchDatasets('qiepian'),
      json<{ total: number }>(await apiFetch('/api/models?deployed=1&limit=1')),
      json<{ total: number }>(await apiFetch('/api/models?limit=1')),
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
  const allFiles = [...danjing, ...dizhen, ...qiepian];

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
