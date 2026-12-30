/**
 * 地震相标注数据导出自测（切片数据：剖面 PNG + GeoJSON mask 成对）：
 * 命名/哈希、像素坐标换算（与 makePanelGeom texel-center 契约对拍 + 元数据公式 roundtrip）、
 * 坐标尺度 v2（每像素/每道/每采样增量 + 双向仿射、逐道 Inline/Xline、图片配准仿射）、
 * 标注 → Feature 几何映射（点/线/面闭合环/完备区矩形）、FeatureCollection 构建与统计、
 * 结构校验（含 v1 向后兼容）、qiepian 文件配对（只配齐全、坏 JSON 标记 ok=false、排序）。
 * 运行：npx tsx server/seismicExport.selftest.ts（纯函数，不碰数据库与磁盘）
 */
import {
  annotationToFeature,
  axisRulerTicks,
  buildExportScale,
  buildSliceExportJson,
  exportBaseName,
  hash8,
  isSliceExportJson,
  makePixelMapper,
  MAX_PNG_PIXELS,
  parsePathColumns,
  resolveExportScale,
  sectionSlug,
  sectionTitle,
  segyExportSize,
  SLICE_EXPORT_VERSION,
  sliceScaleText,
  traceAxisLabel,
} from '../seismic/annoGeoJson';
import { makePanelGeom } from '../seismic/geo';
import type { SeismicAnnotation, SeismicPanelData } from '../seismic/types';
import { pairSliceExports } from './sliceExports';
import { ibmToF32 } from './segyCore';
import { buildSegySectionBuffer } from './segyWrite';

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  OK  ${msg}`);
  } else {
    failed++;
    console.error(`  FAIL ${msg}`);
  }
}
const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;

const PANEL = { rows: 500, cols: 800, traceAxis: [2000, 2800] as [number, number], yAxis: [0, 2000] as [number, number] };
const SEL_IL = { kind: 'il' as const, pos: 1500 };
const SEL_PATH = { kind: 'path' as const, points: [[1500, 2000], [1600, 2400]] as Array<[number, number]> };

const anno = (over: Partial<SeismicAnnotation> & Pick<SeismicAnnotation, 'id' | 'kind' | 'pts'>): SeismicAnnotation => ({
  filename: 'demo.sgy',
  section: SEL_IL,
  sf: { amplitude: '高振幅', continuity: '连续', config: '平行' },
  confidence: 0.8,
  certainty: '确定',
  status: 'draft',
  description: null,
  createdBy: 1,
  createdAt: '2026-09-14T00:00:00.000Z',
  updatedAt: null,
  ...over,
});

console.log('--- 命名 ---');
{
  assert(sectionSlug(SEL_IL) === 'il_1500' && sectionSlug({ kind: 'xl', pos: 2300 }) === 'xl_2300', 'il/xl 片段');
  const ps = sectionSlug(SEL_PATH);
  assert(/^path_[0-9a-f]{8}$/.test(ps), `path 片段带 8 位哈希: ${ps}`);
  assert(sectionSlug(SEL_PATH) === ps, '同路径哈希稳定');
  assert(sectionSlug({ kind: 'path', points: [[1500, 2000], [1600, 2401]] }) !== ps, '路径不同哈希不同');
  assert(hash8('abc') === hash8('abc') && hash8('abc') !== hash8('abd'), 'hash8 稳定且区分');
  assert(exportBaseName('200P_seismic.sgy', SEL_IL) === '200P_seismic__il_1500', '基名 = 源文件去扩展 + __ + 片段');
  assert(exportBaseName('a.b.png', { kind: 'xl', pos: 7 }) === 'a.b__xl_7', '多点文件名只去最后一段扩展');
  assert(traceAxisLabel(SEL_IL) === 'Xline' && traceAxisLabel({ kind: 'xl', pos: 1 }) === 'Inline' && traceAxisLabel(SEL_PATH) === '道序号', '横轴名');
  assert(sectionTitle(SEL_IL) === 'Inline 1500' && sectionTitle(SEL_PATH) === '任意测线（2 路径点）', '剖面标题');
}

console.log('--- 像素坐标换算（GIS 约定：像素中心在 i+0.5）---');
{
  const toPx = makePixelMapper(SEL_IL, PANEL);
  const p0 = toPx([2000, 0]);
  const p1 = toPx([2800, 2000]);
  assert(near(p0[0], 0.5) && near(p0[1], 0.5), `首像素中心 ${p0}`);
  assert(near(p1[0], 799.5) && near(p1[1], 499.5), `末像素中心 ${p1}`);
  const mid = toPx([2400, 1000]);
  assert(near(mid[0], 400) && near(mid[1], 250), `中点 ${mid}`);
  // 与 SectionCanvas 的几何契约对拍：全幅视窗、画布=cols×rows 时 colToPx(traceToCol(t)) 应相同
  const g = makePanelGeom(PANEL as SeismicPanelData, { c0: 0, c1: PANEL.cols, r0: 0, r1: PANEL.rows }, PANEL.cols, PANEL.rows);
  const t = 2345.6;
  const ms = 789.1;
  const q = toPx([t, ms]);
  assert(near(q[0], g.colToPx(g.traceToCol(t)), 0.01) && near(q[1], g.rowToPx(g.msToRow(ms)), 0.01), '与 makePanelGeom 一致（2 位小数内）');
  // 元数据里给出的反算公式 roundtrip
  const step = (PANEL.traceAxis[1] - PANEL.traceAxis[0]) / (PANEL.cols - 1);
  const back = PANEL.traceAxis[0] + (q[0] - 0.5) * step;
  assert(Math.abs(back - t) < 0.02, `反算公式 roundtrip: ${back.toFixed(3)} ≈ ${t}`);
  // path 剖面：traceX = 道序号（像素列下标）→ 像素中心 i + 0.5
  const toPxPath = makePixelMapper(SEL_PATH, { ...PANEL, traceAxis: [0, PANEL.cols - 1] });
  const pp = toPxPath([12, 0]);
  assert(near(pp[0], 12.5) && near(pp[1], 0.5), `path 道序号 → 像素中心 ${pp}`);
}

console.log('--- SEG-Y 按显示比例导出：尺寸与坐标重采样 ---');
{
  // 500 道 × 3000 采样的竖长数据，绘图区 1100×700（横向铺开）
  const P = { rows: 3000, cols: 500, traceAxis: [100, 599] as [number, number], yAxis: [0, 5998] as [number, number] };
  const sz = segyExportSize(P, { w: 1100, h: 700 });
  assert(sz.width >= P.cols && sz.height >= P.rows, `两方向都不低于数据网格: ${sz.width}×${sz.height}`);
  assert(near(sz.width / sz.height, 1100 / 700, 0.01), `保持绘图区宽高比 ${(sz.width / sz.height).toFixed(3)}`);
  assert(sz.height === P.rows, '纵向（更密的一维）恰好 1 像素 = 1 采样');
  // 数据比绘图区小：至少放大到绘图区尺寸
  const small = segyExportSize({ rows: 100, cols: 80 }, { w: 1100, h: 700 });
  assert(small.width === 1100 && small.height === 700, `小数据放大到绘图区尺寸 ${small.width}×${small.height}`);
  // 像素上限：超大剖面等比缩小到 ≤ MAX_PNG_PIXELS，比例不变
  const big = segyExportSize({ rows: 12000, cols: 6000 }, { w: 1100, h: 700 });
  assert(big.width * big.height <= MAX_PNG_PIXELS * 1.001 && near(big.width / big.height, 1100 / 700, 0.01), `像素上限约束 ${big.width}×${big.height}`);
  // 坐标随 PNG 尺寸重采样：首末像素中心仍为 0.5 / W-0.5，与 PNG 严格对齐
  const toPx = makePixelMapper(SEL_IL, P, sz);
  const a = toPx([100, 0]);
  const b = toPx([599, 5998]);
  assert(near(a[0], 0.5) && near(a[1], 0.5), `首像素中心 ${a}`);
  assert(near(b[0], sz.width - 0.5) && near(b[1], sz.height - 0.5), `末像素中心 ${b}`);
  // 元数据里的两步反算公式 roundtrip（PNG 像素 → dataCol → trace）
  const t = 345.25;
  const q = toPx([t, 1234]);
  const dataCol = ((q[0] - 0.5) * (P.cols - 1)) / (sz.width - 1) + 0.5;
  const back = P.traceAxis[0] + ((dataCol - 0.5) * (P.traceAxis[1] - P.traceAxis[0])) / (P.cols - 1);
  assert(Math.abs(back - t) < 0.05, `两步反算 roundtrip: ${back.toFixed(3)} ≈ ${t}`);
  // 尺寸等于数据网格时重采样为恒等
  const same = makePixelMapper(SEL_IL, P, { width: P.cols, height: P.rows });
  const plain = makePixelMapper(SEL_IL, P);
  assert(same([300, 2000]).join() === plain([300, 2000]).join(), 'imageSize=数据网格 → 与缺省一致');
  // metadata 记录 PNG 尺寸与数据网格
  const json = buildSliceExportJson({
    source: 'big.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: P,
    annotations: [anno({ id: 9, kind: 'point', pts: [[300, 2000]] })],
    imageName: 'big__il_1500.png', imageSize: sz, render: 'x',
  });
  assert(json.metadata.width === sz.width && json.metadata.height === sz.height, 'metadata.width/height = PNG 尺寸');
  assert(json.metadata.dataCols === 500 && json.metadata.dataRows === 3000, 'metadata.dataCols/dataRows = 数据网格');
  const c = (json.features[0].geometry as { coordinates: [number, number] }).coordinates;
  assert(c[0] > 0 && c[0] < sz.width && c[1] > 0 && c[1] < sz.height, `feature 坐标落在 PNG 内 ${c}`);
}

console.log('--- 坐标尺度 v2（每像素/每道/每采样增量 + 双向仿射）---');
{
  const json = buildSliceExportJson({
    source: 'demo.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: PANEL,
    annotations: [anno({ id: 1, kind: 'point', pts: [[2400, 1000]] })],
    imageName: 'demo__il_1500.png', render: 'x',
  });
  const s = json.metadata.scale;
  assert(SLICE_EXPORT_VERSION === 5 && json.metadata.version === 5, '导出格式版本 5（v4 sgyInfo + v5 traceOrdered 二维道序对齐）');
  assert(s.x.from === 2000 && s.x.to === 2800 && s.x.pixels === 800 && s.x.dataSteps === 800, '横轴端点/像素数/道数');
  assert(s.y.from === 0 && s.y.to === 2000 && s.y.pixels === 500 && s.y.dataSteps === 500, '纵轴端点/像素数/采样数');
  assert(s.x.label === 'Xline' && s.x.unit === '线号' && s.y.label === 'TWT' && s.y.unit === 'ms', '轴名与单位');
  assert(near(s.x.perPixel, 800 / 799, 1e-5) && near(s.x.perDataStep, 800 / 799, 1e-5), `横轴每像素/每道增量 ${s.x.perPixel}`);
  assert(near(s.y.perPixel, 2000 / 499, 1e-5) && near(s.sampleIntervalMs, 2000 / 499, 1e-5), `纵轴增量 = 采样间隔 ${s.sampleIntervalMs}`);
  assert(near(s.pixelsPerCol, 1, 1e-9) && near(s.pixelsPerRow, 1, 1e-9), '1px = 1 道 × 1 采样时跨度为 1');
  // 双向仿射：与 makePixelMapper（texel-center 契约）逐点对拍
  const toPx = makePixelMapper(SEL_IL, PANEL);
  let okValue = true;
  let okPixel = true;
  for (const [t, ms] of [[2000, 0], [2345.25, 789.1], [2800, 2000]] as Array<[number, number]>) {
    const [px, py] = toPx([t, ms]);
    const backT = s.x.toValue.a * px + s.x.toValue.b;
    const backMs = s.y.toValue.a * py + s.y.toValue.b;
    if (Math.abs(backT - t) > 0.02 || Math.abs(backMs - ms) > 0.02) okValue = false;
    const px2 = s.x.toPixel.a * t + s.x.toPixel.b;
    const py2 = s.y.toPixel.a * ms + s.y.toPixel.b;
    if (Math.abs(px2 - px) > 0.02 || Math.abs(py2 - py) > 0.02) okPixel = false;
  }
  assert(okValue, 'toValue：像素 → 线号/TWT 反算一致');
  assert(okPixel, 'toPixel：线号/TWT → 像素正算一致');

  // PNG 尺寸 ≠ 数据网格（SEG-Y 按显示比例重采样）：perDataStep 不变、perPixel 随尺寸缩放
  const P = { rows: 3000, cols: 500, traceAxis: [100, 599] as [number, number], yAxis: [0, 5998] as [number, number] };
  const sz = segyExportSize(P, { w: 1100, h: 700 });
  const big = buildSliceExportJson({
    source: 'big.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: P,
    annotations: [anno({ id: 2, kind: 'point', pts: [[300, 2000]] })],
    imageName: 'big__il_1500.png', imageSize: sz, render: 'x',
  });
  const bs = big.metadata.scale;
  assert(near(bs.x.perDataStep, 499 / 499, 1e-5) && near(bs.sampleIntervalMs, 5998 / 2999, 1e-5), '重采样不改变每道/每采样增量');
  assert(near(bs.x.perPixel, 499 / (sz.width - 1), 1e-5) && near(bs.y.perPixel, 5998 / (sz.height - 1), 1e-5), '每像素增量随 PNG 尺寸缩放');
  assert(near(bs.pixelsPerCol, (sz.width - 1) / 499, 1e-5), `1 道占 ${bs.pixelsPerCol} px`);
  assert(bs.x.perPixel !== s.x.perPixel, '不同 PNG 尺寸下每像素增量不同');

  // 任意测线：横轴 = 道序号，逐道 (Inline, Xline) 一并导出
  const cols = { inline: [1500, 1501, 1503], xline: [2000, 2010, 2030] };
  const pp = { rows: 4, cols: 3, traceAxis: [0, 2] as [number, number], yAxis: [0, 3] as [number, number] };
  const pj = buildSliceExportJson({
    source: 'path.sgy', sourceFormat: 'segy', sel: SEL_PATH, panel: pp,
    annotations: [anno({ id: 3, kind: 'point', pts: [[1, 0]], section: SEL_PATH })],
    imageName: 'path__path_xxxx.png', pathColumns: cols, render: 'x',
  });
  assert(pj.metadata.scale.x.label === '道序号' && pj.metadata.scale.x.unit === '道', '任意测线横轴为道序号');
  assert(near(pj.metadata.scale.x.toValue.a * 0.5 + pj.metadata.scale.x.toValue.b, 0, 1e-9), '首像素中心 = 第 0 道');
  assert(pj.metadata.pathColumns?.inline.length === 3 && pj.metadata.pathColumns.xline[2] === 2030, '逐道 Inline/Xline 随导出');
  assert(pj.metadata.registration === undefined, '非图片剖面无配准块');
  assert(json.metadata.pathColumns === undefined, 'il 剖面无 pathColumns（线号由 traceAxis 给出）');

  // 任意测线的 X-Cols-Il / X-Cols-Xl 头解析
  const mk = (h: Record<string, string | null>) => ({ get: (n: string) => h[n] ?? null });
  const parsed = parsePathColumns(mk({ 'X-Cols-Il': '1500,1501.5', 'X-Cols-Xl': '2000,2010' }));
  assert(parsed?.inline[1] === 1501.5 && parsed.xline[0] === 2000, 'path 头解析为数值数组');
  assert(parsePathColumns(mk({ 'X-Cols-Il': '1500' })) === undefined, '缺 X-Cols-Xl → undefined');
  assert(parsePathColumns(mk({ 'X-Cols-Il': '1500,1501', 'X-Cols-Xl': '2000' })) === undefined, '长度不一致 → undefined');
  assert(parsePathColumns(mk({ 'X-Cols-Il': '1500,a', 'X-Cols-Xl': '2000,2010' })) === undefined, '非数值 → undefined');

  // 图片剖面：配准记录 + 原图像素 → 线号/TWT 的仿射
  const reg = {
    kind: 'il' as const, pos: 1500, imgW: 1200, imgH: 800,
    calib: [{ px: 200, py: 100, x: 2000, y: 0 }, { px: 1000, py: 600, x: 2800, y: 2000 }],
    cropPts: [], crop: { x: 200, y: 100, w: 800, h: 500 },
    traceAxis: [2000, 2800] as [number, number], yAxis: [0, 2000] as [number, number],
  };
  // 配准面板：裁切边缘值收缩半个像素 = 首末像素中心值
  const ip = { rows: 500, cols: 800, traceAxis: [2002, 2798] as [number, number], yAxis: [2, 1998] as [number, number] };
  const rj = buildSliceExportJson({
    source: 'sec.png', sourceFormat: 'image', sel: SEL_IL, panel: ip,
    annotations: [anno({ id: 4, kind: 'polygon', pts: [[2002, 2], [2798, 2], [2798, 1998]] })],
    imageName: 'sec__il_1500.png', registration: reg, render: 'x',
  });
  const r = rj.metadata.registration!;
  assert(!!r && r.registration.imgW === 1200 && r.registration.crop.w === 800, '配准块含原图尺寸与裁切范围');
  assert(near(r.imagePixelToTrace.a, 1) && near(r.imagePixelToTrace.b, 1800), `原图 px → Xline：${JSON.stringify(r.imagePixelToTrace)}`);
  assert(near(r.imagePixelToTwt.a, 4) && near(r.imagePixelToTwt.b, -400), `原图 py → TWT：${JSON.stringify(r.imagePixelToTwt)}`);
  const traceAtCalib = r.imagePixelToTrace.a * 1000 + r.imagePixelToTrace.b;
  assert(near(traceAtCalib, 2800), '第二个标定点反算回其线号');
  assert(near(rj.metadata.scale.y.perPixel, (1998 - 2) / 499, 1e-5), '图片剖面纵轴尺度按裁切像素网格');

  // 随机配置：仿射与 pixelCoord 里的两步公式逐点等价（含重采样与反向轴）
  let seed = 42;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  let okRandom = true;
  for (let i = 0; i < 40; i++) {
    const cols = 3 + Math.floor(rnd() * 900);
    const rows = 3 + Math.floor(rnd() * 900);
    const w = cols + Math.floor(rnd() * 400);
    const h = rows + Math.floor(rnd() * 400);
    const t0 = 1000 + rnd() * 2000;
    const t1 = t0 + (rnd() - 0.3) * 1500; // 允许反向（线号随像素递减）
    const y0 = rnd() * 500;
    const y1 = y0 + (rnd() - 0.2) * 2500;
    const s2 = buildExportScale(SEL_IL, { rows, cols, traceAxis: [t0, t1], yAxis: [y0, y1] }, w, h);
    for (const fx of [0.5, w * 0.31 + 0.5, w - 0.5]) {
      const dataCol = ((fx - 0.5) * (cols - 1)) / (w - 1) + 0.5;
      const want = t0 + ((dataCol - 0.5) * (t1 - t0)) / (cols - 1);
      const got = s2.x.toValue.a * fx + s2.x.toValue.b;
      if (Math.abs(got - want) > 0.01) okRandom = false;
    }
  }
  assert(okRandom, '仿射与两步公式在 40 组随机配置下等价（含重采样与反向轴）');

  // 尺度摘要：v2 有、v1 无
  const st = sliceScaleText(json.metadata) ?? '';
  assert(st.startsWith('1 px = 1 Xline') && st.includes('ms'), `尺度摘要 ${st}`);
  assert(sliceScaleText({}) === null, 'v1 元数据无 scale → 摘要 null');
  const v1 = { type: 'FeatureCollection', metadata: { source: 'x.sgy', image: 'x.png', width: 10, height: 10 }, features: [] };
  assert(isSliceExportJson(v1), 'v1（无 scale/registration）仍通过结构校验');
}

console.log('--- 预览尺标（刻度 → 屏幕坐标）---');
{
  const sample = buildSliceExportJson({
    source: 'demo.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: PANEL,
    annotations: [anno({ id: 1, kind: 'point', pts: [[2400, 1000]] })],
    imageName: 'demo__il_1500.png', render: 'x',
  });
  const sc = sample.metadata.scale;
  // 视窗 = 全图（800×500 像素），绘图区 1224×803（已扣掉左轴 56px）
  const vb = { x: 0, y: 0, w: PANEL.cols, h: PANEL.rows };
  const box = { w: 1224, h: 803 };
  const s = Math.min(box.w / vb.w, box.h / vb.h);
  const xmap = { scale: s, offset: (box.w - vb.w * s) / 2 };
  const xt = axisRulerTicks(sc.x, { from: vb.x, span: vb.w }, xmap, box.w / 90, box.w);
  assert(xt.length >= 3, `横轴刻度数 ${xt.length}`);
  let mono = true;
  for (let i = 1; i < xt.length; i++) {
    if (!(xt[i].value > xt[i - 1].value) || !(xt[i].pos > xt[i - 1].pos)) mono = false;
    if (xt[i].label !== String(xt[i].value)) mono = false;
  }
  assert(mono, '刻度值/位置单调递增且标签与值一致');
  const gaps = xt.slice(1).map((t, i) => t.pos - xt[i].pos);
  assert(gaps.length > 0 && Math.max(...gaps) / Math.min(...gaps) < 1.001, '刻度等距');
  let okBack = true;
  for (const t of xt) {
    const ux = (t.pos - xmap.offset) / s + vb.x;
    const back = sc.x.toValue.a * ux + sc.x.toValue.b;
    if (Math.abs(back - t.value) > 1e-3) okBack = false;
    if (t.pos < 0 || t.pos > box.w) okBack = false;
  }
  assert(okBack, '刻度位置 → 像素 → 物理值可复原，且都在绘图区内');
  assert(xt.every((t) => t.value >= 2000 && t.value <= 2800), '刻度限制在轴值域内（2000–2800）');
  // 纵轴：全图刻度覆盖 0–2000；放大到 100..200 行只显示对应区间（400–800 ms）
  const ymap = { scale: s, offset: (box.h - vb.h * s) / 2 };
  const yFull = axisRulerTicks(sc.y, { from: 0, span: PANEL.rows }, ymap, box.h / 70, box.h);
  const yZoom = axisRulerTicks(sc.y, { from: 100, span: 100 }, { scale: 8, offset: 0 }, box.h / 70, box.h);
  assert(yFull.length > 2 && yFull[0].value === 0 && yFull[yFull.length - 1].value === 2000, `纵轴全图刻度 ${yFull.length} 个（0–2000）`);
  assert(yZoom.length > 2 && yZoom.every((t) => t.value >= 400 && t.value <= 800), `放大后只显示视窗内刻度 ${yZoom.map((t) => t.label).join(',')}`);
  assert(yZoom.every((t) => t.pos >= 0 && t.pos <= box.h), '放大后刻度都在绘图区内');
  // 退化输入不出刻度
  assert(axisRulerTicks(sc.x, { from: 0, span: 0 }, xmap, 5, box.w).length === 0, '跨度 0 → 无刻度');
  assert(axisRulerTicks(sc.x, { from: 0, span: 800 }, { scale: 0, offset: 0 }, 5, box.w).length === 0, '缩放 0 → 无刻度');
  // v1 旧文件（无 scale）：按端点现算，尺标与 v2 完全一致
  const v1meta = { ...sample.metadata, scale: undefined } as unknown as typeof sample.metadata;
  const resolved = resolveExportScale(v1meta);
  assert(
    !!resolved &&
      resolved.x.perPixel === sc.x.perPixel &&
      resolved.sampleIntervalMs === sc.sampleIntervalMs &&
      resolved.y.toPixel.b === sc.y.toPixel.b,
    'v1 旧文件现算尺度与 v2 一致（老导出也能画尺标）',
  );
  const v1Ticks = axisRulerTicks(resolved!.x, { from: vb.x, span: vb.w }, xmap, box.w / 90, box.w);
  assert(v1Ticks.length === xt.length && v1Ticks[0].pos === xt[0].pos, 'v1 与 v2 的横轴刻度完全重合');
  assert(resolveExportScale({ ...sample.metadata, scale: undefined, yAxis: undefined } as unknown as typeof sample.metadata) === null, '缺轴信息 → null（不画尺标）');
  // 早期图片剖面导出没记 dataCols/dataRows：按 PNG 即数据网格现算
  const legacy = {
    ...sample.metadata,
    scale: undefined,
    dataCols: undefined,
    dataRows: undefined,
    width: 400,
    height: 200,
    traceAxis: [2200, 2600],
    yAxis: [1000, 1600],
  } as unknown as typeof sample.metadata;
  const legacySc = resolveExportScale(legacy);
  assert(
    !!legacySc &&
      legacySc.x.dataSteps === 400 &&
      legacySc.y.dataSteps === 200 &&
      near(legacySc.x.perPixel, 400 / 399, 1e-5) &&
      near(legacySc.y.perPixel, 600 / 199, 1e-5),
    `缺 dataCols/dataRows 的老文件按 width/height 现算（1px = 1 道 × 1 采样，${legacySc?.y.perPixel} ms/px）`,
  );
}

console.log('--- JSON ↔ 2D SEG-Y 对齐（sgyInfo）---');
{
  const SEL = { kind: 'il' as const, pos: 7 };
  const panel = { rows: 3, cols: 2, traceAxis: [100, 101] as [number, number], yAxis: [10, 16] as [number, number] };
  const data = new Float32Array([11, 21, 12, 22, 13, 23]); // 行主序 [rows, cols]：trace0=[11,12,13], trace1=[21,22,23]
  const json = buildSliceExportJson({
    source: 'align.sgy', sourceFormat: 'segy', sel: SEL, panel,
    annotations: [
      anno({ id: 1, kind: 'point', pts: [[100, 10]], section: SEL }),
      anno({ id: 2, kind: 'point', pts: [[101, 16]], section: SEL }),
    ],
    imageName: 'align__il_7.png', sgy: 'align__il_7.sgy', render: 'x',
  });
  const info = json.metadata.sgyInfo!;
  assert(!!info, '有 sgy 时附带 sgyInfo');
  assert(info.traces === json.metadata.dataCols && info.samplesPerTrace === json.metadata.dataRows && info.traces === 2 && info.samplesPerTrace === 3, 'sgyInfo 道数/采样数与 metadata 一致');
  assert(json.metadata.traceOrdered === false && info.traceOrdered === false && info.lineHeaderMode === 'actual', '有真实线号的剖面：traceOrdered=false、lineHeaderMode=actual');
  assert(info.revision === 1 && info.byteOrder === 'big-endian' && info.formatCode === 1 && info.sampleFormat === '4-byte IBM float', 'SEG-Y 格式约定与写出器一致');
  assert(info.sampleIntervalUs === Math.round(json.metadata.scale.sampleIntervalMs * 1000) && info.sampleIntervalUs === 3000, `采样间隔换算 ${info.sampleIntervalUs} μs`);
  assert(info.t0Ms === Math.round(json.metadata.yAxis[0]) && info.t0Ms === 10, '延迟时间 = yAxis[0] 取整');
  assert(info.headerBytes.inline[0] === 189 && info.headerBytes.crossline[0] === 193 && info.headerBytes.sampleCount[0] === 115 && info.headerBytes.sampleInterval[0] === 117 && info.headerBytes.delay[0] === 109, '标准道头字节位');
  assert(info.traceColumns?.inline.join() === '7,7' && info.traceColumns?.xline.join() === '100,101', '逐道 Inline/Xline 与 metadata 道轴一致');
  assert(info.traceHeaderRounding === 'exact' && info.traceIndexBase === 0 && info.sampleIndexBase === 0, '索引基准 0 且整数线号精确写入');
  // 用 JSON 里的 sgyInfo 参数写出 SEG-Y，按 JSON 公式定位道/采样并核对道头与样值
  const sgy = buildSegySectionBuffer({
    sourceName: 'align.sgy', sectionLabel: 'INLINE 7', data, rows: 3, cols: 2,
    inlineNo: info.traceColumns!.inline, crosslineNo: info.traceColumns!.xline,
    sampleIntervalUs: info.sampleIntervalUs, t0Ms: info.t0Ms,
  });
  const base = 3600;
  const stride = 240 + 3 * 4;
  const checkPoint = (
    feature: (typeof json.features)[number],
    expectTrace: number,
    expectSample: number,
    expectValue: number,
  ): void => {
    const [traceX, twt] = feature.properties.sectionCoords[0];
    const traceIndex = json.metadata.section.kind === 'path'
      ? traceX
      : (traceX - json.metadata.traceAxis[0]) / json.metadata.scale.x.perDataStep;
    const sampleIndex = (twt - json.metadata.yAxis[0]) / json.metadata.scale.sampleIntervalMs;
    const c = Math.round(traceIndex);
    const r = Math.round(sampleIndex);
    const h = base + c * stride;
    const inline = sgy.readInt32BE(h + 188);
    const xline = sgy.readInt32BE(h + 192);
    const value = ibmToF32(sgy.readUInt32BE(h + 240 + r * 4));
    assert(
      c === expectTrace && r === expectSample && inline === info.traceColumns!.inline[c] &&
        xline === info.traceColumns!.xline[c] && value === expectValue,
      `feature#${feature.id} → 道 c=${c}, 采样 r=${r}, 道头 (${inline},${xline})，样值 ${value}`,
    );
  };
  checkPoint(json.features[0], 0, 0, 11);
  checkPoint(json.features[1], 1, 2, 23);
  // 二维无 Inline/Crossline：JSON 横轴=道号，SEG-Y 道头线号清零，按 trace 顺序对齐
  const orderedPanel = { rows: 3, cols: 2, traceAxis: [1, 2] as [number, number], yAxis: [10, 16] as [number, number] };
  const orderedJson = buildSliceExportJson({
    source: 'ordered.sgy', sourceFormat: 'segy', sel: { kind: 'il', pos: 1 }, panel: orderedPanel,
    annotations: [anno({ id: 9, kind: 'point', pts: [[1, 10]], section: { kind: 'il', pos: 1 } })],
    imageName: 'ordered__il_1.png', sgy: 'ordered__il_1.sgy', traceOrdered: true, render: 'x',
  });
  const oi = orderedJson.metadata.sgyInfo!;
  assert(orderedJson.metadata.traceOrdered === true, 'traceOrdered 写入 metadata');
  assert(orderedJson.metadata.traceAxisLabel === '道号' && orderedJson.metadata.scale.x.label === '道号' && orderedJson.metadata.scale.x.unit === '道', '无道头二维：横轴名/单位改为道号/道');
  assert(orderedJson.metadata.scale.x.perDataStep === 1, '无道头二维：每道横轴增量为 1 道号');
  assert(oi.traceOrdered === true && oi.lineHeaderMode === 'zero' && oi.traceColumns === undefined && oi.traceHeaderRounding === 'none', 'sgyInfo 标记道头线号清零且不输出虚拟 traceColumns');
  assert(oi.traceIndexFormula.includes('traceOrdered') && orderedJson.metadata.pixelCoord.includes('道头 189–196'), 'traceOrdered 公式与清零说明写入 JSON');
  // path：sectionCoords x = 道序号（0-based），JSON 保留分数线号，道头取整
  const pathPanel = { rows: 2, cols: 2, traceAxis: [0, 1] as [number, number], yAxis: [0, 2] as [number, number] };
  const pathJson = buildSliceExportJson({
    source: 'path.sgy', sourceFormat: 'segy', sel: SEL_PATH, panel: pathPanel,
    annotations: [anno({ id: 3, kind: 'point', pts: [[1, 0]], section: SEL_PATH })],
    imageName: 'path.png', sgy: 'path.sgy',
    pathColumns: { inline: [1500.6, 1501.4], xline: [2000.4, 2001.6] }, render: 'x',
  });
  const pi = pathJson.metadata.sgyInfo!;
  assert(pi.traceHeaderRounding === 'nearest' && pi.traceColumns?.inline[0] === 1500.6 && pi.traceColumns?.xline[1] === 2001.6, 'path 分数线路 JSON 保留，道头标注取整');
  const pathSgy = buildSegySectionBuffer({
    sourceName: 'path.sgy', sectionLabel: 'ARBITRARY PATH', data: new Float32Array([1, 2, 3, 4]), rows: 2, cols: 2,
    inlineNo: pi.traceColumns!.inline, crosslineNo: pi.traceColumns!.xline,
    sampleIntervalUs: pi.sampleIntervalUs, t0Ms: pi.t0Ms,
  });
  const pTrace = pathJson.features[0].properties.sectionCoords[0][0]; // 道序号 = 1
  const pb = base + pTrace * (240 + 2 * 4);
  assert(
    pathSgy.readInt32BE(pb + 188) === 1501 && pathSgy.readInt32BE(pb + 192) === 2002,
    'path 道序号 1 对应道头取整后的 (1501, 2002)',
  );
}

