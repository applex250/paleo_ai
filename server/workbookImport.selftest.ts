/**
 * 单井 XLS/XLSX 导入校验与转换自测。
 * 运行：npx tsx server/workbookImport.selftest.ts
 * 不触碰 data01 业务文件；全部用内存构造的工作簿。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import {
  convertCore,
  isValidationFailure,
  WorkbookValidationError,
} from './convertCore';
import {
  REQUIRED_HEADERS,
  collectWellNumbersFromMatrix,
  missingRequiredHeaders,
} from '../shared/wellWorkbookSchema';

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

function assertEq(a: unknown, b: unknown, msg: string): void {
  const ok = Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);
  assert(ok, `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const WELL = 'HZ-TEST-1';

/** 参考全量必需表头 + 测井白名单曲线 + 样本值。 */
function baseSheets(opts?: {
  well?: string;
  extraMeasuredCols?: Record<string, unknown>;
  extraSheet?: { name: string; rows: unknown[][] };
  skipSheet?: string;
  dropHeader?: { sheet: string; header: string };
  measuredCurves?: string[];
  multiWell?: boolean;
  repeatedHeader?: boolean;
}): Record<string, unknown[][]> {
  const well = opts?.well ?? WELL;
  const well2 = 'HZ-OTHER-2';

  const measuredHeaders = [
    ...REQUIRED_HEADERS.measuredCurves,
    ...(opts?.measuredCurves ?? ['GR', 'DT', 'CAL']),
    'ExtraOutOfRange',
  ];
  const measuredRow1 = measuredHeaders.map((h) => {
    if (h === '井号') return well;
    if (h === '深度' || h === 'TVD' || h === 'TVDSS') return 100.5;
    if (h === 'GR') return 45.2;
    if (h === 'DT') return 80.1;
    if (h === 'CAL') return 12.25;
    if (h === 'ExtraOutOfRange') return 999;
    return opts?.extraMeasuredCols?.[h] ?? 1;
  });
  const measuredRows: unknown[][] = [measuredHeaders, measuredRow1];
  if (opts?.repeatedHeader) {
    measuredRows.push([...measuredHeaders]); // 重复表头行
    measuredRows.push(
      measuredHeaders.map((h) => {
        if (h === '井号') return well;
        if (h === '深度' || h === 'TVD' || h === 'TVDSS') return 101.5;
        return 2;
      }),
    );
  }
  if (opts?.multiWell) {
    measuredRows.push(
      measuredHeaders.map((h) => {
        if (h === '井号') return well2;
        if (h === '深度' || h === 'TVD' || h === 'TVDSS') return 102;
        return 3;
      }),
    );
  }

  const lithHeaders = [...REQUIRED_HEADERS.lithology];
  const lithRows: unknown[][] = [
    lithHeaders,
    lithHeaders.map((h) => {
      if (h === '井号') return well;
      if (h === '道名') return '岩性';
      if (h === '顶深' || h === '顶TVD' || h === '顶TVDSS') return 100;
      if (h === '底深' || h === '底TVD' || h === '底TVDSS') return 200;
      if (h === '岩性') return '泥岩';
      return '';
    }),
  ];

  const formHeaders = [...REQUIRED_HEADERS.formation];
  const formRows: unknown[][] = [
    formHeaders,
    formHeaders.map((h) => {
      if (h === '井号') return well;
      if (h === '道名') return '组';
      if (h === '层号') return '测试组';
      if (h === '顶深' || h === '顶TVD' || h === '顶TVDSS') return 0;
      if (h === '底深' || h === '底TVD' || h === '底TVDSS') return 500;
      if (h === '相类型') return '';
      if (h === '顶部不整合' || h === '底部不整合' || h === '底部未钻穿') return 'false';
      return '';
    }),
  ];

  const textHeaders = [...REQUIRED_HEADERS.text];
  const textRows: unknown[][] = [
    textHeaders,
    textHeaders.map((h) => {
      if (h === '井号') return well;
      if (h === '道名') return '备注';
      if (h === '层号') return '';
      if (h === '顶深' || h === '顶TVD' || h === '顶TVDSS') return 10;
      if (h === '底深' || h === '底TVD' || h === '底TVDSS') return 20;
      if (h === '文本') return 'sample note';
      return '';
    }),
  ];

  const discHeaders = [...REQUIRED_HEADERS.discreteCurves, 'TOC'];
  const discRows: unknown[][] = [
    discHeaders,
    discHeaders.map((h) => {
      if (h === '井号') return well;
      if (h === '深度' || h === 'TVD' || h === 'TVDSS') return 3660;
      if (h === 'TOC') return 2.97;
      return '';
    }),
  ];

  const sheets: Record<string, unknown[][]> = {
    测井曲线: measuredRows,
    岩性道: lithRows,
    地层单位道: formRows,
    文本道: textRows,
    '离散曲线-测试井': discRows,
    砂层组道: [
      // 额外 sheet：非五类，应保留且不参与必需校验
      ['井号', '道名', '层号', '顶深', '底深', 'ExtraCol'],
      [well, '砂层组', 'S1', 100, 110, 'keep-me'],
    ],
    坐标: [
      ['X', 100.0],
      ['Y', 200.0],
    ],
  };

  if (opts?.extraSheet) {
    sheets[opts.extraSheet.name] = opts.extraSheet.rows;
  }
  if (opts?.skipSheet) {
    delete sheets[opts.skipSheet];
  }
  if (opts?.dropHeader) {
    const m = sheets[opts.dropHeader.sheet];
    if (m && m[0]) {
      const idx = (m[0] as unknown[]).indexOf(opts.dropHeader.header);
      if (idx >= 0) {
        for (const row of m) {
          (row as unknown[]).splice(idx, 1);
        }
      }
    }
  }
  return sheets;
}

