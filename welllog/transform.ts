// SheetJS 解析出的"表名 → 二维数组(首行表头)" → WellLogData。
// 输入：XLSX.utils.sheet_to_json(sheet, {header:1, raw:true, defval:null}) 的聚合。
// 预览/编辑共用：测井白名单 + 离散有效数值列；非曲线仅岩性/组/段/微相/亚相/相。

import {
  CURVE_FALLBACK_PALETTE,
  CURVE_META,
  DISPLAY_RANGES,
  curveSemanticName,
  getDisplayRange,
} from './config';
import type {
  AnyTrackConfig,
  CurveData,
  IntervalItem,
  IntervalSource,
  LithologyInterval,
  WellIntervals,
  WellLogData,
} from './types';
import {
  MEASURED_CURVE_ALLOWLIST_SET,
  classifySheetNames,
  isReservedCurveColumn,
  type SheetCategory,
} from '../shared/wellWorkbookSchema';

type Matrix = unknown[][];

/** Worker 写入的幂等操作记录表；解析区间时必须跳过，避免污染轨道数据。 */
const INTERVAL_OPS_SHEET = '__interval_ops';

const NULL_TOKENS = new Set(['-9999', '-999', '-9999.0', '-999.25', 'null', 'nan', 'na', '']);

function isInternalSheetName(sn: string): boolean {
  return sn === INTERVAL_OPS_SHEET || sn.startsWith('__');
}

/** 解析数值；"-9999/-999.25"/空/非数 → null（缺测断点）。对齐 GeoViz _SENTINEL_VALUES。 */
function parseNum(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    if (v === -9999 || v === -999 || v === -999.25) return null;
    return v;
  }
  const s = String(v).trim();
  if (NULL_TOKENS.has(s.toLowerCase())) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const headerOf = (m: Matrix): string[] => (m[0] ?? []).map((h) => String(h ?? '').trim());

function indexOf(header: string[], names: string[]): number {
  for (const n of names) {
    const i = header.indexOf(n);
    if (i >= 0) return i;
  }
  return -1;
}

/** 深度列：精确"深度"优先，其次含"深度"/"depth"。 */
function findDepthIdx(header: string[]): number {
  const exact = header.indexOf('深度');
  if (exact >= 0) return exact;
  for (let i = 0; i < header.length; i++) {
    if (header[i].includes('深度') || header[i].toLowerCase().includes('depth')) return i;
  }
  return -1;
}

/** 按分类取 workbook 中第一个匹配 sheet（名可带井号后缀）。 */
function sheetByCategory(
  sheets: Record<string, Matrix>,
  category: SheetCategory,
): { sheetName: string; matrix: Matrix } | null {
  const names = Object.keys(sheets).filter((n) => !isInternalSheetName(n));
  const { byCategory } = classifySheetNames(names);
  const list = byCategory[category];
  if (!list || list.length === 0) return null;
  const sheetName = list[0]!;
  return { sheetName, matrix: sheets[sheetName] ?? [] };
}

/**
 * 单 sheet 曲线列：columnFilter 控制候选；跳过保留列与全缺测列。
 * CurveData.name = xlsx 原列名（绝不 DT→AC / MLR4C→RT / MLR1C→RXO）；
 * 色/线型/量程按语义键或 CURVE_META/DISPLAY_RANGES 命中。
 */
function readCurvesFromSheet(
  matrix: Matrix,
  columnFilter: (colName: string) => boolean,
): CurveData[] {
  if (matrix.length === 0) return [];
  const header = headerOf(matrix);
  const depthIdx = findDepthIdx(header);
  if (depthIdx < 0) return [];

  const depths: number[] = [];
  const rows: number[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const d = parseNum(matrix[r]?.[depthIdx]);
    if (d == null) continue;
    depths.push(d);
    rows.push(r);
  }
  if (depths.length === 0) return [];

  const out: CurveData[] = [];
  let fallbackIdx = 0;
  for (let col = 0; col < header.length; col++) {
    if (col === depthIdx) continue;
    const colName = header[col];
    if (!colName) continue;
    if (isReservedCurveColumn(colName)) continue;
    if (!columnFilter(colName)) continue;
    const values: (number | null)[] = depths.map((_, i) => parseNum(matrix[rows[i]]?.[col]));
    if (!values.some((v) => v != null)) continue; // 全缺测列跳过

    // name 保留原列名；视觉/量程走语义键
    const semantic = curveSemanticName(colName);
    const meta = CURVE_META[colName] ?? CURVE_META[semantic];
    const color = meta?.color ?? CURVE_FALLBACK_PALETTE[fallbackIdx++ % CURVE_FALLBACK_PALETTE.length];
    const lineStyle = meta?.style ?? 'solid';
    const displayRange =
      DISPLAY_RANGES[colName] ??
      DISPLAY_RANGES[semantic] ??
      getDisplayRange(colName, values);
    out.push({ name: colName, depth: depths, values, displayRange, color, lineStyle });
  }
  return out;
}