console.log('--- 标注 → Feature ---');
{
  const toPx = makePixelMapper(SEL_IL, PANEL);
  const pt = annotationToFeature(anno({ id: 1, kind: 'point', pts: [[2400, 1000]] }), toPx);
  assert(pt?.geometry.type === 'Point' && near((pt.geometry as { coordinates: [number, number] }).coordinates[0], 400), '点 → Point');
  const ln = annotationToFeature(anno({ id: 2, kind: 'line', pts: [[2000, 0], [2800, 2000]] }), toPx);
  assert(ln?.geometry.type === 'LineString' && (ln.geometry as { coordinates: unknown[] }).coordinates.length === 2, '线 → LineString');
  const pg = annotationToFeature(anno({ id: 3, kind: 'polygon', pts: [[2100, 100], [2700, 100], [2700, 900]] }), toPx);
  const ring = (pg?.geometry as { coordinates: Array<Array<[number, number]>> }).coordinates[0];
  assert(pg?.geometry.type === 'Polygon' && ring.length === 4 && ring[0][0] === ring[3][0] && ring[0][1] === ring[3][1], '面 → Polygon 自动闭合');
  const pgClosed = annotationToFeature(anno({ id: 4, kind: 'polygon', pts: [[2100, 100], [2700, 100], [2700, 900], [2100, 100]] }), toPx);
  assert((pgClosed?.geometry as { coordinates: unknown[][] }).coordinates[0].length === 4, '已闭合的环不重复追加');
  const roi = annotationToFeature(anno({ id: 5, kind: 'roi', pts: [[2700, 900], [2100, 100]], sf: null }), toPx);
  const rr = (roi?.geometry as { coordinates: Array<Array<[number, number]>> }).coordinates[0];
  assert(roi?.geometry.type === 'Polygon' && rr.length === 5 && rr[0][0] < rr[1][0] && rr[1][1] < rr[2][1], '完备区 → 归一化矩形环（5 点）');
  assert(roi?.properties.facets === null && pg?.properties.facets?.amplitude === '高振幅', '完备区 facets=null，其余带观察属性');
  assert(pg?.properties.sectionCoords.length === 3 && pg.properties.sectionCoords[0][0] === 2100, '原始剖面坐标保留');
  assert(annotationToFeature(anno({ id: 6, kind: 'polygon', pts: [[1, 1], [2, 2]] }), toPx) === null, '点数不足返回 null');
}

