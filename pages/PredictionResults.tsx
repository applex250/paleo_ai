import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Edit3,
  Eye,
  FileSpreadsheet,
  FolderOpen,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { PageHeader, PrimaryButton, SecondaryButton, StatusBadge, SurfaceCard } from '../components/ui/OilUI';
import { Modal } from '../components/ui/Modal';
import { useToast } from '../components/ui/Toast';
import { useActivityTracker } from '../hooks/useActivityTracker';
import { useAnnotationLock } from '../hooks/useAnnotationLock';
import {
  exitAnnotation,
  fetchMicroPhaseRules,
  finishAnnotation,
  lockAnnotation,
  type MicroPhaseRuleGroup,
} from '../services/annotation';
import { apiFetch } from '../services/http';
import { fetchPredictionResults, type PredictionResultFile } from '../services/ml';
import { useProjects } from '../components/ProjectContext';
import WellLogEditor, { type WellLogEditorHandle } from '../welllog/components/WellLogEditor';
import WellLogViewer from '../welllog/components/WellLogViewer';

interface ResultGroup {
  jobId: string;
  jobName: string;
  finishedAt: string;
  modelName?: string;
  modelVersion?: string;
  items: PredictionResultFile[];
}

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
};

const PredictionResults: React.FC = () => {
  const toast = useToast();
  const [results, setResults] = useState<PredictionResultFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [previewing, setPreviewing] = useState<PredictionResultFile | null>(null);
  const [editing, setEditing] = useState<PredictionResultFile | null>(null);
  const [rules, setRules] = useState<MicroPhaseRuleGroup[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [exitDialog, setExitDialog] = useState(false);
  const editorRef = useRef<WellLogEditorHandle>(null);
  const exitingRef = useRef(false);
  const finishingRef = useRef(false);
  exitingRef.current = exiting;
  finishingRef.current = finishing;

  const { selectedProject } = useProjects();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // 推理结果行自带 project 字段；全局选择器选定后按项目客户端过滤
      const all = await fetchPredictionResults();
      setResults(selectedProject ? all.filter((r) => r.project === selectedProject) : all);
    } catch (error) {
      setResults([]);
      toast.error(error instanceof Error ? error.message : '加载推理结果失败');
    } finally {
      setLoading(false);
    }
  }, [selectedProject, toast]);

  useEffect(() => {
    void load();
    void fetchMicroPhaseRules().then((response) => {
      if (response.ok && Array.isArray(response.groups)) setRules(response.groups);
    });
  }, [load]);

  const groups = useMemo<ResultGroup[]>(() => {
    const map = new Map<string, ResultGroup>();
    for (const item of results) {
      const existing = map.get(item.jobId);
      if (existing) {
        existing.items.push(item);
      } else {
        map.set(item.jobId, {
          jobId: item.jobId,
          jobName: item.jobName,
          finishedAt: item.finishedAt,
          modelName: item.modelName,
          modelVersion: item.modelVersion,
          items: [item],
        });
      }
    }
    return [...map.values()];
  }, [results]);

  const { isActive, isActiveRef, resetActive } = useActivityTracker(!!editing);
  const lock = useAnnotationLock(editing?.id ?? null, isActiveRef, resetActive, {
    hasUnsaved: () => editorRef.current?.hasUnsavedChanges() ?? false,
    requestAutosave: () => editorRef.current?.autosaveRound() ?? Promise.resolve(true),
    isAutosaveBlocked: () => exitingRef.current || finishingRef.current,
  });

  const openEditor = async (item: PredictionResultFile): Promise<void> => {
    const response = await lockAnnotation(item.id);
    if (!response.ok) {
      toast.error(response.error || '无法进入编辑');
      return;
    }
    setPendingCount(0);
    setSaving(false);
    setExitDialog(false);
    setEditing(item);
  };

  const closeEditor = async (discard = false): Promise<void> => {
    if (!editing) return;
    setExiting(true);
    const response = await exitAnnotation(editing.id);
    setExiting(false);
    if (!response.ok) {
      toast.error(`${discard ? '放弃修改后' : ''}退出失败：${response.error || '未知错误'}`);
    }
    setExitDialog(false);
    setEditing(null);
    setPendingCount(0);
    await load();
  };

  const requestExit = (): void => {
    if (!editing || exiting || saving || finishing) return;
    if (lock.readOnly) {
      void closeEditor();
      return;
    }
    if (editorRef.current?.hasUnsavedChanges() || pendingCount > 0) {
      setExitDialog(true);
      return;
    }
    void closeEditor();
  };

  const save = async (): Promise<boolean> => {
    if (!editing || lock.readOnly || saving || finishing) return false;
    const ok = (await editorRef.current?.save()) ?? false;
    if (ok) toast.success('推理结果中的人工区间已保存');
    else toast.error('保存失败，待保存项已保留');
    return ok;
  };

  const saveAndExit = async (): Promise<void> => {
    setExiting(true);
    const ok = (await editorRef.current?.save()) ?? false;
    if (!ok) {
      setExiting(false);
      toast.error('保存失败，未退出');
      return;
    }
    await closeEditor();
  };

  const finish = async (): Promise<void> => {
    if (!editing || lock.readOnly || saving || finishing || exiting) return;
    setFinishing(true);
    try {
      if (editorRef.current?.hasUnsavedChanges()) {
        const ok = (await editorRef.current.save()) ?? false;
        if (!ok) {
          toast.error('保存失败，未完成编辑');
          return;
        }
      }
      const response = await finishAnnotation(editing.id);
      if (!response.ok) {
        toast.error(response.error || '完成编辑失败');
        return;
      }
      setEditing(null);
      setPendingCount(0);
      toast.success('推理结果编辑已完成');
      await load();
    } finally {
      setFinishing(false);
    }
  };

  const download = async (item: PredictionResultFile): Promise<void> => {
    try {
      const response = await apiFetch(`/api/datasets/danjing/file?id=${item.id}`);
      if (!response.ok) throw new Error('结果文件不存在');
      const blob = await response.blob();
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(blob);
      anchor.download = `${item.name}-推理结果.xlsx`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(anchor.href);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '导出失败');
    }
  };

  if (editing) {
    const busy = exiting || saving || finishing;
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-4 min-w-0">
            <button onClick={requestExit} disabled={busy} className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 disabled:opacity-50">
              <ArrowLeft size={16} /> 退出编辑
            </button>
            <div className="h-6 w-px bg-slate-200" />
            <h2 className="font-medium text-slate-800 truncate">编辑：{editing.name}</h2>
            <StatusBadge tone="success">推理完成</StatusBadge>
            <span className="px-2 py-0.5 text-xs font-medium bg-slate-100 text-slate-600">预测微相只读</span>
            {pendingCount > 0 && <span className="px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-800">待保存 {pendingCount}</span>}
          </div>
          {lock.message && <div className={`text-xs px-3 py-1 ${lock.readOnly ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-700'}`}>{lock.message}</div>}
        </div>
        <div className="flex-1 min-h-0 flex flex-col">
          <WellLogEditor
            ref={editorRef}
            key={editing.id}
            fileId={editing.id}
            name={editing.name}
            showPredictionTrack
            readOnly={lock.readOnly}
            microPhaseRuleGroups={rules}
            onPendingChange={setPendingCount}
            onSaveStateChange={setSaving}
          />
        </div>
        <div className="h-16 bg-white border-t border-slate-200 px-6 flex items-center justify-between gap-3 shrink-0">
          <p className="text-xs text-slate-400">活动：{isActive ? '活跃' : '空闲'} · 锁：{lock.locked ? '持有中' : '—'} · 预测微相不可编辑</p>
          <div className="flex items-center gap-3">
            <SecondaryButton onClick={() => void save()} disabled={lock.readOnly || busy || pendingCount === 0}>保存</SecondaryButton>
            <PrimaryButton onClick={() => void finish()} disabled={lock.readOnly || busy}>
              {finishing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />} 完成编辑
            </PrimaryButton>
          </div>
        </div>
        <Modal
          open={exitDialog}
          onClose={() => !exiting && setExitDialog(false)}
          title="有未保存的区间修改"
          closable={!exiting}
          footer={
            <>
              <SecondaryButton disabled={exiting} onClick={() => setExitDialog(false)}>取消</SecondaryButton>
              <SecondaryButton disabled={exiting} className="text-red-700" onClick={() => void closeEditor(true)}>放弃修改</SecondaryButton>
              <PrimaryButton disabled={exiting} onClick={() => void saveAndExit()}>保存并退出</PrimaryButton>
            </>
          }
        >
          <p className="text-sm text-slate-600">当前有 {pendingCount} 条待保存修改。预测微相不会被这些操作改写。</p>
        </Modal>
      </div>
    );
  }

  if (previewing) {
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center gap-4 shrink-0">
          <button onClick={() => setPreviewing(null)} className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900">
            <ArrowLeft size={16} /> 退出预览
          </button>
          <div className="h-6 w-px bg-slate-200" />
          <h2 className="font-medium text-slate-800">预览：{previewing.name}</h2>
          <StatusBadge tone="success">已完成</StatusBadge>
          <span className="px-2 py-0.5 text-xs font-medium bg-slate-200 text-slate-600">只读</span>
        </div>
        <WellLogViewer fileId={previewing.id} name={previewing.name} showPredictionTrack key={previewing.id} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="推理展示"
        subtitle="按推理任务查看单井结果；预测微相只读，岩性与人工微相仍可使用原工作台编辑。"
        actions={<SecondaryButton icon={RefreshCw} onClick={() => void load()}>刷新</SecondaryButton>}
      />
      <SurfaceCard padded={false}>
        {loading ? (
          <div className="p-16 flex items-center justify-center gap-2 text-sm text-slate-400"><Loader2 size={18} className="animate-spin" />加载推理结果…</div>
        ) : groups.length === 0 ? (
          <div className="p-16 text-center text-slate-400">
            <FileSpreadsheet size={42} className="mx-auto mb-3 text-slate-300" />
            <p>暂无可展示的推理结果</p>
            <p className="text-xs mt-1">请先在“推理服务”导入推理数据并完成批量推理。</p>
          </div>
        ) : (
          <div className="divide-y divide-oil-border">
            {groups.map((group) => {
              const isCollapsed = collapsed[group.jobId] ?? false;
              return (
                <section key={group.jobId}>
                  <button
                    type="button"
                    onClick={() => setCollapsed((current) => ({ ...current, [group.jobId]: !isCollapsed }))}
                    className="w-full flex items-center gap-2 px-6 py-4 bg-stone-50 hover:bg-stone-100 text-left"
                  >
                    {isCollapsed ? <ChevronRight size={16} className="text-slate-400" /> : <ChevronDown size={16} className="text-slate-400" />}
                    <FolderOpen size={17} className="text-oil-red" />
                    <span className="font-bold text-slate-800">{group.jobName}</span>
                    <span className="oil-chip oil-num">{group.items.length} 口井</span>
                    <span className="ml-auto text-xs text-slate-400">
                      {group.modelName || '模型'}{group.modelVersion ? ` · ${group.modelVersion}` : ''} · {group.finishedAt ? new Date(group.finishedAt).toLocaleString() : '—'}
                    </span>
                  </button>
                  {!isCollapsed && (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[920px] table-fixed text-sm">
                        <colgroup><col className="w-[27%]" /><col className="w-[16%]" /><col className="w-[12%]" /><col className="w-[18%]" /><col className="w-[12%]" /><col className="w-[15%]" /></colgroup>
                        <thead className="text-left text-xs text-slate-400 border-b border-oil-border">
                          <tr><th className="px-6 py-3">单井名称</th><th>项目</th><th>格式 / 大小</th><th>模型版本</th><th>状态</th><th>操作</th></tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {group.items.map((item) => (
                            <tr key={item.id} className="hover:bg-stone-50">
                              <td className="px-6 py-4 font-medium text-slate-800"><span className="flex items-center gap-2"><FileSpreadsheet size={15} className="text-slate-400" />{item.name}</span></td>
                              <td className="text-slate-500">{item.project || '未分组'}</td>
                              <td className="text-slate-500">XLSX · {formatBytes(item.sizeBytes)}</td>
                              <td className="text-slate-500">{item.modelName || '—'}{item.modelVersion ? ` · ${item.modelVersion}` : ''}</td>
                              <td><StatusBadge tone="success">已完成</StatusBadge></td>
                              <td>
                                <div className="flex items-center gap-3 whitespace-nowrap">
                                  <button onClick={() => setPreviewing(item)} className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900"><Eye size={14} />预览</button>
                                  <button onClick={() => void openEditor(item)} className="inline-flex items-center gap-1 text-oil-red hover:text-oil-red-dark"><Edit3 size={14} />数据编辑</button>
                                  <button onClick={() => void download(item)} className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900"><Download size={14} />导出</button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </SurfaceCard>
    </div>
  );
};

export default PredictionResults;
