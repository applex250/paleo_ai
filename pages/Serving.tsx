import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, BookOpen, Check, CheckCircle2, Copy, Database, Download, FlaskConical, GitBranch, Info, KeyRound, Loader2, Play, RefreshCw, Square, Terminal, Trash2, UploadCloud, Waves } from 'lucide-react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { PageHeader, PrimaryButton, SecondaryButton, StatusBadge, SurfaceCard, oilInputClass, type BadgeTone } from '../components/ui/OilUI';
import { Modal } from '../components/ui/Modal';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { Pagination } from '../components/ui/Pagination';
import { useToast } from '../components/ui/Toast';
import { useProjects } from '../components/ProjectContext';
import { apiFetch } from '../services/http';
import { usePolling } from '../services/usePolling';
import {
  batchDeletePredictionJobs,
  cancelPredictionJob,
  createPredictionJob,
  deletePredictionJob,
  fetchModels,
  fetchPredictionJobs,
  fetchPredictionSummary,
  type PredictionJob,
  type RegisteredModel,
} from '../services/ml';
import {
  apiPredict,
  createApiKey,
  deleteApiKey,
  fetchApiKeys,
  type ApiKeyCreated,
  type ApiKeySummary,
  type ApiPredictResponse,
} from '../services/ops';
import type { DatasetFile } from '../types';

const tone = (status: string): BadgeTone => {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'canceled' || status === 'canceling') return 'warning';
  if (status === 'queued') return 'neutral';
  return 'info';
};
const terminal = (status: string): boolean =>
  ['completed', 'failed', 'canceled'].includes(status);

/** 任务状态图标盒配色（直角细边 + 语义色底）。 */
const statusIconBox = (status: string): string => {
  if (status === 'completed') return 'border-emerald-300 bg-emerald-50 text-emerald-600';
  if (status === 'failed') return 'border-red-300 bg-red-50 text-red-600';
  if (status === 'canceled' || status === 'canceling') return 'border-amber-300 bg-amber-50 text-amber-600';
  if (status === 'queued') return 'border-oil-border bg-stone-50 text-slate-400';
  return 'border-oil-red-line bg-oil-red-soft text-oil-red';
};

const StatusIcon: React.FC<{ status: string }> = ({ status }) => {
  if (status === 'completed') return <CheckCircle2 size={20} />;
  if (status === 'failed') return <AlertTriangle size={20} />;
  if (status === 'canceled' || status === 'canceling') return <Square size={20} />;
  if (status === 'queued') return <Loader2 size={20} />;
  return <Loader2 size={20} className="animate-spin" />;
};

const inputClass = oilInputClass;

const statusOptions: Array<{ value: string; label: string }> = [
  { value: '', label: '全部状态' },
  { value: 'queued', label: '排队中' },
  { value: 'preprocessing', label: '预处理中' },
  { value: 'predicting', label: '推理中' },
  { value: 'completed', label: '已完成' },
  { value: 'failed', label: '失败' },
  { value: 'canceled', label: '已取消' },
];

