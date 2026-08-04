import React, { useCallback, useEffect, useState } from 'react';
import { Archive, Download, FileJson, GitBranch, Loader2, Tag, X } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { PageHeader, PrimaryButton, SecondaryButton, StatusBadge, SurfaceCard, type BadgeTone } from '../components/ui/OilUI';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { Pagination } from '../components/ui/Pagination';
import { useToast } from '../components/ui/Toast';
import {
  deleteModel,
  fetchModel,
  fetchModels,
  updateModel,
  type ModelListParams,
  type RegisteredModel,
} from '../services/ml';

type ManifestConfig = Record<string, any>;

interface TrainingSnapshot {
  device: string;
  mode: string;
  amp: string;
  epochs: string | number;
  batch: string | number;
  windowStride: string;
  curves: string;
  learningRate: string | number;
  weightDecay: string | number;
  seed: string | number;
  lossMode: string;
  lambdaMap: string | number;
  lambdaCons: string | number;
  classWeights: string;
  lithSegments: string;
}

const booleanSetting = (value: unknown): string => {
  if (value === true) return '启用';
  if (value === false) return '关闭';
  return '—';
};

const trainingSnapshot = (model: RegisteredModel): TrainingSnapshot => {
  const config = (model.manifest?.config ?? {}) as ManifestConfig;
  const curves = config.num_feats ?? config.numFeats ?? [];
  const window = config.window ?? '—';
  const stride = config.stride ?? '—';
  const amp = config.amp_dtype ?? config.ampDtype ?? '';

  return {
    device: String(model.manifest?.runtime?.device ?? config.device ?? '—').toUpperCase(),
    mode: String(config.reproducibility_mode ?? config.reproducibilityMode ?? 'strict'),
    amp: amp ? String(amp).toUpperCase() : '关闭',
    epochs: config.epochs ?? '—',
    batch: config.batch_size ?? config.batchSize ?? '—',
    windowStride: `${window} / ${stride}`,
    curves: Array.isArray(curves) && curves.length > 0 ? curves.join('、') : '—',
    learningRate: config.lr ?? '—',
    weightDecay: config.weight_decay ?? config.weightDecay ?? '—',
    seed: config.seed ?? '—',
    lossMode: String(config.loss_mode ?? config.lossMode ?? '—'),
    lambdaMap: config.lambda_map ?? config.lambdaMap ?? '—',
    lambdaCons: config.lambda_cons ?? config.lambdaCons ?? '—',
    classWeights: booleanSetting(config.use_class_weights ?? config.useClassWeights),
    lithSegments: booleanSetting(config.use_lith_seg_features ?? config.useLithSegFeatures),
  };
};

const modelStatusTone = (status: string): BadgeTone =>
  status === '已验证' ? 'success' : status === '开发中' ? 'info' : 'neutral';

const SnapshotField: React.FC<{ label: string; value: React.ReactNode; mono?: boolean }> = ({
  label,
  value,
  mono = false,
}) => (
  <div className="min-w-0">
    <p className="text-[10px] text-slate-400">{label}</p>
    <p className={`mt-1 text-sm text-slate-700 truncate ${mono ? 'font-mono' : 'font-medium'}`}>{value}</p>
  </div>
);

const inputClass =
  'w-full rounded-sm border border-oil-border bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-oil-red focus:ring-2 focus:ring-oil-red/10';

type SortKey = 'recent' | 'oldest' | 'name';
interface Filters {
  q: string;
  status: string;
  deployed: '' | 0 | 1;
  sortKey: SortKey;
}
const sortKeyToParams = (k: SortKey): { sort: 'created_at' | 'name'; order: 'asc' | 'desc' } =>
  k === 'oldest'
    ? { sort: 'created_at', order: 'asc' }
    : k === 'name'
      ? { sort: 'name', order: 'asc' }
      : { sort: 'created_at', order: 'desc' };