/**
 * 测井优先、再离散；同名 first-wins（测井先处理，故测井覆盖离散，与 sheet 键序无关）。
 * 测井：白名单 ∩ 表头 ∩ 至少一有效数值，保测井 sheet 表头顺序。
 * 离散：全部有效数值非保留列；MLR1C/MLR4C 不因别名进入测井集。
 */
function readAllCurves(sheets: Record<string, Matrix>): CurveData[] {
  const seen = new Set<string>();
  const out: CurveData[] = [];
  const pushUnique = (curves: CurveData[]): void => {
    for (const c of curves) {
      if (seen.has(c.name)) continue;
      seen.add(c.name);
      out.push(c);
    }
  };

  const measured = sheetByCategory(sheets, 'measuredCurves');
  if (measured) {
    pushUnique(
      readCurvesFromSheet(measured.matrix, (name) => MEASURED_CURVE_ALLOWLIST_SET.has(name)),
    );
  }

  const discrete = sheetByCategory(sheets, 'discreteCurves');
  if (discrete) {
    pushUnique(
      readCurvesFromSheet(discrete.matrix, (name) => !isReservedCurveColumn(name)),
    );
  }

  return out;
}

/** 岩性道 → LithologyInterval[]（顶深/底深/岩性）；附带 sheet+行 作为稳定来源。 */
function readLithology(matrix: Matrix, sheetName: string): LithologyInterval[] {
  if (matrix.length === 0) return [];
  const header = headerOf(matrix);
  const tIdx = indexOf(header, ['顶深']);
  const bIdx = indexOf(header, ['底深']);
  const lIdx = indexOf(header, ['岩性']);
  if (tIdx < 0 || bIdx < 0 || lIdx < 0) return [];
  const out: LithologyInterval[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const top = parseNum(matrix[r]?.[tIdx]);
    const bottom = parseNum(matrix[r]?.[bIdx]);
    const lith = matrix[r]?.[lIdx];
    if (top == null || bottom == null || lith == null || lith === '') continue;
    out.push({
      top,
      bottom,
      lithology: String(lith).trim(),
      source: { type: 'xlsx', sheet: sheetName, row: r },
    });
  }
  return out;
}

/** 在 header 中按精确名优先、再子串找列（跳过 TVD 列）。 */
function findCol(
  header: string[],
  exact: string[],
  includes: string[],
  opts?: { skipTvd?: boolean },
): number {
  for (const n of exact) {
    const i = header.indexOf(n);
    if (i >= 0) return i;
  }
  for (let i = 0; i < header.length; i++) {
    const h = header[i];
    const lower = h.toLowerCase();
    if (opts?.skipTvd !== false && (lower.includes('tvd') || h.includes('TVD'))) continue;
    if (includes.some((k) => h.includes(k) || lower.includes(k.toLowerCase()))) return i;
  }
  return -1;
}

/**
 * 通用区间 sheet → 按道名分组的 IntervalItem。
 * 对齐 GeoViz read_child_sheet：顶/底深模糊匹配；名称列 文本/层号/层名/岩性…；
 * 仅单深度列时 top=bottom。
 */
