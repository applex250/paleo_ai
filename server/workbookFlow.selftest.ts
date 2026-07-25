/**
 * 单井工作簿集成烟测：XLS 导入转换 → 前端解析 → 区间保存 → 重载 → 导出字节检查。
 * 运行：npx tsx server/workbookFlow.selftest.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { runConvert } from './convert';
import { runIntervalSave, type IntervalOpIn } from './intervalSave';
import { transformWellLog } from '../welllog/transform';
import { REQUIRED_HEADERS } from '../shared/wellWorkbookSchema';

type Matrix = unknown[][];

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string): void {
  if (condition) {
    passed++;
    console.log(`  OK  ${message}`);
  } else {
    failed++;
    console.error(`  FAIL ${message}`);
  }
}

function matricesOf(wb: XLSX.WorkBook): Record<string, Matrix> {
  const sheets: Record<string, Matrix> = {};
  for (const name of wb.SheetNames) {
    sheets[name] = XLSX.utils.sheet_to_json(wb.Sheets[name], {
      header: 1,
      raw: true,
      defval: null,
      blankrows: false,
    }) as Matrix;
  }
  return sheets;
}

function makeSourceXls(): Uint8Array {
  const wb = XLSX.utils.book_new();
  const append = (name: string, rows: Matrix): void => {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  };

  append('离散曲线-SMOKE-1', [
    [...REQUIRED_HEADERS.discreteCurves, 'GR', 'TOC', '氢指数'],
    ['SMOKE-1', 100, 100, -100, 999, 2.1, 450],
    ['SMOKE-1', 110, 110, -110, 998, 2.4, 470],
  ]);
  append('测井曲线-SMOKE-1', [
    [...REQUIRED_HEADERS.measuredCurves, 'GR', 'DT', 'MLR4C', '范围外曲线'],
    ['SMOKE-1', 100, 100, -100, 45, 80, 10, 123],
    ['SMOKE-1', 110, 110, -110, 46, 81, 11, 124],
  ]);
  append('岩性道-SMOKE-1', [
    [...REQUIRED_HEADERS.lithology],
    ['SMOKE-1', '岩性', 100, 100, -100, 110, 110, -110, '泥岩'],
  ]);
  append('地层单位道-SMOKE-1', [
    [...REQUIRED_HEADERS.formation],
    ['SMOKE-1', '组', '珠海组', 100, 100, -100, 200, 200, -200, '', '', '', ''],
    ['SMOKE-1', '段', '一段', 100, 100, -100, 150, 150, -150, '', '', '', ''],
    ['SMOKE-1', '体系域', 'HST', 100, 100, -100, 150, 150, -150, '', '', '', ''],
  ]);
  append('文本道-SMOKE-1', [
    [...REQUIRED_HEADERS.text],
    ['SMOKE-1', '微相', '', 100, 100, -100, 110, 110, -110, '河口坝'],
    ['SMOKE-1', '亚相', '', 100, 100, -100, 150, 150, -150, '三角洲前缘'],
    ['SMOKE-1', '相', '', 100, 100, -100, 200, 200, -200, '三角洲'],
    ['SMOKE-1', '岩性描述', '', 100, 100, -100, 110, 110, -110, '不应展示'],
  ]);
  append('额外保留页', [
    ['key', 'value'],
    ['keep', 42],
  ]);

  const bytes = XLSX.write(wb, { type: 'array', bookType: 'xls' }) as ArrayBuffer;
  return new Uint8Array(bytes);
}

console.log('--- XLS 导入、解析、保存、重载、导出 ---');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbook-flow-'));
const filePath = path.join(tempDir, '999003.xlsx');

try {
  const converted = await runConvert(makeSourceXls(), 'xls');
  assert(converted.converted, 'XLS 标记为已转换');
  assert(converted.wellName === 'SMOKE-1', '识别唯一井号');
  fs.writeFileSync(filePath, converted.bytes);

  const importedWb = XLSX.read(converted.bytes, { type: 'array', raw: true });
  const initial = transformWellLog(matricesOf(importedWb), converted.wellName);
  assert(
    JSON.stringify(initial.curves.map((curve) => curve.name)) ===
      JSON.stringify(['GR', 'DT', 'TOC', '氢指数']),
    '预览仅含测井白名单与离散有效数值列，且测井同名优先',
  );
  assert(initial.curves.find((curve) => curve.name === 'GR')?.values[0] === 45, 'GR 来自测井页');
  assert(!initial.curves.some((curve) => curve.name === 'MLR4C'), '旧 MLR4C 不自动进入测井曲线');
  assert(initial.lithology.length === 1, '读取岩性道');
  assert(initial.intervals?.formation.length === 1, '仅读取组');
  assert(initial.intervals?.member.length === 1, '仅读取段');
  assert(initial.intervals?.systemsTract.length === 0, '体系域不展示');
  assert(initial.intervals?.lithologyDesc.length === 0, '岩性描述不展示');

  const operations: IntervalOpIn[] = [
    {
      operationId: 'smoke-lithology-create',
      action: 'create',
      kind: 'lithology',
      top: 120,
      bottom: 130,
      name: '砂岩',
    },
    {
      operationId: 'smoke-micro-create',
      action: 'create',
      kind: 'microPhase',
      top: 120,
      bottom: 130,
      name: '潮道',
    },
  ];
  const saved = await runIntervalSave(filePath, converted.wellName, operations);
  assert(saved.ok, `岩性/微相增量保存成功${saved.ok ? '' : `：${saved.error}`}`);

  const exportedBytes = new Uint8Array(fs.readFileSync(filePath));
  const exportedWb = XLSX.read(exportedBytes, { type: 'array', raw: true });
  const reloaded = transformWellLog(matricesOf(exportedWb), converted.wellName);
  assert(
    reloaded.lithology.some(
      (item) =>
        item.lithology === '砂岩' &&
        item.top === 120 &&
        item.bottom === 130 &&
        item.source?.type === 'create',
    ),
    '保存后重载岩性增量并恢复 create 来源',
  );
  assert(
    reloaded.intervals?.facies.microPhase.some(
      (item) =>
        item.name === '潮道' &&
        item.top === 120 &&
        item.bottom === 130 &&
        item.source?.type === 'create',
    ) === true,
    '保存后重载微相增量并恢复 create 来源',
  );
  assert(exportedWb.SheetNames.includes('额外保留页'), '导出文件仍保留范围外 sheet');
  const measuredHeader = (matricesOf(exportedWb)['测井曲线-SMOKE-1']?.[0] ?? []).map(String);
  assert(measuredHeader.includes('范围外曲线'), '导出文件仍保留范围外曲线列');
  assert(exportedBytes.byteLength > 0, '导出字节可读取');
} finally {
  const resolvedTemp = path.resolve(tempDir);
  const resolvedRoot = path.resolve(os.tmpdir());
  if (resolvedTemp.startsWith(`${resolvedRoot}${path.sep}`)) {
    fs.rmSync(resolvedTemp, { recursive: true, force: true });
  }
}

console.log(`\n==== workbookFlow.selftest: ${passed} passed, ${failed} failed ====`);
if (failed > 0) process.exit(1);
