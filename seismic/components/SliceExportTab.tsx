// 数据标注页·地震数据标注结果页签：地震相标注导出（剖面 PNG + GeoJSON mask，SEG-Y 来源另带 2D 剖面 .sgy）的管理列表。
// 数据来自「地震数据标注结果」（qiepian）分类中 <基名>.png + <基名>.json（+ <基名>.sgy）成组的文件；
// 由工作台「导出标注数据」生成。列表按项目分组（同地震页签），支持预览（叠加 mask）、
// 下载各文件、删除整组。文件本身也出现在「数据与样本管理 → 地震数据标注结果」。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, CheckCircle2, ChevronDown, ChevronRight, Download, Eye, FolderOpen,
  Image as ImageIcon, LayoutGrid, Loader2, RefreshCw, Trash2,
} from 'lucide-react';
import { useProjects } from '../../components/ProjectContext';
import { SecondaryButton } from '../../components/ui/OilUI';
import { deleteSliceFile, listSliceExports, sliceFileUrl, type SliceExportPair } from '../../services/seismic';
import { sectionTitle } from '../annoGeoJson';
import SliceExportViewer from './SliceExportViewer';

interface Msg {
  type: 'success' | 'error';
  text: string;
}

const download = (name: string): void => {
  const a = document.createElement('a');
  a.href = sliceFileUrl(name);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
};

