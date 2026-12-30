// 切片数据预览（地震相标注导出对）：PNG 上叠加 GeoJSON mask。
// 视图用 SVG viewBox = 图片像素空间（<image> + 像素坐标几何），缩放/平移只改 viewBox，
// 几何不需要任何坐标换算；描边用 vector-effect 保持屏幕等宽。右侧 feature 清单：悬停高亮、点击定位。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Download, Image as ImageIcon, Loader2 } from 'lucide-react';
import { sfLabel } from '../../shared/seismicFacets';
import { fetchSliceExportJson, sliceFileUrl, type SliceExportPair } from '../../services/seismic';
import {
  axisRulerTicks,
  resolveExportScale,
  sectionTitle,
  sliceScaleText,
  type SliceExportFeature,
  type SliceExportJson,
} from '../annoGeoJson';
import { shapeColor } from '../palette';

const KIND_LABEL: Record<string, string> = { point: '点', line: '线', polygon: '面', roi: '完备区' };

/** 尺标条尺寸（像素）：左轴与工作台剖面一致，顶部横轴条高度取 26。 */
const AXIS_W = 56;
const AXIS_TOP = 26;

/** 坐标读数：整数就原样，小数保留 1 位。 */
const fmtCoord = (v: number): string => String(Number(v.toFixed(1)));

interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

