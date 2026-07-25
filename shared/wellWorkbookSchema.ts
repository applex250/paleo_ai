/**
 * 单井工作簿格式定义（前后端共用、纯函数/常量）。
 * 约定：一井一文件；必需四类 sheet + 可选离散曲线；测井曲线白名单。
 */

/** 必需 sheet 分类（恰好各出现一次）。 */
export const REQUIRED_SHEET_CATEGORIES = [
  'measuredCurves',
  'lithology',
  'formation',
  'text',
] as const;

/** 可选 sheet 分类（至多一次）。 */
export const OPTIONAL_SHEET_CATEGORIES = ['discreteCurves'] as const;

export type RequiredSheetCategory = (typeof REQUIRED_SHEET_CATEGORIES)[number];
export type OptionalSheetCategory = (typeof OPTIONAL_SHEET_CATEGORIES)[number];
export type SheetCategory = RequiredSheetCategory | OptionalSheetCategory;

/** 分类 → 中文基名（sheet 名可带井号后缀）。 */
export const SHEET_CATEGORY_LABEL: Record<SheetCategory, string> = {
  measuredCurves: '测井曲线',
  lithology: '岩性道',
  formation: '地层单位道',
  text: '文本道',
  discreteCurves: '离散曲线',
};

/** 各分类必需表头（精确匹配，trim 后；对齐参考单井 xlsx 全量表头）。 */
export const REQUIRED_HEADERS: Record<SheetCategory, readonly string[]> = {
  measuredCurves: ['井号', '深度', 'TVD', 'TVDSS'],
  lithology: ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
  formation: [
    '井号',
    '道名',
    '层号',
    '顶深',
    '顶TVD',
    '顶TVDSS',
    '底深',
    '底TVD',
    '底TVDSS',
    '相类型',
    '顶部不整合',
    '底部不整合',
    '底部未钻穿',
  ],
  text: ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
  discreteCurves: ['井号', '深度', 'TVD', 'TVDSS'],
};

/**
 * 测井曲线允许展示/导入校验的曲线名白名单。
 * DT 与 AC、RT 与 RXO 均为独立列，不做别名折叠。
 */
export const MEASURED_CURVE_ALLOWLIST = [
  'CAL',
  'BS',
  'GR',
  'RXO',
  'RT',
  'AC',
  'TNPL',
  'DEN',
  'PE',
  'DT',
  'ZDEN',
] as const;

export type MeasuredCurveName = (typeof MEASURED_CURVE_ALLOWLIST)[number];

export const MEASURED_CURVE_ALLOWLIST_SET: ReadonlySet<string> = new Set(
  MEASURED_CURVE_ALLOWLIST,
);

/**
 * 曲线页中的保留列（非曲线）：解析/展示时跳过。
 * 与历史 SKIP_COLUMNS + 深度列对齐。
 */
export const RESERVED_CURVE_COLUMNS = [
  '井号',
  '深度',
  'TVD',
  'TVDSS',
  '道名',
  '道',
] as const;

export const RESERVED_CURVE_COLUMN_SET: ReadonlySet<string> = new Set(
  RESERVED_CURVE_COLUMNS,
);

/** 表头单元格规范化：trim；null/undefined → 空串。 */
export function normalizeHeaderCell(v: unknown): string {
  if (v == null) return '';
  return String(v).trim();
}

/** 行首表头数组规范化。 */
export function normalizeHeaders(row: unknown[] | undefined | null): string[] {
  if (!row || row.length === 0) return [];
  return row.map(normalizeHeaderCell);
}

/**
 * sheet 名 → 分类。允许井号后缀（如「离散曲线-HZ19-1-1A井」「测井曲线_W1」）。
 * 精确匹配优先；否则以分类基名开头且后接非空后缀。
 */
export function matchSheetCategory(sheetName: string): SheetCategory | null {
  const name = String(sheetName ?? '').trim();
  if (!name) return null;

  const all = [
    ...REQUIRED_SHEET_CATEGORIES,
    ...OPTIONAL_SHEET_CATEGORIES,
  ] as SheetCategory[];

  for (const cat of all) {
    if (name === SHEET_CATEGORY_LABEL[cat]) return cat;
  }
  for (const cat of all) {
    const label = SHEET_CATEGORY_LABEL[cat];
    if (name.startsWith(label) && name.length > label.length) return cat;
  }
  return null;
}