const SliceExportTab: React.FC = () => {
  const [pairs, setPairs] = useState<SliceExportPair[]>([]);
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [deleteTarget, setDeleteTarget] = useState<SliceExportPair | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [previewing, setPreviewing] = useState<SliceExportPair | null>(null);
  const [tick, setTick] = useState(0);
  const { selectedProject } = useProjects();

  const flash = (m: Msg): void => {
    setMsg(m);
    window.setTimeout(() => setMsg(null), 3500);
  };

  const load = useCallback(async (): Promise<void> => {
    const r = await listSliceExports(selectedProject ?? undefined);
    if (r.ok) setPairs(r.pairs ?? []);
    else flash({ type: 'error', text: r.error ?? '加载失败' });
  }, [selectedProject]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    void load().finally(() => {
      if (alive) setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [load, tick]);

  const handleDelete = async (): Promise<void> => {
    const p = deleteTarget;
    if (!p || deleting) return;
    setDeleting(true);
    try {
      const r1 = await deleteSliceFile(p.png);
      const r2 = await deleteSliceFile(p.json);
      const r3 = p.sgy ? await deleteSliceFile(p.sgy) : { ok: true };
      if (!r1.ok || !r2.ok || !r3.ok) {
        flash({ type: 'error', text: `删除失败：${r1.error ?? r2.error ?? r3.error ?? '未知错误'}` });
      } else {
        flash({ type: 'success', text: `已删除「${p.name}」（PNG + JSON${p.sgy ? ' + SEG-Y' : ''}）` });
      }
      setDeleteTarget(null);
      setTick((t) => t + 1);
    } finally {
      setDeleting(false);
    }
  };

  const toggleProject = (project: string): void => {
    setCollapsedProjects((prev) => ({ ...prev, [project]: !(prev[project] ?? false) }));
  };

  const groups = useMemo(() => {
    const map = new Map<string, SliceExportPair[]>();
    for (const p of pairs) {
      const key = (p.project ?? '').trim() || '未分组';
      const arr = map.get(key);
      if (arr) arr.push(p);
      else map.set(key, [p]);
    }
    return Array.from(map.entries()).map(([project, items]) => ({ project, items }));
  }, [pairs]);

  if (previewing) {
    return <SliceExportViewer pair={previewing} onClose={() => setPreviewing(null)} />;
  }

  // 根节点 mt-6：与地震页签同样渲染在 space-y-6 容器之外
  return (
    <div className="mt-6 bg-white rounded-xl shadow-sm border border-slate-100 overflow-hidden">
      <div className="p-4 border-b border-slate-100">
        <div className="flex items-center gap-2">
          <h3 className="font-bold text-slate-800 text-lg flex items-center gap-2 min-w-0">
            <LayoutGrid size={18} className="text-oil-red shrink-0" /> 地震数据标注结果
            {groups.length > 0 && (
              <span className="text-sm font-normal text-slate-500">· {groups.length} 个项目</span>
            )}
          </h3>
          <div className="ml-auto shrink-0">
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
          共 {pairs.length} 对 · 每对 = 剖面 PNG + GeoJSON 风格的 mask JSON（像素坐标 + 坐标尺度，
          可直接用于模型训练）{pairs.some((p) => p.sgy) ? ' + 2D 剖面 SEG-Y（原始振幅）' : ''} ·
          在地震标注工作台点「导出标注数据」生成，同一剖面再次导出即覆盖
        </p>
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
      ) : pairs.length > 0 ? (
        <div className="divide-y divide-slate-100">
          {groups.map((g) => {
            const collapsed = collapsedProjects[g.project] ?? false;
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
                    {g.items.length} 对
                  </span>
                </button>
                {!collapsed && (
                  <div className="overflow-x-auto">
                    <table className="table-fixed w-full min-w-[1240px] text-left text-sm">
                      <colgroup>
                        <col style={{ width: '24%' }} />
                        <col style={{ width: '21%' }} />
                        <col style={{ width: '11%' }} />
                        <col style={{ width: '12%' }} />
                        <col style={{ width: '10%' }} />
                        <col style={{ width: '22%' }} />
                      </colgroup>
                      <thead className="bg-slate-50 text-slate-500 font-medium">
                        <tr>
                          <th className="px-6 py-3">名称</th>
                          <th className="px-6 py-3">来源 / 剖面</th>
                          <th className="px-6 py-3">标注</th>
                          <th className="px-6 py-3">尺寸</th>
                          <th className="px-6 py-3">导出时间</th>
                          <th className="px-6 py-3">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {g.items.map((p) => (
                          <tr key={p.name} className="hover:bg-slate-50 transition-colors">
                            <td className="px-6 py-4 font-medium text-slate-900">
                              <div className="flex items-center gap-2 min-w-0">
                                <ImageIcon size={16} className="text-slate-400 shrink-0" />
                                <span className="truncate" title={`${p.png} + ${p.json}${p.sgy ? ` + ${p.sgy}` : ''}`}>{p.name}</span>
                              </div>
                            </td>
                            <td className="px-6 py-4 text-slate-600">
                              {p.ok && p.section ? (
                                <div className="min-w-0">
                                  <div className="truncate" title={p.source}>{p.source}</div>
                                  <div className="text-xs text-slate-400">
                                    {sectionTitle(p.section)} · {p.sourceFormat === 'image' ? '图片剖面' : 'SEG-Y'}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-xs text-red-600">JSON 无法解析</span>
                              )}
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              {p.counts ? (
                                <span className="text-slate-700">
                                  {p.counts.total} 条
                                  <span className="text-xs text-slate-400"> · 已确认 {p.counts.confirmed}</span>
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="px-6 py-4 text-slate-500 whitespace-nowrap">
                              {p.width && p.height ? `${p.width}×${p.height}` : '—'}
                              <span className="text-xs text-slate-400"> · {p.sizeText}</span>
                              {p.scaleText && (
                                <div className="text-[11px] text-slate-400 truncate" title={`坐标尺度：${p.scaleText}`}>
                                  {p.scaleText}
                                </div>
                              )}
                            </td>
                            <td className="px-6 py-4 text-slate-500 whitespace-nowrap">
                              {(p.exportedAt ?? p.date).slice(0, 16).replace('T', ' ')}
                            </td>
                            <td className="px-6 py-4 whitespace-nowrap">
                              <div className="flex items-center gap-4 flex-nowrap">
                                <button
                                  onClick={() => setPreviewing(p)}
                                  disabled={!p.ok}
                                  className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                                  title={p.ok ? '预览 PNG + mask 叠加' : 'JSON 无法解析，不可预览'}
                                >
                                  <Eye size={14} /> 预览
                                </button>
                                <button
                                  onClick={() => download(p.png)}
                                  className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0"
                                >
                                  <Download size={14} /> PNG
                                </button>
                                <button
                                  onClick={() => download(p.json)}
                                  className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0"
                                >
                                  <Download size={14} /> JSON
                                </button>
                                {p.sgy ? (
                                  <button
                                    onClick={() => download(p.sgy!)}
                                    className="text-slate-600 hover:text-slate-900 font-medium flex items-center gap-1 shrink-0"
                                    title="下载 2D 剖面 SEG-Y（原始振幅，大端 IBM 浮点）"
                                  >
                                    <Download size={14} /> SEG-Y
                                  </button>
                                ) : (
                                  <span
                                    className="text-slate-300 font-medium flex items-center gap-1 shrink-0"
                                    title="该结果没有 SEG-Y：图片剖面没有原始地震道，或旧版导出可重新导出生成"
                                  >
                                    <Download size={14} /> SEG-Y
                                  </span>
                                )}
                                <button
                                  onClick={() => setDeleteTarget(p)}
                                  className="text-red-600 hover:text-red-700 font-medium flex items-center gap-1 shrink-0"
                                >
                                  <Trash2 size={14} /> 删除
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))}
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
          <LayoutGrid size={40} className="mx-auto mb-3 text-slate-300" />
          <p>暂无导出的地震数据标注结果</p>
          <p className="text-xs mt-1">在「地震数据」页签进入标注或预览工作台，点工具栏「导出标注数据」即可生成 PNG + JSON（SEG-Y 来源另带 .sgy）</p>
        </div>
      )}

      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={() => !deleting && setDeleteTarget(null)}
        >
          <div className="bg-white rounded-xl shadow-2xl p-6 w-[440px] max-w-[90vw]" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-3">
              <div className="p-2 bg-red-50 rounded-lg text-red-600">
                <AlertCircle size={22} />
              </div>
              <div>
                <h3 className="text-lg font-bold text-slate-800">确认删除？</h3>
                <p className="text-sm text-slate-500 mt-1.5">
                  将删除「{deleteTarget.name}」的 PNG、JSON{deleteTarget.sgy ? ' 与 SEG-Y' : ''} 文件，<span className="text-red-600">不可恢复</span>
                  （不影响源数据集及其标注，可重新导出）。
                </p>
              </div>
            </div>
            <div className="mt-6 flex justify-end gap-3">
              <SecondaryButton onClick={() => setDeleteTarget(null)}>取消</SecondaryButton>
              <button
                onClick={() => void handleDelete()}
                disabled={deleting}
                className="px-4 py-2 rounded-lg text-sm font-medium text-white bg-red-600 hover:bg-red-700 flex items-center gap-1.5 disabled:opacity-50"
              >
                {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} 确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default SliceExportTab;
