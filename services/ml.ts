import { apiFetch } from './http';

export interface MlConfig {
  formationGroup: string;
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
  rows: number;
  depthMin: number;
  depthMax: number;
  depthStepMedian: number;
  formationGroup: string;
  intervals: Array<{ top: number; bottom: number }>;
  selectedRows: number;
  windowCount: number;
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

export interface PreflightResult {
  ok: boolean;
  config?: MlConfig;
  errors: string[];
  warnings: string[];
  wells: PreflightWell[];
  labelNames?: string[];
}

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
  createdAt: string;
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
    summary?: Record<string, any>;
  };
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
}): Promise<{ id: string; preflight: PreflightResult }> =>
  json(
    await apiFetch('/api/training/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );

export const fetchTrainingJobs = async (): Promise<TrainingJob[]> => {
  const data = await json<{ jobs: TrainingJob[] }>(await apiFetch('/api/training/jobs'));
  return data.jobs ?? [];
};

export const fetchTrainingJob = async (
  id: string,
): Promise<{ job: TrainingJob; datasets: any[]; metrics: TrainingMetric[] }> =>
  json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}`));

export const cancelTrainingJob = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
};

export const retryTrainingJob = async (id: string): Promise<{ id: string }> =>
  json(await apiFetch(`/api/training/jobs/${encodeURIComponent(id)}/retry`, { method: 'POST' }));

export const fetchModels = async (): Promise<RegisteredModel[]> => {
  const data = await json<{ models: RegisteredModel[] }>(await apiFetch('/api/models'));
  return data.models ?? [];
};

export const fetchModel = async (id: string): Promise<RegisteredModel> => {
  const data = await json<{ model: RegisteredModel }>(
    await apiFetch(`/api/models/${encodeURIComponent(id)}`),
  );
  return data.model;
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

export const fetchPredictionJobs = async (): Promise<PredictionJob[]> => {
  const data = await json<{ jobs: PredictionJob[] }>(await apiFetch('/api/prediction/jobs'));
  return (data.jobs ?? []).filter(Boolean);
};

export const cancelPredictionJob = async (id: string): Promise<void> => {
  await json(await apiFetch(`/api/prediction/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
};