console.log('--- FeatureCollection 构建 ---');
{
  const annotations: SeismicAnnotation[] = [
    anno({ id: 1, kind: 'polygon', pts: [[2100, 100], [2700, 100], [2700, 900]], status: 'confirmed' }),
    anno({ id: 2, kind: 'point', pts: [[2400, 1000]] }),
    anno({ id: 3, kind: 'roi', pts: [[2000, 0], [2800, 2000]], sf: null }),
    anno({ id: 4, kind: 'polygon', pts: [[2100, 100], [2700, 100], [2700, 900]], section: { kind: 'il', pos: 1501 } }),
    anno({ id: 5, kind: 'line', pts: [[2000, 0], [2800, 2000]], section: { kind: 'xl', pos: 1500 } }),
  ];
  const json = buildSliceExportJson({
    source: 'demo.sgy',
    sourceFormat: 'segy',
    sel: SEL_IL,
    panel: PANEL,
    annotations,
    imageName: 'demo__il_1500.png',
    render: 'test',
    now: new Date('2026-09-14T08:00:00.000Z'),
  });
  assert(json.type === 'FeatureCollection' && json.features.length === 3, '仅当前剖面的 3 条（排除 il 1501 与 xl 1500）');
  assert(json.metadata.counts.total === 3 && json.metadata.counts.confirmed === 1 && json.metadata.counts.draft === 2, '统计 total/confirmed/draft');
  assert(json.metadata.counts.byKind.polygon === 1 && json.metadata.counts.byKind.roi === 1 && json.metadata.counts.byKind.point === 1, 'byKind');
  const m = json.metadata;
  assert(m.version === SLICE_EXPORT_VERSION && m.source === 'demo.sgy' && m.image === 'demo__il_1500.png', '元数据来源/配对图片');
  assert(m.width === 800 && m.height === 500 && m.traceAxis[1] === 2800 && m.yAxis[1] === 2000, '尺寸与轴');
  assert(m.traceAxisLabel === 'Xline' && m.yAxisLabel === 'TWT (ms)' && m.sectionKey === 'il:1500', '轴名与剖面键');
  assert(m.exportedAt === '2026-09-14T08:00:00.000Z' && m.pixelCoord.includes('i+0.5'), '导出时间与坐标约定说明');
  assert(isSliceExportJson(json), '结构校验通过');
  const round = JSON.parse(JSON.stringify(json)) as unknown;
  assert(isSliceExportJson(round), 'JSON 序列化 roundtrip 仍合法');
  assert(!isSliceExportJson({ type: 'FeatureCollection', features: [] }), '缺 metadata 拒绝');
  assert(!isSliceExportJson({ type: 'Feature', metadata: m, features: [] }), 'type 不对拒绝');
}

