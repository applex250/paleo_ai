// 运维/API 网关服务层：API 密钥管理、对外推理调用、监控聚合（监控与日志页）。
import { apiFetch } from './http';

const json = async <T>(response: Response): Promise<T> => {
  const data = (await response.json()) as T & { error?: string; errors?: string[] };
  if (!response.ok) {
    const message = data.error || data.errors?.join('；') || `HTTP ${response.status}`;
    throw new Error(message);
  }
  return data;
};

// ---------------------------------------------------------------------------
// API 密钥管理（/api/api-keys，浏览器会话）
// ---------------------------------------------------------------------------

export interface ApiKeySummary {
  id: number;
  name: string;
  key: string;
  keyPrefix: string;
  createdBy: number;
  createdByUsername: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revoked: boolean;
  callCount: number;
  callCount24h: number;
}

export interface ApiKeyCreated {
  id: number;
  name: string;
  key: string;
  keyPrefix: string;
  createdAt: string;
  notice: string;
}

export const fetchApiKeys = async (): Promise<ApiKeySummary[]> => {
  const data = await json<{ keys: ApiKeySummary[] }>(await apiFetch('/api/api-keys'));
  return data.keys ?? [];
};

export const createApiKey = async (name: string): Promise<ApiKeyCreated> =>
  json(
    await apiFetch('/api/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),
  );

export const deleteApiKey = async (id: number): Promise<void> => {
  await json(await apiFetch(`/api/api-keys/${id}`, { method: 'DELETE' }));
};

// ---------------------------------------------------------------------------
// 对外推理 API（/api/v1，会话或密钥；页面内「快速测试」走浏览器会话）
// ---------------------------------------------------------------------------

export interface ApiV1Model {
  id: string;
  name: string;
  version: string;
  algorithm: string;
  status: string;
  createdAt: string;
  inputSchema: {
    formationGroup: string;
    curves: string[];
    categoricalFields: string[];
    window: number;
    labels: string[];
  };
  metrics: Record<string, unknown>;
}

export const fetchApiV1Models = async (): Promise<ApiV1Model[]> => {
  const data = await json<{ models: ApiV1Model[]; total: number }>(await apiFetch('/api/v1/models'));
  return data.models ?? [];
};

export interface ApiPredictInput {
  modelVersionId: string;
  wells: Array<{ wellName: string; rows: Array<Record<string, number | string>> }>;
  waitTimeoutSeconds?: number;
}

export interface ApiPredictPrediction {
  wellName: string | null;
  depth: number | null;
  label: string | null;
  confidence: number | null;
}

export interface ApiPredictResponse {
  jobId: string;
  status: string;
  modelVersionId?: string;
  model?: { id: string; name: string; version: string; algorithm: string } | null;
  summary?: Record<string, any> | null;
  predictions?: ApiPredictPrediction[];
  error?: string | null;
  progress?: number;
  latestMessage?: string | null;
  pollUrl?: string;
  message?: string;
}

export const apiPredict = async (input: ApiPredictInput): Promise<ApiPredictResponse> =>
  json(
    await apiFetch('/api/v1/predict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }),
  );

// ---------------------------------------------------------------------------
// 监控聚合（/api/ops/monitoring，监控与日志页）
// ---------------------------------------------------------------------------

export interface MonitoringOverview {
  system: {
    diskBytes: { data: number; mlSnapshots: number; preflightCache: number };
    uploadConcurrency: number;
    taskDurationMs: { trainingAvg: number | null; predictionAvg: number | null };
    eventLoopLagMs: number;
    uptimeSeconds: number;
    uploadedAt: string;
  };
  queues: {
    training: { queued: number; active: number };
    prediction: { queued: number; active: number };
  };
  jobs: {
    training: { statusCounts: Record<string, number>; created24h: number; avgDurationMs: number | null };
    prediction: { statusCounts: Record<string, number>; created24h: number; avgDurationMs: number | null };
  };
  api: {
    totals24h: { calls: number; errors: number; errorRate: number; avgLatencyMs: number | null };
    hourly: Array<{ hourStart: string; calls: number; errors: number; avgLatencyMs: number }>;
    perModel: Array<{ modelVersionId: string; name: string | null; calls: number }>;
    perKey: Array<{ id: number; name: string; keyPrefix: string; revokedAt: string | null; calls: number; lastUsedAt: string | null }>;
    recent: Array<{
      id: number;
      createdAt: string;
      authType: string;
      keyName?: string | null;
      method: string;
      path: string;
      statusCode: number;
      durationMs: number;
      modelVersionId: string | null;
      modelName: string | null;
      jobId: string | null;
      error?: string | null;
    }>;
    admin: boolean;
  };
  events: Array<{
    id: number;
    jobId: string;
    kind: string;
    jobName: string;
    stage: string | null;
    progress: number | null;
    message: string | null;
    createdAt: string;
  }>;
  generatedAt: string;
}

export const fetchMonitoringOverview = async (): Promise<MonitoringOverview> =>
  json(await apiFetch('/api/ops/monitoring'));

export const formatDuration = (ms: number | null | undefined): string => {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s % 60)} 秒`;
};

export const formatUptime = (seconds: number): string => {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分`;
};