function readChildSheetGrouped(
  matrix: Matrix,
  defaultTrackName: string,
  sheetName?: string,
): Record<string, IntervalItem[]> {
  if (matrix.length === 0) return {};
  const header = headerOf(matrix);
  const trackIdx = indexOf(header, ['道名']);

  let topIdx = findCol(header, ['顶深', '顶界', 'top'], ['顶', 'top'], { skipTvd: true });
  let botIdx = findCol(header, ['底深', '底界', 'bottom'], ['底', 'bot'], { skipTvd: true });

  // 仅「深度」单列（如标准层道）→ top=bot
  if (topIdx < 0 || botIdx < 0) {
    const dIdx = findCol(header, ['深度'], ['深', 'depth'], { skipTvd: true });
    if (dIdx >= 0) {
      if (topIdx < 0) topIdx = dIdx;
      if (botIdx < 0) botIdx = dIdx;
    }
  }
  if (topIdx < 0 && botIdx >= 0) topIdx = botIdx;
  if (botIdx < 0 && topIdx >= 0) botIdx = topIdx;
  if (topIdx < 0 || botIdx < 0) return {};

  const nameExact = ['文本', '层号', '层名', '岩性', '名称', 'name', '相类型', '说明', '取心', '符号'];
  let nameIdx = -1;
  for (const k of nameExact) {
    const i = header.indexOf(k);
    if (i >= 0 && i !== topIdx && i !== botIdx && i !== trackIdx) {
      nameIdx = i;
      break;
    }
  }
  if (nameIdx < 0) {
    for (let i = 0; i < header.length; i++) {
      if (i === topIdx || i === botIdx || i === trackIdx) continue;
      const h = header[i];
      if (h.includes('井号')) continue;
      if (['岩性', '文本', '层', '相', '名', '符号'].some((k) => h.includes(k)) || h.toLowerCase().includes('name')) {
        nameIdx = i;
        break;
      }
    }
  }
  if (nameIdx < 0) {
    for (let i = 0; i < header.length; i++) {
      if (i === topIdx || i === botIdx || i === trackIdx) continue;
      if (!header[i].includes('井号')) {
        nameIdx = i;
        break;
      }
    }
  }

  const out: Record<string, IntervalItem[]> = {};
  for (let r = 1; r < matrix.length; r++) {
    const top = parseNum(matrix[r]?.[topIdx]);
    const bottom = parseNum(matrix[r]?.[botIdx]);
    if (top == null || bottom == null) continue;
    const nmRaw = nameIdx >= 0 ? matrix[r]?.[nameIdx] : '';
    const name = nmRaw == null || nmRaw === '' ? '' : String(nmRaw).trim();
    let tn =
      trackIdx >= 0
        ? String(matrix[r]?.[trackIdx] ?? '').trim()
        : defaultTrackName;
    if (!tn) tn = defaultTrackName;
    if (!out[tn]) out[tn] = [];
    const item: IntervalItem = { top, bottom, name };
    if (sheetName) item.source = { type: 'xlsx', sheet: sheetName, row: r };
    out[tn].push(item);
  }
  return out;
}

/**
 * AI预测结果（深度点）→ 连续预测微相区间。
 * 仅消费「深度、预测微相」，预测标签/置信度等字段刻意忽略；大深度断点不跨段合并。
 */
function readPredictionMicroPhase(sheets: Record<string, Matrix>): IntervalItem[] {
  const sheetName = Object.keys(sheets).find((name) => name.trim() === 'AI预测结果');
  if (!sheetName) return [];
  const matrix = sheets[sheetName] ?? [];
  if (matrix.length < 2) return [];
  const header = headerOf(matrix);
  const depthIdx = header.indexOf('深度');
  const nameIdx = header.indexOf('预测微相');
  if (depthIdx < 0 || nameIdx < 0) return [];
  const points = matrix
    .slice(1)
    .map((row) => ({
      depth: parseNum(row?.[depthIdx]),
      name: String(row?.[nameIdx] ?? '').normalize('NFC').trim(),
    }))
    .filter((point): point is { depth: number; name: string } => point.depth != null && !!point.name)
    .sort((a, b) => a.depth - b.depth);
  if (points.length === 0) return [];

  const gaps: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const gap = points[i]!.depth - points[i - 1]!.depth;
    if (gap > 0) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  const step = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)]! : 1;
  const gapLimit = Math.max(step * 1.5, step + 1e-9);
  const out: IntervalItem[] = [];
  let start = points[0]!.depth;
  let previous = points[0]!.depth;
  let name = points[0]!.name;
  for (let i = 1; i < points.length; i++) {
    const point = points[i]!;
    const split = point.name !== name || point.depth - previous > gapLimit;
    if (split) {
      out.push({ top: start, bottom: previous + step, name });
      start = point.depth;
      name = point.name;
    }
    previous = point.depth;
  }
  out.push({ top: start, bottom: previous + step, name });
  return out;
}

