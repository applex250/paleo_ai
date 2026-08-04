import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Download, Loader2, Play, RefreshCw, Waves, Square, Trash2, ChevronDown, X } from 'lucide-react';
import { Bar, BarChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { PageHeader, PrimaryButton, SecondaryButton, StatusBadge, SurfaceCard, type BadgeTone } from '../components/ui/OilUI';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { Pagination } from '../components/ui/Pagination';
import { useToast } from '../components/ui/Toast';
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

const inputClass =
  'w-full rounded-sm border border-oil-border bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-oil-red focus:ring-2 focus:ring-oil-red/10';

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

  const loadModels = useCallback(async () => {
    try {
      const dep = await fetchModels({ deployed: 1, limit: 500 });
      setDeployedModels(dep.models);
      if (showAllModels) {
        const all = await fetchModels({ limit: 500 });
        setAllModels(all.models);
      }
      setModelId((cur) => cur || dep.models[0]?.id || '');
    } catch {
      /* ignore */
    }
  }, [showAllModels]);

  const loadDatasets = useCallback(async () => {
    try {
      const res = await apiFetch('/api/datasets?key=danjing').then((r) => r.json());
      setDatasets(Array.isArray(res.files) ? res.files : []);
    } catch {
      /* ignore */
    }
  }, []);

  const loadJobs = useCallback(async () => {
    try {
      const res = await fetchPredictionJobs({
        q: filters.q || undefined,
        status: filters.status || undefined,
        limit,
        offset,
      });
      setJobs((res.jobs ?? []).filter(Boolean));
      setTotal(res.total);
    } catch {
      /* ignore */
    }
  }, [filters, offset]);

  useEffect(() => {
    loadModels();
    loadDatasets();
  }, [loadModels, loadDatasets]);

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
        actions={<SecondaryButton icon={RefreshCw} onClick={() => { loadModels(); loadJobs(); }}>刷新</SecondaryButton>}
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
                  <input type="checkbox" checked={showAllModels} onChange={(e) => setShowAllModels(e.target.checked)} className="accent-[#c90000]" />
                  显示全部模型
                </label>
              )}
            </div>
            {selectedModel && (
              <div className="border-l-4 border-oil-red bg-stone-50 px-4 py-3">
                <p className="text-xs text-slate-400 uppercase tracking-widest">当前模型</p>
                <p className="font-medium text-slate-800 mt-1">{selectedModel.modelName}</p>
                <p className="text-xs text-oil-red mt-1">推理范围：{selectedModel.manifest?.trainingScope?.name || '历史全井'}</p>
                <p className="text-xs text-slate-500 mt-1">Mean Accuracy {Number(selectedModel.metrics?.meanAccuracy ?? 0).toFixed(4)} · Macro F1 {Number(selectedModel.metrics?.meanMacroF1 ?? 0).toFixed(4)}</p>
              </div>
            )}
          </div>
          <div>
            <div className="flex items-center justify-between mb-2"><span className="text-xs font-medium text-slate-500">待预测单井</span><span className="text-xs text-slate-400">已选 {selectedDatasets.length} 口</span></div>
            <div className="border border-oil-border max-h-64 overflow-y-auto divide-y divide-slate-100">
              {datasets.map((dataset) => dataset.id != null && (
                <label key={dataset.id} className="flex items-center gap-3 px-3 py-2.5 hover:bg-stone-50 cursor-pointer">
                  <input type="checkbox" checked={datasetIds.includes(dataset.id)} onChange={() => setDatasetIds((current) => current.includes(dataset.id!) ? current.filter((id) => id !== dataset.id) : [...current, dataset.id!])} className="accent-[#c90000]" />
                  <span className="flex-1 text-sm text-slate-700">{dataset.name}</span><span className="text-xs text-slate-400">{dataset.project || '未分组'} · {dataset.statusLabel}</span>
                </label>
              ))}
            </div>
            <div className="flex justify-end mt-4"><PrimaryButton icon={Play} disabled={busy || !modelId || datasetIds.length === 0} onClick={create}>{busy ? '创建中…' : '开始批量推理'}</PrimaryButton></div>
          </div>
        </div>
      </SurfaceCard>

      <SurfaceCard
        title="推理任务"
        description="预测结果保留深度、标签 ID、微相名称和置信度。"
        padded={false}
        headerExtra={
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${inputClass} w-40`} placeholder="搜索任务名称" value={qInput} onChange={(e) => setQInput(e.target.value)} />
            <select className={`${inputClass} w-28`} value={filters.status} onChange={(e) => { setFilters((f) => ({ ...f, status: e.target.value })); setOffset(0); }}>
              {statusOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            {selectedIds.size > 0 && (
              <PrimaryButton tone="danger" size="sm" icon={Trash2} onClick={() => setBatchOpen(true)}>批量删除 ({selectedIds.size})</PrimaryButton>
            )}
          </div>
        }
      >
        {jobs.length === 0 ? (
          <div className="p-14 text-center text-slate-400"><Waves className="mx-auto mb-3" />尚无批量推理任务。</div>
        ) : (
          <div className="divide-y divide-slate-100">
            {jobs.map((job) => (
              <div key={job.id} className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex gap-4 items-start min-w-0">
                  {terminal(job.status) && (
                    <input type="checkbox" checked={selectedIds.has(job.id)} onChange={() => toggleSelect(job.id)} className="mt-1 accent-[#c90000]" aria-label={`选择 ${job.name}`} />
                  )}
                  <div className={`p-2.5 border ${job.status === 'completed' ? 'border-emerald-300 text-emerald-600' : 'border-oil-border text-slate-500'}`}>{job.status === 'completed' ? <CheckCircle2 size={20} /> : <Loader2 size={20} className={['queued', 'failed', 'canceled'].includes(job.status) ? '' : 'animate-spin'} />}</div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2"><h3 className="font-bold text-sm text-slate-800 truncate">{job.name}</h3><StatusBadge tone={tone(job.status)}>{job.statusLabel}</StatusBadge></div>
                    <p className="text-xs text-slate-500 mt-1.5">{job.latestMessage || job.stage} · {Math.round(job.progress)}%</p>
                    {job.error && <p className="text-xs text-red-600 mt-1">{job.error}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 lg:justify-end">
                  <SecondaryButton size="sm" icon={ChevronDown} onClick={() => openDetail(job)}>详情</SecondaryButton>
                  {!terminal(job.status) && <SecondaryButton size="sm" icon={Square} onClick={() => cancelPredictionJob(job.id).then(loadJobs)}>取消</SecondaryButton>}
                  {terminal(job.status) && <SecondaryButton size="sm" icon={Trash2} onClick={() => setDeleteTarget(job)}>删除</SecondaryButton>}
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

      {/* 结果详情弹窗（摘要 + 事件日志，plan §8.3） */}
      {detailJob && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5" onClick={() => setDetailJob(null)}>
          <div className="bg-white w-full max-w-3xl max-h-[86vh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="p-6 border-b border-oil-border flex items-start justify-between gap-4 sticky top-0 bg-white">
              <div><p className="text-[10px] text-oil-red">PREDICTION RESULT</p><h2 className="text-xl font-bold text-slate-800 mt-1">{detailJob.name}</h2><p className="font-mono text-xs text-slate-400 mt-1">{detailJob.id}</p></div>
              <button type="button" aria-label="关闭" className="p-1 text-slate-400 hover:text-slate-700" onClick={() => setDetailJob(null)}><X size={20} /></button>
            </div>
            <div className="p-6 space-y-5">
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
                      <div key={String(label)} className="bg-white p-3"><p className="text-[10px] text-slate-400">{label}</p><p className="text-sm font-medium mt-1">{String(value)}</p></div>
                    ))}
                  </div>
                  {classCountsData.length > 0 && (
                    <div>
                      <h3 className="text-sm font-bold text-slate-700">类别分布</h3>
                      <div className="mt-2 h-48 border border-oil-border p-2">
                        <ResponsiveContainer width="100%" height="100%">
                          <BarChart data={classCountsData}>
                            <XAxis dataKey="name" tick={{ fontSize: 10 }} /><YAxis width={36} tick={{ fontSize: 10 }} /><Tooltip />
                            <Bar dataKey="count" fill="#c90000" />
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
                                <td>{w.rowCount}</td>
                                <td className="font-mono">{w.meanConfidence != null ? Number(w.meanConfidence).toFixed(4) : '—'}</td>
                                <td>{Object.keys(w.classCounts ?? {}).length}</td>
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
                <div className="mt-2 bg-[#151515] text-stone-300 h-48 overflow-y-auto p-3 font-mono text-[11px] leading-5">
                  {eventLogs.length === 0 ? <p className="text-stone-600">等待事件回放…</p> : eventLogs.map((item) => (
                    <p key={item.id}><span className="text-red-400">[{item.createdAt ? new Date(item.createdAt).toLocaleTimeString() : item.stage ?? 'event'}]</span> {item.message ?? item.stage}</p>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default Serving;
