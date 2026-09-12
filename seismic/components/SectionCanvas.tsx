// 2D 剖面画布（docs/seismic-facies-plan.md §12，移植自 PaleolithoSystem SectionView.tsx
// 的 SectionPlot）：DPR 感知 canvas drawImage 视窗裁剪 + SVG overlay（标注形状/十字线/轴刻度）。
// 交互：滚轮光标锚定缩放、查看模式拖拽平移、点/线/多边形（双击完成）/完备区（两点）标注绘制，
// K-means 类别图半透明叠加。texel-center 坐标契约见 seismic/geo.ts。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ampAt, ATTR_LABELS, defaultCmap, renderLabelsToCanvas, renderToCanvas } from '../colormaps';
import { clampTrace, makePanelGeom, niceTicks, sectionKey, type ViewWin } from '../geo';
import { sfLabel } from '../../shared/seismicFacets';
import type {
  CanvasTool,
  KmeansResult,
  SectionSel,
  SeismicAnnotation,
  SeismicPanelData,
  ShapeTool,
} from '../types';
import {
  createSeismicAnnotation,
  deleteSeismicAnnotation,
} from '../../services/seismic';
import Colorbar, { fmtAttrVal } from './Colorbar';
import SectionAttrPanel from './SectionAttrPanel';

const AXIS_LEFT = 56;
const AXIS_TOP = 40;

/** 标注形状配色（8 色循环，按 id）。 */
const SHAPE_PALETTE = [
  '#e69f00', '#56b4e9', '#009e73', '#cc79a7',
  '#d55e00', '#0072b2', '#b8a000', '#66a6ff',
];

interface SectionCanvasProps {
  filename: string;
  panel: SeismicPanelData;
  sel: SectionSel;
  cols: Array<[number, number]> | null; // path 剖面每列 (il, xl)
  tool: CanvasTool;
  km: KmeansResult | null;
  cmap?: string;
  size: { w: number; h: number };
  win: ViewWin;
  setWin: (w: ViewWin) => void;
  annotations: SeismicAnnotation[];
  onAnnotationsChanged: () => void;
  prefillSf?: Record<string, string>;
  onToolDone: () => void;
  /** 只读预览：已存形状不可点击编辑、不弹标注面板。 */
  readOnly?: boolean;
  /** 十字线投影到平面图（il/xl/twt）；null = 移出。 */
  onCrosshair?: (ch: { il: number; xl: number; twt: number } | null) => void;
}