function workbookFromSheets(sheets: Record<string, unknown[][]>): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  return wb;
}

function toBytes(wb: XLSX.WorkBook, bookType: 'xlsx' | 'xls'): Uint8Array {
  const ab = XLSX.write(wb, { type: 'array', bookType }) as ArrayBuffer;
  return new Uint8Array(ab);
}

function matrixOf(wb: XLSX.WorkBook, sheetName: string): unknown[][] {
  const ws = wb.Sheets[sheetName];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json(ws, {
    header: 1,
    raw: true,
    defval: null,
    blankrows: false,
  }) as unknown[][];
}

function expectValidation(fn: () => void, msgContains?: string): void {
  try {
    fn();
    assert(false, `应抛出校验错误${msgContains ? `（含「${msgContains}」）` : ''}`);
  } catch (e) {
    assert(isValidationFailure(e), `异常应为校验失败: ${(e as Error)?.name} ${(e as Error)?.message}`);
    assert(e instanceof WorkbookValidationError || (e as Error)?.name === 'WorkbookValidationError', 'name=WorkbookValidationError');
    if (msgContains) {
      const m = e instanceof Error ? e.message : String(e);
      assert(m.includes(msgContains), `错误信息含「${msgContains}」: ${m}`);
    }
  }
}

// ---------- schema unit ----------
console.log('\n[schema] REQUIRED_HEADERS 参考全量');
assertEq(
  [...REQUIRED_HEADERS.measuredCurves],
  ['井号', '深度', 'TVD', 'TVDSS'],
  'measured 表头',
);
assertEq(
  [...REQUIRED_HEADERS.lithology],
  ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
  'lithology 表头',
);
assertEq(
  [...REQUIRED_HEADERS.formation],
  [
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
  'formation 表头',
);
assertEq(
  [...REQUIRED_HEADERS.text],
  ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
  'text 表头',
);
assertEq(
  [...REQUIRED_HEADERS.discreteCurves],
  ['井号', '深度', 'TVD', 'TVDSS'],
  'discrete 表头',
);
assert(
  missingRequiredHeaders(['井号', '深度'], 'measuredCurves').includes('TVD'),
  '缺 TVD 时 missingRequiredHeaders 检出',
);

// ---------- happy path xlsx identity ----------
console.log('\n[convert] xlsx 原样字节不变');
{
  const sheets = baseSheets();
  const wb = workbookFromSheets(sheets);
  const input = toBytes(wb, 'xlsx');
  const result = convertCore(input, 'xlsx');
  assert(result.converted === false, 'xlsx converted=false');
  assertEq(result.wellName, WELL, 'wellName');
  assert(bytesEqual(result.bytes, input), 'xlsx 输出字节与输入完全一致');
  // 防御性：不应是同一 ArrayBuffer 引用被外部改坏（应是 clone）
  assert(result.bytes !== input, 'xlsx 返回独立 clone');
}

// ---------- xls conversion preserves sheets/headers/values ----------
console.log('\n[convert] xls→xlsx 保留全部 sheet/表头/样本值（含额外 sheet 与超范围列）');
{
  const sheets = baseSheets();
  const srcWb = workbookFromSheets(sheets);
  const input = toBytes(srcWb, 'xls');
  const result = convertCore(input, 'xls');
  assert(result.converted === true, 'xls converted=true');
  assertEq(result.wellName, WELL, 'xls wellName');

  const outWb = XLSX.read(result.bytes, { type: 'array', raw: true });
  const expectedNames = Object.keys(sheets);
  for (const name of expectedNames) {
    assert(outWb.SheetNames.includes(name), `保留 sheet「${name}」`);
  }
  // 额外 sheet
  assert(outWb.SheetNames.includes('砂层组道'), '保留非五类 sheet 砂层组道');
  assert(outWb.SheetNames.includes('坐标'), '保留非五类 sheet 坐标');

  // 测井：表头含 ExtraOutOfRange + 样本值
  const m = matrixOf(outWb, '测井曲线');
  const headers = (m[0] ?? []).map((h) => String(h ?? '').trim());
  assert(headers.includes('ExtraOutOfRange'), '保留超范围列 ExtraOutOfRange');
  assert(headers.includes('GR') && headers.includes('DT'), '保留曲线列 GR/DT');
  assert(headers.includes('TVD') && headers.includes('TVDSS'), '保留 TVD/TVDSS');
  const sample = m[1] ?? [];
  const wellIdx = headers.indexOf('井号');
  const grIdx = headers.indexOf('GR');
  const extraIdx = headers.indexOf('ExtraOutOfRange');
  assertEq(String(sample[wellIdx] ?? '').trim(), WELL, '测井样本井号');
  assert(Number(sample[grIdx]) === 45.2, `测井 GR 样本值=${sample[grIdx]}`);
  assert(Number(sample[extraIdx]) === 999, `ExtraOutOfRange 样本值=${sample[extraIdx]}`);

  // 额外 sheet 样本
  const sand = matrixOf(outWb, '砂层组道');
  assertEq(String(sand[1]?.[5] ?? ''), 'keep-me', '砂层组道 ExtraCol 样本值');
  const coord = matrixOf(outWb, '坐标');
  assert(coord.length >= 2, '坐标 sheet 有数据行');
}

// ---------- repeated header rows ignored for multi-well detection ----------
console.log('\n[validate] 重复表头行不计入井号');
{
  const sheets = baseSheets({ repeatedHeader: true });
  const input = toBytes(workbookFromSheets(sheets), 'xlsx');
  const result = convertCore(input, 'xlsx');
  assertEq(result.wellName, WELL, '重复表头后仍识别单井');

  // 直接测 collectWellNumbersFromMatrix
  const matrix = sheets['测井曲线']!;
  const wells = collectWellNumbersFromMatrix(matrix);
  assert(wells.size === 1 && wells.has(WELL), 'collectWellNumbers 忽略重复表头');
}

// ---------- missing required sheet ----------
console.log('\n[validate] 缺少必需工作表');
{
  const sheets = baseSheets({ skipSheet: '岩性道' });
  const input = toBytes(workbookFromSheets(sheets), 'xlsx');
  expectValidation(() => convertCore(input, 'xlsx'), '岩性道');
}

// ---------- missing required header ----------
console.log('\n[validate] 缺少必需列');
{
  const sheets = baseSheets({ dropHeader: { sheet: '测井曲线', header: 'TVDSS' } });
  const input = toBytes(workbookFromSheets(sheets), 'xlsx');
  expectValidation(() => convertCore(input, 'xlsx'), 'TVDSS');
}

// ---------- no allowlisted curve ----------
console.log('\n[validate] 无白名单测井曲线列');
{
  const sheets = baseSheets({ measuredCurves: ['FOO', 'BAR'] });
  // baseSheets 仍会加 ExtraOutOfRange；曲线只有 FOO/BAR（非白名单）
  const input = toBytes(workbookFromSheets(sheets), 'xlsx');
  expectValidation(() => convertCore(input, 'xlsx'), '允许的测井曲线');
}

// ---------- multi-well ----------
console.log('\n[validate] 多井号拒绝');
{
  const sheets = baseSheets({ multiWell: true });
  const input = toBytes(workbookFromSheets(sheets), 'xlsx');
  expectValidation(() => convertCore(input, 'xlsx'), '多个井号');
}

// ---------- corrupt input ----------
console.log('\n[validate] 损坏输入 → 校验失败');
{
  const garbage = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x11, 0x22]);
  expectValidation(() => convertCore(garbage, 'xlsx'));
  expectValidation(() => convertCore(garbage, 'xls'));
  expectValidation(() => convertCore(new Uint8Array(0), 'xlsx'), '空');
}

// ---------- unsupported format guard (convertCore) ----------
console.log('\n[validate] 非法 format');
{
  expectValidation(
    () => convertCore(new Uint8Array([1, 2, 3]), 'csv' as 'xls'),
    '仅支持',
  );
}

// ---------- real sample file (optional smoke, read-only) ----------
console.log('\n[smoke] 若存在 data01 样本则只读校验通过');
{
  try {
    const sample = path.join(process.cwd(), 'data01', 'danjing', '2.xlsx');
    if (fs.existsSync(sample)) {
      const buf = new Uint8Array(fs.readFileSync(sample));
      const result = convertCore(buf, 'xlsx');
      assert(result.converted === false, '样本 xlsx converted=false');
      assert(bytesEqual(result.bytes, buf), '样本 xlsx 字节不变');
      assert(Boolean(result.wellName), `样本 wellName=${result.wellName}`);
    } else {
      console.log('  SKIP 无 data01/danjing/2.xlsx');
    }
  } catch (e) {
    assert(false, `样本 smoke 异常: ${(e as Error).message}`);
  }
}

// ---------- summary ----------
console.log(`\n==== workbookImport.selftest: ${passed} passed, ${failed} failed ====`);
if (failed > 0) process.exit(1);