/**
 * 非曲线仅三类 sheet（分类名可带井号后缀）：
 * - 岩性道 → 岩性
 * - 地层单位道 → 组 / 段
 * - 文本道 → 微相 / 亚相 / 相
 * 其余 sheet（砂层组、体系域、层序、岩性描述…）不解析。
 * 保留 rehydrateCreateSources 所需的 source 字段语义。
 */
function readAllIntervals(sheets: Record<string, Matrix>): {
  intervals: WellIntervals;
  lithology: LithologyInterval[];
} {
  let lithology: LithologyInterval[] = [];
  const formation: IntervalItem[] = [];
  const member: IntervalItem[] = [];
  const phase: IntervalItem[] = [];
  const subPhase: IntervalItem[] = [];
  const microPhase: IntervalItem[] = [];
  const predictionMicroPhase = readPredictionMicroPhase(sheets);

  const lit = sheetByCategory(sheets, 'lithology');
  if (lit) {
    lithology = readLithology(lit.matrix, lit.sheetName);
  }

  const form = sheetByCategory(sheets, 'formation');
  if (form) {
    const grouped = readChildSheetGrouped(form.matrix, '', form.sheetName);
    for (const [tn, items] of Object.entries(grouped)) {
      if (items.length === 0) continue;
      if (tn === '组' || (tn.includes('组') && !tn.includes('砂层') && !tn.includes('段'))) {
        formation.push(...items);
      } else if (tn === '段' || (tn.includes('段') && !tn.includes('组'))) {
        member.push(...items);
      }
    }
  }

  const text = sheetByCategory(sheets, 'text');
  if (text) {
    const grouped = readChildSheetGrouped(text.matrix, '', text.sheetName);
    for (const [tn, items] of Object.entries(grouped)) {
      if (items.length === 0) continue;
      if (tn.includes('微相')) {
        microPhase.push(...items);
        continue;
      }
      if (tn.includes('亚相')) {
        subPhase.push(...items);
        continue;
      }
      if (
        tn === '相' ||
        tn.includes('沉积相') ||
        (tn.includes('相') && !tn.includes('微') && !tn.includes('亚') && !tn.includes('类型'))
      ) {
        phase.push(...items);
      }
    }
  }

  const intervals: WellIntervals = {
    series: [],
    system: [],
    formation,
    member,
    lithology: [],
    lithologyDesc: [],
    systemsTract: [],
    sequence: [],
    predictionMicroPhase,
    facies: {
      phase,
      subPhase,
      microPhase,
    },
  };

  return { intervals, lithology };
}

type OpsCreateHit = {
  operationId: string;
  kind: 'lithology' | 'microPhase' | '';
  top: number;
  bottom: number;
  name: string;
  writeSheet: string;
  writeRow: number;
};

/**
 * 从隐藏 `__interval_ops` 表解析仍有效的 create 记录（已被 delete 的 origin 排除）。
 * 用于把落盘行的 source 从 xlsx 行升级为 create:operationId，保证重载后精确删除。
 */
