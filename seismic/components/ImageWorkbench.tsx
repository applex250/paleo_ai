// 剖面图片工作台（图片导入功能）：PNG/JPG 不经 SEG-Y 解析，只有二维剖面——没有三维切片、
// 平面图、属性通道、配色与无监督分类（这些都依赖体数据）。
// 流程：加载原图 → 读配准 → 未配准则「二维剖面配准」：弹窗定 Inline/Xline + 线号 →
// 图上放 2 个标定点（对角，双击填横轴线号/纵轴 TWT）+ 可选 2 个裁切点（截取范围）→
// 「配准确认」：共享校验（恰好 2/4 点、标定值齐全、对角、轴向）失败即清空点位提示重标；
// 成功则按截取范围裁切、横纵轴按两标定点等比例线性标定 →
// 复用 SectionCanvas 的全部标注能力（点/线/面/完备区/顶点编辑/撤销重做/属性面板）。
// 标注坐标与 SEG-Y 剖面同一契约：[traceX=线号, twtMs]，section={kind,pos} 精确绑定。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ViewWin } from '../geo';
import type {
  CanvasTool,
  RegDraftPt,
  SectionSel,
  SeismicAnnotation,
  SeismicPanelData,
} from '../types';
import { validateImageRegistration, type ImageRegistration, type RegInputPoint } from '../../shared/seismicImage';
import {
  getSeismicImageReg,
  listSeismicAnnotations,
  putSeismicImageReg,
  seismicImageUrl,
} from '../../services/seismic';
import { sectionKey } from '../geo';
import { canvasToPngBlob, exportSlicePair, RENDER_NOTE_IMAGE } from '../exportAnno';
import ImageRegistrationView from './ImageRegistrationView';
import SectionCanvas from './SectionCanvas';

interface Props {
  filename: string;
  /** edit=完整标注（默认）；view=只读预览（无配准按钮、无绘制工具）。 */
  mode?: 'edit' | 'view';
  /** 数据集归属项目：标注数据导出到「切片数据」时的归属（缺失则不可导出）。 */
  project?: string;
  /** 配准确认成功后回调（列表页刷新配准徽标）。 */
  onRegistered?: (reg: ImageRegistration) => void;
}

interface Msg {
  type: 'error' | 'success' | 'info';
  text: string;
}

const kindLabel = (kind: 'il' | 'xl'): string => (kind === 'il' ? 'Inline' : 'Xline');