export default function SectionCanvas(props: SectionCanvasProps) {
  const {
    filename, panel, sel, cols, tool, km, cmap, size, win, setWin,
    annotations, onAnnotationsChanged, prefillSf, onToolDone, onCrosshair, readOnly,
  } = props;
  const [cursor, setCursor] = useState<{ col: number; row: number } | null>(null);
  const [draft, setDraft] = useState<Array<[number, number]>>([]);
  const [attr, setAttr] = useState<{ pts: Array<[number, number]>; tool: ShapeTool; editing: SeismicAnnotation | null } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ x: number; y: number; win: ViewWin } | null>(null);
  const src = useMemo(() => renderToCanvas(panel, cmap), [panel, cmap]);
  const kmSrc = useMemo(() => (km ? renderLabelsToCanvas(km) : null), [km]);

  const plotW = size.w - AXIS_LEFT - 74;
  // 剖面铺满整个容器高度：横轴（标题+道号刻度）不再占用独立的 40px 预留条，
  // 改为叠加绘制在剖面上方（半透明白底），对齐单井预览的满幅观感。
  const plotH = size.h;
  const isPath = sel.kind === 'path';
  const geom = useMemo(() => makePanelGeom(panel, win, plotW, plotH), [panel, win, plotW, plotH]);
  const { colToTrace, traceToCol, rowToMs, msToRow, colToPx, rowToPx, pxToCol, pxToRow } = geom;

  const shapes = useMemo(
    () => annotations.filter((a) => sectionKey(a.section) === sectionKey(sel)),
    [annotations, sel],
  );

  useEffect(() => {
    setDraft([]);
    setAttr(null);
  }, [sectionKey(sel)]);

  // 位图绘制：DPR 感知，位图按物理像素分配、变换归一到 CSS 像素
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(plotW * dpr);
    cv.height = Math.round(plotH * dpr);
    cv.style.width = `${plotW}px`;
    cv.style.height = `${plotH}px`;
    const ctx = cv.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.clearRect(0, 0, plotW, plotH);
    ctx.drawImage(src, win.c0, win.r0, win.c1 - win.c0, win.r1 - win.r0, 0, 0, plotW, plotH);
    if (kmSrc && kmSrc.width === panel.cols && kmSrc.height === panel.rows) {
      ctx.globalAlpha = 0.38;
      ctx.imageSmoothingEnabled = false; // 类别图保持硬边界
      ctx.drawImage(kmSrc, win.c0, win.r0, win.c1 - win.c0, win.r1 - win.r0, 0, 0, plotW, plotH);
      ctx.globalAlpha = 1;
      ctx.imageSmoothingEnabled = true;
    }
  }, [src, kmSrc, panel, win, plotW, plotH]);

  // 滚轮以光标为锚缩放
  const zoomRef = useRef({ win, panel });
  zoomRef.current = { win, panel };
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const { win: w, panel: p } = zoomRef.current;
      const rect = cv.getBoundingClientRect();
      const cx = w.c0 + ((e.clientX - rect.left) / rect.width) * (w.c1 - w.c0);
      const cy = w.r0 + ((e.clientY - rect.top) / rect.height) * (w.r1 - w.r0);
      const f = e.deltaY > 0 ? 1.2 : 1 / 1.2;
      let c0 = cx - (cx - w.c0) * f;
      let c1 = cx + (w.c1 - cx) * f;
      let r0 = cy - (cy - w.r0) * f;
      let r1 = cy + (w.r1 - cy) * f;
      c0 = Math.max(0, c0);
      c1 = Math.min(p.cols, c1);
      r0 = Math.max(0, r0);
      r1 = Math.min(p.rows, r1);
      if (c1 - c0 > 10 && r1 - r0 > 10) setWin({ c0, c1, r0, r1 });
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 事件坐标 → 存储坐标 [traceX, twt]（traceX：线号或 path 道序号，twt 1 位小数）。 */
  const dataPt = (e: React.MouseEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const col = pxToCol(e.clientX - rect.left);
    const row = pxToRow(e.clientY - rect.top);
    return [isPath ? Math.round(col - 0.5) : Math.round(colToTrace(col)), Math.round(rowToMs(row) * 10) / 10];
  };

  const onClick = async (e: React.MouseEvent): Promise<void> => {
    if (tool === 'view') return;
    const pt = dataPt(e);
    if (tool === 'point') {
      setAttr({ pts: [pt], tool: 'point', editing: null });
      setDraft([]);
    } else if (tool === 'roi') {
      if (draft.length === 0) {
        setDraft([pt]);
      } else {
        // 两个对角点即成完备区，无需属性
        const r = await createSeismicAnnotation({
          name: filename,
          kind: 'roi',
          section: sel,
          pts: [draft[0], pt],
        });
        if (!r.ok) window.alert(r.error ?? '保存失败');
        setDraft([]);
        onToolDone();
        onAnnotationsChanged();
      }
    } else {
      setDraft((d) => [...d, pt]);
    }
  };

  const onDblClick = (e: React.MouseEvent): void => {
    if (tool !== 'line' && tool !== 'polygon') return;
    e.preventDefault();
    if (draft.length >= (tool === 'polygon' ? 3 : 2)) {
      setAttr({ pts: draft, tool, editing: null });
    }
    setDraft([]);
  };

  const onMouseDown = (e: React.MouseEvent): void => {
    if (tool !== 'view') return;
    drag.current = { x: e.clientX, y: e.clientY, win };
  };

  const onMouseMove = (e: React.MouseEvent): void => {
    const rect = canvasRef.current!.getBoundingClientRect();
    if (drag.current) {
      const dc = ((drag.current.x - e.clientX) / plotW) * (drag.current.win.c1 - drag.current.win.c0);
      const dr = ((drag.current.y - e.clientY) / plotH) * (drag.current.win.r1 - drag.current.win.r0);
      let { c0, r0 } = drag.current.win;
      const w = drag.current.win.c1 - drag.current.win.c0;
      const h = drag.current.win.r1 - drag.current.win.r0;
      c0 = Math.min(Math.max(0, c0 + dc), panel.cols - w);
      r0 = Math.min(Math.max(0, r0 + dr), panel.rows - h);
      setWin({ c0, c1: c0 + w, r0, r1: r0 + h });
      return;
    }
    const col = pxToCol(e.clientX - rect.left);
    const row = pxToRow(e.clientY - rect.top);
    setCursor({ col, row });
    let il: number;
    let xl: number;
    if (isPath && cols) {
      const ci = Math.min(Math.max(Math.round(col - 0.5), 0), cols.length - 1);
      [il, xl] = cols[ci];
    } else {
      const trace = clampTrace(Math.round(colToTrace(col)), panel);
      const pos = (sel as { pos: number }).pos;
      il = sel.kind === 'il' ? pos : trace;
      xl = sel.kind === 'il' ? trace : pos;
    }
    onCrosshair?.({ il, xl, twt: rowToMs(row) });
  };
  const endDrag = (): void => {
    drag.current = null;
  };

  // HUD 文本
  const hudText = (() => {
    if (!cursor) return '';
    const ms = rowToMs(cursor.row);
    const amp = ampAt(panel, Math.floor(cursor.row), Math.floor(cursor.col));
    let loc: string;
    if (isPath && cols) {
      const ci = Math.min(Math.max(Math.round(cursor.col - 0.5), 0), cols.length - 1);
      loc = `IL ${cols[ci][0]} / XL ${cols[ci][1]}`;
    } else {
      loc = `${sel.kind === 'il' ? 'XL' : 'IL'} ${clampTrace(Math.round(colToTrace(cursor.col)), panel)}`;
    }
    const vLabel = ATTR_LABELS[panel.attr] ?? '振幅';
    const vText =
      amp === null
        ? ''
        : panel.attr === 'cont'
          ? ` · ${vLabel} ${amp.toFixed(2)}`
          : panel.attr === 'freq'
            ? ` · ${vLabel} ${amp.toFixed(1)} Hz`
            : panel.attr === 'lnfreq'
              ? ` · ${vLabel} ${amp.toFixed(2)} ln(Hz)`
              : panel.attr === 'bwid' || panel.attr === 'sweet'
                ? ` · ${vLabel} ${fmtAttrVal(amp)}`
                : ` · ${vLabel} ${amp.toFixed(0)}`;
    let kmText = '';
    if (km) {
      const r = Math.floor(cursor.row);
      const c = Math.floor(cursor.col);
      if (r >= 0 && r < km.rows && c >= 0 && c < km.cols) {
        kmText = ` · 类 ${km.labels[r * km.cols + c] + 1}`;
      }
    }
    return `${loc} · TWT ${ms.toFixed(0)} ms${vText}${kmText}`;
  })();

  /** 存储坐标 → 像素。 */
  const toPx = (pt: [number, number]): [number, number] => [
    colToPx(isPath ? pt[0] + 0.5 : traceToCol(pt[0])),
    rowToPx(msToRow(pt[1])),
  ];

  const traceTicks = niceTicks(colToTrace(win.c0), colToTrace(win.c1), Math.floor(plotW / 90)).filter(
    (t) => t >= panel.traceAxis[0] && t <= panel.traceAxis[1],
  );
  const msTicks = niceTicks(rowToMs(win.r0), rowToMs(win.r1), Math.floor(plotH / 70)).filter(
    (t) => t >= panel.yAxis[0] && t <= panel.yAxis[1],
  );

  const axisTitle = isPath
    ? '任意测线 — 道序号 →'
    : sel.kind === 'il'
      ? `Inline ${(sel as { pos: number }).pos} — Xline →`
      : `Xline ${(sel as { pos: number }).pos} — Inline →`;

  return (
    <div className="flex">
        <svg className="block shrink-0" width={AXIS_LEFT} height={plotH}>
          {msTicks.map((t) => {
            const y = rowToPx(msToRow(t));
            return y >= 0 && y <= plotH ? (
              <g key={t}>
                <line x1={AXIS_LEFT - 8} y1={y} x2={AXIS_LEFT} y2={y} stroke="#888" />
                <text x={AXIS_LEFT - 10} y={y} dy="0.32em" textAnchor="end" className="fill-stone-500" fontSize={10}>{t}</text>
              </g>
            ) : null;
          })}
          <text transform={`translate(12,${plotH / 2}) rotate(-90)`} textAnchor="middle" className="fill-stone-500" fontSize={11}>TWT (ms)</text>
        </svg>
        <div className="relative shrink-0" style={{ width: plotW, height: plotH }}>
          <canvas
            ref={canvasRef}
            className="block cursor-crosshair"
            onMouseDown={onMouseDown}
            onMouseMove={onMouseMove}
            onMouseUp={endDrag}
            onClick={(e) => void onClick(e)}
            onDoubleClick={onDblClick}
            onMouseLeave={() => {
              endDrag();
              setCursor(null);
              onCrosshair?.(null);
            }}
          />
          {/* 顶部横轴：叠加在剖面上（半透明白底条），不再预留独立条带 */}
          <svg className="absolute top-0 left-0 pointer-events-none" width={plotW} height={AXIS_TOP}>
            <rect x={0} y={0} width={plotW} height={AXIS_TOP - 10} fill="rgba(255,255,255,.86)" />
            <text x={4} y={12} className="fill-stone-500" fontSize={11}>{axisTitle}</text>
            {traceTicks.map((t) => {
              const x = colToPx(traceToCol(t));
              return x >= 0 && x <= plotW ? (
                <g key={t}>
                  <line x1={x} y1={AXIS_TOP - 18} x2={x} y2={AXIS_TOP - 8} stroke="#888" />
                  <text x={x} y={AXIS_TOP - 21} textAnchor="middle" className="fill-stone-500" fontSize={10}>{t}</text>
                </g>
              ) : null;
            })}
          </svg>
          <svg className="absolute inset-0 pointer-events-none" width={plotW} height={plotH}>
            {/* 已存完备区 */}
            {shapes.filter((a) => a.kind === 'roi').map((a) => {
              if (a.pts.length < 2) return null;
              const [p1, p2] = [toPx(a.pts[0]), toPx(a.pts[1])];
              const x = Math.min(p1[0], p2[0]);
              const y = Math.min(p1[1], p2[1]);
              return (
                <g key={`roi${a.id}`}
                  style={readOnly ? { pointerEvents: 'none' as const } : { pointerEvents: 'auto' as const, cursor: 'pointer' }}
                  onClick={readOnly ? undefined : () => {
                    if (window.confirm(`删除完备区 #${a.id}?`)) {
                      void deleteSeismicAnnotation(a.id).then(() => onAnnotationsChanged());
                    }
                  }}>
                  <rect x={x} y={y} width={Math.abs(p2[0] - p1[0])} height={Math.abs(p2[1] - p1[1])}
                    fill="none" stroke="#b8541a" strokeWidth={1.6} strokeDasharray="8 4" />
                  <text x={x + 4} y={y + 14} className="shapelabel" fill="#b8541a" fontSize={11}>完备区#{a.id}</text>
                </g>
              );
            })}
            {/* 已存点/线/多边形 */}
            {shapes.filter((a) => a.kind !== 'roi').map((a) => {
              const pts = a.pts.map(toPx);
              if (!pts.length) return null;
              const color = SHAPE_PALETTE[a.id % SHAPE_PALETTE.length];
              const label = sfLabel(a.sf ?? undefined);
              const common = readOnly
                ? { style: { pointerEvents: 'none' as const } }
                : {
                    style: { cursor: 'pointer', pointerEvents: 'auto' as const },
                    onClick: () => setAttr({ pts: a.pts, tool: a.kind as ShapeTool, editing: a }),
                  };
              if (a.kind === 'point') {
                return (
                  <g key={a.id} {...common}>
                    <circle cx={pts[0][0]} cy={pts[0][1]} r={5} fill={color} stroke="#fff" />
                    {label && <text x={pts[0][0] + 7} y={pts[0][1] + 4} fill={color} fontSize={11}>{label}</text>}
                  </g>
                );
              }
              const dstr = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
              return (
                <g key={a.id} {...common}>
                  <path d={dstr + (a.kind === 'polygon' ? 'Z' : '')}
                    fill={a.kind === 'polygon' ? color : 'none'}
                    fillOpacity={a.kind === 'polygon' ? 0.22 : undefined}
                    stroke={color} strokeWidth={1.6} />
                  {label && <text x={pts[0][0] + 4} y={pts[0][1] - 4} fill={color} fontSize={11}>{label}</text>}
                </g>
              );
            })}
            {/* 绘制草稿 */}
            {draft.length > 0 && (
              <path
                d={draft.map(toPx).map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join('')}
                fill="none" stroke="#b8541a" strokeWidth={1.6} strokeDasharray="5 3"
              />
            )}
            {/* 十字线 */}
            {cursor && tool === 'view' && (
              <g stroke="#17b26a" strokeWidth={0.8}>
                <line x1={colToPx(cursor.col)} y1={0} x2={colToPx(cursor.col)} y2={plotH} />
                <line x1={0} y1={rowToPx(cursor.row)} x2={plotW} y2={rowToPx(cursor.row)} />
              </g>
            )}
          </svg>
          {/* HUD（置于横轴叠加条之下，避免遮挡标题/刻度） */}
          {cursor && hudText && (
            <div className="absolute left-1 top-[44px] rounded bg-black/55 text-emerald-300 text-[11px] px-2 py-0.5 pointer-events-none whitespace-nowrap">
              {hudText}
            </div>
          )}
          {tool !== 'view' && !attr && (
            <div className="absolute bottom-2 left-2 rounded bg-amber-100/90 text-amber-800 text-[11px] px-2 py-1 pointer-events-none">
              {tool === 'point'
                ? '单击放置点标注'
                : tool === 'roi'
                  ? draft.length === 0
                    ? '单击第一个对角点（框定标注完备区）'
                    : '单击第二个对角点完成'
                  : `单击加点（已 ${draft.length}），双击完成${tool === 'polygon' ? '（≥3 点）' : '（≥2 点）'}`}
            </div>
          )}
          {attr && (
            /* key 强制换目标即重挂载：避免上一条的把握度/观察属性残留写给下一条 */
            <SectionAttrPanel
              key={attr.editing ? `e${attr.editing.id}` : `n:${attr.tool}:${attr.pts.length}:${attr.pts[0]?.[0] ?? 0},${attr.pts[0]?.[1] ?? 0}`}
              filename={filename}
              tool={attr.tool}
              pts={attr.pts}
              section={sel}
              editing={attr.editing}
              prefillSf={prefillSf}
              onDone={() => {
                setAttr(null);
                onToolDone();
                onAnnotationsChanged();
              }}
              onCancel={() => setAttr(null)}
            />
          )}
        </div>
        <Colorbar panel={panel} cmap={cmap ?? defaultCmap(panel.signed)} h={plotH} />
      </div>
  );
}
