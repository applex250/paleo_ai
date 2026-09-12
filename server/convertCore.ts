import * as XLSX from 'xlsx';
import { preflightXlsxZip } from './zipPreflight.ts';
import {
  REQUIRED_SHEET_CATEGORIES,
  OPTIONAL_SHEET_CATEGORIES,
  SHEET_CATEGORY_LABEL,
  allowlistedMeasuredCurvesInHeaders,
  classifySheetNames,
  collectWellNumbersFromMatrix,
  measuredCurveAllowlistLabel,
  missingRequiredHeaders,
  normalizeHeaders,
  type SheetCategory,
} from '../shared/wellWorkbookSchema.ts';

/** 导入源格式（扩展名已在路由层规范化为小写）。 */
export type SourceFormat = 'xls' | 'xlsx';

/** 校验失败 → 路由映射 HTTP 400。 */
export class WorkbookValidationError extends Error {
  readonly code = 'WORKBOOK_VALIDATION' as const;
  constructor(message: string) {
    super(message);
    this.name = 'WorkbookValidationError';
  }
}

export type ConvertResult = {
  /** 可入库的 xlsx 字节（xls 为转换结果；xlsx 为原始字节）。 */
  bytes: Uint8Array;
  /** 仅 .xls 为 true。 */
  converted: boolean;
  /** 校验得到的唯一井号。 */
  wellName: string;
};

function isWorkbookValidationError(e: unknown): e is WorkbookValidationError {
  return (
    e instanceof WorkbookValidationError ||
    (typeof e === 'object' &&
      e !== null &&
      (e as { name?: string }).name === 'WorkbookValidationError')
  );
}

/** 供路由/自测识别校验错误（含跨 worker 回退路径上的同名 Error）。 */
export function isValidationFailure(e: unknown): boolean {
  if (isWorkbookValidationError(e)) return true;
  if (e instanceof Error && e.name === 'WorkbookValidationError') return true;
  return false;
}

function sheetMatrix(wb: XLSX.WorkBook, sheetName: string): unknown[][] {
  const ws = wb.Sheets[sheetName];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json(ws, {
    header: 1,
    raw: true,
    defval: null,
    blankrows: false,
  }) as unknown[][];
}

/**
 * 校验 workbook 结构与一井一文件约束。
 * 成功返回唯一井号。
 */
export function validateWellWorkbook(wb: XLSX.WorkBook): string {
  const names = wb.SheetNames ?? [];
  if (names.length === 0) {
    throw new WorkbookValidationError('工作簿为空，未包含任何工作表');
  }

  const { byCategory } = classifySheetNames(names);

  // 必需分类：恰好一次
  for (const cat of REQUIRED_SHEET_CATEGORIES) {
    const list = byCategory[cat] ?? [];
    const label = SHEET_CATEGORY_LABEL[cat];
    if (list.length === 0) {
      throw new WorkbookValidationError(`缺少必需工作表：${label}`);
    }
    if (list.length > 1) {
      throw new WorkbookValidationError(
        `工作表类别「${label}」出现多次（${list.join('、')}），每个类别仅允许一个`,
      );
    }
  }

  // 可选离散曲线：至多一次
  for (const cat of OPTIONAL_SHEET_CATEGORIES) {
    const list = byCategory[cat] ?? [];
    const label = SHEET_CATEGORY_LABEL[cat];
    if (list.length > 1) {
      throw new WorkbookValidationError(
        `可选工作表「${label}」最多允许一个，实际出现：${list.join('、')}`,
      );
    }
  }

  const supported: Array<{ cat: SheetCategory; sheetName: string }> = [];
  for (const cat of [...REQUIRED_SHEET_CATEGORIES, ...OPTIONAL_SHEET_CATEGORIES]) {
    const list = byCategory[cat];
    if (list && list[0]) supported.push({ cat, sheetName: list[0] });
  }

  // 每张表只做一次 sheet_to_json（「测井曲线」数万行，单次约 100ms）；
  // 表头校验与井号收集共用同一矩阵——旧实现每表转换两次。
  const matrices = new Map<string, unknown[][]>();
  const matrixOf = (sheetName: string): unknown[][] => {
    let matrix = matrices.get(sheetName);
    if (!matrix) {
      matrix = sheetMatrix(wb, sheetName);
      matrices.set(sheetName, matrix);
    }
    return matrix;
  };

  // 各页必需表头
  for (const { cat, sheetName } of supported) {
    const matrix = matrixOf(sheetName);
    const headers = normalizeHeaders(matrix[0] as unknown[]);
    const missing = missingRequiredHeaders(headers, cat);
    if (missing.length > 0) {
      throw new WorkbookValidationError(
        `工作表「${sheetName}」缺少必需列：${missing.join('、')}`,
      );
    }
  }

  // 测井曲线：至少一个白名单曲线列
  const measuredName = byCategory.measuredCurves![0]!;
  const measuredMatrix = matrixOf(measuredName);
  const measuredHeaders = normalizeHeaders(measuredMatrix[0] as unknown[]);
  const allowlisted = allowlistedMeasuredCurvesInHeaders(measuredHeaders);
  if (allowlisted.length === 0) {
    throw new WorkbookValidationError(
      `测井曲线页未包含任何允许的测井曲线列（${measuredCurveAllowlistLabel()}）`,
    );
  }

  // 跨支持页汇总井号（忽略空行、重复表头、「井号」字面量）
  const wells = new Set<string>();
  for (const { sheetName } of supported) {
    for (const w of collectWellNumbersFromMatrix(matrixOf(sheetName))) wells.add(w);
  }
  if (wells.size === 0) {
    throw new WorkbookValidationError('未找到有效井号（请确认数据行中的井号列）');
  }
  if (wells.size > 1) {
    const list = [...wells].sort().join('、');
    throw new WorkbookValidationError(
      `文件包含多个井号（${list}），单井导入仅允许一口井`,
    );
  }
  return [...wells][0]!;
}

