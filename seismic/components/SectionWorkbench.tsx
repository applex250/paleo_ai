// 地震相工作台（docs/seismic-facies-plan.md §12，移植自 PaleolithoSystem SectionView.tsx）：
// 状态枢纽——剖面选择（il/xl/path）、属性通道、配色、K-means 分类与「圈相」预填、
// 标注工具切换、二维剖面 ↔ 三维体视图切换。左侧平面图 + 右侧主视图。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ATTR_LABELS,
  CMAP_LABELS,
  CMAP_SIGNED,
  CMAP_UNSIGNED,
  KM_PALETTE,
  defaultCmap,
} from '../colormaps';
import type { ViewWin } from '../geo';
import { sectionKey } from '../geo';
import type {
  CanvasTool,
  KmeansResult,
  SectionSel,
  SeismicAnnotation,
  SeismicInfo,
} from '../types';
import { fetchKmeans, fetchSeismicBin, listSeismicAnnotations } from '../../services/seismic';
import type { SeismicPanelData } from '../types';
import { exportSlicePair, renderSegySectionPng, RENDER_NOTE_SEGY, segyExportSize } from '../exportAnno';
import { parsePathColumns } from '../annoGeoJson';
import MapPanel from './MapPanel';
import SectionCanvas, { AXIS_LEFT, COLORBAR_W } from './SectionCanvas';
import Volume3D from './Volume3D';

/**
 * 有效数据行范围 [r0, r1)（半开，与 ViewWin 同单位）：按行扫描振幅，裁掉首尾
 * 静噪段（海水量 / 顶部mute 的零振幅在发散色标下显示为大片灰色"空条"）。
 * 全零面板回退全量。初始视窗与 Fit 都用它，让剖面铺满画布（对齐单井预览观感）。
 */
const liveRowRange = (p: SeismicPanelData): [number, number] => {
  const { data, rows, cols } = p;
  let maxAbs = 0;
  for (let i = 0; i < data.length; i++) {
    const a = Math.abs(data[i]);
    if (a > maxAbs) maxAbs = a;
  }
  if (maxAbs === 0) return [0, rows];
  const threshold = maxAbs * 1e-3;
  const rowMax = (r: number): number => {
    let m = 0;
    const base = r * cols;
    for (let c = 0; c < cols; c++) {
      const a = Math.abs(data[base + c]);
      if (a > m) m = a;
    }
    return m;
  };
  let r0 = 0;
  let r1 = rows - 1;
  while (r0 < r1 && rowMax(r0) <= threshold) r0++;
  while (r1 > r0 && rowMax(r1) <= threshold) r1--;
  return [r0, Math.min(r1 + 1, rows)];
};

/** 二维单测线：nIl/nXl 有一轴只有一个值（含无 Inline/Crossline 时的道序回退）。 */
const isSingleLineInfo = (info: SeismicInfo): boolean =>
  info.dimension === '2d' ||
  info.ilines[0] === info.ilines[1] ||
  info.xlines[0] === info.xlines[1];

/** 初始剖面：二维线若沿 inline 方向展开（Xline 固定），要选 Xline 剖面才能看到整条线。 */
const initialSectionFor = (info: SeismicInfo): SectionSel => {
  const ilFixed = info.ilines[0] === info.ilines[1];
  const xlFixed = info.xlines[0] === info.xlines[1];
  if (isSingleLineInfo(info)) {
    if (xlFixed && !ilFixed) return { kind: 'xl', pos: info.xlines[0] };
    if (ilFixed) return { kind: 'il', pos: info.ilines[0] };
  }
  return { kind: 'il', pos: Math.round((info.ilines[0] + info.ilines[1]) / 2) };
};

interface WorkbenchProps {
  filename: string;
  info: SeismicInfo;
  /** edit=完整标注（默认）；view=只读预览（隐藏绘制工具，仅查看剖面/属性/无监督/3D）。 */
  mode?: 'edit' | 'view';
  /** 数据集归属项目：标注数据导出到「切片数据」时的归属（缺失则不可导出）。 */
  project?: string;
}

