/**
 * ZIP store 流式写出器自测：
 * CRC32 标准向量、UTF-8 条目名、内存/磁盘条目、本地头/中央目录/EOCD、长度与字节数一致、非法路径拒绝。
 * 运行：npx tsx server/zipWrite.selftest.ts（临时目录，不触碰 data01/）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  prepareZipEntries,
  streamStoredZip,
  zipArchiveSize,
  zipCrc32,
  type ZipEntry,
  type ZipSource,
} from './zipWrite';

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

interface ParsedEntry {
  name: string;
  data: Buffer;
  crc: number;
  localOffset: number;
  flags: number;
  method: number;
}

/** 最小 ZIP 解析器（只读 store）：按 EOCD → 中央目录 → 本地头提取条目。 */
function parseZip(zip: Buffer): { entries: ParsedEntry[]; centralOffset: number; centralSize: number } {
  const eocdAt = zip.length - 22;
  assert(zip.readUInt32LE(eocdAt) === 0x06054b50, 'ZIP 尾部是 EOCD');
  const count = zip.readUInt16LE(eocdAt + 10);
  const centralSize = zip.readUInt32LE(eocdAt + 12);
  const centralOffset = zip.readUInt32LE(eocdAt + 16);
  const entries: ParsedEntry[] = [];
  let p = centralOffset;
  for (let i = 0; i < count; i++) {
    assert(zip.readUInt32LE(p) === 0x02014b50, `中央目录 #${i} 签名`);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const compSize = zip.readUInt32LE(p + 20);
    const size = zip.readUInt32LE(p + 24);
    const nameLen = zip.readUInt16LE(p + 28);
    const extraLen = zip.readUInt16LE(p + 30);
    const commentLen = zip.readUInt16LE(p + 32);
    const localOffset = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    assert(zip.readUInt32LE(localOffset) === 0x04034b50, `本地头 #${i} 签名`);
    const localFlags = zip.readUInt16LE(localOffset + 6);
    const localMethod = zip.readUInt16LE(localOffset + 8);
    const localCrc = zip.readUInt32LE(localOffset + 14);
    const localComp = zip.readUInt32LE(localOffset + 18);
    const localSize = zip.readUInt32LE(localOffset + 22);
    const localNameLen = zip.readUInt16LE(localOffset + 26);
    const localExtraLen = zip.readUInt16LE(localOffset + 28);
    const localName = zip.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString('utf8');
    const dataAt = localOffset + 30 + localNameLen + localExtraLen;
    const data = zip.subarray(dataAt, dataAt + size);
    assert(
      flags === 0x0800 &&
        method === 0 &&
        compSize === size &&
        localFlags === flags &&
        localMethod === method &&
        localCrc === crc &&
        localComp === compSize &&
        localSize === size &&
        localName === name,
      `#${i} 头字段一致（UTF-8/store/size/crc/name）`,
    );
    entries.push({ name, data, crc, localOffset, flags, method });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { entries, centralOffset, centralSize };
}

console.log('--- CRC32 标准向量 ---');
assert(zipCrc32(Buffer.from('123456789', 'ascii')) === 0xcbf43926, 'CRC32("123456789") = 0xCBF43926');
assert(zipCrc32(new Uint8Array(0)) === 0, '空数据 CRC32 = 0');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zipwrite-selftest-'));
try {
  const bin = Buffer.alloc(70_000);
  for (let i = 0; i < bin.length; i++) bin[i] = i % 251;
  const binPath = path.join(tmpRoot, 'binary.dat');
  fs.writeFileSync(binPath, bin);
  const smallPath = path.join(tmpRoot, 'hello.txt');
  fs.writeFileSync(smallPath, 'hello zip');
  const sources: ZipSource[] = [
    { name: '结果一/结果一.png', data: Buffer.from('fake-png-bytes'), mtime: new Date('2026-01-02T03:04:05') },
    { name: '结果一/结果一.json', filePath: smallPath },
    { name: '结果二/二进 制.sgy', filePath: binPath },
  ];
  const entries = await prepareZipEntries(sources);
  const total = zipArchiveSize(entries);
  const chunks: Buffer[] = [];
  for await (const c of Readable.from(streamStoredZip(entries))) chunks.push(Buffer.from(c));
  const zip = Buffer.concat(chunks);
  assert(zip.length === total, `流式输出长度 = Content-Length 计算值 (${zip.length})`);
  const parsed = parseZip(zip);
  assert(parsed.entries.length === 3, '3 个条目');
  assert(
    parsed.centralOffset + parsed.centralSize === zip.length - 22,
    '中央目录结束位置正好接 EOCD',
  );
  assert(parsed.entries[0].name === '结果一/结果一.png' && parsed.entries[0].data.toString() === 'fake-png-bytes', 'UTF-8 条目名与内存内容正确');
  const jsonEntry = parsed.entries.find((e) => e.name === '结果一/结果一.json')!;
  assert(jsonEntry?.data.toString() === 'hello zip' && jsonEntry.crc === zipCrc32(Buffer.from('hello zip')), '磁盘小文件内容与 CRC 正确');
  const binEntry = parsed.entries.find((e) => e.name === '结果二/二进 制.sgy')!;
  assert(
    binEntry.data.equals(bin) && binEntry.crc === zipCrc32(bin) && binEntry.data.length === 70_000,
    '磁盘大文件（跨 64KB 块）内容/CRC/长度正确',
  );
  for (const e of parsed.entries) {
    assert(zipCrc32(e.data) === e.crc, `条目 CRC 自校验通过：${e.name}`);
  }

  console.log('--- 非法条目与边界 ---');
  for (const bad of ['../evil', '/abs', 'a\\b', 'a//b', 'dir/', '']) {
    let threw = false;
    try {
      await prepareZipEntries([{ name: bad, data: Buffer.from('x') }]);
    } catch {
      threw = true;
    }
    assert(threw, `拒绝非法条目路径：${JSON.stringify(bad)}`);
  }
  const direct: ZipEntry = {
    name: 'x.bin',
    data: Buffer.from('x'),
    size: 1,
    crc32: zipCrc32(Buffer.from('x')),
    mtime: new Date('2026-01-01T00:00:00Z'),
  };
  let rangeThrew = false;
  try {
    zipArchiveSize([{ ...direct, size: 0xffff_ffff }]);
  } catch (e) {
    rangeThrew = e instanceof RangeError;
  }
  assert(rangeThrew, '超过 ZIP32 4GB 上限抛 RangeError（调用方转 413 并提示分批）');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
