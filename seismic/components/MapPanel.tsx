// 工区平面图（docs/seismic-facies-plan.md §12，移植自 PaleolithoSystem MapView.tsx，
// 去掉井位——本平台无井位坐标数据）：il/xl 网格域，水平 = xline、垂直 = inline。
// 点击重定当前剖面线；「任意测线」模式点图加点画折线（2D path 剖面 + 3D 帘幕共用）；
// 显示当前剖面位置与二维剖面十字线的绿色投影。
import { useEffect, useRef, useState } from 'react';
import { niceTicks } from '../geo';
import type { SectionSel } from '../types';

const M = { top: 28, right: 16, bottom: 34, left: 56 };

interface MapPanelProps {
  ilines: [number, number];
  xlines: [number, number];
  section: SectionSel;
  setSection: (sel: SectionSel) => void;
  /** 二维剖面十字线投影（无 = null）。 */
  crosshair: { il: number; xl: number } | null;
}

export default function MapPanel({ ilines, xlines, section, setSection, crosshair }: MapPanelProps) {
  const [draw, setDraw] = useState<Array<[number, number]> | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 420, h: 420 });

  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    // 与 SectionWorkbench 相同：地板取整 + 值未变不落状态（防 RO 连发重渲染）。
    const ro = new ResizeObserver(() => {
      const rect = el.getBoundingClientRect();
      const w = Math.max(Math.floor(rect.width), 260);
      const h = Math.max(Math.floor(rect.height), 260);
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const [xl0, xl1] = xlines;
  const [il0, il1] = ilines;
  const plotW = size.w - M.left - M.right;
  const plotH = size.h - M.top - M.bottom;
  const x = (xl: number): number => M.left + ((xl - xl0) / (xl1 - xl0)) * plotW;
  const y = (il: number): number => M.top + ((il - il0) / (il1 - il0)) * plotH;
  const invX = (px: number): number => xl0 + ((px - M.left) / plotW) * (xl1 - xl0);
  const invY = (py: number): number => il0 + ((py - M.top) / plotH) * (il1 - il0);

  const onClick = (e: React.MouseEvent<SVGSVGElement>): void => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    if (draw) {
      // 任意剖面绘制模式：点击加点
      if (px < M.left || py < M.top || px > size.w - M.right || py > size.h - M.bottom) return;
      setDraw([...draw, [Math.round(invY(py)), Math.round(invX(px))]]);
      return;
    }
    if (px < M.left || py < M.top || px > size.w - M.right || py > size.h - M.bottom) return;
    if (section.kind === 'path') return;
    const pos = section.kind === 'il' ? Math.round(invY(py)) : Math.round(invX(px));
    setSection({ kind: section.kind, pos: Math.min(Math.max(pos, section.kind === 'il' ? il0 : xl0), section.kind === 'il' ? il1 : xl1) });
  };
  const finishDraw = (): void => {
    if (draw && draw.length >= 2) setSection({ kind: 'path', points: draw });
    setDraw(null);
  };

  const xlTicks = niceTicks(xl0, xl1, Math.floor(plotW / 90));
  const ilTicks = niceTicks(il0, il1, Math.floor(plotH / 60));
  const inPlot = (px: number, py: number): boolean =>
    px >= M.left && py >= M.top && px <= M.left + plotW && py <= M.top + plotH;

  return (
    <div className="relative flex-1 min-h-0" ref={boxRef}>
      <div className="absolute top-1 right-2 z-10 flex gap-1.5">
        {!draw && (
          <button type="button"
            className="rounded bg-oil-red text-white text-xs px-2.5 py-1 hover:bg-oil-red-dark"
            onClick={() => setDraw([])}>任意测线</button>
        )}
        {draw && (
          <>
            <button type="button" disabled={draw.length < 2}
              className="rounded bg-oil-deep text-white text-xs px-2.5 py-1 hover:bg-stone-800 disabled:opacity-50"
              onClick={finishDraw}>完成({draw.length} 点)</button>
            <button type="button"
              className="rounded border border-stone-300 text-stone-600 text-xs px-2.5 py-1 bg-white hover:bg-stone-100"
              onClick={() => setDraw(null)}>取消</button>
          </>
        )}
      </div>
      <svg width="100%" height="100%" viewBox={`0 0 ${size.w} ${size.h}`} preserveAspectRatio="xMidYMid meet"
        onClick={onClick} style={draw ? { cursor: 'crosshair' } : undefined}>
        <rect x={M.left} y={M.top} width={plotW} height={plotH} fill="#fcfcfd" stroke="#999" />
        {xlTicks.map((t) => (
          <g key={`x${t}`}>
            <line x1={x(t)} y1={M.top} x2={x(t)} y2={M.top + plotH} stroke="#eee" />
            <text x={x(t)} y={size.h - M.bottom + 14} textAnchor="middle" className="fill-stone-400" fontSize={10}>{t}</text>
          </g>
        ))}
        {ilTicks.map((t) => (
          <g key={`y${t}`}>
            <line x1={M.left} y1={y(t)} x2={M.left + plotW} y2={y(t)} stroke="#eee" />
            <text x={M.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-stone-400" fontSize={10}>{t}</text>
          </g>
        ))}
        <text x={M.left + plotW / 2} y={size.h - 6} textAnchor="middle" className="fill-stone-500" fontSize={11}>Xline →</text>
        <text transform={`translate(14,${M.top + plotH / 2}) rotate(-90)`} textAnchor="middle" className="fill-stone-500" fontSize={11}>Inline →</text>
        <text x={M.left} y={16} className="fill-stone-500" fontSize={11}>
          {draw ? `任意测线绘制中：已 ${draw.length} 点 · 点图加点` : '工区图（il/xl 网格域）· 点击重定剖面'}
        </text>

        {/* 绘制中的折线 */}
        {draw && draw.length > 0 && (
          <polyline points={draw.map(([il, xl]) => `${x(xl)},${y(il)}`).join(' ')}
            fill="none" stroke="#b8541a" strokeWidth={2} strokeDasharray="6 3" />
        )}
        {/* 当前任意测线剖面 */}
        {section.kind === 'path' && (
          <polyline points={section.points.map(([il, xl]) => `${x(xl)},${y(il)}`).join(' ')}
            fill="none" stroke="#1e3a5f" strokeWidth={2} strokeDasharray="7 4" />
        )}
        {/* 当前剖面线 */}
        {section.kind !== 'path' &&
          (section.kind === 'il' ? (
            <line x1={M.left} y1={y(section.pos)} x2={M.left + plotW} y2={y(section.pos)}
              stroke="#1e3a5f" strokeWidth={1.6} strokeDasharray="7 4" />
          ) : (
            <line x1={x(section.pos)} y1={M.top} x2={x(section.pos)} y2={M.top + plotH}
              stroke="#1e3a5f" strokeWidth={1.6} strokeDasharray="7 4" />
          ))}
        {/* 二维剖面十字线投影 */}
        {crosshair && inPlot(x(crosshair.xl), y(crosshair.il)) && (
          <g stroke="#17b26a" strokeWidth={1.2}>
            <line x1={x(crosshair.xl) - 8} x2={x(crosshair.xl) + 8} y1={y(crosshair.il)} y2={y(crosshair.il)} />
            <line x1={x(crosshair.xl)} x2={x(crosshair.xl)} y1={y(crosshair.il) - 8} y2={y(crosshair.il) + 8} />
          </g>
        )}
      </svg>
    </div>
  );
}
