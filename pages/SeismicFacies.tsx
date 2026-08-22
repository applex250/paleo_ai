// 地震相可视化与标注页（docs/seismic-facies-plan.md §13）：
// 左列 SEG-Y 数据集列表（解析状态徽章 + 解析按钮/进度轮询）→ 进入剖面工作台
// （平面图 + 2D 剖面标注 / 3D 体切片视图）。数据来自「数据管理-地震数据」上传的 sgy。
import { useCallback, useEffect, useRef, useState } from 'react';
import { PageHeader, SurfaceCard, StatusBadge } from '../components/ui/OilUI';
import { apiFetch } from '../services/http';
import { getCubeStatus, getSeismicInfo, startParseCube, type CubeStatusResult } from '../services/seismic';
import type { SeismicInfo } from '../seismic/types';
import SectionWorkbench from '../seismic/components/SectionWorkbench';

interface FileRow {
  id: number;
  filename: string;
  name: string;
  ext: string;
  sizeText: string;
  date: string;
  project?: string;
}

const SEGY_EXTS = new Set(['sgy', 'segy', 'seg']);

type CubeState = 'none' | 'parsing' | 'ready' | 'error';

interface CubeView {
  state: CubeState;
  progress: number;
  error?: string | null;
}

const CUBE_BADGE: Record<CubeState, { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  none: { label: '未解析', tone: 'neutral' },
  parsing: { label: '解析中', tone: 'warning' },
  ready: { label: '已就绪', tone: 'success' },
  error: { label: '解析失败', tone: 'danger' },
};