function parseActiveCreateOps(opsMatrix: Matrix): OpsCreateHit[] {
  if (opsMatrix.length < 2) return [];
  const h = headerOf(opsMatrix);
  const idx = (name: string, fallback = -1): number => {
    const i = h.indexOf(name);
    return i >= 0 ? i : fallback;
  };
  const idI = idx('operationId', 0);
  const actI = idx('action');
  const kindI = idx('kind');
  const topI = idx('top');
  const botI = idx('bottom');
  const nameI = idx('name');
  const wSheetI = idx('writeSheet');
  const wRowI = idx('writeRow');
  const oOpI = idx('originOperationId');

  const deletedOrigins = new Set<string>();
  const creates: OpsCreateHit[] = [];

  for (let r = 1; r < opsMatrix.length; r++) {
    const row = opsMatrix[r] ?? [];
    const id = row[idI] != null ? String(row[idI]).trim() : '';
    if (!id) continue;
    const action =
      actI >= 0 && row[actI] != null && String(row[actI]).trim()
        ? String(row[actI]).trim()
        : 'create';
    if (action === 'delete') {
      const origin =
        oOpI >= 0 && row[oOpI] != null ? String(row[oOpI]).trim() : '';
      if (origin) deletedOrigins.add(origin);
      continue;
    }
    if (action !== 'create') continue;
    const kindRaw = kindI >= 0 && row[kindI] != null ? String(row[kindI]).trim() : '';
    const kind: OpsCreateHit['kind'] =
      kindRaw === 'lithology' || kindRaw === 'microPhase' ? kindRaw : '';
    const top = parseNum(row[topI]);
    const bottom = parseNum(row[botI]);
    const name = nameI >= 0 && row[nameI] != null ? String(row[nameI]).trim() : '';
    const writeSheet =
      wSheetI >= 0 && row[wSheetI] != null ? String(row[wSheetI]).trim() : '';
    const writeRowRaw = wRowI >= 0 ? parseNum(row[wRowI]) : null;
    const writeRow = writeRowRaw != null ? Math.trunc(writeRowRaw) : -1;
    if (top == null || bottom == null || !name) continue;
    creates.push({
      operationId: id,
      kind,
      top,
      bottom,
      name,
      writeSheet,
      writeRow,
    });
  }

  // 同 operationId 以后出现的为准；已 delete 的 origin 剔除
  const byId = new Map<string, OpsCreateHit>();
  for (const c of creates) {
    if (deletedOrigins.has(c.operationId)) continue;
    byId.set(c.operationId, c);
  }
  return [...byId.values()];
}

const DEPTH_EPS = 1e-9;

function depthEq(a: number, b: number): boolean {
  return Math.abs(a - b) <= DEPTH_EPS;
}

/**
 * 将岩性 / 微相区间的 source 升级为 create:operationId（优先 writeSheet+writeRow，
 * 回退 top/bottom/name）。xlsx 原行保持 sheet+row 不变。
 */
function rehydrateCreateSources(
  sheets: Record<string, Matrix>,
  lithology: LithologyInterval[],
  intervals: WellIntervals,
): void {
  const opsMatrix = sheets[INTERVAL_OPS_SHEET];
  if (!opsMatrix || opsMatrix.length < 2) return;
  const creates = parseActiveCreateOps(opsMatrix);
  if (creates.length === 0) return;

  const usedCreateIds = new Set<string>();

  const tryMatchItem = (
    item: { top: number; bottom: number; name: string; source?: IntervalSource },
    kind: 'lithology' | 'microPhase',
  ): IntervalSource | undefined => {
    const src = item.source;
    // 1) 精确：writeSheet + writeRow 对齐当前 xlsx source
    if (src?.type === 'xlsx') {
      for (const c of creates) {
        if (usedCreateIds.has(c.operationId)) continue;
        if (c.kind && c.kind !== kind) continue;
        if (
          c.writeSheet &&
          c.writeRow >= 1 &&
          c.writeSheet === src.sheet &&
          c.writeRow === src.row &&
          depthEq(c.top, item.top) &&
          depthEq(c.bottom, item.bottom) &&
          c.name === item.name
        ) {
          usedCreateIds.add(c.operationId);
          return { type: 'create', operationId: c.operationId };
        }
      }
    }
    // 2) 回退：同 kind + 顶底深 + 名称唯一匹配（行号漂移时）
    const candidates = creates.filter(
      (c) =>
        !usedCreateIds.has(c.operationId) &&
        (!c.kind || c.kind === kind) &&
        depthEq(c.top, item.top) &&
        depthEq(c.bottom, item.bottom) &&
        c.name === item.name,
    );
    if (candidates.length === 1) {
      usedCreateIds.add(candidates[0].operationId);
      return { type: 'create', operationId: candidates[0].operationId };
    }
    return undefined;
  };

  for (const lit of lithology) {
    const upgraded = tryMatchItem(
      { top: lit.top, bottom: lit.bottom, name: lit.lithology, source: lit.source },
      'lithology',
    );
    if (upgraded) lit.source = upgraded;
  }
  for (const it of intervals.lithology) {
    const upgraded = tryMatchItem(it, 'lithology');
    if (upgraded) it.source = upgraded;
  }
  for (const it of intervals.facies.microPhase) {
    const upgraded = tryMatchItem(it, 'microPhase');
    if (upgraded) it.source = upgraded;
  }
}

