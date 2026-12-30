// 数据标注页·地震数据页签（docs/seismic-facies-plan.md §13 入口并入）：
// 管理方式与单井数据完全同构——项目分组折叠列表、相同列结构与操作（预览/标注/导出原始数据/删除）、
// 状态机对齐单井（进入标注→2 工作中，退出→1 未完成，完成→3 已完成，复用 STATUS_*）。
// 剖面标注为逐形状即时保存（无批量未保存窗口），故不引入单井的编辑锁/心跳，仅取其状态语义。
// 未解析文件点「标注」自动触发解析并轮询，就绪后进入工作台抽屉。
// 剖面图片（png/jpg/jpeg）不经解析，直接进图片工作台（ImageWorkbench）：先二维剖面配准再标注。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2, AlertCircle, Loader2, Trash2, ArrowLeft, Edit3, Eye,
  Download, FileText, RefreshCw, ChevronDown, ChevronRight, FolderOpen, Waves, Image as ImageIcon,
} from 'lucide-react';
import { apiFetch } from '../../services/http';
import { downloadDatasetBatchZip } from '../../services/datasetExport';
import {
  getSeismicInfo,
  getSeismicOverview,
  patchSeismicAnnoStatus,
  startParseCube,
  type SeismicOverviewFile,
} from '../../services/seismic';
import { useProjects } from '../../components/ProjectContext';
import { STATUS_LABEL, STATUS_STYLE } from '../../types';
import type { SeismicInfo } from '../types';
import { isImageExt } from '../../shared/seismicImage';
import SectionWorkbench from './SectionWorkbench';
import ImageWorkbench from './ImageWorkbench';
import { PrimaryButton, SecondaryButton } from '../../components/ui/OilUI';

const SEGY_EXTS = new Set(['sgy', 'segy', 'seg']);

interface Msg {
  type: 'success' | 'error';
  text: string;
}