export type ClassifiedSheets = {
  /** 分类 → 实际 sheet 名列表（用于检测重复）。 */
  byCategory: Partial<Record<SheetCategory, string[]>>;
  /** 未归入五类的 sheet 名（保留在文件中，导入时不校验）。 */
  other: string[];
};

/** 将 workbook 的 sheet 名列表按分类归组。 */
export function classifySheetNames(sheetNames: readonly string[]): ClassifiedSheets {
  const byCategory: Partial<Record<SheetCategory, string[]>> = {};
  const other: string[] = [];
  for (const sn of sheetNames) {
    const cat = matchSheetCategory(sn);
    if (!cat) {
      other.push(sn);
      continue;
    }
    const list = byCategory[cat] ?? (byCategory[cat] = []);
    list.push(sn);
  }
  return { byCategory, other };
}

/** 表头是否包含全部必需列。返回缺失列名。 */
export function missingRequiredHeaders(
  headers: readonly string[],
  category: SheetCategory,
): string[] {
  const set = new Set(headers.map((h) => h.trim()).filter(Boolean));
  return REQUIRED_HEADERS[category].filter((h) => !set.has(h));
}

/** 表头中命中的测井白名单曲线（保持表头顺序）。 */
export function allowlistedMeasuredCurvesInHeaders(
  headers: readonly string[],
): MeasuredCurveName[] {
  const out: MeasuredCurveName[] = [];
  for (const h of headers) {
    const name = h.trim();
    if (MEASURED_CURVE_ALLOWLIST_SET.has(name)) {
      out.push(name as MeasuredCurveName);
    }
  }
  return out;
}

/** 是否为曲线页保留列（非曲线数据列）。 */
export function isReservedCurveColumn(colName: string): boolean {
  return RESERVED_CURVE_COLUMN_SET.has(colName.trim());
}

/**
 * 是否为“重复表头行”：该行在井号列位置写的是字符串「井号」，
 * 或整行看起来与表头相同（各非空格单元格均等于对应表头）。
 */
export function isRepeatedHeaderRow(
  row: unknown[] | undefined | null,
  headers: readonly string[],
  wellColIdx: number,
): boolean {
  if (!row || row.length === 0) return false;
  if (wellColIdx >= 0) {
    const well = normalizeHeaderCell(row[wellColIdx]);
    if (well === '井号') return true;
  }
  // 与表头完全一致（忽略尾部空单元格）
  let any = false;
  const n = Math.max(headers.length, row.length);
  for (let i = 0; i < n; i++) {
    const h = normalizeHeaderCell(headers[i]);
    const c = normalizeHeaderCell(row[i]);
    if (!h && !c) continue;
    any = true;
    if (h !== c) return false;
  }
  return any;
}

/**
 * 单元格是否为真实井号（非空、非表头字面量「井号」）。
 */
export function isRealWellValue(v: unknown): boolean {
  if (v == null) return false;
  const s = String(v).trim();
  if (!s) return false;
  if (s === '井号') return false;
  return true;
}

/**
 * 从矩阵收集真实井号集合（跳过空行、重复表头行、空白井号、「井号」字面量）。
 */
export function collectWellNumbersFromMatrix(
  matrix: unknown[][],
): Set<string> {
  const wells = new Set<string>();
  if (!matrix || matrix.length === 0) return wells;
  const headers = normalizeHeaders(matrix[0] as unknown[]);
  const wellColIdx = headers.indexOf('井号');
  if (wellColIdx < 0) return wells;

  for (let r = 1; r < matrix.length; r++) {
    const row = matrix[r] as unknown[] | undefined;
    if (!row) continue;
    if (isRepeatedHeaderRow(row, headers, wellColIdx)) continue;
    // 空行：所有单元格空白
    const allBlank = row.every((c) => normalizeHeaderCell(c) === '');
    if (allBlank) continue;
    const raw = row[wellColIdx];
    if (!isRealWellValue(raw)) continue;
    wells.add(String(raw).trim());
  }
  return wells;
}

/** 白名单列表的中文展示串。 */
export function measuredCurveAllowlistLabel(): string {
  return MEASURED_CURVE_ALLOWLIST.join('/');
}
