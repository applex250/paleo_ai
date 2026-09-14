import { apiFetch } from './http';

export type TrainingMode = 'cross_validation' | 'manual_split';

export interface MlConfig {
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

export interface EligibleDataset {
  id: number;
  name: string;
  project: string;
  status: number;
  storedFile: string;
  createdAt: string;
}

export interface PreflightWell {
  datasetId: number;
  datasetName: string;
  wellName: string;
  /** 快速模式（fast）不解析曲线表 → 以下曲线统计为 null，深度/窗口显示占位。 */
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

export interface FormationGroupOption {
  name: string;
  coveredWellCount: number;
  totalWellCount: number;
  available: boolean;
  wells: Array<{
    datasetId: number;
    datasetName: string;
    wellName: string;
    intervals: Array<{ top: number; bottom: number }>;
  }>;
}

/** 预检模式：strict = 全量（默认）；fast = 跳过曲线逐行校验，由训练 Worker 兜底。 */
export type PreflightMode = 'strict' | 'fast';

/** 预检瀑布阶段：失败时为被拦截的级别（config/files/structure/curves），成功为 done。 */
export type PreflightStage = 'config' | 'files' | 'structure' | 'curves' | 'done';

export interface PreflightResult {
  ok: boolean;
  mode?: PreflightMode;
  stage?: PreflightStage;
  config?: MlConfig;
  errors: string[];
  warnings: string[];
  wells: PreflightWell[];
  labelNames?: string[];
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

export const fetchTrainingCoordinates = async (input: {
  project: string;
  datasetIds: number[];
}): Promise<TrainingCoordinate[]> => {
  const data = await json<{ coordinates: TrainingCoordinate[] }>(
    await apiFetch('/api/training/coordinates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
  return data.coordinates ?? [];
};

export interface TrainingJob {
  id: string;
  name: string;
  project: string;
  config: MlConfig;
  status: string;
  statusLabel: string;
  stage: string;
  progress: number;
  latestMessage?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  datasetCount?: number;
  attempt: number;
  retryOf?: string;
  error?: string;
  modelVersionId?: string;
}

export interface TrainingMetric {
  id: number;
  scope: string;
  foldIndex?: number;
  wellName?: string;
  epoch?: number;
  createdAt: string;
  metrics: Record<string, any>;
}

export interface TrainingEvent {
  id: number;
  kind?: 'training' | 'prediction';
  createdAt?: string;
  stage?: string;
  progress?: number;
  message?: string;
  modelVersionId?: string;
  metric?: Record<string, any>;
}

export interface TrainingJobDetail {
  job: TrainingJob;
  datasets: any[];
  metrics: TrainingMetric[];
  events: TrainingEvent[];
  lastEventId: number;
  metricsTotal: number;
  metricsLimit: number;
  metricsOffset: number;
}

export interface RegisteredModel {
  id: string;
  name: string;
  version: string;
  trainingJobId: string;
  modelName: string;
  status: string;
  deployed: boolean;
  metrics: Record<string, any>;
  manifest?: Record<string, any>;
  tags: string[];
  notes: string;
  createdAt: string;
  /** v3：来源训练任务所属项目（按项目过滤/展示用） */
  project?: string | null;
}

export interface PredictionJob {
  id: string;
  name: string;
  modelVersionId: string;
  status: string;
  statusLabel: string;
  stage: string;
  progress: number;
  latestMessage?: string;
  createdAt: string;
  finishedAt?: string;
  error?: string;
  result?: {
    resultCsv?: string;
    workbooks?: string[];
    resultDatasets?: Array<{
      id: number;
      sourceDatasetId: number;
      wellName: string;
      project: string;
    }>;
    summary?: Record<string, any>;
  };
}

export interface PredictionResultFile {
  id: number;
  name: string;
  sizeBytes: number;
  createdAt: string;
  project: string;
  sourceDatasetId: number;
  jobId: string;
  jobName: string;
  finishedAt: string;
  modelVersionId: string;
  modelName?: string;
  modelVersion?: string;
}

const json = async <T>(response: Response): Promise<T> => {
  const data = (await response.json()) as T & { error?: string; errors?: string[] };
  if (!response.ok) {
    const message = data.error || data.errors?.join('；') || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
};

export const fetchTrainingOptions = async (): Promise<{
  models: string[];
  curves: string[];
  defaults: MlConfig;
}> => json(await apiFetch('/api/training/options'));

export const fetchTrainingSettings = async (): Promise<{
  config: MlConfig | null;
  updatedAt: string | null;
}> => json(await apiFetch('/api/training/settings'));

export const fetchEligibleDatasets = async (project = ''): Promise<EligibleDataset[]> => {
  const qs = new URLSearchParams();
  if (project) qs.set('project', project);
  const data = await json<{ datasets: EligibleDataset[] }>(
    await apiFetch(`/api/training/eligible?${qs.toString()}`),
  );
  return data.datasets ?? [];
};

export const fetchFormationGroups = async (input: {
  project: string;
  datasetIds: number[];
}): Promise<FormationGroupOption[]> => {
  const data = await json<{ groups: FormationGroupOption[] }>(
    await apiFetch('/api/training/formation-groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );
  return data.groups ?? [];
};

export const preflightTraining = async (input: {
  project: string;
  datasetIds: number[];
  config: MlConfig;
  dataOnly?: boolean;
  preflightMode?: PreflightMode;
}): Promise<PreflightResult> => {
  const response = await apiFetch('/api/training/preflight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = (await response.json()) as PreflightResult;
  if (!response.ok && !Array.isArray(data.errors)) throw new Error(`HTTP ${response.status}`);
  return data;
};

export const createTrainingJob = async (input: {
  name: string;
  project: string;
  datasetIds: number[];
  config: MlConfig;
  preflightMode?: PreflightMode;
}): Promise<{ id: string; preflight: PreflightResult }> =>
  json(
    await apiFetch('/api/training/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );

export const fetchTrainingJobs = async (params?: { limit?: number; project?: string }): Promise<TrainingJob[]> => {
  const qs = new URLSearchParams();
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.project) qs.set('project', params.project);
  const data = await json<{ jobs: TrainingJob[] }>(
    await apiFetch(`/api/training/jobs?${qs.toString()}`),
  );
  return data.jobs ?? [];
};

export const fetchTrainingJob = async (
  id: string,
  signal?: AbortSignal,
): Promise<TrainingJobDetail> =>
  json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}`, { signal }));

export const cancelTrainingJob = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
};

export const retryTrainingJob = async (id: string): Promise<{ id: string }> =>
  json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' }));

// plan §7.3：模型/推理列表签名重构（breaking）——分页 + 过滤，返回 {models|jobs, total, limit, offset}。
export interface ModelListParams {
  q?: string;
  status?: string;
  deployed?: 0 | 1;
  tag?: string;
  sort?: 'created_at' | 'name';
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  /** v3：全局项目选择器过滤（按模型来源训练任务所属项目） */
  project?: string;
}
export interface ListResult<T> {
  total: number;
  limit: number;
  offset: number;
}
export interface ModelListResult extends ListResult<RegisteredModel> {
  models: RegisteredModel[];
}
export interface PredictionListParams {
  q?: string;
  status?: string;
  modelVersionId?: string;
  limit?: number;
  offset?: number;
  /** v3：全局项目选择器过滤（按推理输入数据集所属项目） */
  project?: string;
}
export interface PredictionListResult extends ListResult<PredictionJob> {
  jobs: PredictionJob[];
}

const toQs = (params?: Record<string, unknown>): string => {
  const qs = new URLSearchParams();
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
  }
  return qs.toString();
};

export const fetchModels = async (params?: ModelListParams): Promise<ModelListResult> =>
  json<ModelListResult>(await apiFetch(`/api/models?${toQs(params as Record<string, unknown>)}`));

export const fetchModel = async (id: string): Promise<RegisteredModel> => {
  const data = await json<{ model: RegisteredModel }>(
    await apiFetch(`/api/models/${encodeURIComponent(id)}`),
  );
  return data.model;
};

export interface ModelPatch {
  name?: string;
  status?: string;
  deployed?: boolean;
  tags?: string[];
  notes?: string;
}
export const updateModel = async (id: string, patch: ModelPatch): Promise<RegisteredModel> => {
  const data = await json<{ ok: boolean; model: RegisteredModel }>(
    await apiFetch(`/api/models/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  );
  return data.model;
};
export const deleteModel = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/models/${encodeURIComponent(id)}`, { method: 'DELETE' }));
};

export const createPredictionJob = async (input: {
  name: string;
  modelVersionId: string;
  datasetIds: number[];
}): Promise<{ id: string }> =>
  json(
    await apiFetch('/api/prediction/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );

export const fetchPredictionJobs = async (params?: PredictionListParams): Promise<PredictionListResult> =>
  json<PredictionListResult>(
    await apiFetch(`/api/prediction/jobs?${toQs(params as Record<string, unknown>)}`),
  );

export const fetchPredictionResults = async (): Promise<PredictionResultFile[]> => {
  const data = await json<{ results: PredictionResultFile[] }>(
    await apiFetch('/api/prediction/results'),
  );
  return data.results ?? [];
};

export const cancelPredictionJob = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/prediction/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
};
export const deletePredictionJob = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/prediction/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }));
};
export const batchDeletePredictionJobs = async (
  ids: string[],
): Promise<Array<{ id: string; ok: boolean; code?: string; error?: string }>> => {
  const data = await json<{ ok: boolean; results: Array<{ id: string; ok: boolean; code?: string; error?: string }> }>(
    await apiFetch('/api/prediction/jobs/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }),
  );
  return data.results;
};
export const fetchPredictionSummary = async (id: string): Promise<Record<string, any>> => {
  const data = await json<{ summary: Record<string, any> }>(
    await apiFetch(`/api/prediction/jobs/${encodeURIComponent(id)}/summary`),
  );
  return data.summary;
};