/** 把所有 sheet 聚合为 WellLogData。 */
export function transformWellLog(sheets: Record<string, Matrix>, wellName: string): WellLogData {
  const curves = readAllCurves(sheets);
  const { intervals, lithology } = readAllIntervals(sheets);
  // 重载后把已保存 create 的来源从 xlsx 行升级为 operationId，保证精确删除
  rehydrateCreateSources(sheets, lithology, intervals);

  // 深度域：全部保留曲线 depth 与全部区间/岩性端点的并集（非 curves-only 或 no-curves 回退）
  let topDepth = Infinity;
  let bottomDepth = -Infinity;
  const see = (d?: number | null): void => {
    if (d == null) return;
    if (d < topDepth) topDepth = d;
    if (d > bottomDepth) bottomDepth = d;
  };
  for (const c of curves) {
    for (const d of c.depth) see(d);
  }
  for (const it of lithology) {
    see(it.top);
    see(it.bottom);
  }
  for (const key of [
    'series',
    'system',
    'formation',
    'member',
    'sequence',
    'systemsTract',
    'lithology',
    'lithologyDesc',
  ] as const) {
    for (const it of intervals[key] ?? []) {
      see(it.top);
      see(it.bottom);
    }
  }
  for (const level of ['phase', 'subPhase', 'microPhase'] as const) {
    for (const it of intervals.facies[level]) {
      see(it.top);
      see(it.bottom);
    }
  }
  if (!Number.isFinite(topDepth) || !Number.isFinite(bottomDepth)) {
    topDepth = 0;
    bottomDepth = 100;
  }

  return { wellName, topDepth, bottomDepth, curves, lithology, intervals };
}

/**
 * 按 TrackConfig 解析该道的区间数据；无数据返回 null（供 hasData 过滤与渲染共用）。
 * - dataKey='lithology' → data.lithology（LithologyInterval[]，带纹样）
 * - dataKey='facies' + faciesLevel → intervals.facies[level]
 * - 其余 dataKey → intervals[dataKey]
 */
export function resolveTrackItems(
  cfg: AnyTrackConfig,
  data: WellLogData,
): IntervalItem[] | LithologyInterval[] | null {
  if (cfg.type === 'interval') {
    if (cfg.dataKey === 'lithology') {
      return data.lithology.length > 0 ? data.lithology : null;
    }
    if (cfg.dataKey === 'facies') {
      const f = data.intervals?.facies;
      const arr = f && cfg.faciesLevel ? f[cfg.faciesLevel] : [];
      return arr && arr.length > 0 ? arr : null;
    }
    const arr = data.intervals
      ? (data.intervals as unknown as Record<string, IntervalItem[]>)[cfg.dataKey]
      : undefined;
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  }
  if (cfg.type === 'text') {
    const arr = data.intervals
      ? (data.intervals as unknown as Record<string, IntervalItem[]>)[cfg.dataKey]
      : undefined;
    return Array.isArray(arr) && arr.length > 0 ? arr : null;
  }
  if (cfg.type === 'systems_tract') {
    const arr = data.intervals?.systemsTract;
    return arr && arr.length > 0 ? arr : null;
  }
  return null;
}

/** 该道是否有数据可渲染（决定是否进入 activeTracks）。 */
export function hasTrackData(cfg: AnyTrackConfig, data: WellLogData): boolean {
  if (cfg.type === 'depth') return true;
  if (cfg.type === 'curves') {
    const names = cfg.curveNames;
    return data.curves.some((c) => names.includes(c.name));
  }
  return resolveTrackItems(cfg, data) != null;
}
