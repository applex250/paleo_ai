/**
 * 阶段四 zip 预检自测（plan §8.1.3）：zip bomb / 超限 / 非 ZIP 在 SheetJS 解析前被拒绝。
 *
 * 运行：npm run test:zip
 */
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { preflightXlsxZip, ZipPreflightError } from './zipPreflight';

const u16 = (n: number): number[] => [n & 255, (n >> 8) & 255];
const u32 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >> 24) & 255];

/** 手工拼装最小合法 ZIP（store 方法），可在中央目录覆盖压缩/解压尺寸以模拟 bomb。 */
function buildZip(
  entries: Array<{ name: string; data: Uint8Array; compressed?: number; uncompressed?: number }>,
): Uint8Array {
  const enc = new TextEncoder();
  const out: number[] = [];
  const central: number[] = [];
  for (const e of entries) {
    const name = enc.encode(e.name);
    const data = e.data;
    const realLen = data.length;
    const comp = e.compressed ?? realLen;
    const uncomp = e.uncompressed ?? realLen;
    const localOffset = out.length;
    // local file header（30 字节）+ name + data（预检不读 local，尺寸用真实值）
    out.push(0x50, 0x4b, 0x03, 0x04);
    out.push(...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0));
    out.push(...u32(0), ...u32(realLen), ...u32(realLen), ...u16(name.length), ...u16(0));
    out.push(...name, ...data);
    // central directory record（46 字节）+ name（预检读这里的尺寸）
    central.push(0x50, 0x4b, 0x01, 0x02);
    central.push(...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0));
    central.push(...u32(0)); // crc (@16)
    central.push(...u32(comp)); // compressedSize (@20)
    central.push(...u32(uncomp)); // uncompressedSize (@24)
    central.push(...u16(name.length)); // nameLen (@28)
    central.push(...u16(0), ...u16(0), ...u16(0), ...u16(0)); // extra/comment/disk/intAttr
    central.push(...u32(0)); // extAttr (@38)
    central.push(...u32(localOffset)); // localHeaderOffset (@42)
    central.push(...name);
  }
  const cdOffset = out.length;
  const cdSize = central.length;
  out.push(...central);
  // EOCD（22 字节）
  out.push(0x50, 0x4b, 0x05, 0x06, ...u16(0), ...u16(0));
  out.push(...u16(entries.length), ...u16(entries.length), ...u32(cdSize), ...u32(cdOffset), ...u16(0));
  return Uint8Array.from(out);
}

let exitCode = 0;
try {
  // 1. 真实 xlsx（SheetJS 生成）→ 通过
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['a', 'b'], [1, 2]]), 'S1');
  const realXlsx = new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
  assert.doesNotThrow(() => preflightXlsxZip(realXlsx), '正常 xlsx 应通过预检');

  // 2. 非 ZIP → 拒绝
  assert.throws(
    () => preflightXlsxZip(Uint8Array.from(Array.from({ length: 64 }, (_, i) => i))),
    ZipPreflightError,
    '非 ZIP 应被拒绝',
  );

  // 3. 解压体积超限（zip bomb：解压 500MB）
  const bombDecomp = buildZip([
    { name: 'xl/big.bin', data: new Uint8Array(10), uncompressed: 500 * 1024 * 1024 },
  ]);
  assert.throws(() => preflightXlsxZip(bombDecomp), ZipPreflightError, '解压体积超限应被拒绝');

  // 4. 压缩比异常（compressed 10 → uncompressed 5000，比 500）
  const bombRatio = buildZip([
    { name: 'xl/r.bin', data: new Uint8Array(10), compressed: 10, uncompressed: 5000 },
  ]);
  assert.throws(() => preflightXlsxZip(bombRatio), ZipPreflightError, '压缩比异常应被拒绝');

  // 5. 条目过多 → 拒绝
  const many = Array.from({ length: 250 }, (_, i) => ({
    name: `f${i}`,
    data: new Uint8Array(1),
  }));
  assert.throws(() => preflightXlsxZip(buildZip(many)), ZipPreflightError, '条目过多应被拒绝');

  // 6. 正常小 ZIP → 通过
  assert.doesNotThrow(
    () => preflightXlsxZip(buildZip([{ name: 'a', data: new Uint8Array(8) }])),
    '正常小 ZIP 应通过',
  );

  console.log('zipPreflight.selftest: PASS');
} catch (error) {
  console.error('zipPreflight.selftest: FAIL');
  console.error(error);
  exitCode = 1;
}
process.exitCode = exitCode;
