// 2D 剖面画布（docs/seismic-facies-plan.md §12，绘制/编辑交互移植自 PaleolithoSystem
// SectionView.tsx 新版）：DPR 感知 canvas drawImage 视窗裁剪 + SVG overlay。
// 标注能力（对齐 PaleolithoSystem 2026-08 版）：
// - 点/线/面绘制：橡皮筋跟随、双击或点起点热区闭合、双击去重、Esc 取消
// - 多边形互斥（D5）：绘制中实时预览裁剪结果，提交时被已有形状让位，环抱/全覆报错
// - 顶点编辑（edit 工具）：拖顶点改边界，公共边界顶点联动（重合平移 + T 型插入 + 参数化跟随），
//   撤销/重做（Ctrl+Z / Ctrl+Y，50 步），拖拽即落库
// - 完备区（roi）：两点成框，实时矩形预览
// - 已存形状：白边+彩芯双描边（黑白振幅底上始终可辨）、多边形顶点圆点、选中高亮
// texel-center 坐标契约见 seismic/geo.ts。
import { useEffect, useMemo, useRef, useState } from 'react';
import { ampAt, ATTR_LABELS, defaultCmap, renderLabelsToCanvas, renderToCanvas } from '../colormaps';
import { clampTrace, makePanelGeom, niceTicks, sectionKey, type ViewWin } from '../geo';
import { shapeColor } from '../palette';
import { sfLabel } from '../../shared/seismicFacets';
import { differenceLargest, onSegment, ptsClose, type Pt } from '../polyclip';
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
  patchSeismicAnnotation,
} from '../../services/seismic';
import Colorbar, { fmtAttrVal } from './Colorbar';
import SectionAttrPanel from './SectionAttrPanel';

export const AXIS_LEFT = 56;
const AXIS_TOP = 40;
/** 右侧色标宽度（图片模式不显示色标） */
export const COLORBAR_W = 74;
/** Google Maps 式画多边形：光标落在起点该半径内单击即闭合 */
const FIRST_HIT_R = 12;
/** 形状描边的白色衬底宽度(白边+彩芯,叠在黑白地震波形上始终可辨) */
const SHAPE_CASE_W = 5;
const SHAPE_LINE_W = 2.2;
/** 顶点编辑历史上限（撤销/重做栈） */
const HIST_MAX = 50;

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
  /** 外部位图源（剖面图片配准裁切后的原图）：给定时跳过 int16 色标烘焙，其余交互不变。 */
  srcCanvas?: HTMLCanvasElement;
  /** 图片模式：无振幅数据——HUD 不读振幅、不显示色标。 */
  imageMode?: boolean;
  /** 无 Inline/Crossline 道头的二维单测线：横轴为道序号，HUD/轴标题不写 Xline/Inline */
  traceOrdered?: boolean;
}

