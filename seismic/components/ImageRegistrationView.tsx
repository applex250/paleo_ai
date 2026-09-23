// 二维剖面配准视图（图片导入功能）：原图（未裁切）的缩放/平移浏览 + 放置配准点。
// 点位按放置顺序分角色：#1 #2 标定点（须双击填横轴线号 / 纵轴 TWT，两点对角即定比例），
// #3 #4 裁切点（可选，只取位置，包围盒 = 截取范围；不放则默认取两个标定点的包围盒）。
// 交互契约：单击放点（最多 4 个）；双击空白 = 放点并（标定点）立即填值；双击标定点 = 修改数值；
// 拖动点位微调；滚轮缩放、拖动空白平移；鼠标带虚线十字延长线便于对齐刻度。
// 点数/数值/比例的校验在父级「配准确认」时统一执行（shared/seismicImage.ts），错误即清空重来。
// 不复用 SectionCanvas：配准阶段没有线号/时间坐标系，只有像素坐标。
import { useEffect, useRef, useState } from 'react';
import type { ViewWin } from '../geo';
import type { RegDraftPt } from '../types';

const MARK_R = 7;
/** 双击第二下与首下的间隔上限：内部去重 + 双击空白「放点并填值」的判定窗口 */
const DBL_MS = 450;
const CALIB_N = 2;
const MAX_PTS = 4;
const COLOR_CROP = '#0066CC';

/** 整图适配：等比例居中铺入画布（余白灰底），视窗单位为原图像素。 */
const fitWin = (imgW: number, imgH: number, plotW: number, plotH: number): ViewWin => {
  const scale = Math.min(plotW / imgW, plotH / imgH);
  const cols = plotW / scale;
  const rows = plotH / scale;
  const c0 = (imgW - cols) / 2;
  const r0 = (imgH - rows) / 2;
  return { c0, c1: c0 + cols, r0, r1: r0 + rows };
};

const isCalib = (i: number): boolean => i < CALIB_N;
const isFilled = (p: RegDraftPt): boolean =>
  p.x.trim() !== '' && p.y.trim() !== '' && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y));
const roleName = (i: number): string => (isCalib(i) ? `标定${i + 1}` : `裁切${i - CALIB_N + 1}`);

interface Props {
  img: HTMLImageElement;
  points: RegDraftPt[];
  onChange: (pts: RegDraftPt[]) => void;
  /** false = 仅浏览原图（未配准的只读预览 / 尚未开始配准），不可放点 */
  interactive: boolean;
  kind: 'il' | 'xl';
  size: { w: number; h: number };
  /** 父级 Fit：变化即整图适配 */
  fitTick: number;
  /** 瞬时提示（放点上限等）交给父级消息条 */
  onNotice?: (msg: string) => void;
}