const ModelRegistry: React.FC = () => {
  const toast = useToast();
  const [searchParams] = useSearchParams();
  const limit = 20;

  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [qInput, setQInput] = useState('');
  const [filters, setFilters] = useState<Filters>({ q: '', status: '', deployed: '', sortKey: 'recent' });

  const [selected, setSelected] = useState<RegisteredModel | null>(null);
  // rename / edit / delete 局部对话框状态
  const [renameModel, setRenameModel] = useState<RegisteredModel | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [editModel, setEditModel] = useState<RegisteredModel | null>(null);
  const [editTags, setEditTags] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editStatus, setEditStatus] = useState('开发中');
  const [deleteTarget, setDeleteTarget] = useState<RegisteredModel | null>(null);
  const [busy, setBusy] = useState(false);

  // 搜索框 300ms 防抖入 filters（plan §7.4）
  useEffect(() => {
    const t = window.setTimeout(() => {
      setFilters((f) => (f.q === qInput ? f : { ...f, q: qInput }));
      setOffset(0);
    }, 300);
    return () => window.clearTimeout(t);
  }, [qInput]);

  const loadModels = useCallback(async () => {
    setLoading(true);
    try {
      const { sort, order } = sortKeyToParams(filters.sortKey);
      const params: ModelListParams = {
        q: filters.q || undefined,
        status: filters.status || undefined,
        deployed: filters.deployed === '' ? undefined : filters.deployed,
        sort,
        order,
        limit,
        offset,
      };
      const res = await fetchModels(params);
      setModels(res.models);
      setTotal(res.total);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '模型列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [filters, offset, toast]);

  useEffect(() => {
    loadModels();
  }, [loadModels]);

  const openDetail = useCallback(async (id: string) => {
    try {
      setSelected(await fetchModel(id));
    } catch {
      /* ignore */
    }
  }, []);

  // plan §7.4：URL ?focus=y → 自动打开详情
  useEffect(() => {
    const focus = searchParams.get('focus');
    if (focus) openDetail(focus);
  }, [searchParams, openDetail]);

  // 行操作
  const toggleDeploy = async (model: RegisteredModel): Promise<void> => {
    try {
      await updateModel(model.id, { deployed: !model.deployed });
      toast.success(model.deployed ? '已下线' : '已上线');
      await loadModels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '操作失败');
    }
  };

  const submitRename = async (): Promise<void> => {
    if (!renameModel) return;
    setBusy(true);
    try {
      await updateModel(renameModel.id, { name: renameValue.trim() });
      toast.success('已重命名');
      setRenameModel(null);
      await loadModels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重命名失败');
    } finally {
      setBusy(false);
    }
  };

  const submitEdit = async (): Promise<void> => {
    if (!editModel) return;
    setBusy(true);
    try {
      const tags = editTags
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean);
      await updateModel(editModel.id, { tags, notes: editNotes, status: editStatus });
      toast.success('已保存');
      setEditModel(null);
      await loadModels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const submitDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    setBusy(true);
    try {
      await deleteModel(deleteTarget.id);
      toast.success('已删除');
      setDeleteTarget(null);
      await loadModels();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败');
      setBusy(false);
    }
  };

  const selectedMetrics = selected?.metrics ?? {};
  const selectedTraining = selected ? trainingSnapshot(selected) : null;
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
        subtitle="每个版本绑定训练设置、数据快照、标签映射、统一评估报告和可重新加载的 state_dict。"
      />

      <SurfaceCard
        padded={false}
        headerExtra={
          <div className="flex flex-wrap items-center gap-2">
            <input
              className={`${inputClass} w-40`}
              placeholder="搜索模型名称"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
            />
            <select
              className={`${inputClass} w-32`}
              value={filters.status}
              onChange={(e) => {
                setFilters((f) => ({ ...f, status: e.target.value }));
                setOffset(0);
              }}
            >
              <option value="">全部状态</option>
              <option value="开发中">开发中</option>
              <option value="已验证">已验证</option>
              <option value="已废弃">已废弃</option>
            </select>
            <select
              className={`${inputClass} w-32`}
              value={String(filters.deployed)}
              onChange={(e) => {
                setFilters((f) => ({ ...f, deployed: e.target.value === '' ? '' : (Number(e.target.value) as 0 | 1) }));
                setOffset(0);
              }}
            >
              <option value="">全部上线状态</option>
              <option value="1">已上线</option>
              <option value="0">未上线</option>
            </select>
            <select
              className={`${inputClass} w-36`}
              value={filters.sortKey}
              onChange={(e) => {
                setFilters((f) => ({ ...f, sortKey: e.target.value as SortKey }));
                setOffset(0);
              }}
            >
              <option value="recent">最近创建 ↓</option>
              <option value="oldest">最早创建 ↑</option>
              <option value="name">名称 A→Z</option>
            </select>
          </div>
        }
      >
        {loading ? (
          <div className="p-14 flex items-center justify-center text-slate-400"><Loader2 className="animate-spin mr-2" />加载模型版本...</div>
        ) : models.length === 0 ? (
          <div className="p-16 text-center text-slate-400"><Archive className="mx-auto mb-3" /><p>训练任务完成后，候选模型会自动注册到这里。</p></div>
        ) : (
          <div className="divide-y divide-slate-100">
            {models.map((model) => {
              const settings = trainingSnapshot(model);
              return (
                <div key={model.id} className="p-5 md:p-6">
                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 cursor-pointer" onClick={() => openDetail(model.id)}>
                    <div className="flex items-start gap-4 min-w-0">
                      <div className="p-2.5 border border-oil-border text-oil-red"><GitBranch size={21} /></div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="font-bold text-slate-800 truncate">{model.name}</h3>
                          <span className="font-mono text-xs border border-oil-border px-2 py-0.5 text-slate-500 inline-flex items-center gap-1"><Tag size={11} />{model.version}</span>
                          {model.deployed && <StatusBadge tone="success">已上线</StatusBadge>}
                          <StatusBadge tone={modelStatusTone(model.status)}>{model.status}</StatusBadge>
                          {model.tags.map((t) => <StatusBadge key={t} tone="neutral">{t}</StatusBadge>)}
                        </div>
                        <p className="text-xs text-slate-500 mt-2">{model.modelName} · {model.manifest?.trainingScope?.name || '历史全井'} · LOWOCV {model.metrics?.folds?.length ?? 0} 折 · {new Date(model.createdAt).toLocaleString()}</p>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-[auto_auto] items-center gap-4 shrink-0">
                      <div className="text-right"><p className="text-[10px] text-slate-400">Mean Accuracy</p><p className="font-mono text-lg text-slate-800">{Number(model.metrics?.meanAccuracy ?? 0).toFixed(4)}</p></div>
                      <div className="text-right"><p className="text-[10px] text-slate-400">Macro F1</p><p className="font-mono text-lg text-slate-800">{Number(model.metrics?.meanMacroF1 ?? 0).toFixed(4)}</p></div>
                    </div>
                  </div>
                  <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-x-5 gap-y-3">
                    <SnapshotField label="设备" value={settings.device} mono />
                    <SnapshotField label="训练模式" value={settings.mode} mono />
                    <SnapshotField label="混合精度" value={settings.amp} mono />
                    <SnapshotField label="Epoch" value={settings.epochs} mono />
                    <SnapshotField label="Batch" value={settings.batch} mono />
                    <SnapshotField label="窗口 / 步长" value={settings.windowStride} mono />
                  </div>
                  {/* 行操作（plan §7.4）：重命名 / 编辑 / 上下线 / 删除；点击不触发行级打开详情 */}
                  <div className="mt-3 flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
                    <SecondaryButton size="sm" onClick={() => { setRenameModel(model); setRenameValue(model.name); }}>重命名</SecondaryButton>
                    <SecondaryButton size="sm" onClick={() => { setEditModel(model); setEditTags(model.tags.join(', ')); setEditNotes(model.notes); setEditStatus(model.status); }}>编辑</SecondaryButton>
                    <SecondaryButton size="sm" onClick={() => toggleDeploy(model)}>{model.deployed ? '下线' : '上线'}</SecondaryButton>
                    <SecondaryButton size="sm" onClick={() => setDeleteTarget(model)}>删除</SecondaryButton>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <Pagination total={total} limit={limit} offset={offset} onChange={setOffset} />
      </SurfaceCard>

      {/* 重命名对话框 */}
      {renameModel && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5" onClick={() => !busy && setRenameModel(null)}>
          <div className="oil-surface w-full max-w-md p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-slate-800">重命名模型</h2>
            <input className={`${inputClass} mt-4`} value={renameValue} onChange={(e) => setRenameValue(e.target.value)} placeholder="模型名称（1-80 字符）" />
            <div className="mt-6 flex justify-end gap-3">
              <SecondaryButton onClick={() => setRenameModel(null)} disabled={busy}>取消</SecondaryButton>
              <PrimaryButton onClick={submitRename} disabled={busy}>{busy ? '处理中…' : '确认'}</PrimaryButton>
            </div>
          </div>
        </div>
      )}

      {/* 编辑对话框（标签 / 备注 / 状态） */}
      {editModel && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5" onClick={() => !busy && setEditModel(null)}>
          <div className="oil-surface w-full max-w-lg p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-bold text-slate-800">编辑模型</h2>
            <div className="mt-4 space-y-4">
              <label className="block">
                <span className="block text-xs font-medium text-slate-500 mb-1.5">标签（逗号分隔，每个 1-20 字符，至多 10 个）</span>
                <input className={inputClass} value={editTags} onChange={(e) => setEditTags(e.target.value)} placeholder="例如：部署, 实验" />
              </label>
              <label className="block">
                <span className="block text-xs font-medium text-slate-500 mb-1.5">生命周期状态</span>
                <select className={inputClass} value={editStatus} onChange={(e) => setEditStatus(e.target.value)}>
                  <option value="开发中">开发中</option>
                  <option value="已验证">已验证</option>
                  <option value="已废弃">已废弃</option>
                </select>
              </label>
              <label className="block">
                <span className="block text-xs font-medium text-slate-500 mb-1.5">备注（≤500 字符）</span>
                <textarea className={`${inputClass} h-24 resize-none`} value={editNotes} onChange={(e) => setEditNotes(e.target.value)} />
              </label>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <SecondaryButton onClick={() => setEditModel(null)} disabled={busy}>取消</SecondaryButton>
              <PrimaryButton onClick={submitEdit} disabled={busy}>{busy ? '处理中…' : '保存'}</PrimaryButton>
            </div>
          </div>
        </div>
      )}

      {/* 删除确认 */}
      <ConfirmDialog
        open={deleteTarget !== null}
        danger
        title="删除模型"
        description="将同时删除磁盘上的模型产物文件，训练任务与指标保留。被推理结果引用或已上线的模型无法删除。"
        busy={busy}
        onCancel={() => !busy && setDeleteTarget(null)}
        onConfirm={submitDelete}
      />

      {selected && selectedTraining && (
        <div className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5" onClick={() => setSelected(null)}>
          <div className="bg-white w-full max-w-5xl max-h-[86vh] overflow-y-auto shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <div className="p-6 border-b border-oil-border flex items-start justify-between gap-4">
              <div><p className="text-[10px] text-oil-red">MODEL ARTIFACT</p><h2 className="text-xl font-bold text-slate-800 mt-1">{selected.name}</h2><p className="font-mono text-xs text-slate-400 mt-1">{selected.version} · {selected.id}</p></div>
              <button type="button" aria-label="关闭" className="p-1 text-slate-400 hover:text-slate-700" onClick={() => setSelected(null)}><X size={20} /></button>
            </div>
            <div className="p-6 space-y-5">
              {/* plan §7.4：详情补充 notes / tags / 来源训练任务跳转 */}
              {(selected.notes || selected.tags.length > 0) && (
                <div className="border-l-4 border-oil-red bg-stone-50 px-4 py-3 space-y-2">
                  {selected.tags.length > 0 && (
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs text-slate-400">标签</span>
                      {selected.tags.map((t) => <StatusBadge key={t} tone="neutral">{t}</StatusBadge>)}
                    </div>
                  )}
                  {selected.notes && <p className="text-xs text-slate-600 whitespace-pre-wrap">{selected.notes}</p>}
                </div>
              )}
              {selected.trainingJobId && (
                <p className="text-xs">
                  <Link to={`/training?job=${selected.trainingJobId}`} className="text-oil-red hover:underline">来源训练任务 →</Link>
                </p>
              )}

              <div className="grid grid-cols-2 md:grid-cols-4 gap-px bg-oil-border border border-oil-border">
                {[
                  ['架构', selected.modelName],
                  ['地层组', selected.manifest?.trainingScope?.name ?? '历史全井'],
                  ['生命周期', selected.status],
                  ['训练井', selected.manifest?.dataSummary?.wellCount ?? '—'],
                  ['标签数', selected.manifest?.dataSummary?.classCount ?? '—'],
                  ['最终 Epoch', selected.manifest?.finalEpochs ?? '—'],
                  ['训练模式', selectedTraining.mode],
                  ['混合精度', selectedTraining.amp],
                ].map(([label, value]) => <div key={String(label)} className="bg-white p-3"><p className="text-[10px] text-slate-400">{label}</p><p className="text-sm font-medium mt-1">{String(value)}</p></div>)}
              </div>

              <div>
                <h3 className="text-sm font-bold text-slate-700">训练设置</h3>
                <div className="mt-2 grid grid-cols-2 md:grid-cols-4 gap-px bg-oil-border border border-oil-border">
                  {[
                    ['计算设备', selectedTraining.device],
                    ['训练模式', selectedTraining.mode],
                    ['混合精度', selectedTraining.amp],
                    ['数值曲线', selectedTraining.curves],
                    ['Epoch', selectedTraining.epochs],
                    ['Learning Rate', selectedTraining.learningRate],
                    ['Weight Decay', selectedTraining.weightDecay],
                    ['Batch', selectedTraining.batch],
                    ['窗口 / 步长', selectedTraining.windowStride],
                    ['随机种子', selectedTraining.seed],
                    ['损失模式', selectedTraining.lossMode],
                    ['模型架构', selected.modelName],
                    ['Lambda Map', selectedTraining.lambdaMap],
                    ['Lambda Cons', selectedTraining.lambdaCons],
                    ['类别权重', selectedTraining.classWeights],
                    ['岩性段特征', selectedTraining.lithSegments],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="bg-white p-3 min-w-0">
                      <p className="text-[10px] text-slate-400">{label}</p>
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
                  {(selected.manifest?.dataSnapshot ?? []).map((item: any) => <div key={item.datasetId} className="px-3 py-2 text-xs flex justify-between gap-4 min-w-0"><span className="shrink-0">{item.wellName} · #{item.datasetId}</span><span className="font-mono text-slate-400 truncate min-w-0">{item.fileHash}</span></div>)}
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