const SeismicAnnotationTab: React.FC = () => {
  const [files, setFiles] = useState<SeismicOverviewFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<SeismicOverviewFile | null>(null);
  // 标注 / 预览抽屉（info 就绪后才渲染工作台）
  const [editing, setEditing] = useState<SeismicOverviewFile | null>(null);
  const [previewing, setPreviewing] = useState<SeismicOverviewFile | null>(null);
  const [info, setInfo] = useState<SeismicInfo | null>(null);
  const [finishing, setFinishing] = useState(false);
  // 触发解析后等待就绪自动进入
  const [pendingEnter, setPendingEnter] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const pollRef = useRef<number | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);

  const flash = (m: Msg) => {
    setMsg(m);
    window.setTimeout(() => setMsg(null), 3500);
  };

  const { selectedProject } = useProjects();

  const loadOverview = useCallback(async (): Promise<SeismicOverviewFile[]> => {
    const r = await getSeismicOverview(selectedProject ?? undefined);
    const list = r.files ?? [];
    setFiles(list);
    return list;
  }, [selectedProject]);

  // 拉取 + parsing 轮询（2s）；tick 变化（触发解析/删除/退出抽屉）立即重查
  useEffect(() => {
    let alive = true;
    setLoading(true);
    const run = async () => {
      const list = await loadOverview();
      if (!alive) return;
      setLoading(false);
      if (list.some((f) => f.cube.status === 'parsing')) {
        pollRef.current = window.setTimeout(run, 2000);
      }
    };
    void run();
    return () => {
      alive = false;
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
  }, [loadOverview, tick]);

  // 刷新/切换项目/删除后，清掉已不在列表里的勾选
  useEffect(() => {
    setSelectedFiles((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(files.map((f) => f.filename));
      const next = new Set(Array.from(prev).filter((name) => valid.has(name)));
      return next.size === prev.size ? prev : next;
    });
  }, [files]);

  // pendingEnter：就绪自动进入工作台，失败提示
  useEffect(() => {
    if (!pendingEnter) return;
    const f = files.find((x) => x.filename === pendingEnter);
    if (!f) {
      setPendingEnter(null);
      return;
    }
    if (f.cube.status === 'ready') {
      setPendingEnter(null);
      void openWorkbench(f, 'edit');
    } else if (f.cube.status === 'error') {
      setPendingEnter(null);
      flash({ type: 'error', text: `解析失败：${f.cube.error ?? '未知错误'}` });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [files, pendingEnter]);

  const openWorkbench = async (f: SeismicOverviewFile, mode: 'edit' | 'view') => {
    // 剖面图片：无体信息，直接进图片工作台（配准在工作台内完成）
    if (isImageExt(f.ext)) {
      if (mode === 'edit') {
        await patchSeismicAnnoStatus(f.filename, 2); // 进入 → 工作中
        setEditing(f);
      } else {
        setPreviewing(f);
      }
      setInfo(null);
      return;
    }
    const r = await getSeismicInfo(f.filename);
    if (!r.info) {
      flash({ type: 'error', text: r.error ?? '获取体信息失败' });
      return;
    }
    if (mode === 'edit') {
      await patchSeismicAnnoStatus(f.filename, 2); // 进入 → 工作中
      setEditing(f);
    } else {
      setPreviewing(f);
    }
    setInfo(r.info);
  };

  const handleAnnotate = async (f: SeismicOverviewFile) => {
    if (isImageExt(f.ext)) {
      void openWorkbench(f, 'edit');
      return;
    }
    if (!SEGY_EXTS.has(f.ext)) {
      flash({ type: 'error', text: '仅支持 SEG-Y（.sgy / .segy / .seg）与剖面图片（.png / .jpg / .jpeg）标注' });
      return;
    }
    if (f.cube.status === 'ready') {
      void openWorkbench(f, 'edit');
      return;
    }
    if (f.cube.status === 'parsing') {
      setPendingEnter(f.filename);
      return;
    }
    // 未解析 / 解析失败（重试）：触发解析
    const r = await startParseCube(f.filename);
    if (!r.ok && r.error) {
      flash({ type: 'error', text: r.error });
      return;
    }
    setPendingEnter(f.filename);
    setTick((t) => t + 1);
  };

  const closeEditing = async () => {
    if (editing) await patchSeismicAnnoStatus(editing.filename, 1); // 退出 → 未完成
    setEditing(null);
    setInfo(null);
    setTick((t) => t + 1);
  };

  const finishAnno = async () => {
    if (!editing || finishing) return;
    setFinishing(true);
    try {
      const r = await patchSeismicAnnoStatus(editing.filename, 3); // 完成 → 已完成
      if (!r.ok) {
        flash({ type: 'error', text: r.error || '完成失败' });
        return;
      }
      setEditing(null);
      setInfo(null);
      flash({ type: 'success', text: '已完成' });
      setTick((t) => t + 1);
    } finally {
      setFinishing(false);
    }
  };

  const handleExportRow = async (f: SeismicOverviewFile) => {
    try {
      const res = await apiFetch(`/api/datasets/dizhen/file?name=${encodeURIComponent(f.filename)}`);
      if (!res.ok) throw new Error();
      const blob = await res.blob();
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = f.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(a.href);
    } catch {
      flash({ type: 'error', text: '导出原始数据失败' });
    }
  };

  const toggleSeismicFile = (filename: string): void => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filename)) next.delete(filename);
      else next.add(filename);
      return next;
    });
  };

  const allSelected = files.length > 0 && files.every((f) => selectedFiles.has(f.filename));
  const toggleAllSeismic = (): void => {
    setSelectedFiles(allSelected ? new Set() : new Set(files.map((f) => f.filename)));
  };

  const handleBatchExport = async (): Promise<void> => {
    if (batchBusy || selectedFiles.size === 0) return;
    const names = files.filter((f) => selectedFiles.has(f.filename)).map((f) => f.filename);
    if (names.length === 0) return;
    setBatchBusy(true);
    try {
      const r = await downloadDatasetBatchZip({ key: 'dizhen', names });
      if (!r.ok || !r.blob) {
        flash({ type: 'error', text: `批量导出失败：${r.error ?? '未知错误'}` });
        return;
      }
      const url = URL.createObjectURL(r.blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = r.filename ?? 'dizhen-export.zip';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      flash({ type: 'success', text: `已导出 ${r.count ?? names.length} 个原始地震数据文件（ZIP）` });
      setSelectedFiles(new Set());
    } catch (e) {
      flash({ type: 'error', text: `批量导出失败：${e instanceof Error ? e.message : '未知错误'}` });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleDelete = async () => {
    const f = deleteTarget;
    if (!f) return;
    try {
      const res = await apiFetch(
        `/api/datasets/dizhen?name=${encodeURIComponent(f.filename)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) throw new Error();
      setDeleteTarget(null);
      setTick((t) => t + 1);
      flash({ type: 'success', text: `已删除「${f.name}」` });
    } catch {
      flash({ type: 'error', text: '删除失败' });
      setDeleteTarget(null);
    }
  };

  const toggleProject = (project: string) => {
    setCollapsedProjects((prev) => ({
      ...prev,
      [project]: !(prev[project] ?? true),
    }));
  };

  const projectGroups = useMemo(() => {
    const map = new Map<string, SeismicOverviewFile[]>();
    for (const f of files) {
      const p = (f.project ?? '').trim() || '未分组';
      const arr = map.get(p);
      if (arr) arr.push(f);
      else map.set(p, [f]);
    }
    return Array.from(map.entries()).map(([project, items]) => ({ project, items }));
  }, [files]);

  // ---------- 标注抽屉（全屏，布局对齐单井编辑抽屉）----------
  // wrapper 必须是 flex 容器、Workbench 根用 flex-1 拉伸（同单井 WellLogEditor）：
  // 工作台内部 h-full 百分比高度在 flex 子项上解析不可靠，会导致抽屉打开后内容塌陷不满屏。
  if (editing && isImageExt(editing.ext)) {
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-4 min-w-0">
            <button
              onClick={() => void closeEditing()}
              disabled={finishing}
              className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 disabled:opacity-50"
            >
              <ArrowLeft size={16} /> 退出标注
            </button>
            <div className="h-6 w-px bg-slate-200" />
            <h2 className="font-medium text-slate-800 truncate flex items-center gap-2">
              <ImageIcon size={15} className="text-slate-400 shrink-0" />
              标注：{editing.filename}
            </h2>
            <span className={`px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${STATUS_STYLE[2]}`}>
              {STATUS_LABEL[2]}
            </span>
            {editing.annoCounts.total > 0 && (
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600 shrink-0">
                标注 {editing.annoCounts.total} 条
              </span>
            )}
          </div>
          <PrimaryButton onClick={() => void finishAnno()} disabled={finishing}>
            {finishing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            完成标注
          </PrimaryButton>
        </div>
        <div className="flex flex-col min-h-0 bg-white" style={{ height: 'calc(100vh - 4rem)' }}>
          <ImageWorkbench
            key={editing.filename}
            filename={editing.filename}
            project={editing.project}
            onRegistered={() => setTick((t) => t + 1)}
          />
        </div>
      </div>
    );
  }

  if (editing && info) {
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-4 min-w-0">
            <button
              onClick={() => void closeEditing()}
              disabled={finishing}
              className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 disabled:opacity-50"
            >
              <ArrowLeft size={16} /> 退出标注
            </button>
            <div className="h-6 w-px bg-slate-200" />
            <h2 className="font-medium text-slate-800 truncate">标注：{editing.filename}</h2>
            <span className={`px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${STATUS_STYLE[2]}`}>
              {STATUS_LABEL[2]}
            </span>
            {editing.annoCounts.total > 0 && (
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-600 shrink-0">
                标注 {editing.annoCounts.total} 条
              </span>
            )}
          </div>
          <PrimaryButton onClick={() => void finishAnno()} disabled={finishing}>
            {finishing ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            完成标注
          </PrimaryButton>
        </div>
        {/* 高度锁定 calc(100vh-4rem)：不依赖 flex 链解析，工作台必然铺满到视口底；
            白底保证任何残余空隙呈白边而非露出抽屉灰底 */}
        <div className="flex flex-col min-h-0 bg-white" style={{ height: 'calc(100vh - 4rem)' }}>
          <SectionWorkbench key={editing.filename} filename={editing.filename} info={info} project={editing.project} />
        </div>
      </div>
    );
  }

  // ---------- 预览抽屉（只读）----------
  if (previewing && isImageExt(previewing.ext)) {
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center gap-4">
          <button
            onClick={() => {
              setPreviewing(null);
              setInfo(null);
            }}
            className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900"
          >
            <ArrowLeft size={16} /> 退出预览
          </button>
          <div className="h-6 w-px bg-slate-200" />
          <h2 className="font-medium text-slate-800 truncate flex items-center gap-2">
            <ImageIcon size={15} className="text-slate-400 shrink-0" />
            预览：{previewing.filename}
          </h2>
          <span
            className={`px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${STATUS_STYLE[previewing.annoStatus] ?? STATUS_STYLE[0]}`}
          >
            {STATUS_LABEL[previewing.annoStatus] ?? '原始'}
          </span>
          <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-200 text-slate-600 shrink-0">
            只读
          </span>
        </div>
        <div className="flex flex-col min-h-0 bg-white" style={{ height: 'calc(100vh - 4rem)' }}>
          <ImageWorkbench key={previewing.filename} filename={previewing.filename} mode="view" project={previewing.project} />
        </div>
      </div>
    );
  }

  if (previewing && info) {
    return (
      <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
        <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center gap-4">
          <button
            onClick={() => {
              setPreviewing(null);
              setInfo(null);
            }}
            className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900"
          >
            <ArrowLeft size={16} /> 退出预览
          </button>
          <div className="h-6 w-px bg-slate-200" />
          <h2 className="font-medium text-slate-800 truncate">预览：{previewing.filename}</h2>
          <span
            className={`px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${STATUS_STYLE[previewing.annoStatus] ?? STATUS_STYLE[0]}`}
          >
            {STATUS_LABEL[previewing.annoStatus] ?? '原始'}
          </span>
          <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-200 text-slate-600 shrink-0">
            只读
          </span>
        </div>
        <div className="flex flex-col min-h-0 bg-white" style={{ height: 'calc(100vh - 4rem)' }}>
          <SectionWorkbench key={previewing.filename} filename={previewing.filename} info={info} mode="view" project={previewing.project} />
        </div>
      </div>
    );
  }

  // ---------- 列表（与单井标注列表同构）----------
  // 根节点 mt-6：本组件渲染在 Annotation 页 space-y-6 容器之外（避免其 margin-top
  // 注入到预览/标注抽屉），与类型切换条的 24px 间距由自身维持。
  return (
    <div className="mt-6 bg-white rounded-xl shadow-sm border border-slate-100 overflow-hidden">
      <div className="p-4 border-b border-slate-100">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-bold text-slate-800 text-lg flex items-center gap-2 min-w-0">
            <Waves size={18} className="text-oil-red shrink-0" /> 地震数据 · 标注列表
            {projectGroups.length > 0 && (
              <span className="text-sm font-normal text-slate-500">· {projectGroups.length} 个项目</span>
            )}
          </h3>
          <div className="ml-auto shrink-0 flex items-center gap-3">
            <PrimaryButton
              size="sm"
              icon={batchBusy ? Loader2 : Download}
              disabled={selectedFiles.size === 0 || batchBusy || loading || files.length === 0}
              onClick={() => void handleBatchExport()}
              className={batchBusy ? '[&_svg]:animate-spin' : undefined}
              title={
                selectedFiles.size === 0
                  ? '先勾选要导出的地震数据'
                  : '把选中的原始地震数据文件打包为 ZIP 下载'
              }
            >
              {batchBusy ? '打包中…' : `批量导出${selectedFiles.size ? `（${selectedFiles.size}）` : ''}`}
            </PrimaryButton>
            <button
              type="button"
              onClick={() => setTick((t) => t + 1)}
              className="text-sm text-oil-red hover:text-oil-red-dark flex items-center gap-1"
            >
              <RefreshCw size={14} /> 刷新
            </button>
          </div>
        </div>
        <p className="text-xs text-slate-500 mt-1">
          共 {files.length} 个数据集 · SEG-Y（.sgy / .segy / .seg，支持二维单测线或三维数据体）点「标注」自动解析后进入剖面工作台；
          剖面图片（.png / .jpg / .jpeg）进入工作台后先做「二维剖面配准」再标注
        </p>
        {files.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <label className="inline-flex items-center gap-1.5 text-sm text-slate-600 cursor-pointer select-none">
              <input
                type="checkbox"
                className="h-4 w-4 shrink-0 accent-[#0B5CAD]"
                checked={allSelected}
                onChange={toggleAllSeismic}
                disabled={batchBusy || loading}
              />
              全选当前列表
            </label>
            <span className="text-xs text-slate-500">
              已选 {selectedFiles.size} 条 · 导出为 ZIP（保留选中地震数据的原始文件）
            </span>
            {selectedFiles.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedFiles(new Set())}
                disabled={batchBusy}
                className="text-xs text-oil-red hover:underline disabled:opacity-50"
              >
                清空选择
              </button>
            )}
          </div>
        )}
      </div>

      {msg && (
        <div
          className={`px-4 py-2.5 text-sm flex items-center gap-2 border-b ${
            msg.type === 'success'
              ? 'bg-green-50 text-green-700 border-green-100'
              : 'bg-red-50 text-red-700 border-red-100'
          }`}
        >
          {msg.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
          {msg.text}
        </div>
      )}

      {loading ? (
        <div className="p-12 text-center text-slate-400 flex items-center justify-center gap-2">
          <Loader2 size={18} className="animate-spin" /> 加载列表…
        </div>
      ) : files.length > 0 ? (
        <div className="divide-y divide-slate-100">
          {projectGroups.map((g) => {
            const collapsed = collapsedProjects[g.project] ?? true;
            return (
              <div key={g.project}>
                <button
                  type="button"
                  onClick={() => toggleProject(g.project)}
                  className="w-full flex items-center gap-2 px-5 py-3 bg-slate-50 hover:bg-slate-100/80 text-left transition-colors"
                >
                  {collapsed ? (
                    <ChevronRight size={16} className="text-slate-400 shrink-0" />
                  ) : (
                    <ChevronDown size={16} className="text-slate-400 shrink-0" />
                  )}
                  <FolderOpen size={16} className="text-oil-red shrink-0" />
                  <span className="font-semibold text-slate-800">{g.project}</span>
                  <span className="text-xs text-slate-500 bg-white border border-slate-200 px-2 py-0.5 rounded-full">
                    {g.items.length} 条
                  </span>
                </button>
                {!collapsed && (
                  <div className="overflow-x-auto">
                    <table className="table-fixed w-full min-w-[1100px] text-left text-sm">
                      <colgroup>
                        <col style={{ width: '24%' }} />
                        <col style={{ width: '7%' }} />
                        <col style={{ width: '9%' }} />
                        <col style={{ width: '12%' }} />
                        <col style={{ width: '11%' }} />
                        <col style={{ width: '29%' }} />
                        <col style={{ width: '8%' }} />
                      </colgroup>
                      <thead className="bg-slate-50 text-slate-500 font-medium">
                        <tr>
                          <th className="px-6 py-3">数据集名称</th>
                          <th className="px-6 py-3">格式</th>
                          <th className="px-6 py-3">大小</th>
                          <th className="px-6 py-3">创建日期</th>
                          <th className="px-6 py-3">状态</th>
                          <th className="px-6 py-3">操作</th>
                          <th className="px-6 py-3">选择</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {g.items.map((f) => {
                          const isSgy = SEGY_EXTS.has(f.ext);
                          const isImg = isImageExt(f.ext);
                          const ready = f.cube.status === 'ready';
                          // 图片无需解析即可预览（未配准则仅显示原图）
                          const canView = (isSgy && ready) || isImg;
                          const canAnnotate = isSgy || isImg;
                          return (
                            <tr key={f.filename} className="hover:bg-slate-50 transition-colors">
                              <td className="px-6 py-4 font-medium text-slate-900">
                                <div className="flex items-center gap-2 min-w-0">
                                  {isImg ? (
                                    <ImageIcon size={16} className="text-slate-400 shrink-0" />
                                  ) : (
                                    <FileText size={16} className="text-slate-400 shrink-0" />
                                  )}
                                  <span className="truncate" title={f.filename}>{f.name}</span>
                                </div>
                              </td>
                              <td className="px-6 py-4">
                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-mono bg-slate-100 text-slate-600 uppercase">
                                  {f.ext || '—'}
                                </span>
                              </td>
                              <td className="px-6 py-4 text-slate-500 whitespace-nowrap">{f.sizeText}</td>
                              <td className="px-6 py-4 text-slate-500 whitespace-nowrap">{f.date?.slice(0, 10)}</td>
                              <td className="px-6 py-4">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span
                                    className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${STATUS_STYLE[f.annoStatus] ?? STATUS_STYLE[0]}`}
                                  >
                                    {STATUS_LABEL[f.annoStatus] ?? '原始'}
                                  </span>
                                  {f.annoCounts.total > 0 && (
                                    <span className="text-[11px] text-slate-400 whitespace-nowrap">
                                      {f.annoCounts.total} 条标注
                                    </span>
                                  )}
                                  {isImg && (
                                    <span
                                      title={f.registered ? '已完成二维剖面配准' : '进入标注后先做二维剖面配准'}
                                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap ${
                                        f.registered ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                                      }`}
                                    >
                                      {f.registered
                                        ? `已配准${f.regInfo ? ` · ${f.regInfo.kind === 'il' ? 'IL' : 'XL'} ${f.regInfo.pos}` : ''}`
                                        : '未配准'}
                                    </span>
                                  )}
                                  {isSgy && !ready && (
                                    <span
                                      title={f.cube.status === 'error' ? f.cube.error ?? '' : undefined}
                                      className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap ${
                                        f.cube.status === 'parsing'
                                          ? 'bg-amber-100 text-amber-800'
                                          : f.cube.status === 'error'
                                            ? 'bg-red-100 text-red-700'
                                            : 'bg-slate-100 text-slate-500'
                                      }`}
                                    >
                                      {f.cube.status === 'parsing'
                                        ? `解析中 ${Math.round(f.cube.progress * 100)}%`
                                        : f.cube.status === 'error'
                                          ? '解析失败'
                                          : '未解析'}
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap">
                                <div className="flex items-center gap-4 flex-nowrap">
                                  <button
                                    onClick={() => void openWorkbench(f, 'view')}
                                    disabled={!canView}
                                    className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                                    title={
                                      canView
                                        ? isImg
                                          ? f.registered ? '只读预览配准后的剖面' : '只读预览原图（尚未配准）'
                                          : '只读预览剖面'
                                        : '仅支持解析就绪的 SEG-Y 数据或剖面图片'
                                    }
                                  >
                                    <Eye size={14} /> 预览
                                  </button>
                                  <button
                                    onClick={() => void handleAnnotate(f)}
                                    disabled={!canAnnotate || pendingEnter === f.filename}
                                    className="text-oil-red hover:text-oil-red-dark font-medium flex items-center gap-1 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                                    title={
                                      isImg
                                        ? f.registered ? '进入图片剖面标注工作台' : '进入工作台并先完成二维剖面配准'
                                        : isSgy
                                          ? '进入剖面标注工作台'
                                          : '仅支持 .sgy / .segy / .seg 或 .png / .jpg / .jpeg'
                                    }
                                  >
                                    {pendingEnter === f.filename ? (
                                      <Loader2 size={14} className="animate-spin" />
                                    ) : (
                                      <Edit3 size={14} />
                                    )}
                                    {f.cube.status === 'parsing' || pendingEnter === f.filename
                                      ? '解析中'
                                      : f.annoStatus === 3
                                        ? '继续标注'
                                        : '标注'}
                                  </button>
                                  <button
                                    onClick={() => void handleExportRow(f)}
                                    title="下载原始地震数据文件（不做转换）"
                                    className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0"
                                  >
                                    <Download size={14} /> 导出原始数据
                                  </button>
                                  <button
                                    onClick={() => setDeleteTarget(f)}
                                    className="text-red-600 hover:text-red-700 font-medium flex items-center gap-1 shrink-0"
                                  >
                                    <Trash2 size={14} /> 删除
                                  </button>
                                </div>
                              </td>
                              <td className="px-6 py-4">
                                <input
                                  type="checkbox"
                                  className="h-4 w-4 shrink-0 accent-[#0B5CAD] disabled:opacity-40"
                                  checked={selectedFiles.has(f.filename)}
                                  onChange={() => toggleSeismicFile(f.filename)}
                                  disabled={batchBusy}
                                  aria-label={`选择地震数据 ${f.filename}`}
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="p-12 text-center text-slate-400">
          <Waves size={40} className="mx-auto mb-3 text-slate-300" />
          <p>暂无可标注的地震数据</p>
          <p className="text-xs mt-1">请先在「数据与样本管理 → 地震数据」导入二维 / 三维 SEG-Y（.sgy / .segy / .seg）或剖面图片（.png / .jpg / .jpeg）</p>
        </div>
      )}

      {/* 删除确认（与单井一致）*/}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            className="bg-white rounded-xl shadow-2xl p-6 w-[440px] max-w-[90vw]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3">
              <div className="p-2 bg-red-50 rounded-lg text-red-600">
                <AlertCircle size={22} />
              </div>
              <div>
                <h3 className="text-lg font-bold text-slate-800">确认删除？</h3>
                <p className="text-sm text-slate-500 mt-1.5">
                  将删除「{deleteTarget.filename}」的文件、解析缓存/配准记录与全部剖面标注，
                  <span className="text-red-600">不可恢复</span>。
                </p>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <SecondaryButton onClick={() => setDeleteTarget(null)}>取消</SecondaryButton>
              <button
                onClick={() => void handleDelete()}
                className="px-4 py-2 rounded-lg text-sm font-medium text-white bg-red-600 hover:bg-red-700 flex items-center gap-1.5"
              >
                <Trash2 size={14} /> 确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SeismicAnnotationTab;