export default function ImageWorkbench({ filename, mode = 'edit', project, onRegistered }: Props) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [reg, setReg] = useState<ImageRegistration | null>(null);
  const [regLoaded, setRegLoaded] = useState(false);
  // 配准流程状态
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogErr, setDialogErr] = useState<string | null>(null);
  const [regKind, setRegKind] = useState<'il' | 'xl'>('il');
  const [posText, setPosText] = useState('');
  const [registering, setRegistering] = useState(false);
  const [regPts, setRegPts] = useState<RegDraftPt[]>([]);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  // 标注状态
  const [tool, setTool] = useState<CanvasTool>('view');
  const [win, setWin] = useState<ViewWin | null>(null);
  const [fitTick, setFitTick] = useState(0);
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [annotations, setAnnotations] = useState<SeismicAnnotation[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const msgTimer = useRef<number | null>(null);
  const autoPrompted = useRef(false);

  const flash = (m: Msg | null): void => {
    if (msgTimer.current) window.clearTimeout(msgTimer.current);
    setMsg(m);
    if (m) msgTimer.current = window.setTimeout(() => setMsg(null), m.type === 'error' ? 8000 : 4500);
  };

  // 加载原图（<img> 直连 API，cookie 鉴权）
  useEffect(() => {
    let alive = true;
    setImg(null);
    setLoadErr(null);
    autoPrompted.current = false;
    const im = new Image();
    im.onload = () => {
      if (alive) setImg(im);
    };
    im.onerror = () => {
      if (alive) setLoadErr('图片加载失败（文件可能已损坏、格式不受支持或无权限）');
    };
    im.src = seismicImageUrl(filename);
    return () => {
      alive = false;
    };
  }, [filename]);

  // 读配准
  useEffect(() => {
    let alive = true;
    setRegLoaded(false);
    setReg(null);
    void getSeismicImageReg(filename).then((r) => {
      if (!alive) return;
      if (r.ok) setReg(r.reg ?? null);
      else flash({ type: 'error', text: r.error ?? '读取配准失败' });
      setRegLoaded(true);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filename]);

  const reloadAnnotations = (): void => {
    void listSeismicAnnotations(filename).then((r) => {
      if (r.ok || r.rows) setAnnotations(r.rows ?? []);
    });
  };
  useEffect(() => {
    reloadAnnotations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filename]);

  // 标注模式下首次进入且未配准：自动弹配准弹窗引导
  useEffect(() => {
    if (mode !== 'edit' || !regLoaded || !img || reg || autoPrompted.current) return;
    autoPrompted.current = true;
    setRegKind('il');
    setPosText('');
    setDialogErr(null);
    setDialogOpen(true);
  }, [mode, regLoaded, img, reg]);

  // 容器尺寸（同 SectionWorkbench：地板取整 + 值不变不落状态，避免 RO 振荡）
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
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
  }, []);

  // 配准后的裁切位图：按截取范围从原图裁出（原始分辨率、保留原色），交给 SectionCanvas 直绘
  const crop = useMemo(() => {
    if (!img || !reg) return null;
    const c = document.createElement('canvas');
    c.width = Math.max(1, reg.crop.w);
    c.height = Math.max(1, reg.crop.h);
    c.getContext('2d')!.drawImage(
      img, reg.crop.x, reg.crop.y, reg.crop.w, reg.crop.h, 0, 0, reg.crop.w, reg.crop.h,
    );
    return c;
  }, [img, reg]);
  // 合成面板：无振幅数据（data 空），几何=裁切像素网格 + 配准标定的横纵轴。
  // SectionCanvas/makePanelGeom 是 texel-center 契约（traceAxis/yAxis 对应首末像素中心的值），
  // 配准存的是裁切边缘值，这里两端各收半个像素换算，保证像素 ↔ 线号/时间严格线性对应。
  const panel = useMemo<SeismicPanelData | null>(() => {
    if (!reg) return null;
    const w = Math.max(1, reg.crop.w);
    const h = Math.max(1, reg.crop.h);
    const tStep = (reg.traceAxis[1] - reg.traceAxis[0]) / w;
    const yStep = (reg.yAxis[1] - reg.yAxis[0]) / h;
    return {
      data: new Int16Array(0),
      rows: h,
      cols: w,
      scale: 1,
      signed: true,
      attr: 'raw',
      traceAxis: [reg.traceAxis[0] + tStep / 2, reg.traceAxis[1] - tStep / 2],
      yAxis: [reg.yAxis[0] + yStep / 2, reg.yAxis[1] - yStep / 2],
      headers: new Headers(),
    };
  }, [reg]);
  const sel = useMemo<SectionSel | null>(() => (reg ? { kind: reg.kind, pos: reg.pos } : null), [reg]);
  useEffect(() => {
    setWin(panel ? { c0: 0, c1: panel.cols, r0: 0, r1: panel.rows } : null);
    setTool('view');
  }, [panel]);

  // ---------- 配准流程 ----------

  const openRegDialog = (): void => {
    if (reg && annotations.length > 0) {
      const ok = window.confirm(
        `该图片已有 ${annotations.length} 条标注。重新配准后，标注坐标将按新的标定重新解释；` +
          '若测线类型或线号改变，旧标注将不再显示在当前剖面上。是否继续？',
      );
      if (!ok) return;
    }
    setRegKind(reg?.kind ?? regKind);
    setPosText(reg ? String(reg.pos) : posText);
    setDialogErr(null);
    setDialogOpen(true);
  };

  const startRegistration = (): void => {
    const n = Number(posText.trim());
    if (posText.trim() === '' || !Number.isFinite(n) || !Number.isInteger(n)) {
      setDialogErr('线号必须是整数');
      return;
    }
    setDialogOpen(false);
    setDialogErr(null);
    setRegistering(true);
    setTool('view');
    if (!registering) setRegPts([]);
    flash({
      type: 'info',
      text: `${kindLabel(regKind)} ${n}：先放 2 个标定点（对角、刻度清晰处），双击填写横轴线号与纵轴 TWT；可再放 2 个裁切点框定截取范围（不放则默认取标定点包围盒），然后点「配准确认」`,
    });
  };

  const cancelRegistration = (): void => {
    setRegistering(false);
    setRegPts([]);
    flash(null);
  };

  const confirmRegistration = async (): Promise<void> => {
    if (!img || confirmBusy) return;
    const pos = Number(posText.trim());
    // 前 2 个为标定点（带值），后 2 个为裁切点（仅像素）
    const parsed: RegInputPoint[] = regPts.map((p, i) =>
      i < 2
        ? {
            px: p.px,
            py: p.py,
            x: p.x.trim() === '' ? NaN : Number(p.x),
            y: p.y.trim() === '' ? NaN : Number(p.y),
          }
        : { px: p.px, py: p.py },
    );
    // 基础错误检测（与服务端同一份实现）：点数不是 2/4、标定值缺失、两标定点未取对角、轴向反了、截取范围过小
    const v = validateImageRegistration({
      kind: regKind,
      pos,
      imgW: img.naturalWidth,
      imgH: img.naturalHeight,
      pts: parsed,
    });
    if (!v.ok) {
      setRegPts([]);
      flash({ type: 'error', text: `配准失败：${v.error}。已清除全部配准点，请重新标注` });
      return;
    }
    setConfirmBusy(true);
    try {
      const r = await putSeismicImageReg(filename, {
        kind: regKind,
        pos,
        imgW: img.naturalWidth,
        imgH: img.naturalHeight,
        pts: parsed,
      });
      if (!r.ok || !r.reg) {
        // 服务端校验与前端同源，这里多为网络/权限问题：保留点位让用户重试
        flash({ type: 'error', text: `配准保存失败：${r.error ?? '未知错误'}` });
        return;
      }
      setReg(r.reg);
      setRegPts([]);
      setRegistering(false);
      onRegistered?.(r.reg);
      const t = r.reg.traceAxis;
      const y = r.reg.yAxis;
      flash({
        type: 'success',
        text: `配准完成：${kindLabel(r.reg.kind)} ${r.reg.pos} · 横轴 ${t[0].toFixed(0)} → ${t[1].toFixed(0)} · 纵轴 ${y[0].toFixed(0)} → ${y[1].toFixed(0)} ms · 裁切 ${r.reg.crop.w}×${r.reg.crop.h} px`,
      });
    } finally {
      setConfirmBusy(false);
    }
  };

  const segBtn = (active: boolean): string =>
    `px-2.5 py-1 text-xs ${active ? 'bg-oil-red text-white' : 'bg-white hover:bg-stone-100 text-stone-600'}`;

  const showCanvas = !!(reg && crop && panel && win && sel && !registering);

  // 当前剖面（配准所定测线）的标注数：导出按钮可用性
  const curCount = useMemo(
    () => (sel ? annotations.filter((a) => sectionKey(a.section) === sectionKey(sel)).length : 0),
    [annotations, sel],
  );

  // 标注数据导出：配准裁切图 PNG + GeoJSON mask 成对存入「切片数据」
  const exportCurrent = async (): Promise<void> => {
    if (exportBusy || !crop || !panel || !sel) return;
    setExportBusy(true);
    try {
      const blob = await canvasToPngBlob(crop);
      const r = await exportSlicePair({
        source: filename,
        sourceFormat: 'image',
        project: project ?? '',
        sel,
        panel,
        pngBlob: blob,
        annotations,
        // 配准记录一并导出：原图像素 → 线号/TWT 的仿射，供裁切/缩放溯源
        registration: reg ?? undefined,
        render: RENDER_NOTE_IMAGE,
      });
      flash(
        r.ok
          ? { type: 'success', text: `已导出到「地震数据标注结果」：${r.baseName}.png + .json（${r.count} 条标注）` }
          : { type: 'error', text: `导出失败：${r.error ?? '未知错误'}` },
      );
    } catch (e) {
      flash({ type: 'error', text: `导出失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setExportBusy(false);
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white">
      {/* 工具栏：图片只有二维剖面（无三维切片） */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 border-b border-stone-200 bg-white text-xs">
        <div className="flex rounded overflow-hidden border border-stone-300">
          <button type="button" className={segBtn(true)}>二维剖面</button>
        </div>
        <span className="text-stone-500">图片剖面</span>
        {mode === 'edit' && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={!img || !regLoaded}
              className={`rounded px-2.5 py-1 border ${
                registering
                  ? 'bg-amber-500 border-amber-500 text-white'
                  : 'bg-oil-deep border-oil-deep text-white hover:bg-stone-800'
              } disabled:opacity-50`}
              onClick={openRegDialog}
              title="弹窗指定 Inline/Xline 与线号，然后在图上放 2 个标定点（可再放 2 个裁切点）"
            >
              二维剖面配准
            </button>
            <button
              type="button"
              disabled={!registering || confirmBusy}
              className="rounded px-2.5 py-1 bg-oil-red text-white hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed"
              onClick={() => void confirmRegistration()}
              title="校验标定点/裁切点并裁切标定（须恰好 2 或 4 个点）"
            >
              {confirmBusy ? '保存中…' : '配准确认'}
            </button>
            {registering && (
              <button
                type="button"
                className="rounded border border-stone-300 px-2.5 py-1 hover:bg-stone-100"
                onClick={cancelRegistration}
              >
                取消配准
              </button>
            )}
          </div>
        )}
        {registering && (
          <span className="text-amber-700 bg-amber-50 rounded px-2 py-1">
            配准中 · {kindLabel(regKind)} {posText} · 标定 {Math.min(regPts.length, 2)}/2
            {regPts.length > 0 && `（已填值 ${regPts.slice(0, 2).filter((p) => p.x.trim() !== '' && p.y.trim() !== '').length}）`}
            {' '}· 裁切 {Math.max(0, regPts.length - 2)}/2
          </span>
        )}
        {!registering && reg && (
          <span className="text-emerald-700 bg-emerald-50 rounded px-2 py-1">
            已配准 · {kindLabel(reg.kind)} {reg.pos} · {reg.kind === 'il' ? 'Xline' : 'Inline'}{' '}
            {reg.traceAxis[0].toFixed(0)}–{reg.traceAxis[1].toFixed(0)} · TWT {reg.yAxis[0].toFixed(0)}–{reg.yAxis[1].toFixed(0)} ms
          </span>
        )}
        {!registering && regLoaded && !reg && (
          <span className="text-amber-700 bg-amber-50 rounded px-2 py-1">
            未配准{mode === 'edit' ? ' · 点「二维剖面配准」开始' : ' · 仅显示原图'}
          </span>
        )}
        {mode === 'edit' && showCanvas && (
          <div className="flex rounded overflow-hidden border border-stone-300">
            {(['view', 'edit', 'point', 'line', 'polygon', 'roi'] as const).map((k) => (
              <button key={k} type="button" className={segBtn(tool === k)} onClick={() => setTool(k)}>
                {{ view: '查看', edit: '编辑', point: '点', line: '线', polygon: '面', roi: '完备区' }[k]}
              </button>
            ))}
          </div>
        )}
        {img && (
          <button
            type="button"
            className="rounded border border-stone-300 px-2.5 py-1 hover:bg-stone-100"
            onClick={() => {
              if (showCanvas && panel) setWin({ c0: 0, c1: panel.cols, r0: 0, r1: panel.rows });
              else setFitTick((t) => t + 1);
            }}
          >
            Fit
          </button>
        )}
        {showCanvas && (
          <button
            type="button"
            disabled={exportBusy || curCount === 0 || !project}
            className="rounded bg-oil-deep text-white px-2.5 py-1 hover:bg-stone-800 disabled:opacity-50 disabled:cursor-not-allowed"
            title={
              !project
                ? '该数据集没有项目归属，无法导出'
                : curCount === 0
                  ? '当前剖面没有标注'
                  : '导出当前剖面：配准裁切图 PNG + GeoJSON mask，成对存入「地震数据标注结果」'
            }
            onClick={() => void exportCurrent()}
          >
            {exportBusy ? '导出中…' : `导出标注数据${curCount ? `（${curCount}）` : ''}`}
          </button>
        )}
        {img && (
          <span className="text-stone-400 ml-auto">
            原图 {img.naturalWidth}×{img.naturalHeight}
          </span>
        )}
      </div>

      {msg && (
        <div
          className={`px-3 py-1.5 text-xs border-b ${
            msg.type === 'error'
              ? 'bg-red-50 text-red-700 border-red-100'
              : msg.type === 'success'
                ? 'bg-green-50 text-green-700 border-green-100'
                : 'bg-amber-50 text-amber-800 border-amber-100'
          }`}
        >
          {msg.text}
        </div>
      )}

      {/* 主区：全宽（无平面图） */}
      <div className="flex-1 min-w-0 min-h-0 relative overflow-hidden bg-white" ref={boxRef}>
        {loadErr && (
          <div className="m-4 rounded bg-red-50 text-red-600 text-sm px-3 py-2 border border-red-200">{loadErr}</div>
        )}
        {!loadErr && (!img || !regLoaded) && (
          <div className="flex items-center justify-center h-full text-stone-400 text-sm">加载图片…</div>
        )}
        {!loadErr && img && regLoaded && !showCanvas && (
          <ImageRegistrationView
            img={img}
            points={registering ? regPts : []}
            onChange={setRegPts}
            interactive={registering}
            kind={regKind}
            size={size}
            fitTick={fitTick}
            onNotice={(text) => flash({ type: 'info', text })}
          />
        )}
        {!loadErr && showCanvas && (
          <SectionCanvas
            filename={filename}
            panel={panel!}
            sel={sel!}
            cols={null}
            tool={mode === 'view' ? 'view' : tool}
            km={null}
            size={size}
            win={win!}
            setWin={setWin}
            annotations={annotations}
            onAnnotationsChanged={reloadAnnotations}
            onToolDone={() => setTool('view')}
            readOnly={mode === 'view'}
            srcCanvas={crop!}
            imageMode
          />
        )}
      </div>

      {/* 配准弹窗：固定的是 Inline 还是 Xline + 线号 */}
      {dialogOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40"
          onClick={() => {
            setDialogOpen(false);
            setDialogErr(null);
          }}
        >
          <div
            className="bg-white rounded-xl shadow-2xl p-6 w-[420px] max-w-[90vw]"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') startRegistration();
              if (e.key === 'Escape') {
                setDialogOpen(false);
                setDialogErr(null);
              }
            }}
          >
            <h3 className="text-lg font-bold text-slate-800">二维剖面配准</h3>
            <p className="text-sm text-slate-500 mt-1">
              指定这张剖面图片固定的测线类型与线号；确定后在图上放 2 个标定点（对角）并填写各自的横轴线号与纵轴双程旅行时，
              可再放 2 个裁切点框定截取范围（不放则默认取两个标定点的包围盒）。
            </p>
            <div className="mt-4 text-sm">
              <div className="text-xs text-slate-600 mb-1">固定的测线</div>
              <div className="inline-flex rounded overflow-hidden border border-stone-300">
                <button type="button" className={segBtn(regKind === 'il')} onClick={() => setRegKind('il')}>
                  Inline（主测线）
                </button>
                <button type="button" className={segBtn(regKind === 'xl')} onClick={() => setRegKind('xl')}>
                  Xline（联络测线）
                </button>
              </div>
            </div>
            <label className="block mt-3 text-xs text-slate-600">
              {kindLabel(regKind)} 线号
              <input
                type="number"
                step="1"
                autoFocus
                value={posText}
                onChange={(e) => {
                  setPosText(e.target.value);
                  setDialogErr(null);
                }}
                className="mt-1 w-full rounded border border-stone-300 px-2 py-1.5 text-sm"
                placeholder={`该图片对应的 ${kindLabel(regKind)} 线号（整数）`}
              />
            </label>
            <p className="text-[11px] text-slate-400 mt-2">
              横轴将标定为 {regKind === 'il' ? 'Xline' : 'Inline'} 线号，纵轴为 TWT（ms）；两个标定点唯一确定等比例线性映射，
              横纵轴值递增或递减方向均可（支持反向显示的截图）。
            </p>
            {dialogErr && <div className="mt-2 text-xs text-red-600">{dialogErr}</div>}
            <div className="mt-5 flex justify-end gap-3">
              <button
                type="button"
                className="rounded-lg border border-stone-300 px-4 py-2 text-sm hover:bg-stone-100"
                onClick={() => {
                  setDialogOpen(false);
                  setDialogErr(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="rounded-lg bg-oil-red text-white px-4 py-2 text-sm font-medium hover:opacity-90"
                onClick={startRegistration}
              >
                确定，开始放点
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