const featureBBox = (f: SliceExportFeature): [number, number, number, number] | null => {
  const g = f.geometry;
  const pts: Array<[number, number]> =
    g.type === 'Point' ? [g.coordinates] : g.type === 'LineString' ? g.coordinates : g.coordinates[0] ?? [];
  if (!pts.length) return null;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

const pathOf = (pts: Array<[number, number]>, close: boolean): string =>
  pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join('') + (close ? 'Z' : '');

interface Props {
  pair: SliceExportPair;
  onClose: () => void;
}

export default function SliceExportViewer({ pair, onClose }: Props) {
  const [data, setData] = useState<SliceExportJson | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [vb, setVb] = useState<ViewBox | null>(null);
  const [hoverId, setHoverId] = useState<number | null>(null);
  const [svgSize, setSvgSize] = useState({ w: 800, h: 600 });
  /** 光标在图片用户坐标（像素）上的位置：尺标读数用。 */
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; vb: ViewBox } | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setErr(null);
    void fetchSliceExportJson(pair.json).then((d) => {
      if (!alive) return;
      if (!d) {
        setErr('JSON 读取失败或格式不合法，无法预览（仍可下载文件）');
        return;
      }
      setData(d);
      setVb({ x: 0, y: 0, w: d.metadata.width, h: d.metadata.height });
    });
    return () => {
      alive = false;
    };
  }, [pair.json]);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const apply = (): void => {
      const r = el.getBoundingClientRect();
      const w = Math.max(Math.floor(r.width), 100);
      const h = Math.max(Math.floor(r.height), 100);
      setSvgSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data]);

  // viewBox 单位 / 屏幕像素（meet 缩放取短边）；用于把点半径、字号换成屏幕等大
  const unit = useMemo(() => {
    if (!vb) return 1;
    return Math.max(vb.w / svgSize.w, vb.h / svgSize.h);
  }, [vb, svgSize]);

  /** 屏幕坐标 → viewBox 用户坐标（getScreenCTM 已含 meet 缩放与留白偏移）。 */
  const toUser = (clientX: number, clientY: number): [number, number] | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const pt = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    return [pt.x, pt.y];
  };

  const vbRef = useRef(vb);
  vbRef.current = vb;
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const cur = vbRef.current;
      if (!cur || !data) return;
      const p = toUser(e.clientX, e.clientY);
      if (!p) return;
      const f = e.deltaY > 0 ? 1.2 : 1 / 1.2;
      const w = cur.w * f;
      const h = cur.h * f;
      const maxW = data.metadata.width * 4;
      if (w < 8 || w > maxW) return;
      setVb({ x: p[0] - (p[0] - cur.x) * f, y: p[1] - (p[1] - cur.y) * f, w, h });
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const onMouseDown = (e: React.MouseEvent): void => {
    if (e.button !== 0 || !vb) return;
    drag.current = { x: e.clientX, y: e.clientY, vb };
  };
  const onMouseMove = (e: React.MouseEvent): void => {
    const p = toUser(e.clientX, e.clientY);
    if (p) setHoverPos({ x: p[0], y: p[1] });
    const d = drag.current;
    if (!d) return;
    // 屏幕位移 → viewBox 位移：按 meet 缩放比换算
    const scale = Math.min(svgSize.w / d.vb.w, svgSize.h / d.vb.h);
    setVb({ ...d.vb, x: d.vb.x - (e.clientX - d.x) / scale, y: d.vb.y - (e.clientY - d.y) / scale });
  };
  const endDrag = (): void => {
    drag.current = null;
  };
  const onMouseLeave = (): void => {
    drag.current = null;
    setHoverPos(null);
  };

  const fitAll = (): void => {
    if (data) setVb({ x: 0, y: 0, w: data.metadata.width, h: data.metadata.height });
  };
  const focusFeature = (f: SliceExportFeature): void => {
    const b = featureBBox(f);
    if (!b || !data) return;
    const pad = Math.max((b[2] - b[0]) * 0.3, (b[3] - b[1]) * 0.3, 20);
    const w = b[2] - b[0] + pad * 2;
    const h = b[3] - b[1] + pad * 2;
    // 保持与画布同宽高比，避免 meet 留白导致目标偏小
    const aspect = svgSize.w / svgSize.h;
    const fw = Math.max(w, h * aspect);
    const fh = Math.max(h, w / aspect);
    setVb({ x: (b[0] + b[2]) / 2 - fw / 2, y: (b[1] + b[3]) / 2 - fh / 2, w: fw, h: fh });
  };

  const download = (name: string): void => {
    const a = document.createElement('a');
    a.href = sliceFileUrl(name);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const m = data?.metadata;
  // 坐标尺度：v2 直接读 metadata.scale，v1 旧文件按端点值现算（同一公式），尺标照常显示
  const sc = useMemo(() => (m ? resolveExportScale(m) : null), [m]);
  const scaleText = sc ? sliceScaleText({ scale: sc }) : null;

  // meet 适配：用户坐标（图内像素）→ 绘图区屏幕坐标的缩放与留白
  const fit = useMemo(() => {
    if (!vb || !svgSize.w || !svgSize.h) return null;
    const s = Math.min(svgSize.w / vb.w, svgSize.h / vb.h);
    return { s, offX: (svgSize.w - vb.w * s) / 2, offY: (svgSize.h - vb.h * s) / 2 };
  }, [vb, svgSize]);

  const xRuler = useMemo(
    () =>
      sc && vb && fit
        ? axisRulerTicks(
            sc.x,
            { from: vb.x, span: vb.w },
            { scale: fit.s, offset: fit.offX },
            svgSize.w / 90,
            svgSize.w,
          )
        : [],
    [sc, vb, fit, svgSize.w],
  );
  const yRuler = useMemo(
    () =>
      sc && vb && fit
        ? axisRulerTicks(
            sc.y,
            { from: vb.y, span: vb.h },
            { scale: fit.s, offset: fit.offY },
            svgSize.h / 70,
            svgSize.h,
          )
        : [],
    [sc, vb, fit, svgSize.h],
  );

  // 光标读数（线号 / TWT）：只在图片范围内给值，留白处不显示
  const readout = useMemo(() => {
    if (!hoverPos || !sc || !m) return null;
    if (hoverPos.x < 0 || hoverPos.y < 0 || hoverPos.x > m.width || hoverPos.y > m.height) return null;
    return {
      x: sc.x.toValue.a * hoverPos.x + sc.x.toValue.b,
      y: sc.y.toValue.a * hoverPos.y + sc.y.toValue.b,
    };
  }, [hoverPos, sc, m]);

  return (
    <div className="annotation-shell fixed inset-0 z-50 bg-slate-50 flex flex-col">
      <div className="h-16 bg-white border-b border-slate-200 px-6 flex items-center gap-4 shrink-0">
        <button onClick={onClose} className="flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900">
          <ArrowLeft size={16} /> 退出预览
        </button>
        <div className="h-6 w-px bg-slate-200" />
        <h2 className="font-medium text-slate-800 truncate flex items-center gap-2 min-w-0">
          <ImageIcon size={15} className="text-slate-400 shrink-0" />
          预览：{pair.name}
        </h2>
        {m && (
          <>
            <span className="px-2 py-0.5 rounded-full text-xs bg-slate-100 text-slate-600 shrink-0" title={m.source}>
              来源 {m.source}
            </span>
            <span className="px-2 py-0.5 rounded-full text-xs bg-slate-100 text-slate-600 shrink-0">
              {sectionTitle(m.section, m.traceOrdered === true)}
            </span>
            <span className="px-2 py-0.5 rounded-full text-xs bg-slate-100 text-slate-600 shrink-0">
              {m.width}×{m.height} px
            </span>
            <span className="px-2 py-0.5 rounded-full text-xs bg-emerald-50 text-emerald-700 shrink-0">
              标注 {m.counts.total}（已确认 {m.counts.confirmed}）
            </span>
          </>
        )}
        <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-200 text-slate-600 shrink-0">只读</span>
        <div className="ml-auto flex items-center gap-3 shrink-0">
          <button type="button" onClick={() => download(pair.png)}
            className="text-sm text-slate-600 hover:text-slate-900 flex items-center gap-1">
            <Download size={14} /> PNG
          </button>
          <button type="button" onClick={() => download(pair.json)}
            className="text-sm text-slate-600 hover:text-slate-900 flex items-center gap-1">
            <Download size={14} /> JSON
          </button>
          {pair.sgy && (
            <button type="button" onClick={() => download(pair.sgy!)}
              className="text-sm text-slate-600 hover:text-slate-900 flex items-center gap-1"
              title="下载 2D 剖面 SEG-Y（原始振幅，大端 IBM 浮点）">
              <Download size={14} /> SEG-Y
            </button>
          )}
        </div>
      </div>

      <div className="flex min-h-0 bg-white" style={{ height: 'calc(100vh - 4rem)' }}>
        <div className="flex-1 min-w-0 flex flex-col">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 border-b border-stone-200 text-xs text-stone-600">
            {m ? (
              <>
                <span>横轴 {m.traceAxisLabel} {m.traceAxis[0]} → {m.traceAxis[1]}</span>
                <span>· 纵轴 {m.yAxisLabel} {m.yAxis[0]} → {m.yAxis[1]}</span>
                {scaleText && (
                  <span className="text-amber-700 bg-amber-50 border border-amber-100 rounded px-1.5 py-0.5" title="坐标尺度：每像素的线号/TWT 增量与采样间隔（v2 导出写入 metadata.scale；v1 旧文件按端点值现算）">
                    尺度 {scaleText}
                  </span>
                )}
                {sc?.sampleIntervalMs ? <span>· 采样间隔 {sc.sampleIntervalMs} ms</span> : null}
                {m.dataCols && m.dataRows && (m.dataCols !== m.width || m.dataRows !== m.height) && (
                  <span>· 数据网格 {m.dataCols} 道 × {m.dataRows} 采样</span>
                )}
                {m.pathColumns && <span>· 逐道 Inline/Xline {m.pathColumns.inline.length} 道</span>}
                {m.registration && <span>· 配准原图 {m.registration.registration.imgW}×{m.registration.registration.imgH} px</span>}
                <span className="text-stone-400">· {m.render}</span>
              </>
            ) : (
              <span className="text-stone-400">加载 JSON…</span>
            )}
            <button type="button" className="ml-auto rounded border border-stone-300 px-2.5 py-1 hover:bg-stone-100"
              onClick={fitAll}>Fit</button>
          </div>
          <div className="flex-1 min-h-0 relative overflow-hidden bg-stone-200">
            {err && (
              <div className="m-4 rounded bg-red-50 text-red-600 text-sm px-3 py-2 border border-red-200">{err}</div>
            )}
            {!err && !data && (
              <div className="flex items-center justify-center h-full text-stone-400 text-sm gap-2">
                <Loader2 size={16} className="animate-spin" /> 加载…
              </div>
            )}
            {data && vb && (
              <div className="absolute inset-0 flex">
                {/* 左轴：TWT 尺标（占位，与工作台剖面同一风格） */}
                {sc && (
                  <svg
                    className="block shrink-0 bg-white border-r border-stone-300"
                    width={AXIS_W}
                    height={svgSize.h}
                    aria-hidden
                  >
                    {yRuler.map((t) => (
                      <g key={`y${t.value}`}>
                        <line x1={AXIS_W - 8} y1={t.pos} x2={AXIS_W} y2={t.pos} stroke="#9a9a9a" />
                        {t.pos >= 9 && t.pos <= svgSize.h - 9 && (
                          <text
                            x={AXIS_W - 10}
                            y={t.pos}
                            dy="0.32em"
                            textAnchor="end"
                            className="fill-stone-500"
                            fontSize={10}
                          >
                            {t.label}
                          </text>
                        )}
                      </g>
                    ))}
                    <text
                      transform={`translate(12,${svgSize.h / 2}) rotate(-90)`}
                      textAnchor="middle"
                      className="fill-stone-500"
                      fontSize={11}
                    >
                      {sc.y.label} (ms)
                    </text>
                  </svg>
                )}
                <div className="relative flex-1 min-h-0">
                  <svg
                    ref={svgRef}
                    className="block w-full h-full cursor-grab active:cursor-grabbing select-none"
                    viewBox={`${vb.x} ${vb.y} ${vb.w} ${vb.h}`}
                    preserveAspectRatio="xMidYMid meet"
                    onMouseDown={onMouseDown}
                    onMouseMove={onMouseMove}
                    onMouseUp={endDrag}
                    onMouseLeave={onMouseLeave}
                  >
                    <image
                      href={sliceFileUrl(pair.png)}
                      x={0} y={0}
                      width={data.metadata.width} height={data.metadata.height}
                      preserveAspectRatio="none"
                      style={{ imageRendering: unit < 0.5 ? 'pixelated' : 'auto' }}
                    />
                    {data.features.map((f) => {
                      const color = shapeColor(f.id);
                      const hot = hoverId === f.id;
                      const g = f.geometry;
                      const label = f.properties.kind === 'roi' ? `完备区#${f.id}` : sfLabel(f.properties.facets ?? undefined);
                      if (g.type === 'Point') {
                        const [x, y] = g.coordinates;
                        return (
                          <g key={f.id}>
                            <circle cx={x} cy={y} r={(hot ? 7 : 5) * unit} fill={color} stroke="#fff" strokeWidth={1.5 * unit} />
                            {label && (
                              <text x={x + 7 * unit} y={y + 4 * unit} fontSize={11 * unit} fill={color}
                                stroke="#fff" strokeWidth={3 * unit} paintOrder="stroke">{label}</text>
                            )}
                          </g>
                        );
                      }
                      const closed = g.type === 'Polygon';
                      const pts = closed ? g.coordinates[0] ?? [] : g.coordinates;
                      if (!pts.length) return null;
                      const d = pathOf(pts, closed);
                      const isRoi = f.properties.kind === 'roi';
                      return (
                        <g key={f.id}>
                          {closed && !isRoi && (
                            <path d={d} fill={color} fillOpacity={hot ? 0.35 : 0.22} stroke="none" />
                          )}
                          <path d={d} fill="none" stroke="rgba(255,255,255,0.85)" strokeWidth={hot ? 6 : 5}
                            vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
                          <path d={d} fill="none" stroke={isRoi ? '#b8541a' : color} strokeWidth={hot ? 3.4 : 2.2}
                            strokeDasharray={isRoi ? '8 4' : undefined}
                            vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
                          {label && (
                            <text x={pts[0][0] + 4 * unit} y={pts[0][1] - 4 * unit} fontSize={11 * unit}
                              fill={isRoi ? '#b8541a' : color} stroke="#fff" strokeWidth={3 * unit} paintOrder="stroke">
                              {label}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                  {/* 顶部横轴：半透明白底条叠在图上（与工作台「顶轴」同款），刻度随缩放/平移重算 */}
                  {sc && (
                    <svg
                      className="absolute top-0 left-0 pointer-events-none"
                      width={svgSize.w}
                      height={AXIS_TOP}
                      aria-hidden
                    >
                      <rect x={0} y={0} width={svgSize.w} height={AXIS_TOP} fill="rgba(255,255,255,0.88)" />
                      <text x={6} y={AXIS_TOP - 8} className="fill-stone-500" fontSize={11}>
                        {sc.x.label} →
                      </text>
                      {xRuler.map((t) => (
                        <line key={`xt${t.value}`} x1={t.pos} y1={AXIS_TOP - 10} x2={t.pos} y2={AXIS_TOP} stroke="#9a9a9a" />
                      ))}
                      {xRuler
                        .filter((t) => t.pos > 104)
                        .map((t) => {
                          // 贴右边缘的刻度标签改为右对齐，避免文字被绘图区裁掉
                          const atEnd = t.pos > svgSize.w - 20;
                          return (
                            <text
                              key={`xl${t.value}`}
                              x={atEnd ? Math.min(t.pos, svgSize.w - 2) : t.pos}
                              y={AXIS_TOP - 13}
                              textAnchor={atEnd ? 'end' : 'middle'}
                              className="fill-stone-500"
                              fontSize={10}
                            >
                              {t.label}
                            </text>
                          );
                        })}
                    </svg>
                  )}
                  <div className="absolute bottom-2 left-2 rounded bg-stone-100/90 text-stone-600 text-[11px] px-2 py-1 pointer-events-none tabular-nums">
                    {readout && sc
                      ? `${sc.x.label} ${fmtCoord(readout.x)} · TWT ${fmtCoord(readout.y)} ms`
                      : '滚轮缩放 · 拖动平移 · 右侧列表点击定位'}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* feature 清单 */}
        <div className="w-80 shrink-0 border-l border-stone-200 bg-stone-50 flex flex-col min-h-0">
          <div className="px-3 py-2 border-b border-stone-200 text-xs font-medium text-stone-700">
            标注清单{data ? `（${data.features.length}）` : ''}
          </div>
          <ul className="flex-1 overflow-y-auto divide-y divide-stone-100 text-xs">
            {data?.features.map((f) => {
              const color = shapeColor(f.id);
              const p = f.properties;
              return (
                <li
                  key={f.id}
                  className={`px-3 py-2 cursor-pointer ${hoverId === f.id ? 'bg-amber-50' : 'hover:bg-white'}`}
                  onMouseEnter={() => setHoverId(f.id)}
                  onMouseLeave={() => setHoverId(null)}
                  onClick={() => focusFeature(f)}
                >
                  <div className="flex items-center gap-2">
                    <i className="inline-block w-3 h-3 rounded-sm shrink-0" style={{ background: p.kind === 'roi' ? '#b8541a' : color }} />
                    <span className="font-medium text-stone-700">#{f.id} {KIND_LABEL[p.kind] ?? p.kind}</span>
                    <span className={`ml-auto px-1.5 py-0.5 rounded text-[10px] ${
                      p.status === 'confirmed' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'
                    }`}>
                      {p.status === 'confirmed' ? '已确认' : '草稿'}
                    </span>
                  </div>
                  {p.facets && (
                    <div className="mt-0.5 text-stone-600 truncate" title={sfLabel(p.facets)}>{sfLabel(p.facets)}</div>
                  )}
                  <div className="mt-0.5 text-stone-400">
                    {p.certainty ? `把握度 ${p.certainty}` : ''}
                    {p.confidence != null ? ` · 置信 ${p.confidence}` : ''}
                    {` · ${p.sectionCoords.length} 点`}
                  </div>
                  {p.description && <div className="mt-0.5 text-stone-500 truncate" title={p.description}>{p.description}</div>}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
