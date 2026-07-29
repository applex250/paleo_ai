import React, { useEffect, useState } from 'react';
import { Archive, Download, FileJson, GitBranch, Loader2, Tag } from 'lucide-react';
import { PageHeader, SecondaryButton, StatusBadge, SurfaceCard } from '../components/ui/OilUI';
import { fetchModel, fetchModels, type RegisteredModel } from '../services/ml';

const ModelRegistry: React.FC = () => {
  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [selected, setSelected] = useState<RegisteredModel | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchModels().then(setModels).finally(() => setLoading(false));
  }, []);

  const openDetail = async (id: string) => setSelected(await fetchModel(id));
  const selectedConfig = selected?.manifest?.config ?? {};
  const selectedMetrics = selected?.metrics ?? {};
  const metricRows = [
    ['Accuracy', 'meanAccuracy', 'stdAccuracy'],
    ['Macro Precision', 'meanMacroPrecision', 'stdMacroPrecision'],
    ['Macro Recall', 'meanMacroRecall', 'stdMacroRecall'],
    ['Macro F1', 'meanMacroF1', 'stdMacroF1'],
    ['Weighted F1', 'meanWeightedF1', 'stdWeightedF1'],
    ['Macro IoU', 'meanMacroIoU', 'stdMacroIoU'],
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="单井模型版本库"
        subtitle="每个版本绑定训练快照、标签映射、统一评估报告和可重新加载的 state_dict。"
      />

      <SurfaceCard padded={false}>
        {loading ? (
          <div className="p-14 flex items-center justify-center text-slate-400"><Loader2 className="animate-spin mr-2" />加载模型版本…</div>
        ) : models.length === 0 ? (
          <div className="p-16 text-center text-slate-400"><Archive className="mx-auto mb-3" /><p>训练任务完成后，生产候选模型会自动注册到这里。</p></div>
        ) : (
          <div className="divide-y divide-slate-100">
            {models.map((model) => (
              <button key={model.id} onClick={() => openDetail(model.id)} className="w-full p-6 text-left flex flex-col md:flex-row md:items-center justify-between gap-4 hover:bg-stone-50">
                <div className="flex items-start gap-4 min-w-0">
                  <div className="p-2.5 border border-oil-border text-oil-red"><GitBranch size={21} /></div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h3 className="font-bold text-slate-800 truncate">{model.name}</h3>
                      <span className="font-mono text-xs border border-oil-border px-2 py-0.5 text-slate-500 inline-flex items-center gap-1"><Tag size={11} />{model.version}</span>
                    </div>
                    <p className="text-xs text-slate-500 mt-2">{model.modelName} · {model.manifest?.trainingScope?.name || '历史全井'} · LOWOCV {model.metrics?.folds?.length ?? 0} 折 · {new Date(model.createdAt).toLocaleString()}</p>
                  </div>
                </div>
                <div className="flex items-center gap-5 shrink-0">
                  <div className="text-right"><p className="text-[10px] uppercase tracking-widest text-slate-400">Mean Accuracy</p><p className="font-mono text-lg text-slate-800">{Number(model.metrics?.meanAccuracy ?? 0).toFixed(4)}</p></div>
                  <div className="text-right"><p className="text-[10px] uppercase tracking-widest text-slate-400">Macro F1</p><p className="font-mono text-lg text-slate-800">{Number(model.metrics?.meanMacroF1 ?? 0).toFixed(4)}</p></div>
                  <StatusBadge tone={model.status === '已上线' ? 'success' : 'neutral'}>{model.status}</StatusBadge>
                </div>
              </button>
            ))}
          </div>
        )}
      </SurfaceCard>

      {selected && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5" onClick={() => setSelected(null)}>
          <div className="bg-white w-full max-w-3xl max-h-[86vh] overflow-y-auto shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="p-6 border-b border-oil-border flex items-start justify-between gap-4">
              <div><p className="text-[10px] tracking-[0.2em] uppercase text-oil-red">Model artifact</p><h2 className="text-xl font-bold text-slate-800 mt-1">{selected.name}</h2><p className="font-mono text-xs text-slate-400 mt-1">{selected.version} · {selected.id}</p></div>
              <button className="text-slate-400 hover:text-slate-700" onClick={() => setSelected(null)}>✕</button>
            </div>
            <div className="p-6 space-y-5">
              <div className="grid grid-cols-2 md:grid-cols-3 gap-px bg-oil-border border border-oil-border">
                {[
                  ['架构', selected.modelName],
                  ['地层组', selected.manifest?.trainingScope?.name ?? '历史全井'],
                  ['生命周期 / 归档状态', selected.status],
                  ['训练井', selected.manifest?.dataSummary?.wellCount ?? '—'],
                  ['标签数', selected.manifest?.dataSummary?.classCount ?? '—'],
                  ['最终 Epoch', selected.manifest?.finalEpochs ?? '—'],
                  ['训练设备', selected.manifest?.runtime?.device ?? '—'],
                ].map(([label, value]) => <div key={String(label)} className="bg-white p-3"><p className="text-[10px] text-slate-400 uppercase tracking-widest">{label}</p><p className="text-sm font-medium mt-1">{String(value)}</p></div>)}
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-700">训练配置</h3>
                <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-px bg-oil-border border border-oil-border">
                  {[
                    ['曲线', (selectedConfig.num_feats ?? selectedConfig.numFeats ?? []).join?.('、') || '—'],
                    ['Epoch', selectedConfig.epochs ?? '—'],
                    ['Learning Rate', selectedConfig.lr ?? '—'],
                    ['Batch', selectedConfig.batch_size ?? selectedConfig.batchSize ?? '—'],
                    ['窗口', selectedConfig.window ?? '—'],
                    ['步长', selectedConfig.stride ?? '—'],
                    ['随机种子', selectedConfig.seed ?? '—'],
                    ['损失模式', selectedConfig.loss_mode ?? selectedConfig.lossMode ?? '—'],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="bg-white p-3">
                      <p className="text-[10px] text-slate-400 uppercase tracking-widest">{label}</p>
                      <p className="text-sm font-mono mt-1 break-words">{String(value)}</p>
                    </div>
                  ))}
                </div>
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-700">LOWOCV 评估结果</h3>
                <div className="mt-2 overflow-auto border border-oil-border">
                  <table className="w-full min-w-[520px] text-sm">
                    <thead>
                      <tr className="border-b border-oil-border text-left text-xs text-slate-400">
                        <th className="px-3 py-2">指标</th><th>均值</th><th>标准差</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metricRows.map(([label, meanKey, stdKey]) => (
                        <tr key={label} className="border-b border-slate-100 last:border-b-0">
                          <td className="px-3 py-2 font-medium">{label}</td>
                          <td className="font-mono">{Number(selectedMetrics[meanKey] ?? 0).toFixed(4)}</td>
                          <td className="font-mono">{Number(selectedMetrics[stdKey] ?? 0).toFixed(4)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-700 flex items-center gap-2"><FileJson size={16} />数据快照</h3>
                <div className="mt-2 border border-oil-border divide-y divide-slate-100">
                  {(selected.manifest?.dataSnapshot ?? []).map((item: any) => <div key={item.datasetId} className="px-3 py-2 text-xs flex justify-between gap-4"><span>{item.wellName} · #{item.datasetId}</span><span className="font-mono text-slate-400 truncate max-w-72">{item.fileHash}</span></div>)}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {['manifest.json', 'metrics.json', 'fold_metrics.csv', 'model.pt'].map((file) => (
                  <SecondaryButton key={file} size="sm" icon={Download} onClick={() => { window.location.href = `/api/models/${selected.id}/download?file=${encodeURIComponent(file)}`; }}>{file}</SecondaryButton>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ModelRegistry;