console.log('--- 切片文件配对 ---');
{
  const goodJson = buildSliceExportJson({
    source: 'a.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: PANEL,
    annotations: [anno({ id: 1, kind: 'point', pts: [[2400, 1000]] })],
    imageName: 'a__il_1500.png', render: 'x',
  });
  const rows = [
    { filename: 'a__il_1500.png', project: 'P1', sizeBytes: 1000, date: '2026-09-14T01:00:00.000Z' },
    { filename: 'a__il_1500.json', project: 'P1', sizeBytes: 24, date: '2026-09-14T01:00:01.000Z' },
    { filename: 'b__xl_1.png', project: 'P1', sizeBytes: 5, date: '2026-09-14T02:00:00.000Z' },
    { filename: 'c__xl_2.json', project: 'P1', sizeBytes: 5, date: '2026-09-14T02:00:00.000Z' },
    { filename: 'd__il_9.png', project: 'P2', sizeBytes: 10, date: '2026-09-14T03:00:00.000Z' },
    { filename: 'd__il_9.json', project: 'P2', sizeBytes: 10, date: '2026-09-14T03:00:00.000Z' },
    { filename: 'e.txt', project: 'P2', sizeBytes: 10, date: '2026-09-14T04:00:00.000Z' },
  ];
  const pairs = pairSliceExports(rows, (fn) => {
    if (fn === 'a__il_1500.json') return goodJson;
    throw new Error('bad json');
  });
  assert(pairs.length === 2, `只配对齐全的两对（b 缺 json、c 缺 png、txt 忽略）: ${pairs.map((p) => p.name).join(',')}`);
  assert(pairs[0].name === 'd__il_9' && pairs[1].name === 'a__il_1500', '按日期倒序');
  const a = pairs[1];
  assert(a.ok && a.source === 'a.sgy' && a.section?.kind === 'il' && a.width === 800 && a.counts?.total === 1, 'a：元数据解析入列');
  assert(!!a.scaleText && a.scaleText.includes('px ='), `a：坐标尺度摘要入列 ${a.scaleText}`);
  assert(a.png === 'a__il_1500.png' && a.json === 'a__il_1500.json' && a.project === 'P1' && a.date === '2026-09-14T01:00:01.000Z', 'a：文件名/项目/取较新日期');
  assert(a.sizeText === '1.0 KB' || a.sizeText === '1 KB' || /KB/.test(a.sizeText), `a：合计大小 ${a.sizeText}`);
  const d = pairs[0];
  assert(!d.ok && d.source === undefined && d.png === 'd__il_9.png', 'd：JSON 损坏 → ok=false 仍列出');
  // v1 旧文件（无 scale）：列表里也用端点现算给出尺度摘要
  const v1Json = { ...goodJson, metadata: { ...goodJson.metadata, scale: undefined } };
  const v1Pairs = pairSliceExports(
    [
      { filename: 'v1.sgy__il_1.png', project: 'P1', sizeBytes: 1, date: '2026-09-14T05:00:00.000Z' },
      { filename: 'v1.sgy__il_1.json', project: 'P1', sizeBytes: 1, date: '2026-09-14T05:00:00.000Z' },
    ],
    () => v1Json,
  );
  assert(v1Pairs.length === 1 && !!v1Pairs[0].scaleText, `v1 旧文件列表也给尺度摘要 ${v1Pairs[0]?.scaleText}`);
  // v3：SEG-Y 来源剖面带 <基名>.sgy，配对结果列出可下载的 SEG-Y
  const sgyJson = buildSliceExportJson({
    source: 'f.sgy', sourceFormat: 'segy', sel: SEL_IL, panel: PANEL,
    annotations: [anno({ id: 1, kind: 'point', pts: [[2400, 1000]] })],
    imageName: 'f__il_1500.png', sgy: 'f__il_1500.sgy', render: 'x',
  });
  assert(sgyJson.metadata.sgy === 'f__il_1500.sgy', 'metadata.sgy 记录配对 SEG-Y 文件名');
  const sgyPairs = pairSliceExports(
    [
      { filename: 'f__il_1500.png', project: 'P1', sizeBytes: 1000, date: '2026-09-14T06:00:00.000Z' },
      { filename: 'f__il_1500.json', project: 'P1', sizeBytes: 24, date: '2026-09-14T06:00:00.000Z' },
      { filename: 'f__il_1500.sgy', project: 'P1', sizeBytes: 2000, date: '2026-09-14T06:00:01.000Z' },
      { filename: 'g__il_1500.png', project: 'P1', sizeBytes: 1000, date: '2026-09-14T06:00:00.000Z' },
      { filename: 'g__il_1500.json', project: 'P1', sizeBytes: 24, date: '2026-09-14T06:00:00.000Z' },
    ],
    (fn) => (fn.startsWith('f__') || fn.startsWith('g__') ? sgyJson : (() => { throw new Error('bad'); })()),
  );
  assert(sgyPairs.length === 2, '带/不带 SEG-Y 的 PNG+JSON 都可配对');
  const f = sgyPairs.find((p) => p.name === 'f__il_1500')!;
  const g = sgyPairs.find((p) => p.name === 'g__il_1500')!;
  assert(f.sgy === 'f__il_1500.sgy' && g.sgy === undefined, 'SEG-Y 配对：有则列出、无则缺省');
  assert(f.date === '2026-09-14T06:00:01.000Z' && /KB/.test(f.sizeText), 'SEG-Y 参与日期/合计大小');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
