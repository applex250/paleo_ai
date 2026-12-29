/**
 * 2D 剖面 SEG-Y 写出器自测：
 * IBM 浮点编码往返、文本/二进制/道头字节位、样值顺序、采样间隔/延迟/Inline/Crossline。
 * 运行：npx tsx server/segyWrite.selftest.ts（临时目录，不触碰 data01/）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ibmToF32, openSegyHeader } from './segyCore';
import {
  buildSegySectionBuffer,
  f32ToIbm,
  SEGY_BIN_HEADER_BYTES,
  SEGY_TEXT_HEADER_BYTES,
  SEGY_TRACE_HEADER_BYTES,
} from './segyWrite';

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
const near = (a: number, b: number, rel = 1e-7): boolean => a === b || Math.abs(a - b) <= rel * Math.max(1, Math.abs(b));

console.log('--- IBM 浮点编码 ---');
{
  for (const v of [0, 1, -1, 0.5, -0.125, 1234.5, 1e-6, -1e6, 3.14159265]) {
    const back = ibmToF32(f32ToIbm(v));
    assert(near(back, v, 1e-6), `IBM 往返 ${v} → ${back}`);
  }
  assert(f32ToIbm(0) === 0 && f32ToIbm(Number.NaN) === 0, '0 / NaN → 0 字');
}

console.log('--- 2D 剖面 SEG-Y Buffer ---');
{
  const rows = 3;
  const cols = 2;
  // 行主序：trace0 = [1, 3, 5]，trace1 = [2, 4, 6]
  const data = new Float32Array([1, 2, 3, 4, 5, 6]);
  const buf = buildSegySectionBuffer({
    sourceName: 'demo.sgy',
    sectionLabel: 'INLINE 1400',
    data,
    rows,
    cols,
    inlineNo: [1400, 1400],
    crosslineNo: [4165, 4166],
    sampleIntervalUs: 2000,
    t0Ms: 0,
    notes: ['UNIT TEST'],
  });
  const stride = SEGY_TRACE_HEADER_BYTES + rows * 4;
  assert(buf.length === SEGY_TEXT_HEADER_BYTES + SEGY_BIN_HEADER_BYTES + cols * stride, `总长度 ${buf.length}`);
  assert(buf.toString('ascii', 0, 18).startsWith('C 1 2D SEISMIC'), '文本卷头 ASCII C 1');
  assert(buf.toString('ascii', 0, 3200).includes('UNIT TEST'), '备注写入文本卷头');
  assert(buf.readInt16BE(3224) === 1, '二进制格式码 1（IBM）');
  assert(buf.readInt16BE(3220) === rows && buf.readInt16BE(3216) === 2000, '二进制采样数/采样间隔');
  const base = SEGY_TEXT_HEADER_BYTES + SEGY_BIN_HEADER_BYTES;
  assert(buf.readInt16BE(base + 108) === 0 && buf.readInt16BE(base + 116) === 2000, '首道延迟/采样间隔');
  assert(buf.readInt16BE(base + 114) === rows, '首道采样数');
  assert(buf.readInt32BE(base + 188) === 1400 && buf.readInt32BE(base + 192) === 4165, '首道 Inline/Crossline 字节位');
  assert(
    buf.readInt32BE(base + stride + 188) === 1400 && buf.readInt32BE(base + stride + 192) === 4166,
    '第二道 Inline/Crossline',
  );
  let ok = true;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      const off = base + c * stride + SEGY_TRACE_HEADER_BYTES + r * 4;
      const v = ibmToF32(buf.readUInt32BE(off));
      if (!near(v, data[r * cols + c], 1e-6)) ok = false;
    }
  }
  assert(ok, '样值按 [行, 道] → 道内连续样点正确写出（IBM 往返）');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'segywrite-selftest-'));
  const fp = path.join(tmpRoot, 'section.sgy');
  fs.writeFileSync(fp, buf);
  const h = openSegyHeader(fp);
  assert(
    h.formatCode === 1 && h.nSamples === rows && h.sampleIntervalUs === 2000 && h.t0Ms === 0 && h.nTraces === cols && !h.littleEndian,
    `openSegyHeader 可读：${JSON.stringify(h)}`,
  );
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('--- 道头取整 / 非法输入 ---');
{
  const buf = buildSegySectionBuffer({
    sourceName: 'path.sgy',
    sectionLabel: 'ARBITRARY PATH',
    data: new Float32Array([1, 2]),
    rows: 1,
    cols: 2,
    inlineNo: [1400.6, 1401.2],
    crosslineNo: [4165.4, 4166.5],
    sampleIntervalUs: 1000,
    t0Ms: 250,
  });
  const base = SEGY_TEXT_HEADER_BYTES + SEGY_BIN_HEADER_BYTES;
  assert(buf.readInt32BE(base + 188) === 1401 && buf.readInt32BE(base + 192) === 4165, '小数线号四舍五入进道头');
  assert(buf.readInt16BE(base + 108) === 250, '延迟记录时间写入 109–110');
  let threw = false;
  try {
    buildSegySectionBuffer({ sourceName: 'x', sectionLabel: 'x', data: new Float32Array(1), rows: 0, cols: 1, inlineNo: [1], crosslineNo: [1], sampleIntervalUs: 1000, t0Ms: 0 });
  } catch {
    threw = true;
  }
  assert(threw, 'rows=0 抛错');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