const Serving: React.FC = () => {
  const toast = useToast();
  const limit = 20;

  const [deployedModels, setDeployedModels] = useState<RegisteredModel[]>([]);
  const [allModels, setAllModels] = useState<RegisteredModel[]>([]);
  const [showAllModels, setShowAllModels] = useState(false);
  const models = showAllModels ? allModels : deployedModels;

  const [datasets, setDatasets] = useState<DatasetFile[]>([]);
  const [projectOptions, setProjectOptions] = useState<string[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importProject, setImportProject] = useState('');
  const [importFiles, setImportFiles] = useState<File[]>([]);
  const [importBusy, setImportBusy] = useState(false);
  const [deleteInputTarget, setDeleteInputTarget] = useState<DatasetFile | null>(null);
  const [modelId, setModelId] = useState('');
  const [datasetIds, setDatasetIds] = useState<number[]>([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState('');

  // 任务列表（分页 + 过滤，plan §8.2）
  const [jobs, setJobs] = useState<PredictionJob[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [qInput, setQInput] = useState('');
  const [filters, setFilters] = useState<{ q: string; status: string }>({ q: '', status: '' });

  // 结果详情弹窗（plan §8.3）
  const [detailJob, setDetailJob] = useState<PredictionJob | null>(null);
  const [summary, setSummary] = useState<Record<string, any> | null>(null);
  const [summaryError, setSummaryError] = useState('');
  const [eventLogs, setEventLogs] = useState<Array<{ id: number; createdAt?: string; message?: string; stage?: string }>>([]);

  // 删除（单条 / 批量，plan §8.4）
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [deleteTarget, setDeleteTarget] = useState<PredictionJob | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);

  // 对外推理 API（API 调用服务）
  const [apiKeys, setApiKeys] = useState<ApiKeySummary[]>([]);
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  const [keyName, setKeyName] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [newKey, setNewKey] = useState<ApiKeyCreated | null>(null);
  const [deleteKeyTarget, setDeleteKeyTarget] = useState<ApiKeySummary | null>(null);
  const [copied, setCopied] = useState('');
  const [testOpen, setTestOpen] = useState(false);
  const [testModelId, setTestModelId] = useState('');
  const [testCsv, setTestCsv] = useState('');
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<ApiPredictResponse | null>(null);
  const [testError, setTestError] = useState('');

  const loadApiKeys = useCallback(async () => {
    try {
      setApiKeys(await fetchApiKeys());
    } catch {
      /* ignore */
    }
  }, []);

  const copyText = async (text: string, tag: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      window.setTimeout(() => setCopied(''), 1500);
    } catch {
      toast.error('复制失败，请手动选择复制');
    }
  };

  const runCreateKey = async (): Promise<void> => {
    setKeyBusy(true);
    try {
      setNewKey(await createApiKey(keyName));
      setKeyName('');
      await loadApiKeys();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '生成密钥失败');
    } finally {
      setKeyBusy(false);
    }
  };

  const runDeleteKey = async (): Promise<void> => {
    if (!deleteKeyTarget) return;
    setKeyBusy(true);
    try {
      await deleteApiKey(deleteKeyTarget.id);
      toast.success('密钥已删除');
      setDeleteKeyTarget(null);
      await loadApiKeys();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败');
    } finally {
      setKeyBusy(false);
    }
  };

  /** 快速测试输入：首行为列头（深度,段,岩性,GR,RT…），后续每行一个深度点。 */
  const parseTestCsv = (text: string): Array<Record<string, number | string>> => {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) throw new Error('至少需要表头 + 1 行数据');
    const headers = lines[0]!.split(',').map((h) => h.trim()).filter(Boolean);
    const rows: Array<Record<string, number | string>> = [];
    const textFields = new Set(['段', 'segment', 'member', '岩性', 'lithology', 'lith']);
    for (let i = 1; i < lines.length; i++) {
      const cells = lines[i]!.split(',').map((c) => c.trim());
      const rec: Record<string, number | string> = {};
      headers.forEach((h, idx) => {
        const cell = cells[idx] ?? '';
        if (textFields.has(h)) {
          if (cell !== '') rec[h] = cell;
          return;
        }
        const v = Number(cell);
        if (cell !== '' && Number.isFinite(v)) rec[h] = v;
      });
      rows.push(rec);
    }
    return rows;
  };

  const runApiTest = async (): Promise<void> => {
    if (!testModelId || !testCsv.trim()) return;
    setTestBusy(true);
    setTestError('');
    setTestResult(null);
    try {
      const rows = parseTestCsv(testCsv);
      const res = await apiPredict({
        modelVersionId: testModelId,
        wells: [{ wellName: 'API测试井', rows }],
        waitTimeoutSeconds: 15,
      });
      setTestResult(res);
    } catch (e) {
      setTestError(e instanceof Error ? e.message : '调用失败');
    } finally {
      setTestBusy(false);
    }
  };

  const testModel = deployedModels.find((m) => m.id === testModelId);
  const testPreview = (testResult?.predictions ?? []).slice(0, 10);

  const { selectedProject } = useProjects();

  const loadModels = useCallback(async () => {
    try {
      const dep = await fetchModels({ deployed: 1, limit: 500, project: selectedProject ?? undefined });
      setDeployedModels(dep.models);
      if (showAllModels) {
        const all = await fetchModels({ limit: 500, project: selectedProject ?? undefined });
        setAllModels(all.models);
      }
      setModelId((cur) => cur || dep.models[0]?.id || '');
    } catch {
      /* ignore */
    }
  }, [showAllModels, selectedProject]);

  const loadDatasets = useCallback(async () => {
    try {
      const pQs = selectedProject ? `&project=${encodeURIComponent(selectedProject)}` : '';
      const [inference, training] = await Promise.all([
        apiFetch(`/api/datasets?key=danjing&usage=inference${pQs}`).then((r) => r.json()),
        apiFetch(`/api/datasets?key=danjing&usage=training${pQs}`).then((r) => r.json()),
      ]);
      const inferenceFiles = Array.isArray(inference.files) ? inference.files as DatasetFile[] : [];
      const trainingFiles = Array.isArray(training.files) ? training.files as DatasetFile[] : [];
      setDatasets(inferenceFiles);
      setProjectOptions(
        [...new Set([...inferenceFiles, ...trainingFiles]
          .map((file) => String(file.project ?? '').trim())
          .filter(Boolean))],
      );
    } catch {
      /* ignore */
    }
  }, [selectedProject]);

  const runImportInputs = async (): Promise<void> => {
    const project = importProject.trim();
    if (!project || importFiles.length === 0) return;
    setImportBusy(true);
    let imported = 0;
    const failures: string[] = [];
    try {
      for (const file of importFiles) {
        const qs = new URLSearchParams({
          filename: file.name,
          project,
          usage: 'inference',
        });
        try {
          const response = await apiFetch(`/api/datasets/danjing?${qs.toString()}`, {
            method: 'POST',
            body: file,
          });
          if (!response.ok) {
            const body = await response.json().catch(() => ({})) as { error?: string };
            failures.push(`${file.name}：${body.error || `HTTP ${response.status}`}`);
          } else {
            imported += 1;
          }
        } catch {
          failures.push(`${file.name}：上传失败`);
        }
      }
      if (imported > 0) {
        toast.success(`已导入 ${imported} 口推理数据`);
        await loadDatasets();
      }
      failures.slice(0, 3).forEach((message) => toast.error(message));
      if (failures.length === 0) setImportOpen(false);
    } finally {
      setImportBusy(false);
    }
  };

  const runDeleteInput = async (): Promise<void> => {
    if (deleteInputTarget?.id == null) return;
    setImportBusy(true);
    try {
      const response = await apiFetch(`/api/datasets/danjing?id=${deleteInputTarget.id}`, {
        method: 'DELETE',
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error || '删除失败');
      }
      setDatasetIds((current) => current.filter((id) => id !== deleteInputTarget.id));
      setDeleteInputTarget(null);
      toast.success('推理数据已删除');
      await loadDatasets();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '删除失败');
    } finally {
      setImportBusy(false);
    }
  };

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetchPredictionJobs({
        q: filters.q || undefined,
        status: filters.status || undefined,
        limit,
        offset,
        project: selectedProject ?? undefined,
      });
      setJobs((res.jobs ?? []).filter(Boolean));
      setTotal(res.total);
    } catch {
      /* ignore */
    }
  }, [filters, offset, selectedProject]);

  useEffect(() => {
    loadModels();
    loadDatasets();
    loadApiKeys();
  }, [loadModels, loadDatasets, loadApiKeys]);

  // 打开快速测试时默认选中首个已上线模型
  useEffect(() => {
    if (testOpen) setTestModelId((cur) => cur || deployedModels[0]?.id || '');
  }, [testOpen, deployedModels]);

  // 搜索框 300ms 防抖
  useEffect(() => {
    const t = window.setTimeout(() => {
      setFilters((f) => (f.q === qInput ? f : { ...f, q: qInput }));
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(t);
  }, [qInput]);

  useEffect(() => {
    loadJobs();
  }, [loadJobs]);

  usePolling(
    async () => {
      await loadJobs();
    },
    3_000,
    jobs.some((job) => !terminal(job.status)),
  );

  const selectedModel = models.find((model) => model.id === modelId);
  const selectedDatasets = useMemo(
    () => datasets.filter((dataset) => dataset.id != null && datasetIds.includes(dataset.id)),
    [datasetIds, datasets],
  );

  const create = async () => {
    if (!modelId || datasetIds.length === 0) return;
    setBusy(true);
    setCreateError('');
    try {
      await createPredictionJob({ name, modelVersionId: modelId, datasetIds });
      setDatasetIds([]);
      setName('');
      await loadJobs();
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : '创建推理任务失败');
    } finally {
      setBusy(false);
    }
  };

  // 结果详情：摘要 + 事件日志回放
  const openDetail = useCallback((job: PredictionJob) => {
    setDetailJob(job);
    setSummary(null);
    setSummaryError('');
    setEventLogs([]);
    fetchPredictionSummary(job.id)
      .then(setSummary)
      .catch(() => setSummaryError('该任务暂无结果摘要'));
  }, []);

  useEffect(() => {
    if (!detailJob) return;
    const source = new EventSource(`/api/prediction/jobs/${encodeURIComponent(detailJob.id)}/events`);
    source.addEventListener('ml-event', (event) => {
      const data = JSON.parse((event as MessageEvent).data) as {
        id: number;
        createdAt?: string;
        message?: string;
        stage?: string;
      };
      setEventLogs((cur) => [...cur.filter((x) => x.id !== data.id), data].slice(-200));
    });
    return () => source.close();
  }, [detailJob]);

  // 删除（单条）
  const runDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deletePredictionJob(deleteTarget.id);
      toast.success('已删除');
      setDeleteTarget(null);
      await loadJobs();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败');
    } finally {
      setBusy(false);
    }
  };

  // 批量删除
  const runBatchDelete = async (): Promise<void> => {
    setBusy(true);
    try {
      const results = await batchDeletePredictionJobs([...selectedIds]);
      let okCount = 0;
      for (const r of results) {
        if (r.ok) {
          okCount += 1;
        } else {
          const jobName = jobs.find((j) => j.id === r.id)?.name ?? r.id;
          toast.error(`${jobName}: ${r.error}`);
        }
      }
      if (okCount > 0) toast.success(`已删除 ${okCount} 条`);
      setSelectedIds(new Set());
      setBatchOpen(false);
      await loadJobs();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '批量删除失败');
    } finally {
      setBusy(false);
    }
  };

  const toggleSelect = (id: string): void => {
    setSelectedIds((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const classCountsData = useMemo(
    () =>
      Object.entries(summary?.classCounts ?? {}).map(([k, v]) => ({
        name: k,
        count: Number(v),
      })),
    [summary],
  );
  const perWell = Array.isArray(summary?.perWell) ? summary!.perWell : [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="单井批量推理"
        subtitle="使用已注册模型对平台单井工作簿执行离线推理，生成 CSV 和带 AI 预测道的工作簿副本。"
        actions={<SecondaryButton icon={RefreshCw} onClick={() => { loadModels(); loadDatasets(); loadJobs(); loadApiKeys(); }}>刷新</SecondaryButton>}
      />
      {createError && <div className="border-l-4 border-red-600 bg-red-50 px-4 py-3 text-sm text-red-700">{createError}</div>}

      <SurfaceCard title="创建批量推理任务" description="源工作簿只读；结果写入独立任务目录，不覆盖标注数据。">
        <div className="grid grid-cols-1 lg:grid-cols-[0.8fr_1.2fr] gap-7">
          <div className="space-y-4">
            <label className="block"><span className="text-xs font-medium text-slate-500 block mb-1.5">任务名称</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：项目A-新井预测" className={inputClass} /></label>
            <div>
              <label className="block"><span className="text-xs font-medium text-slate-500 block mb-1.5">模型版本（仅已上线）</span>
                <select value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={models.length === 0} aria-label="模型版本" className={inputClass}>
                  {models.length === 0 ? <option value="">{showAllModels ? '暂无模型' : '暂无已上线模型'}</option> : models.map((model) => <option value={model.id} key={model.id}>{model.name} · {model.version}{!showAllModels || model.deployed ? '' : '（未上线）'}</option>)}
                </select>
              </label>
              {deployedModels.length === 0 && (
                <label className="flex items-center gap-2 mt-2 text-xs text-slate-500">
                  <input type="checkbox" checked={showAllModels} onChange={(e) => setShowAllModels(e.target.checked)} className="accent-[#0066CC]" />
                  显示全部模型
                </label>
              )}
            </div>
            {selectedModel && (
              <div className="border border-oil-border border-l-4 border-l-oil-red bg-[#faf9f7] px-4 py-3">
                <p className="oil-eyebrow">当前模型</p>
                <p className="font-medium text-slate-800 mt-1.5 flex items-center gap-2"><GitBranch size={14} className="text-oil-red" />{selectedModel.modelName}</p>
                <p className="text-xs text-oil-red mt-1">推理范围：{selectedModel.manifest?.trainingScope?.name || '历史全井'}</p>
                <p className="oil-num font-mono text-xs text-slate-500 mt-1">Mean Accuracy {Number(selectedModel.metrics?.meanAccuracy ?? 0).toFixed(4)} · Macro F1 {Number(selectedModel.metrics?.meanMacroF1 ?? 0).toFixed(4)}</p>
              </div>
            )}
          </div>
          <div>
            <div className="flex items-center justify-between gap-3 mb-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-slate-500">待预测单井</span>
                <span className="oil-chip oil-num">已选 {selectedDatasets.length} 口</span>
              </div>
              <SecondaryButton
                size="sm"
                icon={UploadCloud}
                onClick={() => {
                  setImportProject(selectedProject ?? projectOptions[0] ?? '');
                  setImportFiles([]);
                  setImportOpen(true);
                }}
              >
                导入推理数据
              </SecondaryButton>
            </div>
            <div className="border border-oil-border max-h-64 overflow-y-auto divide-y divide-slate-100">
              {datasets.map((dataset) => dataset.id != null && (
                <div key={dataset.id} className="flex items-center gap-3 px-3 py-2.5 hover:bg-stone-50 transition-colors">
                  <input type="checkbox" checked={datasetIds.includes(dataset.id)} onChange={() => setDatasetIds((current) => current.includes(dataset.id!) ? current.filter((id) => id !== dataset.id) : [...current, dataset.id!])} className="accent-[#0066CC]" />
                  <Database size={15} className="shrink-0 text-slate-400" />
                  <span className="flex-1 min-w-0 truncate text-sm text-slate-700" title={dataset.name}>{dataset.name}</span>
                  <span className="text-xs text-slate-400">{dataset.project || '未分组'}</span>
                  <button
                    type="button"
                    className="p-1 text-slate-400 hover:text-oil-red"
                    title="删除推理数据"
                    aria-label={`删除推理数据 ${dataset.name}`}
                    onClick={() => setDeleteInputTarget(dataset)}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              {datasets.length === 0 && (
                <div className="px-4 py-8 text-center text-xs text-slate-400">
                  暂无推理数据，请先导入真正需要预测的单井工作簿。
                </div>
              )}
            </div>
            <div className="flex justify-end mt-4"><PrimaryButton icon={Play} disabled={busy || !modelId || datasetIds.length === 0} onClick={create}>{busy ? '创建中…' : '开始批量推理'}</PrimaryButton></div>
          </div>
        </div>
      </SurfaceCard>

      <SurfaceCard
        title="对外推理 API"
        description="为外部系统提供已上线模型的 HTTP 推理服务：模型在「模型注册与版本」页上线后立即可被调用，与平台批量推理共用同一 GPU 队列。"
        headerExtra={
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/api-docs"><SecondaryButton size="sm" icon={BookOpen}>接口文档</SecondaryButton></Link>
            <SecondaryButton size="sm" icon={FlaskConical} onClick={() => { setTestResult(null); setTestError(''); setTestOpen(true); }}>快速测试</SecondaryButton>
            <PrimaryButton size="sm" icon={KeyRound} onClick={() => { setNewKey(null); setKeyName(''); setKeyModalOpen(true); }}>生成 API 密钥</PrimaryButton>
          </div>
        }
      >
        <div className="space-y-6">
          {/* 端点信息 */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-px bg-oil-border border border-oil-border">
            {[
              ['推理端点', 'POST /api/v1/predict'],
              ['模型列表', 'GET /api/v1/models'],
              ['鉴权方式', 'X-API-Key: ak_…'],
            ].map(([label, value]) => (
              <div key={label} className="bg-white p-3">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">{label}</p>
                <p className="font-mono text-xs font-medium mt-1 text-oil-ink break-all">{value}</p>
              </div>
            ))}
          </div>

          {/* 可调用模型 */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-bold text-slate-700">可调用模型（仅已上线）</h3>
              <span className="oil-chip oil-num">共 {deployedModels.length} 个</span>
            </div>
            <div className="overflow-x-auto border border-oil-border">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
                    <th className="px-3 py-2 font-medium">模型版本 ID（调用时使用）</th>
                    <th className="px-3 py-2 font-medium">名称</th>
                    <th className="px-3 py-2 font-medium">算法</th>
                    <th className="px-3 py-2 font-medium">输入曲线</th>
                    <th className="px-3 py-2 font-medium">推理范围</th>
                  </tr>
                </thead>
                <tbody>
                  {deployedModels.length === 0 ? (
                    <tr><td colSpan={5} className="px-3 py-6 text-center text-slate-400">暂无已上线模型；训练完成并在模型注册页上线后即可在此调用。</td></tr>
                  ) : deployedModels.map((m) => (
                    <tr key={m.id} className="border-b border-slate-100 last:border-b-0">
                      <td className="px-3 py-2 font-mono whitespace-nowrap">
                        {m.id}
                        <button type="button" onClick={() => copyText(m.id, m.id)} className="ml-2 text-slate-400 hover:text-oil-red align-middle" aria-label="复制模型 ID" title="复制模型 ID">
                          {copied === m.id ? <Check size={12} className="inline text-emerald-600" /> : <Copy size={12} className="inline" />}
                        </button>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{m.name} · {m.version}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{m.modelName}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{Array.isArray(m.manifest?.config?.num_feats) ? m.manifest.config.num_feats.join('、') : '—'}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{m.manifest?.trainingScope?.name || '历史全井'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* API 密钥管理 */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-sm font-bold text-slate-700">API 密钥</h3>
              <span className="text-xs text-slate-400">密钥可随时复制；删除后立即失效</span>
            </div>
            <div className="overflow-x-auto border border-oil-border">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
                    <th className="px-3 py-2 font-medium">名称</th>
                    <th className="px-3 py-2 font-medium">密钥</th>
                    <th className="px-3 py-2 font-medium">创建时间</th>
                    <th className="px-3 py-2 font-medium">最近使用</th>
                    <th className="px-3 py-2 font-medium">调用量（24h / 累计）</th>
                    <th className="px-3 py-2 font-medium">状态</th>
                    <th className="px-3 py-2 font-medium">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {apiKeys.length === 0 ? (
                    <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-400">尚无 API 密钥；点击右上角「生成 API 密钥」创建。</td></tr>
                  ) : apiKeys.map((k) => (
                    <tr key={k.id} className="border-b border-slate-100 last:border-b-0">
                      <td className="px-3 py-2 font-medium whitespace-nowrap">{k.name}{k.createdByUsername ? <span className="text-slate-400 ml-1">（{k.createdByUsername}）</span> : null}</td>
                      <td className="px-3 py-2 font-mono whitespace-nowrap">
                        {k.key}
                        <button type="button" onClick={() => copyText(k.key, `api-key-${k.id}`)} className="ml-2 text-slate-400 hover:text-oil-red align-middle" aria-label="复制密钥" title="复制密钥">
                          {copied === `api-key-${k.id}` ? <Check size={12} className="inline text-emerald-600" /> : <Copy size={12} className="inline" />}
                        </button>
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{new Date(k.createdAt).toLocaleString()}</td>
                      <td className="px-3 py-2 whitespace-nowrap">{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : '—'}</td>
                      <td className="px-3 py-2 oil-num whitespace-nowrap">{k.callCount24h} / {k.callCount}</td>
                      <td className="px-3 py-2 whitespace-nowrap"><StatusBadge tone="success">有效</StatusBadge></td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <SecondaryButton size="sm" icon={Trash2} className="border-red-200 text-red-700 hover:bg-red-50" onClick={() => setDeleteKeyTarget(k)}>删除</SecondaryButton>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </SurfaceCard>

      <SurfaceCard
        title="推理任务"
        description="预测结果保留深度、标签 ID、微相名称和置信度。"
        padded={false}
        headerExtra={
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${inputClass} !w-40`} placeholder="搜索任务名称" value={qInput} onChange={(e) => setQInput(e.target.value)} />
            <select className={`${inputClass} !w-28`} value={filters.status} onChange={(e) => { setFilters((f) => ({ ...f, status: e.target.value })); setOffset(0); }}>
              {statusOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            {selectedIds.size > 0 && (
              <PrimaryButton tone="danger" size="sm" icon={Trash2} onClick={() => setBatchOpen(true)}>批量删除 ({selectedIds.size})</PrimaryButton>
            )}
          </div>
        }
      >
        {jobs.length === 0 ? (
          <div className="p-16 text-center text-slate-400">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center border border-oil-border bg-stone-50 text-oil-red"><Waves size={24} /></div>
            <p className="text-sm">尚无批量推理任务。</p>
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {jobs.map((job) => (
              <div key={job.id} className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 transition-colors hover:bg-stone-50/60">
                <div className="flex gap-4 items-start min-w-0">
                  {terminal(job.status) ? (
                    <input type="checkbox" checked={selectedIds.has(job.id)} onChange={() => toggleSelect(job.id)} className="mt-3 accent-[#0066CC]" aria-label={`选择 ${job.name}`} />
                  ) : (
                    <span className="mt-3 w-[13px] shrink-0" aria-hidden="true" />
                  )}
                  <div className={`p-2.5 border ${statusIconBox(job.status)}`}><StatusIcon status={job.status} /></div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2"><h3 className="font-bold text-sm text-slate-800 truncate">{job.name}</h3><StatusBadge tone={tone(job.status)}>{job.statusLabel}</StatusBadge></div>
                    <p className="text-xs text-slate-500 mt-1.5">{job.latestMessage || job.stage} · {Math.round(job.progress)}%</p>
                    {!terminal(job.status) && (
                      <div className="mt-2 h-1 w-56 max-w-full bg-slate-100 overflow-hidden">
                        <div className="h-full bg-oil-red transition-all" style={{ width: `${Math.round(job.progress)}%` }} />
                      </div>
                    )}
                    {job.error && <p className="text-xs text-red-600 mt-1">{job.error}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 lg:justify-end">
                  <SecondaryButton size="sm" icon={Info} onClick={() => openDetail(job)}>详情</SecondaryButton>
                  {!terminal(job.status) && <SecondaryButton size="sm" icon={Square} onClick={() => cancelPredictionJob(job.id).then(loadJobs)}>取消</SecondaryButton>}
                  {terminal(job.status) && <SecondaryButton size="sm" icon={Trash2} className="border-red-200 text-red-700 hover:bg-red-50" onClick={() => setDeleteTarget(job)}>删除</SecondaryButton>}
                  {job.status === 'completed' && <>
                    <SecondaryButton size="sm" icon={Download} onClick={() => { window.location.href = `/api/prediction/jobs/${job.id}/download?file=csv`; }}>预测 CSV</SecondaryButton>
                    {(job.result?.workbooks ?? []).map((file) => {
                      const basename = file.split(/[\\/]/).pop() || 'prediction.xlsx';
                      return <SecondaryButton key={file} size="sm" icon={Download} onClick={() => { window.location.href = `/api/prediction/jobs/${job.id}/download?file=${encodeURIComponent(basename)}`; }}>{basename}</SecondaryButton>;
                    })}
                  </>}
                </div>
              </div>
            ))}
          </div>
        )}
        <Pagination total={total} limit={limit} offset={offset} onChange={setOffset} />
      </SurfaceCard>

      {/* 单条删除确认 */}
      <ConfirmDialog
        open={deleteTarget !== null}
        danger
        title="删除推理任务"
        description="将删除任务记录与磁盘上的结果文件。"
        busy={busy}
        onCancel={() => !busy && setDeleteTarget(null)}
        onConfirm={runDelete}
      />
      {/* 批量删除确认 */}
      <ConfirmDialog
        open={batchOpen}
        danger
        title={`批量删除 ${selectedIds.size} 个任务`}
        description="将删除所选终态任务的记录与磁盘结果文件；仍在进行的任务会跳过。"
        busy={busy}
        onCancel={() => !busy && setBatchOpen(false)}
        onConfirm={runBatchDelete}
      />

      {/* 真正推理数据导入：与训练/标注数据按 data_usage 隔离。 */}
      <Modal
        open={importOpen}
        onClose={() => !importBusy && setImportOpen(false)}
        title="导入推理数据"
        eyebrow="INFERENCE INPUT"
        subtitle="导入后仅出现在“待预测单井”"
        closable={!importBusy}
        footer={
          <>
            <SecondaryButton disabled={importBusy} onClick={() => setImportOpen(false)}>取消</SecondaryButton>
            <PrimaryButton
              icon={UploadCloud}
              disabled={importBusy || !importProject.trim() || importFiles.length === 0}
              onClick={runImportInputs}
            >
              {importBusy ? '导入中…' : `导入 ${importFiles.length || ''} 个文件`}
            </PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block">
            <span className="text-xs font-medium text-slate-500 block mb-1.5">所属项目</span>
            <input
              list="serving-project-options"
              value={importProject}
              disabled={importBusy}
              onChange={(event) => setImportProject(event.target.value)}
              placeholder="选择或输入项目名称"
              className={inputClass}
            />
            <datalist id="serving-project-options">
              {projectOptions.map((project) => <option value={project} key={project} />)}
            </datalist>
          </label>
          <label className="block">
            <span className="text-xs font-medium text-slate-500 block mb-1.5">单井工作簿</span>
            <input
              type="file"
              multiple
              accept=".xls,.xlsx,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              disabled={importBusy}
              onChange={(event) => setImportFiles(Array.from(event.target.files ?? []))}
              className="block w-full border border-oil-border bg-white px-3 py-2 text-sm file:mr-3 file:border-0 file:bg-oil-red-soft file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-oil-red"
            />
          </label>
          <p className="text-xs leading-5 text-slate-500">
            支持 .xls / .xlsx；沿用单井工作簿结构校验。推理数据不会进入数据标注和模型训练列表。
          </p>
          {importFiles.length > 0 && (
            <div className="max-h-32 overflow-y-auto border border-oil-border divide-y divide-slate-100 text-xs">
              {importFiles.map((file) => (
                <div className="flex justify-between gap-3 px-3 py-2" key={`${file.name}-${file.size}`}>
                  <span className="truncate">{file.name}</span>
                  <span className="shrink-0 text-slate-400">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteInputTarget !== null}
        danger
        title={`删除推理数据「${deleteInputTarget?.name ?? ''}」`}
        description="将删除这份待预测工作簿；已创建任务使用的是独立快照，不受影响。"
        busy={importBusy}
        onCancel={() => !importBusy && setDeleteInputTarget(null)}
        onConfirm={runDeleteInput}
      />

      {/* 结果详情弹窗（摘要 + 事件日志，plan §8.3） */}
      {detailJob && (
        <Modal
          open
          onClose={() => setDetailJob(null)}
          width="xl"
          eyebrow="Prediction Result"
          title={detailJob.name}
          subtitle={detailJob.id}
        >
          <div className="space-y-5">
            {/* 摘要面板 */}
            {summaryError ? (
              <p className="text-sm text-slate-400">{summaryError}</p>
            ) : summary ? (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-px bg-oil-border border border-oil-border">
                  {[
                    ['井数', summary.wellCount ?? '—'],
                    ['深度点数', summary.rowCount ?? '—'],
                    ['平均置信度', summary.meanConfidence != null ? Number(summary.meanConfidence).toFixed(4) : '—'],
                    ['地层组', summary.formationGroup ?? '—'],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="bg-white p-3"><p className="text-[10px] uppercase tracking-wider text-slate-400">{label}</p><p className="oil-num text-sm font-medium mt-1">{String(value)}</p></div>
                  ))}
                </div>
                {classCountsData.length > 0 && (
                  <div>
                    <h3 className="text-sm font-bold text-slate-700">类别分布</h3>
                    <div className="mt-2 h-48 border border-oil-border p-2">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={classCountsData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                          <CartesianGrid strokeDasharray="3 3" stroke="#EEEEEE" vertical={false} />
                          <XAxis dataKey="name" tick={{ fontSize: 10 }} tickLine={false} axisLine={{ stroke: '#CCCCCC' }} />
                          <YAxis width={36} tick={{ fontSize: 10 }} tickLine={false} axisLine={false} />
                          <Tooltip cursor={{ fill: 'rgba(0,102,204,.06)' }} />
                          <Bar dataKey="count" fill="#0066CC" maxBarSize={36} radius={[4, 4, 0, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  </div>
                )}
                {perWell.length > 0 && (
                  <div>
                    <h3 className="text-sm font-bold text-slate-700">每井统计</h3>
                    <div className="mt-2 overflow-auto border border-oil-border">
                      <table className="w-full text-xs">
                        <thead><tr className="text-left text-slate-400 border-b border-oil-border"><th className="px-3 py-2">井名</th><th>点数</th><th>平均置信度</th><th>类别数</th></tr></thead>
                        <tbody>
                          {perWell.map((w: any) => (
                            <tr key={w.wellName} className="border-b border-slate-100 last:border-b-0">
                              <td className="px-3 py-2 font-medium">{w.wellName}</td>
                              <td className="oil-num">{w.rowCount}</td>
                              <td className="oil-num font-mono">{w.meanConfidence != null ? Number(w.meanConfidence).toFixed(4) : '—'}</td>
                              <td className="oil-num">{Object.keys(w.classCounts ?? {}).length}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="flex items-center gap-2 text-sm text-slate-400"><Loader2 size={16} className="animate-spin" />加载摘要…</div>
            )}

            {/* 事件日志终端 */}
            <div>
              <h3 className="text-sm font-bold text-slate-700">事件日志</h3>
              <div className="oil-terminal mt-2 h-48 overflow-y-auto p-3 text-[11px] leading-5">
                <div className="flex items-center gap-2 text-stone-500 mb-2"><Terminal size={13} />PREDICTION EVENT STREAM</div>
                {eventLogs.length === 0 ? <p className="text-stone-600">等待事件回放…</p> : eventLogs.map((item) => (
                  <p key={item.id}><span className="term-time">[{item.createdAt ? new Date(item.createdAt).toLocaleTimeString() : item.stage ?? 'event'}]</span> {item.message ?? item.stage}</p>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}
      {/* 生成 API 密钥弹窗 */}
      <Modal
        open={keyModalOpen}
        onClose={() => !keyBusy && setKeyModalOpen(false)}
        eyebrow="API ACCESS"
        title={newKey ? '密钥已生成' : '生成 API 密钥'}
        subtitle={newKey ? '可在密钥列表中随时复制' : '为外部调用方签发推理服务凭据'}
        closable={!keyBusy}
      >
        {newKey ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2 border border-oil-border bg-stone-50 px-3 py-2.5">
              <code className="flex-1 font-mono text-xs break-all">{newKey.key}</code>
              <button type="button" onClick={() => copyText(newKey.key, 'newkey')} className="p-1 text-slate-400 hover:text-oil-red rounded-sm transition-colors" aria-label="复制密钥" title="复制密钥">
                {copied === 'newkey' ? <Check size={16} className="text-emerald-600" /> : <Copy size={16} />}
              </button>
            </div>
            <p className="text-xs text-slate-500">调用示例：<code className="font-mono break-all">X-API-Key: {newKey.key}</code>（详见<Link to="/api-docs" className="text-oil-red underline underline-offset-2 ml-1">接口文档</Link>）</p>
            <div className="flex justify-end"><PrimaryButton onClick={() => setKeyModalOpen(false)}>关闭</PrimaryButton></div>
          </div>
        ) : (
          <div className="space-y-4">
            <label className="block">
              <span className="text-xs font-medium text-slate-500 block mb-1.5">密钥名称（便于识别调用方）</span>
              <input value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="例如：生产系统对接" className={inputClass} maxLength={64} />
            </label>
            <div className="flex justify-end gap-2">
              <SecondaryButton onClick={() => setKeyModalOpen(false)}>取消</SecondaryButton>
              <PrimaryButton icon={KeyRound} disabled={keyBusy || !keyName.trim()} onClick={runCreateKey}>{keyBusy ? '生成中…' : '生成密钥'}</PrimaryButton>
            </div>
          </div>
        )}
      </Modal>

      {/* 删除密钥确认 */}
      <ConfirmDialog
        open={deleteKeyTarget !== null}
        danger
        title={`删除密钥「${deleteKeyTarget?.name ?? ''}」`}
        description="删除后使用该密钥的调用将立即被拒绝（403），并从列表中移除，不可恢复。"
        busy={keyBusy}
        onCancel={() => !keyBusy && setDeleteKeyTarget(null)}
        onConfirm={runDeleteKey}
      />

      {/* 对外推理 API 快速测试（走浏览器会话调真实对外端点） */}
      <Modal
        open={testOpen}
        onClose={() => !testBusy && setTestOpen(false)}
        width="xl"
        eyebrow="API QUICK TEST"
        title="对外推理 API 快速测试"
        subtitle="POST /api/v1/predict"
        closable={!testBusy}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <label className="block">
              <span className="text-xs font-medium text-slate-500 block mb-1.5">模型（仅已上线）</span>
              <select value={testModelId} onChange={(e) => setTestModelId(e.target.value)} disabled={deployedModels.length === 0} className={inputClass}>
                {deployedModels.length === 0 ? <option value="">暂无已上线模型</option> : deployedModels.map((m) => <option value={m.id} key={m.id}>{m.name} · {m.version}</option>)}
              </select>
            </label>
            <div className="text-xs text-slate-500 self-end pb-2">
              需要的输入列：
              <span className="font-mono text-slate-700 ml-1">
                {['深度', '段', '岩性', ...(Array.isArray(testModel?.manifest?.config?.num_feats) ? testModel.manifest.config.num_feats as string[] : [])].join('、') || '深度、段、岩性'}
              </span>
              （连续深度点 ≥ 窗口 {Number(testModel?.manifest?.config?.window ?? 0) || '—'}）
            </div>
          </div>
          <label className="block">
            <span className="text-xs font-medium text-slate-500 block mb-1.5">测井数据（CSV：首行列头，其后每行一个深度点）</span>
            <textarea
              value={testCsv}
              onChange={(e) => setTestCsv(e.target.value)}
              disabled={testBusy}
              placeholder={'深度,段,岩性,GR,RT\n2310.0,沙一段,细砂岩,85.2,12.3\n2310.125,沙一段,细砂岩,86.1,12.5\n…'}
              className={`${inputClass} font-mono text-xs h-40 resize-y`}
            />
          </label>
          {testError && <div className="border-l-4 border-red-600 bg-red-50 px-4 py-3 text-sm text-red-700">{testError}</div>}
          {testResult && (
            <div className="border border-oil-border divide-y divide-slate-100">
              <div className="flex flex-wrap gap-x-6 gap-y-1 px-4 py-3 text-xs">
                <span>状态：<StatusBadge tone={testResult.status === 'completed' ? 'success' : 'info'}>{testResult.status}</StatusBadge></span>
                {testResult.summary && <>
                  <span className="oil-num">井数 {testResult.summary.wellCount ?? '—'}</span>
                  <span className="oil-num">深度点 {testResult.summary.rowCount ?? '—'}</span>
                  <span className="oil-num">平均置信度 {testResult.summary.meanConfidence != null ? Number(testResult.summary.meanConfidence).toFixed(4) : '—'}</span>
                </>}
                <span className="font-mono text-slate-400">jobId: {testResult.jobId}</span>
              </div>
              {testResult.status === 'completed' ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="text-left text-slate-400 bg-stone-50"><th className="px-3 py-2 font-medium">井号</th><th>深度</th><th>预测微相</th><th>置信度</th></tr></thead>
                    <tbody>
                      {testPreview.map((p, i) => (
                        <tr key={i} className="border-t border-slate-100">
                          <td className="px-3 py-1.5">{p.wellName ?? '—'}</td>
                          <td className="oil-num">{p.depth ?? '—'}</td>
                          <td>{p.label ?? '—'}</td>
                          <td className="oil-num">{p.confidence != null ? Number(p.confidence).toFixed(4) : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {(testResult.predictions?.length ?? 0) > testPreview.length && (
                    <p className="px-3 py-2 text-[11px] text-slate-400">仅预览前 {testPreview.length} 行，共 {testResult.predictions?.length ?? 0} 行。</p>
                  )}
                </div>
              ) : (
                <p className="px-4 py-3 text-xs text-slate-500">{testResult.message ?? testResult.latestMessage ?? '推理仍在排队/进行中，稍后可在上方任务列表或通过轮询接口获取结果。'}</p>
              )}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <SecondaryButton onClick={() => { setTestCsv(''); setTestResult(null); setTestError(''); }} disabled={testBusy}>清空</SecondaryButton>
            <PrimaryButton icon={Play} disabled={testBusy || !testModelId || !testCsv.trim()} onClick={runApiTest}>{testBusy ? '调用中…（最长等待 15s）' : '发送测试请求'}</PrimaryButton>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Serving;