const SeismicFacies: React.FC = () => {
  const [files, setFiles] = useState<FileRow[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [cubes, setCubes] = useState<Record<string, CubeView>>({});
  const [opening, setOpening] = useState<string | null>(null);
  const [info, setInfo] = useState<SeismicInfo | null>(null);
  const [triggered, setTriggered] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);

  const isSgy = (f: FileRow): boolean => SEGY_EXTS.has(f.ext);

  const loadList = useCallback(async (): Promise<void> => {
    try {
      const r = await apiFetch('/api/datasets?key=dizhen');
      const d = (await r.json()) as { files?: FileRow[]; error?: string };
      if (d.files) {
        setFiles(d.files.filter((f) => isSgy(f)));
        setLoadErr(null);
      } else {
        setLoadErr(d.error ?? '加载失败');
      }
    } catch {
      setLoadErr('网络错误，请重试');
    }
  }, []);

  // 拉取各文件解析状态；存在 parsing 时每 2s 轮询
  const refreshStatuses = useCallback(async (): Promise<boolean> => {
    if (!files) return false;
    let anyParsing = false;
    const next: Record<string, CubeView> = {};
    await Promise.all(
      files.map(async (f) => {
        const r: CubeStatusResult = await getCubeStatus(f.filename);
        next[f.filename] = {
          state: r.status ?? 'none',
          progress: r.progress ?? 0,
          error: r.error,
        };
        if (r.status === 'parsing') anyParsing = true;
      }),
    );
    setCubes(next);
    return anyParsing;
  }, [files]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (!files) return;
    let alive = true;
    const tick = async (): Promise<void> => {
      const anyParsing = await refreshStatuses();
      if (!alive) return;
      if (anyParsing) {
        pollRef.current = window.setTimeout(tick, 2000);
      } else {
        pollRef.current = null;
      }
    };
    void tick();
    return () => {
      alive = false;
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
  }, [files, refreshStatuses, triggered]);

  // 打开（或触发解析并等待就绪后打开）
  const open = async (f: FileRow): Promise<void> => {
    setTriggered(f.filename);
    const st = cubes[f.filename]?.state ?? 'none';
    let target = st;
    if (st === 'none' || st === 'error') {
      const r = await startParseCube(f.filename);
      if (!r.ok && r.error) {
        window.alert(r.error);
        setTriggered(null);
        return;
      }
      target = (r.status as CubeState) ?? 'parsing';
    }
    if (target === 'ready') {
      const info = await getSeismicInfo(f.filename);
      if (!info.info) {
        window.alert(info.error ?? '获取体信息失败');
        setTriggered(null);
        return;
      }
      setInfo(info.info);
      setOpening(f.filename);
      setTriggered(null);
      return;
    }
    // parsing：等轮询到 ready 再自动进入
    const waitReady = async (): Promise<void> => {
      for (let i = 0; i < 1500; i++) {
        await new Promise((res) => setTimeout(res, 2000));
        const r: CubeStatusResult = await getCubeStatus(f.filename);
        if (r.status === 'ready') {
          const info = await getSeismicInfo(f.filename);
          if (info.info) {
            setInfo(info.info);
            setOpening(f.filename);
          } else {
            window.alert(info.error ?? '获取体信息失败');
          }
          setTriggered(null);
          return;
        }
        if (r.status === 'error') {
          window.alert(`解析失败: ${r.error ?? '未知错误'}`);
          setTriggered(null);
          void refreshStatuses();
          return;
        }
      }
      setTriggered(null);
    };
    void waitReady();
  };

  const backToList = (): void => {
    setOpening(null);
    setInfo(null);
    void loadList();
  };

  return (
    <div className="p-6">
      <PageHeader
        title="地震相标注"
        subtitle="SEG-Y 剖面可视化（2D/3D）、多属性通道、无监督分类与矢量标注"
      />
      {opening && info ? (
        <SurfaceCard padded={false} className="overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2 border-b border-stone-200">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                className="rounded border border-stone-300 px-2.5 py-1 text-xs hover:bg-stone-100 shrink-0"
                onClick={backToList}
              >
                ← 返回列表
              </button>
              <span className="text-sm font-medium text-oil-deep truncate">{opening}</span>
              <span className="text-xs text-stone-500 shrink-0">
                IL {info.ilines[0]}–{info.ilines[1]} · XL {info.xlines[0]}–{info.xlines[1]} ·{' '}
                {info.n_samples} 采样 · {info.t_range_ms[0]}–{info.t_range_ms[1]} ms ·{' '}
                {info.format}
                {info.scatter ? ' · 散布体（缺道补零）' : ''}
              </span>
            </div>
          </div>
          <div className="h-[calc(100vh-230px)] min-h-[520px]">
            <SectionWorkbench filename={opening} info={info} />
          </div>
        </SurfaceCard>
      ) : (
        <SurfaceCard>
          <div className="flex items-center justify-between mb-3">
            <p className="text-sm text-stone-500">
              地震数据（.sgy/.segy）在「数据与样本管理 → 地震数据」上传；大文件为流式上传，解析为一次性后台任务。
            </p>
            <button
              type="button"
              className="rounded border border-stone-300 px-2.5 py-1 text-xs hover:bg-stone-100"
              onClick={() => void loadList()}
            >
              刷新
            </button>
          </div>
          {loadErr && <p className="text-sm text-red-600 mb-3">{loadErr}</p>}
          {!files && !loadErr && <p className="text-sm text-stone-400 py-8 text-center">加载中…</p>}
          {files && files.length === 0 && (
            <p className="text-sm text-stone-400 py-8 text-center">
              暂无 SEG-Y 数据，请先在「数据与样本管理 → 地震数据」上传 .sgy / .segy 文件
            </p>
          )}
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-stone-500 border-b border-stone-200">
                <th className="py-2 pr-3 font-medium">文件</th>
                <th className="py-2 pr-3 font-medium w-24">大小</th>
                <th className="py-2 pr-3 font-medium w-28">解析状态</th>
                <th className="py-2 pr-3 font-medium w-40">进度/说明</th>
                <th className="py-2 pr-3 font-medium w-24">操作</th>
              </tr>
            </thead>
            <tbody>
              {files?.map((f) => {
                const c = cubes[f.filename] ?? { state: 'none' as CubeState, progress: 0 };
                const badge = CUBE_BADGE[c.state];
                const busyThis = triggered === f.filename;
                return (
                  <tr key={f.filename} className="border-b border-stone-100 hover:bg-stone-50">
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-oil-deep truncate max-w-[380px]" title={f.filename}>
                        {f.filename}
                      </div>
                      {f.project && <div className="text-xs text-stone-400">项目：{f.project}</div>}
                    </td>
                    <td className="py-2.5 pr-3 text-stone-500">{f.sizeText}</td>
                    <td className="py-2.5 pr-3">
                      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                    </td>
                    <td className="py-2.5 pr-3 text-xs text-stone-500">
                      {c.state === 'parsing'
                        ? `${Math.round((c.progress ?? 0) * 100)}%${busyThis ? '，解析完成后自动进入…' : ''}`
                        : c.state === 'error'
                          ? <span className="text-red-500" title={c.error ?? ''}>{(c.error ?? '未知错误').slice(0, 40)}</span>
                          : c.state === 'ready'
                            ? '点击「打开」进入剖面工作台'
                            : '点击「解析」启动一次性体数据构建'}
                    </td>
                    <td className="py-2.5 pr-3">
                      <button
                        type="button"
                        disabled={c.state === 'parsing' || busyThis}
                        className="rounded bg-oil-red text-white px-3 py-1 text-xs hover:bg-oil-red-dark disabled:opacity-50"
                        onClick={() => void open(f)}
                      >
                        {c.state === 'ready' ? '打开' : busyThis ? '等待中…' : c.state === 'parsing' ? '解析中' : '解析'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </SurfaceCard>
      )}
    </div>
  );
};

export default SeismicFacies;