export default function SectionCanvas(props: SectionCanvasProps) {
  const {
    filename, panel, sel, cols, tool, km, cmap, size, win, setWin,
    annotations, onAnnotationsChanged, prefillSf, onToolDone, onCrosshair, readOnly,
    srcCanvas, imageMode, traceOrdered,
  } = props;
  const [cursor, setCursor] = useState<{ col: number; row: number } | null>(null);
  const [draft, setDraft] = useState<Array<[number, number]>>([]);
  const [draftCursor, setDraftCursor] = useState<[number, number] | null>(null);
  const [drawError, setDrawError] = useState<string | null>(null);
  // 顶点编辑：editId = 选中的形状；vtxDrag = 拖拽会话(含共享边界联动清单)
  const [editId, setEditId] = useState<number | null>(null);
  const vtxDrag = useRef<{
    id: number;
    idx: number;
    startData: Pt;
    /** id → 原始 pts 快照(主多边形 + 联动方) */
    orig: Map<number, Pt[]>;
    /** 联动顶点：多边形 id → 顶点下标列表(共享同一位移) */
    partners: Map<number, number[]>;
    /** 参数化联动：邻居顶点落在被拖顶点相邻边内部时,按原始边参数比例贴着新边走 */
    trackers: { id: number; idx: number; otherEnd: Pt; t: number }[];
  } | null>(null);
  // 顶点编辑历史(仅编辑工具的拖拽保存入栈;undo/redo 会回写服务端)。
  // histRef 存真值 + bump 触发按钮重渲染,避免把异步应用塞进 setState 更新器
  const histRef = useRef<{ ops: { changes: { id: number; before: Pt[]; after: Pt[] }[] }[]; idx: number }>({ ops: [], idx: 0 });
  const [, bumpHist] = useState(0);
  const [attr, setAttr] = useState<{ pts: Array<[number, number]>; tool: ShapeTool; editing: SeismicAnnotation | null } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef<{ x: number; y: number; win: ViewWin } | null>(null);
  const src = useMemo(() => srcCanvas ?? renderToCanvas(panel, cmap), [srcCanvas, panel, cmap]);
  const kmSrc = useMemo(() => (km ? renderLabelsToCanvas(km) : null), [km]);

  // 右侧色标预留宽度；图片模式不显示色标，剖面铺到容器右缘
  const plotW = size.w - AXIS_LEFT - (imageMode ? 0 : COLORBAR_W);
  // 剖面铺满整个容器高度：横轴（标题+道号刻度）叠加绘制在剖面上方（半透明白底）
  const plotH = size.h;
  const isPath = sel.kind === 'path';
  const geom = useMemo(() => makePanelGeom(panel, win, plotW, plotH), [panel, win, plotW, plotH]);
  const { colToTrace, traceToCol, rowToMs, msToRow, colToPx, rowToPx, pxToCol, pxToRow } = geom;

  // 当前剖面的已存形状：props 为主数据源，顶点拖拽期间本地覆盖（D5 联动多方）
  const [localShapes, setLocalShapes] = useState<SeismicAnnotation[] | null>(null);
  useEffect(() => {
    setLocalShapes(null);
  }, [annotations, sectionKey(sel)]);
  const shapes = useMemo(
    () => localShapes ?? annotations.filter((a) => sectionKey(a.section) === sectionKey(sel)),
    [localShapes, annotations, sel],
  );

  useEffect(() => {
    setDraft([]);
    setAttr(null);
    setEditId(null);
    histRef.current = { ops: [], idx: 0 };
  }, [sectionKey(sel)]);

  // 换工具丢弃未完成的草稿(含 Esc 取消)，避免折线草稿串到别的工具
  useEffect(() => {
    setDraft([]);
    setDraftCursor(null);
    setDrawError(null);
    setEditId(null);
  }, [tool]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && tool !== 'view' && !attr) {
        setDraft([]);
        setDraftCursor(null);
        setDrawError(null);
        setEditId(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tool, attr]);

  // 多边形互斥(同剖面)：已有多边形作为裁剪方；绘制/编辑时的"新形状"让位
  const clipShapes = useMemo(
    () =>
      shapes
        .filter((a) => a.kind === 'polygon')
        .map((a) => ({ id: a.id, pts: (a.pts ?? []) as Pt[] }))
        .filter((s) => s.pts.length >= 3),
    [shapes],
  );
  const clipRings = useMemo(() => clipShapes.map((s) => s.pts), [clipShapes]);
  // 绘制中实时预览裁剪结果(所见即提交所得)；环不足 3 点时为 null
  const draftClip = useMemo(() => {
    if (tool !== 'polygon') return null;
    const ring = draftCursor ? [...draft, draftCursor] : draft;
    if (ring.length < 3) return null;
    return differenceLargest(ring as Pt[], clipRings);
  }, [tool, draft, draftCursor, clipRings]);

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
    if (imageMode) {
      // 图片剖面：像素 ↔ 线号/时间是任意比例（配准后可能几百像素才 1 个线号），
      // 不能按整道 / 0.1 ms 取整——那会把落点吸附到粗网格上（表现为标注"漂移"）
      return [Math.round(colToTrace(col) * 1e4) / 1e4, Math.round(rowToMs(row) * 1e3) / 1e3];
    }
    return [isPath ? Math.round(col - 0.5) : Math.round(colToTrace(col)), Math.round(rowToMs(row) * 10) / 10];
  };
  // 顶点拖拽用未取整坐标：取整会让拖动变成 1 道跳步
  const rawPt = (e: React.MouseEvent): [number, number] => {
    const rect = canvasRef.current!.getBoundingClientRect();
    const col = pxToCol(e.clientX - rect.left);
    const row = pxToRow(e.clientY - rect.top);
    return [isPath ? col - 0.5 : colToTrace(col), rowToMs(row)];
  };

  /** 存储坐标 → 像素。 */
  const toPx = (pt: [number, number]): [number, number] => [
    colToPx(isPath ? pt[0] + 0.5 : traceToCol(pt[0])),
    rowToPx(msToRow(pt[1])),
  ];

  // ---------- 顶点编辑：共享边界联动（三类） + 撤销/重做 ----------

  // 顶点拖拽开始：找共享边界的联动方——
  // (1) 顶点重合(互斥裁剪的共享边)→ 随位移平移；
  // (2) 被拖顶点本身落在其他多边形某条边内侧(T 型)→ 先在该边插入同位顶点再平移联动；
  // (3) 其他多边形的顶点落在被拖顶点的相邻边内部(裁剪不对称)→ 参数化跟随，
  //     移动时按原始边参数比例重新投影到新边上（否则拖动线段端点时邻居顶点会脱线）。
  // 未发生位移的 mouseup 会整体还原(onAnnotationsChanged 重新拉取)
  const startVertexDrag = (a: SeismicAnnotation, idx: number, e: React.MouseEvent) => {
    e.stopPropagation();
    const pts = a.pts as Pt[];
    const p0 = pts[idx];
    const n = pts.length;
    const prevV = pts[(idx - 1 + n) % n];
    const nextV = pts[(idx + 1) % n];
    const orig = new Map<number, Pt[]>();
    const partners = new Map<number, number[]>();
    const trackers: { id: number; idx: number; otherEnd: Pt; t: number }[] = [];
    orig.set(a.id, pts.map((p) => [p[0], p[1]] as Pt));
    partners.set(a.id, [idx]);
    for (const other of clipShapes) {
      if (other.id === a.id) continue;
      const opts = other.pts;
      let movedIdx = opts.map((q, qi) => (ptsClose(q, p0) ? qi : -1)).filter((qi) => qi >= 0);
      if (!movedIdx.length) {
        for (let i = 0; i < opts.length; i++) {
          if (onSegment(p0, opts[i], opts[(i + 1) % opts.length])) {
            const inserted: Pt[] = [...opts.slice(0, i + 1), [p0[0], p0[1]] as Pt, ...opts.slice(i + 1)];
            setLocalShapes((prev) => {
              const base = prev ?? annotations.filter((x) => sectionKey(x.section) === sectionKey(sel));
              return base.map((x) =>
                x.id === other.id ? { ...x, pts: inserted.map((p) => [p[0], p[1]] as [number, number]) } : x,
              );
            });
            movedIdx = [i + 1];
            orig.set(other.id, inserted.map((p) => [p[0], p[1]] as Pt));
            break;
          }
        }
      }
      if (movedIdx.length) {
        if (!orig.has(other.id)) orig.set(other.id, opts.map((p) => [p[0], p[1]] as Pt));
        partners.set(other.id, movedIdx);
      }
      // (3) 邻边在线顶点参数化联动(已是平移联动方的顶点不重复登记)
      const done = partners.get(other.id) ?? [];
      opts.forEach((q, qi) => {
        if (done.includes(qi)) return;
        for (const end of [nextV, prevV]) {
          if (onSegment(q, p0, end)) {
            const ex = end[0] - p0[0];
            const ey = end[1] - p0[1];
            const len2 = ex * ex + ey * ey;
            if (len2 < 1e-12) return;
            trackers.push({
              id: other.id,
              idx: qi,
              otherEnd: end,
              t: ((q[0] - p0[0]) * ex + (q[1] - p0[1]) * ey) / len2,
            });
            if (!orig.has(other.id)) orig.set(other.id, opts.map((p) => [p[0], p[1]] as Pt));
            return;
          }
        }
      });
    }
    vtxDrag.current = { id: a.id, idx, startData: rawPt(e), orig, partners, trackers };
  };

  const moveVertexDrag = (e: React.MouseEvent): void => {
    const d = vtxDrag.current;
    if (!d) return;
    const now = rawPt(e);
    const dx = now[0] - d.startData[0];
    const dy = now[1] - d.startData[1];
    // lerp 锚点 = 被拖多边形的被拖顶点(全程常量)；用邻居自己的 orig 顶点会让
    // 参数化跟随整体偏移
    const oP0 = d.orig.get(d.id)![d.idx];
    setLocalShapes((prev) => {
      const base = prev ?? annotations.filter((x) => sectionKey(x.section) === sectionKey(sel));
      return base.map((a) => {
        const o = d.orig.get(a.id);
        if (!o) return a;
        const idxs = d.partners.get(a.id) ?? [];
        const trs = d.trackers.filter((t) => t.id === a.id);
        // 始终以 orig 为基准重建：重复 mousemove 不累积浮点漂移
        const next = o.map((p, i) => {
          if (idxs.includes(i)) return [p[0] + dx, p[1] + dy] as Pt;
          const tr = trs.find((x) => x.idx === i);
          if (tr) {
            // 新 p0 位置上按原始参数 t 内插 → 精确落在移动后的边上
            return [
              oP0[0] + dx + tr.t * (tr.otherEnd[0] - (oP0[0] + dx)),
              oP0[1] + dy + tr.t * (tr.otherEnd[1] - (oP0[1] + dy)),
            ] as Pt;
          }
          return [p[0], p[1]] as Pt;
        });
        return { ...a, pts: next.map((p) => [p[0], p[1]] as [number, number]) };
      });
    });
  };

  const finishVertexDrag = async (): Promise<void> => {
    const d = vtxDrag.current;
    vtxDrag.current = null;
    if (!d) return;
    const cur = shapes.find((x) => x.id === d.id);
    if (!cur) return;
    const curPts = cur.pts as Pt[];
    const origPts = d.orig.get(d.id)!;
    const moved = curPts.length !== origPts.length || curPts.some((p, i) => !ptsClose(p, origPts[i], 1e-9));
    if (!moved) {
      onAnnotationsChanged(); // 无位移(含 T 型预插入)整体还原
      return;
    }
    // 互斥兜底(D5)：顶点撞进其他形状时被编辑者让位；完全重叠/环抱则回滚
    const others = shapes
      .filter((x) => x.kind === 'polygon' && x.id !== d.id)
      .map((x) => (x.pts ?? []) as Pt[])
      .filter((p) => p.length >= 3);
    const res = differenceLargest(curPts, others);
    if (res.empty || res.hasHoles) {
      setDrawError('顶点移动导致多边形重叠/环抱，已还原');
      onAnnotationsChanged();
      return;
    }
    const changes: { id: number; before: Pt[]; after: Pt[] }[] = [];
    try {
      const r1 = await patchSeismicAnnotation(d.id, { pts: res.pts.map((p) => [p[0], p[1]]) });
      if (!r1.ok) throw new Error(r1.error ?? '保存失败');
      changes.push({ id: d.id, before: origPts, after: res.pts });
      // 平移联动方 + 参数化联动方都要落库
      const touched = new Set<number>([...d.partners.keys(), ...d.trackers.map((t) => t.id)]);
      touched.delete(d.id);
      for (const pid of touched) {
        const pa = shapes.find((x) => x.id === pid);
        if (pa) {
          const ppts = pa.pts as Pt[];
          const r = await patchSeismicAnnotation(pid, { pts: ppts.map((p) => [p[0], p[1]]) });
          if (!r.ok) throw new Error(r.error ?? '保存失败');
          changes.push({ id: pid, before: d.orig.get(pid)!, after: ppts });
        }
      }
    } catch (err) {
      setDrawError(`顶点保存失败，已还原：${err instanceof Error ? err.message : String(err)}`);
    }
    // 入栈(截断 redo 尾)，上限 HIST_MAX 步
    if (changes.length) {
      const h = histRef.current;
      const ops = h.ops.slice(0, h.idx);
      ops.push({ changes });
      while (ops.length > HIST_MAX) ops.shift();
      histRef.current = { ops, idx: ops.length };
      bumpHist((v) => v + 1);
    }
    onAnnotationsChanged();
  };

  // undo/redo：按操作快照整体回写(主多边形 + 全部联动方一起回退/重做)
  const applyHist = (dir: -1 | 1): void => {
    const h = histRef.current;
    const op = dir === -1 ? h.ops[h.idx - 1] : h.ops[h.idx];
    if (!op) return;
    histRef.current = { ops: h.ops, idx: h.idx + dir };
    bumpHist((v) => v + 1);
    void (async () => {
      try {
        for (const c of op.changes) {
          const r = await patchSeismicAnnotation(c.id, {
            pts: (dir === -1 ? c.before : c.after).map((p) => [p[0], p[1]]),
          });
          if (!r.ok) throw new Error(r.error ?? '保存失败');
        }
        setLocalShapes((prev) => {
          const base = prev ?? annotations.filter((x) => sectionKey(x.section) === sectionKey(sel));
          return base.map((a) => {
            const c = op.changes.find((x) => x.id === a.id);
            return c
              ? { ...a, pts: (dir === -1 ? c.before : c.after).map((p) => [p[0], p[1]] as [number, number]) }
              : a;
          });
        });
      } catch (err) {
        setDrawError(`撤销/重做保存失败：${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  };

  // Ctrl+Z 撤销 / Ctrl+Y(⇧Ctrl+Z) 重做（仅编辑模式；输入框内不劫持）
  useEffect(() => {
    if (tool !== 'edit') return;
    const onKey = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        applyHist(-1);
      } else if ((k === 'z' && e.shiftKey) || k === 'y') {
        e.preventDefault();
        applyHist(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool]);

  // ---------- 绘制提交 ----------

  // 双击/点起点共用：达到最少点数即进入属性面板(草稿清空后由 pending 形状接管显示)
  const commitDraft = (): void => {
    if (draft.length >= (tool === 'polygon' ? 3 : 2)) {
      if (tool === 'polygon' && clipRings.length) {
        // 多边形互斥：提交前裁剪；被完全覆盖/出现空洞时保留草稿让用户调整
        const res = differenceLargest(draft as Pt[], clipRings);
        if (res.empty) {
          setDrawError('新多边形完全落在已有形状内，无法保存');
          return;
        }
        if (res.hasHoles) {
          setDrawError('新形状环抱已有形状（出现空洞），请调整边界或分次绘制');
          return;
        }
        setAttr({ pts: res.pts.map((p) => [p[0], p[1]]), tool: 'polygon', editing: null });
      } else {
        setAttr({ pts: draft, tool: tool as ShapeTool, editing: null });
      }
    }
    setDraft([]);
    setDraftCursor(null);
    setDrawError(null);
  };

  const onClick = async (e: React.MouseEvent): Promise<void> => {
    if (tool === 'edit') {
      setEditId(null); // 空白处单击=取消选中
      return;
    }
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
        if (!r.ok) setDrawError(r.error ?? '保存失败');
        setDraft([]);
        onToolDone();
        onAnnotationsChanged();
      }
    } else {
      // Google Maps 式闭合：≥3 点后光标点回起点附近，单击即完成
      if (tool === 'polygon' && draft.length >= 3) {
        const rect = canvasRef.current!.getBoundingClientRect();
        const [x0, y0] = toPx(draft[0]);
        const dx = e.clientX - rect.left - x0;
        const dy = e.clientY - rect.top - y0;
        if (dx * dx + dy * dy <= FIRST_HIT_R * FIRST_HIT_R) {
          commitDraft();
          return;
        }
      }
      setDraft((d) => {
        // 双击的第二下与上一点重合(<1.5px)不入栈，避免提交出零长度边
        const last = d[d.length - 1];
        if (last) {
          const [lx, ly] = toPx(last);
          const [cx, cy] = toPx(pt);
          const ddx = cx - lx;
          const ddy = cy - ly;
          if (ddx * ddx + ddy * ddy < 2.25) return d;
        }
        return [...d, pt];
      });
      setDrawError(null);
    }
  };
  const onDblClick = (e: React.MouseEvent): void => {
    if (tool !== 'line' && tool !== 'polygon') return;
    e.preventDefault();
    commitDraft();
  };

  const onMouseDown = (e: React.MouseEvent): void => {
    if (tool !== 'view') return;
    drag.current = { x: e.clientX, y: e.clientY, win };
  };

  const onMouseMove = (e: React.MouseEvent): void => {
    if (vtxDrag.current) {
      moveVertexDrag(e);
      return;
    }
    // 属性面板浮在画布上方,其内部滑动会冒泡到容器,不算剖面取数
    if ((e.target as Element).closest('.secattr')) return;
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
    if (tool !== 'view' && tool !== 'edit') setDraftCursor(dataPt(e));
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
  const onUpPlot = (): void => {
    if (vtxDrag.current) void finishVertexDrag();
    endDrag();
  };
  const onLeavePlot = (): void => {
    if (vtxDrag.current) void finishVertexDrag();
    endDrag();
    setCursor(null);
    onCrosshair?.(null);
    setDraftCursor(null);
  };

  // HUD 文本
  const hudText = (() => {
    if (!cursor) return '';
    const ms = rowToMs(cursor.row);
    // 图片模式无振幅数据，HUD 只报线号/时间
    const amp = imageMode ? null : ampAt(panel, Math.floor(cursor.row), Math.floor(cursor.col));
    let loc: string;
    if (isPath && cols) {
      const ci = Math.min(Math.max(Math.round(cursor.col - 0.5), 0), cols.length - 1);
      loc = `IL ${cols[ci][0]} / XL ${cols[ci][1]}`;
    } else if (traceOrdered) {
      const t = clampTrace(colToTrace(cursor.col), panel);
      loc = `道 ${imageMode ? t.toFixed(2) : Math.round(t)}`;
    } else {
      const t = clampTrace(colToTrace(cursor.col), panel);
      // 图片剖面线号是连续量，显示两位小数；SEG-Y 按整道
      loc = `${sel.kind === 'il' ? 'XL' : 'IL'} ${imageMode ? t.toFixed(2) : Math.round(t)}`;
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
    return `${loc} · TWT ${imageMode ? ms.toFixed(2) : ms.toFixed(0)} ms${vText}${kmText}`;
  })();

  // 轴向可递增也可递减（图片配准允许反向轴）：过滤一律按 [min, max] 区间
  const traceLo = Math.min(panel.traceAxis[0], panel.traceAxis[1]);
  const traceHi = Math.max(panel.traceAxis[0], panel.traceAxis[1]);
  const msLo = Math.min(panel.yAxis[0], panel.yAxis[1]);
  const msHi = Math.max(panel.yAxis[0], panel.yAxis[1]);
  const traceTicks = niceTicks(colToTrace(win.c0), colToTrace(win.c1), Math.floor(plotW / 90)).filter(
    (t) => t >= traceLo && t <= traceHi,
  );
  const msTicks = niceTicks(rowToMs(win.r0), rowToMs(win.r1), Math.floor(plotH / 70)).filter(
    (t) => t >= msLo && t <= msHi,
  );

  const axisTitle = traceOrdered
    ? '二维测线 — 道号 →'
    : isPath
      ? '任意测线 — 道序号 →'
      : sel.kind === 'il'
        ? `Inline ${(sel as { pos: number }).pos} — Xline →`
        : `Xline ${(sel as { pos: number }).pos} — Inline →`;

  // 绘制提示条（错误红显）
  const hint = drawError
    ? drawError
    : tool === 'edit'
      ? editId !== null
        ? '拖动顶点调整边界；公共边界上的顶点会同步联动'
        : '单击多边形选中，拖动顶点编辑；Esc 取消选择'
      : tool === 'point'
        ? '单击放置点标注'
        : tool === 'roi'
          ? draft.length === 0
            ? '单击第一个对角点（框定标注完备区）'
            : '单击第二个对角点完成'
          : tool === 'polygon'
            ? `单击加点（已 ${draft.length}），点击起点或双击完成（≥3 点） · Esc 取消`
            : `单击加点（已 ${draft.length}），双击完成（≥2 点） · Esc 取消`;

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
      {/* 鼠标跟踪挂在 canvas 与覆盖层的共同父容器上：悬停在已保存形状
          (覆盖层会拦截事件)上时坐标 HUD 与十字线照常更新 */}
      <div
        className="relative shrink-0"
        style={{ width: plotW, height: plotH }}
        onMouseMove={onMouseMove}
        onMouseUp={onUpPlot}
        onMouseLeave={onLeavePlot}
      >
        <canvas
          ref={canvasRef}
          className={tool === 'view' || tool === 'edit' ? 'block' : 'block cursor-crosshair'}
          onMouseDown={onMouseDown}
          onClick={(e) => void onClick(e)}
          onDoubleClick={onDblClick}
        />
        {/* 顶部横轴：叠加在剖面上（半透明白底条） */}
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
          {/* 已存完备区（只读预览不可点） */}
          {shapes.filter((a) => a.kind === 'roi').map((a) => {
            if (a.pts.length < 2) return null;
            const [p1, p2] = [toPx(a.pts[0]), toPx(a.pts[1])];
            const x = Math.min(p1[0], p2[0]);
            const y = Math.min(p1[1], p2[1]);
            return (
              <g
                key={`roi${a.id}`}
                style={
                  readOnly
                    ? { pointerEvents: 'none' as const }
                    : { pointerEvents: 'auto' as const, cursor: 'pointer' }
                }
                onClick={
                  readOnly
                    ? undefined
                    : () => {
                        if (window.confirm(`删除完备区 #${a.id}?`)) {
                          void deleteSeismicAnnotation(a.id).then(() => onAnnotationsChanged());
                        }
                      }
                }
              >
                <rect x={x} y={y} width={Math.abs(p2[0] - p1[0])} height={Math.abs(p2[1] - p1[1])}
                  fill="none" stroke="#b8541a" strokeWidth={1.6} strokeDasharray="8 4" />
                <text x={x + 4} y={y + 14} className="shapelabel" fill="#b8541a" fontSize={11}>完备区#{a.id}</text>
              </g>
            );
          })}
          {/* 已存点/线/多边形：白边+彩芯双描边，多边形带顶点圆点与选中高亮 */}
          {shapes.filter((a) => a.kind !== 'roi').map((a) => {
            const pts = (a.pts ?? []).map(toPx);
            if (!pts.length) return null;
            const color = shapeColor(a.id);
            const label = sfLabel(a.sf ?? undefined);
            const isSel = tool === 'edit' && a.id === editId;
            const clickable = !readOnly && (tool === 'view' || tool === 'edit');
            // 绘制工具激活时形状不可点击：否则往已有多边形内部加点会误开编辑面板；
            // 编辑工具下单击=选中/取消选中(顶点手柄出现)
            const common = {
              style: {
                cursor: clickable ? ('pointer' as const) : undefined,
                pointerEvents: clickable ? ('auto' as const) : ('none' as const),
              },
              onClick: clickable
                ? () => {
                    if (readOnly) return;
                    if (tool === 'edit') {
                      setEditId((cur) => (cur === a.id ? null : a.id));
                      return;
                    }
                    setAttr({ pts: a.pts, tool: a.kind as ShapeTool, editing: a });
                  }
                : undefined,
            };
            if (a.kind === 'point') {
              return (
                <g key={a.id} {...common}>
                  <circle cx={pts[0][0]} cy={pts[0][1]} r={5} fill={color} stroke="#fff" strokeWidth={1.5} />
                  {label && <text x={pts[0][0] + 7} y={pts[0][1] + 4} className="shapelabel" fill={color} fontSize={11}>{label}</text>}
                </g>
              );
            }
            const closed = a.kind === 'polygon';
            const dstr = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
            return (
              <g key={a.id} {...common}>
                {closed && (
                  <path d={dstr + 'Z'} fill={color} fillOpacity={isSel ? 0.3 : 0.22} stroke="none" />
                )}
                {/* 白色衬底 + 彩芯双描边：黑白振幅背景上始终显眼 */}
                <path d={dstr + (closed ? 'Z' : '')} fill="none" stroke="rgba(255,255,255,0.85)"
                  strokeWidth={SHAPE_CASE_W} strokeLinecap="round" strokeLinejoin="round" />
                <path d={dstr + (closed ? 'Z' : '')} fill="none" stroke={color}
                  strokeWidth={isSel ? 3.4 : SHAPE_LINE_W} strokeLinecap="round" strokeLinejoin="round" />
                {closed && pts.map((p, i) => (
                  <circle key={i} cx={p[0]} cy={p[1]} r={2.6} fill="#fff" stroke={color}
                    strokeWidth={1.2} style={{ pointerEvents: 'none' }} />
                ))}
                {label && <text x={pts[0][0] + 4} y={pts[0][1] - 4} className="shapelabel" fill={color} fontSize={11}>{label}</text>}
              </g>
            );
          })}
          {/* 顶点手柄：编辑工具 + 已选中的多边形；共享边界的顶点拖动时联动 */}
          {tool === 'edit' && editId !== null && !readOnly && shapes
            .filter((a) => a.id === editId && a.kind === 'polygon')
            .map((a) => (a.pts ?? []).map((p, i) => {
              const [x, y] = toPx(p);
              return (
                <circle key={`v${a.id}-${i}`} cx={x} cy={y} r={5} fill="#fff" stroke="#1d6ae5"
                  strokeWidth={2} style={{ pointerEvents: 'auto', cursor: 'move' }}
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => startVertexDrag(a, i, e)} />
              );
            }))}
          {/* 完备区：两点间实时矩形预览 */}
          {tool === 'roi' && draft.length === 1 && draftCursor && (() => {
            const [x1, y1] = toPx(draft[0]);
            const [x2, y2] = toPx(draftCursor);
            return (
              <g style={{ pointerEvents: 'none' }}>
                <rect x={Math.min(x1, x2)} y={Math.min(y1, y2)}
                  width={Math.abs(x2 - x1)} height={Math.abs(y2 - y1)}
                  fill="#b8541a" fillOpacity={0.12} stroke="#b8541a"
                  strokeWidth={1.6} strokeDasharray="8 4" />
                <circle cx={x1} cy={y1} r={3} fill="#b8541a" stroke="#fff" strokeWidth={1} />
              </g>
            );
          })()}
          {/* 草稿：已落点彩芯实线 + 到光标的橡皮筋 + 实时最终形状预览
              (多边形为裁剪后结果，完全被覆盖/出现空洞时红色警示) */}
          {tool !== 'roi' && draft.length > 0 && (() => {
            const dPx = draft.map(toPx);
            const cur = draftCursor ? toPx(draftCursor) : null;
            const invalid = !!draftClip && (draftClip.empty || draftClip.hasHoles);
            const preview = tool === 'polygon' && draftClip && !invalid && draftClip.pts.length >= 3
              ? draftClip.pts.map(toPx)
              : null;
            const edgeColor = invalid ? '#c2372f' : '#b8541a';
            const edges = dPx.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
            const last = dPx[dPx.length - 1];
            const previewD = preview
              ? preview.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('') + 'Z'
              : '';
            return (
              <g style={{ pointerEvents: 'none' }}>
                {preview ? (
                  <>
                    <path d={previewD} fill={edgeColor} fillOpacity={0.16} stroke="none" />
                    <path d={previewD} fill="none" stroke="rgba(255,255,255,0.9)"
                      strokeWidth={SHAPE_CASE_W} strokeLinecap="round" strokeLinejoin="round" />
                    <path d={previewD} fill="none" stroke={edgeColor}
                      strokeWidth={SHAPE_LINE_W} strokeLinecap="round" strokeLinejoin="round" />
                  </>
                ) : (
                  <>
                    <path d={edges} fill="none" stroke="rgba(255,255,255,0.9)"
                      strokeWidth={SHAPE_CASE_W} strokeLinecap="round" strokeLinejoin="round" />
                    <path d={edges} fill="none" stroke={edgeColor}
                      strokeWidth={SHAPE_LINE_W} strokeLinecap="round" strokeLinejoin="round" />
                  </>
                )}
                {cur && (
                  <line x1={last[0]} y1={last[1]} x2={cur[0]} y2={cur[1]}
                    stroke={edgeColor} strokeWidth={1.8} strokeDasharray="5 3" />
                )}
                {invalid && cur && dPx.length >= 2 && (
                  <line x1={cur[0]} y1={cur[1]} x2={dPx[0][0]} y2={dPx[0][1]}
                    stroke={edgeColor} strokeWidth={1.8} strokeDasharray="5 3" opacity={0.55} />
                )}
                {dPx.map((p, i) => (
                  <circle key={i} cx={p[0]} cy={p[1]} r={i === 0 ? 4.5 : 3}
                    fill={i === 0 ? '#fff' : edgeColor} stroke={edgeColor}
                    strokeWidth={i === 0 ? 2 : 1} style={{ pointerEvents: 'none' }} />
                ))}
              </g>
            );
          })()}
          {/* 起点热区：≥3 点后光标靠近起点单击即闭合（点击落在热区，不穿透画布） */}
          {tool === 'polygon' && draft.length >= 3 && !readOnly && (() => {
            const [x0, y0] = toPx(draft[0]);
            return (
              <circle cx={x0} cy={y0} r={FIRST_HIT_R}
                fill="transparent" stroke="none"
                style={{ pointerEvents: 'auto', cursor: 'pointer' }}
                onClick={commitDraft} />
            );
          })()}
          {/* 属性面板打开期间,刚画完的形状以 pending 态持续可见(否则会凭空消失) */}
          {attr && !attr.editing && draft.length === 0 && (() => {
            const dPx = attr.pts.map(toPx);
            if (!dPx.length) return null;
            if (attr.tool === 'point') {
              return (
                <circle cx={dPx[0][0]} cy={dPx[0][1]} r={5} fill="#b8541a" stroke="#fff"
                  strokeWidth={1.5} style={{ pointerEvents: 'none' }} />
              );
            }
            const closed = attr.tool === 'polygon';
            const dstr = dPx.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
            return (
              <g style={{ pointerEvents: 'none' }}>
                {closed && <path d={dstr + 'Z'} fill="#b8541a" fillOpacity={0.16} stroke="none" />}
                <path d={dstr + (closed ? 'Z' : '')} fill="none" stroke="rgba(255,255,255,0.9)"
                  strokeWidth={SHAPE_CASE_W} strokeLinecap="round" strokeLinejoin="round" />
                <path d={dstr + (closed ? 'Z' : '')} fill="none" stroke="#b8541a"
                  strokeWidth={SHAPE_LINE_W} strokeLinecap="round" strokeLinejoin="round"
                  strokeDasharray={closed ? undefined : '5 3'} />
              </g>
            );
          })()}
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
          <div className={`absolute bottom-2 left-2 rounded text-[11px] px-2 py-1 pointer-events-none ${
            drawError ? 'bg-red-50/95 text-red-700 border border-red-200' : 'bg-amber-100/90 text-amber-800'
          }`}>
            {hint}
          </div>
        )}
        {/* 编辑工具操作条：撤销/重做（编辑期改动已随拖拽即时落库，完成=退出编辑状态） */}
        {tool === 'edit' && !readOnly && (
          <div className="absolute top-2 left-2 z-10 flex rounded overflow-hidden border border-stone-300 bg-white/95 text-[11px]">
            <button
              type="button"
              disabled={histRef.current.idx <= 0}
              className="px-2.5 py-1 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed"
              title="Ctrl+Z / ⌘Z"
              onClick={() => applyHist(-1)}
            >
              撤销
            </button>
            <button
              type="button"
              disabled={histRef.current.idx >= histRef.current.ops.length}
              className="px-2.5 py-1 border-l border-stone-200 hover:bg-stone-100 disabled:opacity-40 disabled:cursor-not-allowed"
              title="Ctrl+Y / ⇧⌘Z"
              onClick={() => applyHist(1)}
            >
              重做
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 border-l border-stone-200 font-medium ${
                histRef.current.ops.length > 0 ? 'text-oil-red' : 'text-stone-500'
              } hover:bg-stone-100`}
              onClick={onToolDone}
            >
              完成
            </button>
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
      {!imageMode && <Colorbar panel={panel} cmap={cmap ?? defaultCmap(panel.signed)} h={plotH} />}
    </div>
  );
}
