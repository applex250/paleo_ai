/**
 * 地震相标注数据导出自测（切片数据：剖面 PNG + GeoJSON mask 成对）：
 * 命名/哈希、像素坐标换算（与 makePanelGeom texel-center 契约对拍 + 元数据公式 roundtrip）、
 * 标注 → Feature 几何映射（点/线/面闭合环/完备区矩形）、FeatureCollection 构建与统计、
 * 结构校验、qiepian 文件配对（只配齐全、坏 JSON 标记 ok=false、排序）。
 * 运行：npx tsx server/seismicExport.selftest.ts（纯函数，不碰数据库与磁盘）
 */
import {
  annotationToFeature,
  buildSliceExportJson,
  exportBaseName,
  hash8,
  isSliceExportJson,
  makePixelMapper,
  MAX_PNG_PIXELS,
  sectionSlug,
  sectionTitle,
  segyExportSize,
  SLICE_EXPORT_VERSION,
  traceAxisLabel,
} from '../seismic/annoGeoJson';
import { makePanelGeom } from '../seismic/geo';
import type { SeismicAnnotation, SeismicPanelData } from '../seismic/types';
import { pairSliceExports } from './sliceExports';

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
  assert(a.png === 'a__il_1500.png' && a.json === 'a__il_1500.json' && a.project === 'P1' && a.date === '2026-09-14T01:00:01.000Z', 'a：文件名/项目/取较新日期');
  assert(a.sizeText === '1.0 KB' || a.sizeText === '1 KB' || /KB/.test(a.sizeText), `a：合计大小 ${a.sizeText}`);
  const d = pairs[0];
  assert(!d.ok && d.source === undefined && d.png === 'd__il_9.png', 'd：JSON 损坏 → ok=false 仍列出');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
