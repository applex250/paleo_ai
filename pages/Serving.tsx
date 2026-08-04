import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Download, Loader2, Play, RefreshCw, Waves, Square } from 'lucide-react';
import { PageHeader, PrimaryButton, SecondaryButton, StatusBadge, SurfaceCard, type BadgeTone } from '../components/ui/OilUI';
import { apiFetch } from '../services/http';
import { usePolling } from '../services/usePolling';
import {
  cancelPredictionJob,
  createPredictionJob,
  fetchModels,
  fetchPredictionJobs,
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

const Serving: React.FC = () => {
  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [datasets, setDatasets] = useState<DatasetFile[]>([]);
  const [jobs, setJobs] = useState<PredictionJob[]>([]);
  const [modelId, setModelId] = useState('');
  const [datasetIds, setDatasetIds] = useState<number[]>([]);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const [nextModels, nextJobs, datasetResponse] = await Promise.all([
      fetchModels(),
      fetchPredictionJobs(),
      apiFetch('/api/datasets?key=danjing').then((response) => response.json()),
    ]);
    setModels(nextModels.models);
    setJobs(nextJobs.jobs);
    setDatasets(Array.isArray(datasetResponse.files) ? datasetResponse.files : []);
    setModelId((current) => current || nextModels.models[0]?.id || '');
  }, []);

  useEffect(() => {
    load().catch((e) => setError(e instanceof Error ? e.message : '批量推理模块加载失败'));
  }, [load]);
  // plan §13.2.3：usePolling 提供 in-flight 防重 + 不可见暂停 + 错误退避（替代裸 setInterval）。
  usePolling(
    async () => {
      await load();
    },
    3_000,
    jobs.some((job) => !['completed', 'failed', 'canceled'].includes(job.status)),
  );

  const selectedModel = models.find((model) => model.id === modelId);
  const selectedDatasets = useMemo(
    () => datasets.filter((dataset) => dataset.id != null && datasetIds.includes(dataset.id)),
    [datasetIds, datasets],
  );

  const create = async () => {
    if (!modelId || datasetIds.length === 0) return;
    setBusy(true);
    setError('');
    try {
      await createPredictionJob({ name, modelVersionId: modelId, datasetIds });
      setDatasetIds([]);
      setName('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建推理任务失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="单井批量推理"
        subtitle="使用已注册模型对平台单井工作簿执行离线推理，生成 CSV 和带 AI 预测道的工作簿副本。"
        actions={<SecondaryButton icon={RefreshCw} onClick={() => load()}>刷新</SecondaryButton>}
      />
      {error && <div className="border-l-4 border-red-600 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      <SurfaceCard title="创建批量推理任务" description="源工作簿只读；结果写入独立任务目录，不覆盖标注数据。">
        <div className="grid grid-cols-1 lg:grid-cols-[0.8fr_1.2fr] gap-7">
          <div className="space-y-4">
            <label className="block"><span className="text-xs font-medium text-slate-500 block mb-1.5">任务名称</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：项目A-新井预测" className="w-full border border-oil-border rounded-sm px-3 py-2 text-sm" /></label>
            <label className="block"><span className="text-xs font-medium text-slate-500 block mb-1.5">模型版本</span><select value={modelId} onChange={(e) => setModelId(e.target.value)} disabled={models.length === 0} aria-label="模型版本" className="w-full border border-oil-border rounded-sm px-3 py-2 text-sm bg-white">{models.length === 0 ? <option value="">暂无可用模型版本</option> : models.map((model) => <option value={model.id} key={model.id}>{model.name} · {model.version}</option>)}</select></label>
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

      <SurfaceCard title="推理任务" description="预测结果保留深度、标签 ID、微相名称和置信度。" padded={false}>
        {jobs.length === 0 ? (
          <div className="p-14 text-center text-slate-400"><Waves className="mx-auto mb-3" />尚无批量推理任务。</div>
        ) : (
          <div className="divide-y divide-slate-100">
            {jobs.map((job) => (
              <div key={job.id} className="p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex gap-4 items-start min-w-0">
                  <div className={`p-2.5 border ${job.status === 'completed' ? 'border-emerald-300 text-emerald-600' : 'border-oil-border text-slate-500'}`}>{job.status === 'completed' ? <CheckCircle2 size={20} /> : <Loader2 size={20} className={['queued', 'failed', 'canceled'].includes(job.status) ? '' : 'animate-spin'} />}</div>
                  <div className="min-w-0"><div className="flex items-center gap-2"><h3 className="font-bold text-sm text-slate-800 truncate">{job.name}</h3><StatusBadge tone={tone(job.status)}>{job.statusLabel}</StatusBadge></div><p className="text-xs text-slate-500 mt-1.5">{job.latestMessage || job.stage} · {Math.round(job.progress)}%</p>{job.error && <p className="text-xs text-red-600 mt-1">{job.error}</p>}</div>
                </div>
                <div className="flex flex-wrap gap-2 lg:justify-end">
                  {!['completed', 'failed', 'canceled'].includes(job.status) && <SecondaryButton size="sm" icon={Square} onClick={() => cancelPredictionJob(job.id).then(load)}>取消</SecondaryButton>}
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
      </SurfaceCard>
    </div>
  );
};

export default Serving;