// 结构上限（plan §8.1.4）：防超大工作表在 SheetJS 解析后撑爆下游处理。
const MAX_SHEETS = 64;
const MAX_CELLS_PER_SHEET = 2_000_000;

function assertSheetBounds(wb: XLSX.WorkBook): void {
  if ((wb.SheetNames?.length ?? 0) > MAX_SHEETS) {
    throw new WorkbookValidationError(`工作表数量超限（${wb.SheetNames.length} > ${MAX_SHEETS}）`);
  }
  for (const name of wb.SheetNames ?? []) {
    const ws = wb.Sheets[name];
    const ref = ws?.['!ref'];
    if (!ref) continue;
    const r = XLSX.utils.decode_range(ref);
    const cells = (r.e.r - r.s.r + 1) * (r.e.c - r.s.c + 1);
    if (cells > MAX_CELLS_PER_SHEET) {
      throw new WorkbookValidationError(
        `工作表「${name}」单元格数超限（${cells} > ${MAX_CELLS_PER_SHEET}）`,
      );
    }
  }
}

function readWorkbook(buf: Uint8Array, format: SourceFormat): XLSX.WorkBook {
  // xlsx 是 ZIP 容器：先做 zip bomb / 体积预检（plan §8.1.3），再交给 SheetJS 解析。
  if (format === 'xlsx') {
    try {
      preflightXlsxZip(buf);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new WorkbookValidationError(msg || 'XLSX 预检失败');
    }
  }
  try {
    // cellDates 保留日期；raw 保留数字类型，利于后续解析
    return XLSX.read(buf, {
      type: 'array',
      cellDates: true,
      raw: true,
      // dense 不需要；bookVBA 不需要
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new WorkbookValidationError(
      `无法解析 ${format.toUpperCase()} 文件：${msg || '文件已损坏或格式无效'}`,
    );
  }
}

function cloneBytes(buf: Uint8Array): Uint8Array {
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out;
}

/**
 * 单井 XLS/XLSX 校验 + 转换核心。
 * - xls：校验通过后将全部 sheet/列写为 xlsx 字节（converted=true）
 * - xlsx：校验通过后原样返回输入字节（converted=false）
 * 同一份逻辑：worker 线程与主线程同步降级共用。
 */
export function convertCore(buf: Uint8Array, format: SourceFormat): ConvertResult {
  if (!buf || buf.byteLength === 0) {
    throw new WorkbookValidationError('文件内容为空');
  }
  if (format !== 'xls' && format !== 'xlsx') {
    throw new WorkbookValidationError('仅支持 .xls 或 .xlsx 文件');
  }

  const wb = readWorkbook(buf, format);
  // 空 book 或读失败后无 sheet
  if (!wb.SheetNames || wb.SheetNames.length === 0) {
    throw new WorkbookValidationError('无法解析工作簿或工作簿为空');
  }
  assertSheetBounds(wb); // plan §8.1.4：工作表数/单元格数上限

  const wellName = validateWellWorkbook(wb);

  if (format === 'xlsx') {
    return { bytes: cloneBytes(buf), converted: false, wellName };
  }

  // xls → xlsx：保留全部 sheet 与列（SheetJS 重写；格式/样式可能简化，数据不丢）
  try {
    const ab = XLSX.write(wb, {
      type: 'array',
      bookType: 'xlsx',
      cellStyles: true,
    }) as ArrayBuffer;
    return { bytes: new Uint8Array(ab), converted: true, wellName };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new WorkbookValidationError(`XLS 转换为 XLSX 失败：${msg}`);
  }
}