export default function ImageRegistrationView(props: Props) {
  const { img, points, onChange, interactive, kind, size, fitTick, onNotice } = props;
  const imgW = img.naturalWidth;
  const imgH = img.naturalHeight;
  const plotW = size.w;
  const plotH = size.h;
  const [win, setWin] = useState<ViewWin>(() => fitWin(imgW, imgH, plotW, plotH));
  const [cursor, setCursor] = useState<[number, number] | null>(null);
  const [dialogIdx, setDialogIdx] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef<
    | { kind: 'pan'; x: number; y: number; win: ViewWin; moved: boolean }
    | { kind: 'pt'; idx: number; moved: boolean }
    | null
  >(null);
  // 用户缩放/平移过之后，容器尺寸变化不再自动重置视窗（保留缩放）
  const userMoved = useRef(false);
  const lastAdd = useRef<{ t: number; idx: number } | null>(null);
  const pointsRef = useRef(points);
  pointsRef.current = points;

  useEffect(() => {
    userMoved.current = false;
    setWin(fitWin(imgW, imgH, plotW, plotH));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [img, fitTick]);
  useEffect(() => {
    if (!userMoved.current) setWin(fitWin(imgW, imgH, plotW, plotH));
  }, [imgW, imgH, plotW, plotH]);
  useEffect(() => {
    if (dialogIdx !== null && (dialogIdx >= points.length || !isCalib(dialogIdx))) setDialogIdx(null);
  }, [points.length, dialogIdx]);

  // 位图绘制：灰底 + 显式目标矩形（视窗可越出图片边界形成余白）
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
    ctx.fillStyle = '#e7e5e4';
    ctx.fillRect(0, 0, plotW, plotH);
    const sx = plotW / (win.c1 - win.c0);
    const sy = plotH / (win.r1 - win.r0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(img, 0, 0, imgW, imgH, -win.c0 * sx, -win.r0 * sy, imgW * sx, imgH * sy);
  }, [img, imgW, imgH, win, plotW, plotH]);

  // 滚轮以光标为锚缩放（视窗跨度限制：≥16px、≤4 倍图片）
  const zoomRef = useRef(win);
  zoomRef.current = win;
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault();
      const w = zoomRef.current;
      const rect = cv.getBoundingClientRect();
      const cx = w.c0 + ((e.clientX - rect.left) / rect.width) * (w.c1 - w.c0);
      const cy = w.r0 + ((e.clientY - rect.top) / rect.height) * (w.r1 - w.r0);
      const f = e.deltaY > 0 ? 1.2 : 1 / 1.2;
      const c0 = cx - (cx - w.c0) * f;
      const c1 = cx + (w.c1 - cx) * f;
      const r0 = cy - (cy - w.r0) * f;
      const r1 = cy + (w.r1 - cy) * f;
      if (c1 - c0 < 16 || r1 - r0 < 16) return;
      if (c1 - c0 > imgW * 4 || r1 - r0 > imgH * 4) return;
      userMoved.current = true;
      setWin({ c0, c1, r0, r1 });
    };
    cv.addEventListener('wheel', onWheel, { passive: false });
    return () => cv.removeEventListener('wheel', onWheel);
  }, [imgW, imgH]);

  const toScr = (px: number, py: number): [number, number] => [
    ((px - win.c0) / (win.c1 - win.c0)) * plotW,
    ((py - win.r0) / (win.r1 - win.r0)) * plotH,
  ];
  const toImg = (e: React.MouseEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    return [win.c0 + (mx / plotW) * (win.c1 - win.c0), win.r0 + (my / plotH) * (win.r1 - win.r0)];
  };
  const clampPx = (v: number, max: number): number => Math.round(Math.min(Math.max(v, 0), max) * 10) / 10;

  const addPoint = (px: number, py: number): void => {
    const cur = pointsRef.current;
    if (cur.length >= MAX_PTS) {
      onNotice?.('已放满 4 个点：双击标定点可修改数值，拖动可微调；如需重选请先「清空点位」');
      return;
    }
    const idx = cur.length;
    onChange([...cur, { px: clampPx(px, imgW), py: clampPx(py, imgH), x: '', y: '' }]);
    lastAdd.current = { t: Date.now(), idx };
  };

  /** 删点：标定点是位置角色（前两个），删掉一个就连带清掉裁切点，避免裁切点顶到标定位上 */
  const removePoint = (idx: number): void => {
    const cur = pointsRef.current;
    if (isCalib(idx)) {
      const keep = cur.slice(0, CALIB_N).filter((_, i) => i !== idx);
      onChange(keep);
      if (cur.length > CALIB_N) onNotice?.('已删除标定点，裁切点一并清除，请重新放置');
    } else {
      onChange(cur.filter((_, i) => i !== idx));
    }
  };

  const onMouseDown = (e: React.MouseEvent): void => {
    if (e.button !== 0) return;
    drag.current = { kind: 'pan', x: e.clientX, y: e.clientY, win, moved: false };
  };
  const onMouseMove = (e: React.MouseEvent): void => {
    const d = drag.current;
    const [px, py] = toImg(e);
    setCursor([px, py]);
    if (!d) return;
    if (d.kind === 'pt') {
      d.moved = true;
      const next = pointsRef.current.map((p, i) =>
        i === d.idx ? { ...p, px: clampPx(px, imgW), py: clampPx(py, imgH) } : p,
      );
      onChange(next);
      return;
    }
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && dx * dx + dy * dy < 9) return;
    d.moved = true;
    userMoved.current = true;
    const w = d.win.c1 - d.win.c0;
    const h = d.win.r1 - d.win.r0;
    // 平移限制：图片至少保留 20% 在视窗内，不会拖丢
    const c0 = Math.min(Math.max(d.win.c0 - (dx / plotW) * w, -w * 0.8), imgW - w * 0.2);
    const r0 = Math.min(Math.max(d.win.r0 - (dy / plotH) * h, -h * 0.8), imgH - h * 0.2);
    setWin({ c0, c1: c0 + w, r0, r1: r0 + h });
  };
  const onMouseUp = (e: React.MouseEvent): void => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.kind !== 'pan' || d.moved || !interactive) return;
    // 空白单击 = 放点。双击的第二下（DBL_MS 内）不重复放点，交给 onDoubleClick 开填值窗
    const last = lastAdd.current;
    if (last && Date.now() - last.t < DBL_MS) return;
    const [px, py] = toImg(e);
    if (px < 0 || px > imgW || py < 0 || py > imgH) {
      onNotice?.('配准点必须落在图片范围内');
      return;
    }
    addPoint(px, py);
  };
  const onDoubleClick = (): void => {
    if (!interactive) return;
    // 双击空白：首下已放点 → 若是标定点则直接为其开填值窗（"双击进行配置一个点"）
    const last = lastAdd.current;
    if (last && Date.now() - last.t < DBL_MS * 2 && last.idx < pointsRef.current.length && isCalib(last.idx)) {
      setDialogIdx(last.idx);
    }
  };
  const onLeave = (): void => {
    drag.current = null;
    setCursor(null);
  };

  // 截取范围预览：4 点 → 裁切点包围盒；≥2 点 → 默认标定点包围盒（夹取到图片内）
  const bbox = points.length >= CALIB_N
    ? (() => {
        const pair = points.length === MAX_PTS ? [points[2], points[3]] : [points[0], points[1]];
        return {
          x0: Math.max(0, Math.min(pair[0].px, pair[1].px)),
          x1: Math.min(imgW, Math.max(pair[0].px, pair[1].px)),
          y0: Math.max(0, Math.min(pair[0].py, pair[1].py)),
          y1: Math.min(imgH, Math.max(pair[0].py, pair[1].py)),
          isCrop: points.length === MAX_PTS,
        };
      })()
    : null;

  const xLabel = kind === 'il' ? 'Xline 线号（横轴）' : 'Inline 线号（横轴）';
  const yLabel = 'TWT ms（纵轴）';
  const nCalib = Math.min(points.length, CALIB_N);
  const filledCalib = points.slice(0, CALIB_N).filter(isFilled).length;
  const hint = !interactive
    ? '未配准：仅浏览原图 · 滚轮缩放 / 拖动平移'
    : points.length < CALIB_N
      ? `放置第 ${points.length + 1} 个标定点（选刻度清晰、彼此对角的两处），双击填写横轴线号与纵轴 TWT`
      : points.length === CALIB_N
        ? filledCalib < CALIB_N
          ? `标定点已放 2 个，双击点位填值（已填 ${filledCalib}/2）；填完可直接「配准确认」，或再放 2 个裁切点框定截取范围`
          : '标定点已就绪：可直接「配准确认」（截取范围 = 两标定点包围盒），或再放 2 个裁切点框定截取范围'
        : points.length === CALIB_N + 1
          ? '再放 1 个裁切点完成截取范围（不能只放 3 个点；不需要裁切点就删掉它）'
          : `4 点已放齐（标定已填 ${filledCalib}/2）：点「配准确认」`;

  return (
    <div
      className="relative w-full h-full select-none"
      style={{ width: plotW, height: plotH }}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      onMouseLeave={onLeave}
    >
      <canvas
        ref={canvasRef}
        className={interactive ? 'block cursor-crosshair' : 'block'}
        onMouseDown={onMouseDown}
        onDoubleClick={onDoubleClick}
      />
      <svg className="absolute inset-0 pointer-events-none" width={plotW} height={plotH}>
        {/* 鼠标十字虚延长线：对齐图上刻度线用 */}
        {interactive && cursor && (() => {
          const [cx, cy] = toScr(cursor[0], cursor[1]);
          return (
            <g style={{ pointerEvents: 'none' }}>
              <line x1={cx} y1={0} x2={cx} y2={plotH} stroke="rgba(255,255,255,.85)" strokeWidth={2.4} strokeDasharray="6 4" />
              <line x1={0} y1={cy} x2={plotW} y2={cy} stroke="rgba(255,255,255,.85)" strokeWidth={2.4} strokeDasharray="6 4" />
              <line x1={cx} y1={0} x2={cx} y2={plotH} stroke="#17b26a" strokeWidth={1} strokeDasharray="6 4" />
              <line x1={0} y1={cy} x2={plotW} y2={cy} stroke="#17b26a" strokeWidth={1} strokeDasharray="6 4" />
            </g>
          );
        })()}
        {bbox && (() => {
          const [x0, y0] = toScr(bbox.x0, bbox.y0);
          const [x1, y1] = toScr(bbox.x1, bbox.y1);
          return (
            <g style={{ pointerEvents: 'none' }}>
              <rect x={x0} y={y0} width={Math.max(0, x1 - x0)} height={Math.max(0, y1 - y0)}
                fill={COLOR_CROP} fillOpacity={0.06} stroke={COLOR_CROP} strokeWidth={1.4} strokeDasharray="8 4" />
              <text x={x0 + 6} y={y0 - 6} fill={COLOR_CROP} fontSize={11}
                stroke="#fff" strokeWidth={3} paintOrder="stroke">
                {bbox.isCrop ? '截取范围（裁切点包围盒）' : '截取范围（默认 = 标定点包围盒）'}
              </text>
            </g>
          );
        })()}
        {points.map((p, i) => {
          const [x, y] = toScr(p.px, p.py);
          const calib = isCalib(i);
          const color = calib ? (isFilled(p) ? '#0e9f6e' : '#b8541a') : COLOR_CROP;
          return (
            <g key={i}>
              <line x1={x - 14} y1={y} x2={x + 14} y2={y} stroke="rgba(255,255,255,.9)" strokeWidth={3} />
              <line x1={x} y1={y - 14} x2={x} y2={y + 14} stroke="rgba(255,255,255,.9)" strokeWidth={3} />
              <line x1={x - 14} y1={y} x2={x + 14} y2={y} stroke={color} strokeWidth={1.2} />
              <line x1={x} y1={y - 14} x2={x} y2={y + 14} stroke={color} strokeWidth={1.2} />
              {calib ? (
                <circle
                  cx={x} cy={y} r={MARK_R} fill={color} stroke="#fff" strokeWidth={2}
                  style={{ pointerEvents: 'auto', cursor: interactive ? 'move' : 'default' }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    if (!interactive || e.button !== 0) return;
                    drag.current = { kind: 'pt', idx: i, moved: false };
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (interactive) setDialogIdx(i);
                  }}
                />
              ) : (
                <rect
                  x={x - MARK_R} y={y - MARK_R} width={MARK_R * 2} height={MARK_R * 2}
                  fill={color} stroke="#fff" strokeWidth={2}
                  style={{ pointerEvents: 'auto', cursor: interactive ? 'move' : 'default' }}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    if (!interactive || e.button !== 0) return;
                    drag.current = { kind: 'pt', idx: i, moved: false };
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                />
              )}
              <text x={x + 10} y={y - 10} fill={color} fontSize={12} fontWeight={600}
                stroke="#fff" strokeWidth={3} paintOrder="stroke">{roleName(i)}</text>
              {calib && isFilled(p) && (
                <text x={x + 10} y={y + 18} fill={color} fontSize={10}
                  stroke="#fff" strokeWidth={3} paintOrder="stroke">
                  {`${p.x} , ${p.y} ms`}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      {/* 点位清单（右上角） */}
      <div className="absolute top-2 right-2 w-[280px] rounded border border-stone-300 bg-white/95 text-[11px] shadow-sm">
        <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-stone-200">
          <span className="font-medium text-stone-700">
            标定点 {nCalib}/2 · 裁切点 {Math.max(0, points.length - CALIB_N)}/2
          </span>
          {interactive && points.length > 0 && (
            <button type="button" className="text-red-600 hover:underline" onClick={() => onChange([])}>
              清空点位
            </button>
          )}
        </div>
        {points.length === 0 ? (
          <div className="px-2.5 py-2 text-stone-400">
            {interactive ? '先放 2 个标定点（对角、刻度清晰处）' : '尚无配准点'}
          </div>
        ) : (
          <ul className="divide-y divide-stone-100">
            {points.map((p, i) => {
              const calib = isCalib(i);
              const filled = isFilled(p);
              return (
                <li key={i} className="flex items-center gap-2 px-2.5 py-1.5">
                  <span className={`inline-block w-2 h-2 shrink-0 ${
                    calib ? `rounded-full ${filled ? 'bg-emerald-500' : 'bg-amber-500'}` : 'rounded-sm bg-[#0066CC]'
                  }`} />
                  <span className="text-stone-600 shrink-0">{roleName(i)}</span>
                  <span className="text-stone-400 truncate">px ({p.px}, {p.py})</span>
                  {calib ? (
                    <span className={`ml-auto shrink-0 ${filled ? 'text-stone-700' : 'text-amber-700'}`}>
                      {filled ? `${p.x} / ${p.y}` : '未填值'}
                    </span>
                  ) : (
                    <span className="ml-auto shrink-0 text-stone-400">范围角点</span>
                  )}
                  {interactive && calib && (
                    <button type="button" className="text-oil-red hover:underline shrink-0"
                      onClick={() => setDialogIdx(i)}>填值</button>
                  )}
                  {interactive && (
                    <button type="button" className="text-stone-400 hover:text-red-600 shrink-0"
                      title="删除此点" onClick={() => removePoint(i)}>×</button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {/* HUD + 提示 */}
      {cursor && (
        <div className="absolute left-1 top-1 rounded bg-black/55 text-emerald-300 text-[11px] px-2 py-0.5 pointer-events-none whitespace-nowrap">
          像素 ({Math.round(cursor[0])}, {Math.round(cursor[1])}) · 原图 {imgW}×{imgH}
        </div>
      )}
      <div className={`absolute bottom-2 left-2 rounded text-[11px] px-2 py-1 pointer-events-none ${
        interactive ? 'bg-amber-100/90 text-amber-800' : 'bg-stone-100/90 text-stone-600'
      }`}>
        {hint}
      </div>
      {dialogIdx !== null && points[dialogIdx] && isCalib(dialogIdx) && (
        <RegPointDialog
          key={dialogIdx}
          idx={dialogIdx}
          pt={points[dialogIdx]}
          xLabel={xLabel}
          yLabel={yLabel}
          onSave={(x, y) => {
            onChange(pointsRef.current.map((p, i) => (i === dialogIdx ? { ...p, x, y } : p)));
            setDialogIdx(null);
          }}
          onDelete={() => {
            removePoint(dialogIdx);
            setDialogIdx(null);
          }}
          onCancel={() => setDialogIdx(null)}
        />
      )}
    </div>
  );
}

// ---------- 标定点填值弹窗 ----------

interface DialogProps {
  idx: number;
  pt: RegDraftPt;
  xLabel: string;
  yLabel: string;
  onSave: (x: string, y: string) => void;
  onDelete: () => void;
  onCancel: () => void;
}

function RegPointDialog({ idx, pt, xLabel, yLabel, onSave, onDelete, onCancel }: DialogProps) {
  const [x, setX] = useState(pt.x);
  const [y, setY] = useState(pt.y);
  const [err, setErr] = useState<string | null>(null);
  const valid = x.trim() !== '' && y.trim() !== '' && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
  const submit = (): void => {
    if (!valid) {
      setErr('横轴值与纵轴值都必须是数字');
      return;
    }
    onSave(x.trim(), y.trim());
  };
  return (
    <div
      className="absolute inset-0 z-20 flex items-center justify-center bg-black/25"
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div className="w-[320px] rounded-lg bg-white shadow-xl border border-stone-200 p-4 text-sm"
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') onCancel();
        }}>
        <div className="font-medium text-stone-800">标定点 #{idx + 1}</div>
        <div className="text-[11px] text-stone-400 mt-0.5">图片像素 ({pt.px}, {pt.py})</div>
        <label className="block mt-3 text-xs text-stone-600">
          {xLabel}
          <input
            type="number" step="any" autoFocus value={x}
            onChange={(e) => { setX(e.target.value); setErr(null); }}
            className="mt-1 w-full rounded border border-stone-300 px-2 py-1.5 text-sm"
            placeholder="该点所在的线号"
          />
        </label>
        <label className="block mt-2 text-xs text-stone-600">
          {yLabel}
          <input
            type="number" step="any" value={y}
            onChange={(e) => { setY(e.target.value); setErr(null); }}
            className="mt-1 w-full rounded border border-stone-300 px-2 py-1.5 text-sm"
            placeholder="该点所在的双程旅行时"
          />
        </label>
        {err && <div className="mt-2 text-xs text-red-600">{err}</div>}
        <div className="mt-4 flex items-center gap-2">
          <button type="button" className="text-red-600 hover:underline text-xs" onClick={onDelete}>删除此点</button>
          <div className="ml-auto flex gap-2">
            <button type="button" className="rounded border border-stone-300 px-3 py-1 text-xs hover:bg-stone-100" onClick={onCancel}>取消</button>
            <button type="button" className="rounded bg-oil-red text-white px-3 py-1 text-xs hover:opacity-90" onClick={submit}>保存</button>
          </div>
        </div>
      </div>
    </div>
  );
}