export default function SectionWorkbench({ filename, info, mode = 'edit', project }: WorkbenchProps) {
  const singleLine = isSingleLineInfo(info);
  const [section, setSection] = useState<SectionSel>(() => initialSectionFor(info));
  const [panel, setPanel] = useState<SeismicPanelData | null>(null);
  const [cols, setCols] = useState<Array<[number, number]> | null>(null);
  const [win, setWin] = useState<ViewWin | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [posText, setPosText] = useState('');
  const [tool, setTool] = useState<CanvasTool>('view');
  const [dim3, setDim3] = useState(false);
  const [attrCh, setAttrCh] = useState('raw');
  const [cmap, setCmap] = useState<string | undefined>(undefined);
  const [attrBusy, setAttrBusy] = useState(false);
  const [km, setKm] = useState<KmeansResult | null>(null);
  const [kmK, setKmK] = useState(5);
  const [kmBusy, setKmBusy] = useState(false);
  const [prefillSf, setPrefillSf] = useState<Record<string, string> | undefined>(undefined);
  const [crosshair, setCrosshair] = useState<{ il: number; xl: number } | null>(null);
  const [annotations, setAnnotations] = useState<SeismicAnnotation[]>([]);
  const [exportBusy, setExportBusy] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const noticeTimer = useRef<number | null>(null);

  const sectionParams = useMemo(
    () =>
      section.kind === 'path'
        ? `points=${section.points.map((p) => p.join(',')).join(';')}`
        : `${section.kind}=${section.pos}`,
    [section],
  );

  const reloadAnnotations = (): void => {
    void listSeismicAnnotations(filename).then((r) => {
      if (r.ok || r.rows) setAnnotations(r.rows ?? []);
    });
  };
  useEffect(() => {
    reloadAnnotations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filename]);

  // 剖面/属性数据获取（属性切换保留旧图直至新数据到达，不闪断）
  useEffect(() => {
    if (!section) return;
    let alive = true;
    setError(null);
    setAttrBusy(true);
    const q = `name=${encodeURIComponent(filename)}`;
    const url =
      section.kind === 'path'
        ? `/api/seismic/path_section.bin?${q}&points=${section.points.map((p) => p.join(',')).join(';')}&attr=${attrCh}`
        : `/api/seismic/section.bin?${q}&${section.kind}=${section.pos}&attr=${attrCh}`;
    if (section.kind !== 'path') setPosText(String(section.pos));
    fetchSeismicBin(url)
      .then((p) => {
        if (!alive) return;
        setPanel(p);
        // 属性切换不丢缩放：尺寸一致则保留原视窗；新剖面初始铺满有效数据段（裁静噪）
        setWin((w) => {
          if (w && w.c1 <= p.cols && w.r1 <= p.rows) return w;
          const [r0, r1] = liveRowRange(p);
          return { c0: 0, c1: p.cols, r0, r1 };
        });
        const hIl = p.headers.get('X-Cols-Il');
        const hXl = p.headers.get('X-Cols-Xl');
        if (hIl && hXl) {
          const ils = hIl.split(',').map(Number);
          const xls = hXl.split(',').map(Number);
          setCols(ils.map((v, i) => [v, xls[i]]));
        }
      })
      .catch((e) => {
        if (alive) setError(String(e));
      })
      .finally(() => {
        if (alive) setAttrBusy(false);
      });
    return () => {
      alive = false;
    };
  }, [section, attrCh, filename]);

  // 换剖面：重置工具/聚类/预填
  useEffect(() => {
    setTool('view');
    setKm(null);
    setPrefillSf(undefined);
    setPanel(null);
    setCols(null);
    setWin(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section.kind, section.kind === 'path' ? JSON.stringify(section.points) : section.pos, filename]);

  // signed↔unsigned 属性切换时，配色不适用则回默认
  useEffect(() => {
    if (!panel || !cmap) return;
    const valid = panel.signed ? CMAP_SIGNED : CMAP_UNSIGNED;
    if (!(valid as readonly string[]).includes(cmap)) setCmap(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panel?.signed]);

  const runKmeans = (): void => {
    if (kmBusy) return;
    setKmBusy(true);
    fetchKmeans(filename, sectionParams, kmK)
      .then(setKm)
      .catch((e) => setError(String(e)))
      .finally(() => setKmBusy(false));
  };

  // 当前剖面的标注数（导出按钮可用性）
  const curCount = useMemo(
    () => annotations.filter((a) => sectionKey(a.section) === sectionKey(section)).length,
    [annotations, section],
  );

  const showNotice = (n: { type: 'success' | 'error'; text: string }): void => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setNotice(n);
    noticeTimer.current = window.setTimeout(() => setNotice(null), n.type === 'error' ? 8000 : 5000);
  };

  // 标注数据导出：当前剖面完整 PNG（原始振幅灰阶，按工作台显示比例渲染）+ GeoJSON mask
  // 成对存入「切片数据」
  const exportCurrent = async (): Promise<void> => {
    if (exportBusy) return;
    setExportBusy(true);
    try {
      // 与 SectionCanvas 同一绘图区尺寸：容器宽 − 左轴 − 色标；导出图形状 = 「Fit」后所见
      const plot = { w: size.w - AXIS_LEFT - COLORBAR_W, h: size.h };
      const { blob, panel: rawPanel, imageSize } = await renderSegySectionPng(filename, section, (p) =>
        segyExportSize(p, plot),
      );
      const r = await exportSlicePair({
        source: filename,
        sourceFormat: 'segy',
        project: project ?? '',
        sel: section,
        panel: rawPanel,
        pngBlob: blob,
        imageSize,
        annotations,
        // 任意测线剖面：逐道 (Inline, Xline) 一并导出（道序号 → 实际线号的地图坐标溯源）
        pathColumns: parsePathColumns(rawPanel.headers),
        // 二维无 Inline/Crossline 道头：JSON 横轴用道号，配对 SEG-Y 的 IL/XL 清零
        traceOrdered: rawPanel.headers.get('X-Trace-Ordered') === '1',
        render: RENDER_NOTE_SEGY,
      });
      showNotice(
        r.ok
          ? {
              type: 'success',
              text: `已导出到「地震数据标注结果」：${r.baseName}.png（${imageSize.width}×${imageSize.height}）+ .json${r.sgy ? ' + .sgy' : ''}（${r.count} 条标注）`,
            }
          : { type: 'error', text: `导出失败：${r.error ?? '未知错误'}` },
      );
    } catch (e) {
      showNotice({ type: 'error', text: `导出失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setExportBusy(false);
    }
  };

  useEffect(() => {
    if (dim3) return;
    const el = boxRef.current;
    if (!el) return;
    // 抖动修复：地板取整保证内容 ≤ 容器（高 DPI 分数像素下 clientWidth 的四舍五入
    // 会让"精确等大"的内容溢出 0.x px，触发 overflow 滚动条与 RO 的出现/消失振荡）；
    // 值未变化时不落状态，消除 RO 连发引发的无谓整幅重画。
    const apply = (): void => {
      const rect = el.getBoundingClientRect();
      const w = Math.max(Math.floor(rect.width), 300);
      const h = Math.max(Math.floor(rect.height), 200);
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [dim3]);

  const clampPos = (kind: 'il' | 'xl', pos: number): number => {
    const [lo, hi] = kind === 'il' ? info.ilines : info.xlines;
    return Math.min(Math.max(pos, lo), hi);
  };

  const commitPos = (): void => {
    if (section.kind === 'path') return;
    const n = Number(posText);
    if (!Number.isFinite(n)) {
      setPosText(String(section.pos));
      return;
    }
    const clamped = clampPos(section.kind, Math.round(n));
    setPosText(String(clamped));
    if (section.kind === 'il' || section.kind === 'xl') {
      if (clamped !== section.pos) setSection({ kind: section.kind, pos: clamped });
    }
  };

  if (dim3 && !singleLine) {
    return (
      <div className="flex-1 flex flex-col min-h-0">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-stone-200 bg-white">
          <div className="flex rounded overflow-hidden border border-stone-300 text-xs">
            <button type="button" className="px-3 py-1.5 bg-white hover:bg-stone-100"
              onClick={() => setDim3(false)}>二维剖面</button>
            <button type="button" className="px-3 py-1.5 bg-oil-red text-white">三维切片</button>
          </div>
          <span className="text-xs text-stone-500 truncate">{filename}</span>
        </div>
        <div className="flex-1 min-h-0 flex flex-col">
          <Volume3D
            name={filename}
            info={info}
            initial={section.kind !== 'path'
              ? section.kind === 'il'
                ? { il: section.pos }
                : { xl: section.pos }
              : undefined}
            pathPts={section.kind === 'path' ? section.points : null}
          />
        </div>
      </div>
    );
  }

  const segBtn = (active: boolean): string =>
    `px-2.5 py-1 text-xs ${active ? 'bg-oil-red text-white' : 'bg-white hover:bg-stone-100 text-stone-600'}`;

  // 根节点 flex-1：作为抽屉内容区（显式 calc 高度 + flex 容器）的子项拉伸铺满；
  // 白底兜底，任何内部空隙呈白边而非灰底。
  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white">
      {/* 工具栏 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-stone-200 bg-white text-xs">
        {singleLine ? (
          <span
            className="rounded border border-stone-300 bg-stone-50 px-2.5 py-1 text-stone-700"
            title={
              info.traceOrdered
                ? '道头没有可用的 Inline/Crossline，横向按物理道序显示'
                : '该文件只有一条测线，仅显示这条二维剖面'
            }
          >
            二维单测线
            {info.traceOrdered
              ? ` · 道号 1–${info.n_traces}`
              : section.kind !== 'path'
                ? ` · ${section.kind === 'il' ? 'IL' : 'XL'} ${section.pos}`
                : ''}
          </span>
        ) : (
          <>
            <div className="flex rounded overflow-hidden border border-stone-300">
              <button type="button" className={segBtn(true)}>二维剖面</button>
              <button type="button" className={segBtn(false)} onClick={() => setDim3(true)}>三维切片</button>
            </div>
            {section.kind !== 'path' && (
              <>
                <div className="flex rounded overflow-hidden border border-stone-300">
                  <button type="button" className={segBtn(section.kind === 'il')}
                    onClick={() => setSection({ kind: 'il', pos: clampPos('il', section.pos) })}>主测线</button>
                  <button type="button" className={segBtn(section.kind === 'xl')}
                    onClick={() => setSection({ kind: 'xl', pos: clampPos('xl', section.pos) })}>联络测线</button>
                </div>
                <label className="flex items-center gap-1 text-stone-600">
                  {section.kind === 'il' ? 'IL' : 'XL'}
                  <input type="number" className="w-20 rounded border border-stone-300 px-1.5 py-1" value={posText}
                    onChange={(e) => setPosText(e.target.value)} onBlur={commitPos}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    }} />
                </label>
              </>
            )}
          </>
        )}
        {!singleLine && section.kind === 'path' && (
          <span className="text-amber-700 bg-amber-50 rounded px-2 py-1">
            任意测线 · {section.points.length} 路径点{panel ? ` · ${panel.cols} 道` : ''}（在左侧地图重画）
          </span>
        )}
        {mode === 'edit' && (
          <div className="flex rounded overflow-hidden border border-stone-300">
            {(['view', 'edit', 'point', 'line', 'polygon', 'roi'] as const).map((k) => (
              <button key={k} type="button" className={segBtn(tool === k)} onClick={() => setTool(k)}>
                {{ view: '查看', edit: '编辑', point: '点', line: '线', polygon: '面', roi: '完备区' }[k]}
              </button>
            ))}
          </div>
        )}
        <label className="flex items-center gap-1 text-stone-600">
          显示
          <select className="rounded border border-stone-300 px-1.5 py-1" value={attrCh}
            onChange={(e) => setAttrCh(e.target.value)}>
            {Object.entries(ATTR_LABELS).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </label>
        {panel && (
          <select className="rounded border border-stone-300 px-1.5 py-1" title="配色"
            value={cmap ?? defaultCmap(panel.signed)} onChange={(e) => setCmap(e.target.value)}>
            {(panel.signed ? CMAP_SIGNED : CMAP_UNSIGNED).map((c) => (
              <option key={c} value={c}>{CMAP_LABELS[c]}</option>
            ))}
          </select>
        )}
        {attrBusy && <span className="text-oil-gold">加载…</span>}
        <label className="flex items-center gap-1 text-stone-600">
          K
          <select className="rounded border border-stone-300 px-1.5 py-1" value={kmK}
            onChange={(e) => setKmK(Number(e.target.value))}>
            {[4, 5, 6, 7, 8].map((n) => (
              <option key={n} value={n}>{n}</option>
            ))}
          </select>
        </label>
        <button type="button" disabled={kmBusy || !panel}
          className="rounded bg-oil-deep text-white px-2.5 py-1 hover:bg-stone-800 disabled:opacity-50"
          onClick={runKmeans}>
          {kmBusy ? '分类中…' : km ? '重跑无监督' : '无监督分类'}
        </button>
        {km && (
          <button type="button" className="rounded border border-stone-300 px-2.5 py-1 hover:bg-stone-100"
            onClick={() => setKm(null)}>清除类别</button>
        )}
        {panel && win && (
          <button type="button" className="rounded border border-stone-300 px-2.5 py-1 hover:bg-stone-100"
            onClick={() => {
              const [r0, r1] = liveRowRange(panel);
              setWin({ c0: 0, c1: panel.cols, r0, r1 });
            }}>Fit</button>
        )}
        <button
          type="button"
          disabled={exportBusy || curCount === 0 || !project}
          className="rounded bg-oil-deep text-white px-2.5 py-1 hover:bg-stone-800 disabled:opacity-50 disabled:cursor-not-allowed ml-auto"
          title={
            !project
              ? '该数据集没有项目归属，无法导出'
              : curCount === 0
                ? '当前剖面没有标注'
                : '导出当前剖面：PNG（原始振幅灰阶）+ GeoJSON mask，成对存入「地震数据标注结果」'
          }
          onClick={() => void exportCurrent()}
        >
          {exportBusy ? '导出中…' : `导出标注数据${curCount ? `（${curCount}）` : ''}`}
        </button>
      </div>

      {notice && (
        <div
          className={`px-3 py-1.5 text-xs border-b ${
            notice.type === 'success'
              ? 'bg-green-50 text-green-700 border-green-100'
              : 'bg-red-50 text-red-700 border-red-100'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* K-means 图例（含圈相按钮） */}
      {km && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 border-b border-stone-200 bg-amber-50/60 text-[11px] text-stone-600">
          <span className="font-medium text-stone-700">
            无监督 K={km.k}（振幅+瞬时属性+连续性聚类）· 点「圈相」按类建议预填观察属性
          </span>
          {km.stats.map((s) => {
            const [r, g, b] = KM_PALETTE[s.cls % KM_PALETTE.length];
            const pct = ((s.pixels / (km.rows * km.cols)) * 100).toFixed(0);
            return (
              <span key={s.cls} className="inline-flex items-center gap-1">
                <i className="inline-block w-3 h-3 rounded-sm" style={{ background: `rgb(${r},${g},${b})` }} />
                类 {s.cls + 1} {pct}% · {s.suggest.amplitude}·{s.suggest.continuity}·{s.suggest.frequency}
                {mode === 'edit' && (
                  <button type="button"
                    className="text-oil-red hover:underline font-medium"
                    onClick={() => {
                      setPrefillSf({ ...s.suggest });
                      setTool('polygon');
                    }}>圈相</button>
                )}
              </span>
            );
          })}
        </div>
      )}

      {/* 主区：左平面图 + 右剖面 */}
      <div className="flex flex-1 min-h-0 bg-white">
        {!singleLine && (
          <div className="w-[30%] min-w-[280px] max-w-[420px] border-r border-stone-200 bg-stone-50 flex flex-col">
            <MapPanel
              ilines={info.ilines}
              xlines={info.xlines}
              section={section}
              setSection={setSection}
              crosshair={crosshair}
            />
          </div>
        )}
        <div className="flex-1 min-w-0 relative overflow-hidden bg-white" ref={boxRef}>
          {/* overflow-hidden：画布自适应容器并自带平移/缩放，页面滚动条只会与
              ResizeObserver 形成出现/消失振荡（窗口模式下不停抖动的根源）。 */}
          {error && <div className="m-4 rounded bg-red-50 text-red-600 text-sm px-3 py-2 border border-red-200">{error}</div>}
          {!error && (!section || !panel || !win) && (
            <div className="flex items-center justify-center h-full text-stone-400 text-sm">
              加载剖面…（任意测线：在左侧地图点「任意测线」画路径）
            </div>
          )}
          {!error && section && panel && win && (
            <SectionCanvas
              filename={filename}
              panel={panel}
              sel={section}
              cols={cols}
              tool={mode === 'view' ? 'view' : tool}
              km={km}
              cmap={cmap}
              size={size}
              win={win}
              setWin={setWin}
              annotations={annotations}
              onAnnotationsChanged={reloadAnnotations}
              prefillSf={mode === 'view' ? undefined : prefillSf}
              traceOrdered={info.traceOrdered}
              onToolDone={() => {
                setTool('view');
                setPrefillSf(undefined);
              }}
              readOnly={mode === 'view'}
              onCrosshair={(ch) => setCrosshair(ch ? { il: ch.il, xl: ch.xl } : null)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
