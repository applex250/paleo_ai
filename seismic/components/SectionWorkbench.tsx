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
import type {
  CanvasTool,
  KmeansResult,
  SectionSel,
  SeismicAnnotation,
  SeismicInfo,
  SeismicPanelData,
} from '../types';
import { fetchKmeans, fetchSeismicBin, listSeismicAnnotations } from '../../services/seismic';
import MapPanel from './MapPanel';
import SectionCanvas from './SectionCanvas';
import Volume3D from './Volume3D';

interface WorkbenchProps {
  filename: string;
  info: SeismicInfo;
  /** edit=完整标注（默认）；view=只读预览（隐藏绘制工具，仅查看剖面/属性/无监督/3D）。 */
  mode?: 'edit' | 'view';
}

export default function SectionWorkbench({ filename, info, mode = 'edit' }: WorkbenchProps) {
  const [section, setSection] = useState<SectionSel>({
    kind: 'il',
    pos: Math.round((info.ilines[0] + info.ilines[1]) / 2),
  });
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
  const boxRef = useRef<HTMLDivElement>(null);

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
        // 属性切换不丢缩放：尺寸一致则保留原视窗
        setWin((w) => (w && w.c1 <= p.cols && w.r1 <= p.rows ? w : { c0: 0, c1: p.cols, r0: 0, r1: p.rows }));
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

  useEffect(() => {
    if (dim3) return;
    const el = boxRef.current;
    if (!el) return;
    const apply = (): void => setSize({ w: Math.max(el.clientWidth, 300), h: Math.max(el.clientHeight, 200) });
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

  if (dim3) {
    return (
      <div className="flex flex-col h-full min-h-0">
        <div className="flex items-center gap-2 px-3 py-2 border-b border-stone-200 bg-white">
          <div className="flex rounded overflow-hidden border border-stone-300 text-xs">
            <button type="button" className="px-3 py-1.5 bg-white hover:bg-stone-100"
              onClick={() => setDim3(false)}>二维剖面</button>
            <button type="button" className="px-3 py-1.5 bg-oil-red text-white">三维切片</button>
          </div>
          <span className="text-xs text-stone-500 truncate">{filename}</span>
        </div>
        <div className="flex-1 min-h-0">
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

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 工具栏 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-stone-200 bg-white text-xs">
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
        {section.kind === 'path' && (
          <span className="text-amber-700 bg-amber-50 rounded px-2 py-1">
            任意测线 · {section.points.length} 路径点{panel ? ` · ${panel.cols} 道` : ''}（在左侧地图重画）
          </span>
        )}
        {mode === 'edit' && (
          <div className="flex rounded overflow-hidden border border-stone-300">
            {(['view', 'point', 'line', 'polygon', 'roi'] as const).map((k) => (
              <button key={k} type="button" className={segBtn(tool === k)} onClick={() => setTool(k)}>
                {{ view: '查看', point: '点', line: '线', polygon: '面', roi: '完备区' }[k]}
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
            onClick={() => setWin({ c0: 0, c1: panel.cols, r0: 0, r1: panel.rows })}>Fit</button>
        )}
      </div>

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
      <div className="flex flex-1 min-h-0">
        <div className="w-[30%] min-w-[280px] max-w-[420px] border-r border-stone-200 bg-stone-50">
          <MapPanel
            ilines={info.ilines}
            xlines={info.xlines}
            section={section}
            setSection={setSection}
            crosshair={crosshair}
          />
        </div>
        <div className="flex-1 min-w-0 relative overflow-auto bg-white" ref={boxRef}>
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
