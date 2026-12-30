/**
 * SEG-Y 解析核心自测（docs/seismic-facies-plan.md §2）：
 * IBM 浮点往返、卷头解析（含 ns 回退/IEEE）、(il,xl) 候选字节位探测、
 * 规整体/散布体构建、CubeReader 剖面/时间切片/任意测线/体级裁剪。
 * 运行：npx tsx server/segyCore.selftest.ts（临时目录，不触碰 data01/）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  CubeReader,
  SegyError,
  buildCube,
  ibmToF32,
  openSegyHeader,
  sha1File,
} from './segyCore';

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

function assertClose(a: number, b: number, tol: number, msg: string): void {
  assert(Math.abs(a - b) <= tol, `${msg} (got ${a}, want ${b}±${tol})`);
}

// ---- IBM 编码（仅供自测构造数据用）----
const f32ToIbm = (v: number): number => {
  if (v === 0) return 0;
  const sign = v < 0 ? 0x8000_0000 : 0;
  let a = Math.abs(v);
  let exp = 64;
  while (a >= 1) {
    a /= 16;
    exp++;
  }
  while (a < 1 / 16) {
    a *= 16;
    exp--;
  }
  let m = Math.round(a * 2 ** 24);
  if (m >= 2 ** 24) {
    m = Math.round(m / 16);
    exp++;
  }
  return sign + exp * 0x100_0000 + m;
};

interface WriteOpts {
  nIl: number;
  nXl: number;
  ns: number;
  dtUs?: number;
  format?: 1 | 5 | 3;
  ilByte?: number;
  xlByte?: number;
  binNsZero?: boolean;
  /** 值函数（需在 IBM 精度内可表示：16 进制规格化尾数 24 位） */
  value?: (il: number, xl: number, r: number) => number;
  /** 跳过的 (ilIdx, xlIdx) 列表（构造散布体） */
  skip?: Array<[number, number]>;
  shuffle?: boolean; // 打乱道序（触发 crossline 排序/散布路径）
  /** 不写 Inline/Crossline 道头（构造无道头二维单测线） */
  noLineHeaders?: boolean;
}

const writeSegy = (fp: string, o: WriteOpts): void => {
  const dtUs = o.dtUs ?? 2000;
  const format = o.format ?? 1;
  const ilByte = o.ilByte ?? 189;
  const xlByte = o.xlByte ?? 193;
  const value = o.value ?? ((il: number, xl: number, r: number) => il * 100 + xl + r * 0.25);
  const il0 = 1000;
  const xl0 = 500;
  const buf = Buffer.alloc(3600);
  buf.write('C 1 synthetic selftest', 0, 'ascii');
  buf.writeInt16BE(dtUs, 3216); // 3217–3218
  buf.writeInt16BE(o.binNsZero ? 0 : o.ns, 3220); // 3221–3222
  buf.writeInt16BE(format, 3224); // 3225–3226
  buf.writeInt16BE(0, 3504); // 3505–3506 扩展头 0 个
  const skipSet = new Set((o.skip ?? []).map(([i, j]) => `${i},${j}`));
  const traces: Array<{ il: number; xl: number }> = [];
  for (let i = 0; i < o.nIl; i++) {
    for (let j = 0; j < o.nXl; j++) {
      if (!skipSet.has(`${i},${j}`)) traces.push({ il: il0 + i, xl: xl0 + j });
    }
  }
  if (o.shuffle) traces.reverse();
  const sampleBytes = format === 3 ? 2 : 4;
  const stride = 240 + o.ns * sampleBytes;
  const out = Buffer.alloc(stride * traces.length);
  traces.forEach((tr, t) => {
    const off = t * stride;
    const hb = out.subarray(off, off + 240);
    if (!o.noLineHeaders) {
      hb.writeInt32BE(tr.il, ilByte - 1);
      hb.writeInt32BE(tr.xl, xlByte - 1);
    }
    hb.writeInt16BE(o.ns, 114); // 115–116（binNsZero 时由道头兜底）
    hb.writeInt16BE(dtUs, 116); // 117–118
    for (let r = 0; r < o.ns; r++) {
      const v = value(tr.il, tr.xl, r);
      if (format === 1) out.writeUInt32BE(f32ToIbm(v), off + 240 + r * 4);
      else if (format === 5) out.writeFloatBE(v, off + 240 + r * 4);
      else out.writeInt16BE(Math.round(v), off + 240 + r * 2);
    }
  });
  fs.writeFileSync(fp, Buffer.concat([buf, out]));
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'segycore-selftest-'));

console.log('--- IBM float32 位运算转换 ---');
{
  assertEq(ibmToF32(0x4110_0000), 1.0, 'IBM 0x41100000 → 1.0');
  assertEq(ibmToF32(0xc110_0000), -1.0, 'IBM 0xc1100000 → -1.0');
  assertEq(ibmToF32(0x4080_0000), 0.5, 'IBM 0x40800000 → 0.5');
  assertEq(ibmToF32(0x4000_0000), 0, 'IBM 0x40000000(阶码 64 尾数 0) → 0（IBM 语义）');
  assertClose(ibmToF32(0x3f80_0000), Math.pow(2, -5), 0, 'IBM 0x3f800000 → 2^-5');
  assertClose(ibmToF32(0x45f4_2400), 1e6, 0, 'IBM 0x45f42400 → 1e6');
  const samples = [1.0, -1.0, 0.5, -0.25, 123456, 1 / 16, -1 / 65536, 3.75, 1e7];
  let allOk = true;
  for (const v of samples) {
    const rt = ibmToF32(f32ToIbm(v));
    if (Math.abs(rt - v) > Math.abs(v) * 1e-6) allOk = false;
  }
  assert(allOk, `IBM 编解码往返精确: ${samples.join(',')}`);
  assertEq(ibmToF32(f32ToIbm(0)), 0, '0 往返 0');
}

console.log('--- 卷头解析 ---');
{
  const fp = path.join(tmpRoot, 'hdr.sgy');
  writeSegy(fp, { nIl: 2, nXl: 2, ns: 16 });
  const h = openSegyHeader(fp);
  assertEq(h.formatCode, 1, '格式码 1(IBM)');
  assertEq(h.nSamples, 16, '采样数 16');
  assertEq(h.sampleIntervalUs, 2000, '采样间隔 2000μs');
  assertEq(h.t0Ms, 0, 't0 = 0');
  assertEq(h.nTraces, 4, '道数 4');
  assertEq(h.dataStart, 3600, '数据起点 3600');
  assertEq(h.stride, 240 + 16 * 4, '道长 304');
  assertEq(
    sha1File(fp),
    crypto.createHash('sha1').update(fs.readFileSync(fp)).digest('hex'),
    'sha1File 与整文件哈希一致',
  );
  // ns 回退：卷头写 0，取道头 115–116
  const fp2 = path.join(tmpRoot, 'nsfb.sgy');
  writeSegy(fp2, { nIl: 1, nXl: 1, ns: 24, binNsZero: true });
  assertEq(openSegyHeader(fp2).nSamples, 24, '卷头 ns=0 → 道头 115 兜底 24');
  // IEEE 格式
  const fp3 = path.join(tmpRoot, 'ieee.sgy');
  writeSegy(fp3, { nIl: 1, nXl: 1, ns: 8, format: 5 });
  assertEq(openSegyHeader(fp3).formatCode, 5, 'IEEE 格式码 5');
  // 格式码不支持
  const bad = path.join(tmpRoot, 'bad.sgy');
  fs.copyFileSync(fp3, bad);
  const b = fs.readFileSync(bad);
  b.writeInt16BE(6, 3224);
  fs.writeFileSync(bad, b);
  let threw = false;
  try {
    openSegyHeader(bad);
  } catch (e) {
    threw = e instanceof SegyError;
  }
  assert(threw, '格式码 6(IEEE 双精度) → SegyError');
}

console.log('--- 规整体构建 + CubeReader（标准字节位 189/193）---');
{
  const cache = path.join(tmpRoot, 'cache-reg');
  const fp = path.join(tmpRoot, 'reg.sgy');
  writeSegy(fp, { nIl: 6, nXl: 8, ns: 32 });
  const meta = buildCube(fp, cache);
  assertEq(meta.nIl, 6, 'nIl = 6');
  assertEq(meta.nXl, 8, 'nXl = 8');
  assertEq(meta.nSamp, 32, 'nSamp = 32');
  assertEq(meta.dtMs, 2, 'dtMs = 2');
  assert(meta.regular && !meta.scatter, '规整体（inline 排序）');
  assertEq(meta.dimension, '3d', '多测线规整体 → 三维');
  assertEq(meta.traceOrdered, false, '三维体不走道序回退');
  assertEq(meta.ilByte, 189, '选中标准字节位 189/193');
  assertEq(meta.ilines[0], 1000, 'ilines 起点 1000');
  assertEq(meta.xlines[0], 500, 'xlines 起点 500');
  assertClose(meta.samplesMs[3], 6, 0, '时间轴 samplesMs[3] = 6ms');

  const c = new CubeReader(cache);
  const il2 = c.inlineSection(1002);
  assertEq(il2.rows, 32, 'inline 剖面 rows = nSamp');
  assertEq(il2.cols, 8, 'inline 剖面 cols = nXl');
  assertEq(il2.data[5 * 8 + 7], 1002 * 100 + 507 + 5 * 0.25, 'inline(1002) 样值 [r5, xl507]');
  const xl5 = c.xlineSection(505);
  assertEq(xl5.rows, 32, 'xline 剖面 rows = nSamp');
  assertEq(xl5.cols, 6, 'xline 剖面 cols = nIl');
  assertEq(xl5.data[2 * 6 + 3], 1003 * 100 + 505 + 2 * 0.25, 'xline(505) 样值 [r2, il1003]');
  const ts = c.timeSlice(10);
  assertEq(ts.section.rows, 6, '时间切片 rows = nIl');
  assertEq(ts.section.cols, 8, '时间切片 cols = nXl');
  assertEq(ts.actualMs, 10, '最近样点 10ms');
  assertEq(ts.section.data[2 * 8 + 4], 1002 * 100 + 504 + 5 * 0.25, '切片 [il1002, xl504] = r=5 值');
  assert(c.globalClip(99) > 0, 'globalClip(99) > 0');
  let miss = false;
  try {
    c.inlineSection(9999);
  } catch {
    miss = true;
  }
  assert(miss, '越界 inline 抛 SegyError');
  c.close();
}

console.log('--- 二维单测线：道头无 Inline/Crossline → 按道序回退 ---');
{
  const cache = path.join(tmpRoot, 'cache-2d-nohdr');
  const fp = path.join(tmpRoot, 'line2d-nohdr.sgy');
  const nTraces = 7;
  writeSegy(fp, {
    nIl: 1,
    nXl: nTraces,
    ns: 16,
    noLineHeaders: true,
    value: (_il, xl, r) => (xl - 500) * 10 + r,
  });
  const meta = buildCube(fp, cache);
  assertEq(meta.dimension, '2d', '无道头二维文件 → 二维');
  assertEq(meta.traceOrdered, true, '无道头二维文件 → 道序回退标记');
  assertEq(meta.nIl, 1, '道序回退虚拟 nIl = 1');
  assertEq(meta.nXl, nTraces, '横向道数 = 文件道数');
  assertEq(meta.ilines, [1], '虚拟 ilines = [1]');
  assertEq(meta.xlines, [1, 2, 3, 4, 5, 6, 7], '横向为道序 1..N');
  assertEq(meta.ilByte, 0, '道头无可用线号（ilByte=0）');
  assertEq(meta.nTraces, nTraces, '保留原始道数');
  const c = new CubeReader(cache);
  const sec = c.inlineSection(1);
  assertEq(sec.rows, 16, '二维剖面 rows = 采样数');
  assertEq(sec.cols, nTraces, '二维剖面 cols = 道数');
  let allOk = true;
  for (let t = 0; t < nTraces; t++) {
    for (let r = 0; r < 16; r++) {
      if (Math.abs(sec.data[r * nTraces + t] - (t * 10 + r)) > 1e-6) allOk = false;
    }
  }
  assert(allOk, '按物理道序完整保留全部样值');
  c.close();
}

console.log('--- 二维单测线：有 Inline/Crossline（IL 固定 / XL 固定）---');
{
  const cache = path.join(tmpRoot, 'cache-2d-il');
  const fp = path.join(tmpRoot, 'line2d-il.sgy');
  const nTraces = 5;
  writeSegy(fp, { nIl: 1, nXl: nTraces, ns: 8, value: (_il, xl, r) => xl * 10 + r });
  const meta = buildCube(fp, cache);
  assertEq(meta.dimension, '2d', 'IL 固定、XL 唯一 → 二维');
  assertEq(meta.traceOrdered, false, '有可用线号时不走道序回退');
  assertEq(meta.nIl, 1, 'IL 固定：nIl=1');
  assertEq(meta.nXl, nTraces, 'XL 唯一：nXl=5');
  const c = new CubeReader(cache);
  const sec = c.inlineSection(1000);
  assertEq(sec.cols, nTraces, 'inline(1000) 显示整条二维线');
  assertEq(sec.data[2 * nTraces + 4], 504 * 10 + 2, '线号与样值正确');
  c.close();
}
{
  const cache = path.join(tmpRoot, 'cache-2d-xl');
  const fp = path.join(tmpRoot, 'line2d-xl.sgy');
  const nTraces = 5;
  writeSegy(fp, { nIl: nTraces, nXl: 1, ns: 8, value: (il, _xl, r) => il * 10 + r });
  const meta = buildCube(fp, cache);
  assertEq(meta.dimension, '2d', 'XL 固定、IL 唯一 → 二维');
  assertEq(meta.traceOrdered, false, 'XL 固定：仍用真实线号');
  assertEq(meta.nIl, nTraces, 'IL 唯一：nIl=5');
  assertEq(meta.nXl, 1, 'XL 固定：nXl=1');
  const c = new CubeReader(cache);
  const sec = c.xlineSection(500);
  assertEq(sec.cols, nTraces, 'xline(500) 显示整条二维线');
  assertEq(sec.data[1 * nTraces + 3], 1003 * 10 + 1, '线号与样值正确');
  c.close();
}

console.log('--- 二维单测线：整条线复用同一 Inline/Crossline → 按道序保留 ---');
{
  const cache = path.join(tmpRoot, 'cache-2d-same');
  const fp = path.join(tmpRoot, 'line2d-same.sgy');
  const nTraces = 5;
  const ns = 8;
  writeSegy(fp, { nIl: 1, nXl: nTraces, ns, value: (_il, xl, r) => (xl - 500) * 10 + r });
  // 把所有道的 IL/XL 改成同一组值（模拟只有线标识、不区分道的二维道头）
  const buf = fs.readFileSync(fp);
  const stride = 240 + ns * 4;
  for (let t = 0; t < nTraces; t++) {
    buf.writeInt32BE(1000, 3600 + t * stride + 188);
    buf.writeInt32BE(500, 3600 + t * stride + 192);
  }
  fs.writeFileSync(fp, buf);
  const meta = buildCube(fp, cache);
  assertEq(meta.dimension, '2d', '同线号重复道 → 二维');
  assertEq(meta.traceOrdered, true, '同线号重复道 → 道序回退，避免覆盖');
  assertEq(meta.nXl, nTraces, '回退后保留全部道');
  const c = new CubeReader(cache);
  const sec = c.inlineSection(1);
  let allOk = true;
  for (let t = 0; t < nTraces; t++) {
    for (let r = 0; r < ns; r++) {
      if (Math.abs(sec.data[r * nTraces + t] - (t * 10 + r)) > 1e-6) allOk = false;
    }
  }
  assert(allOk, '重复线号下仍按道序保留每一道数据');
  c.close();
}

console.log('--- 候选字节位探测（9/21 工区风格）---');
{
  const cache = path.join(tmpRoot, 'cache-b921');
  const fp = path.join(tmpRoot, 'b921.sgy');
  writeSegy(fp, { nIl: 4, nXl: 4, ns: 16, ilByte: 9, xlByte: 21 });
  const meta = buildCube(fp, cache);
  assertEq(meta.ilByte, 9, '探测到 il@9');
  assertEq(meta.xlByte, 21, '探测到 xl@21');
  assert(meta.regular, '9/21 也构成规整体');
  const c = new CubeReader(cache);
  assertEq(c.inlineSection(1001).cols, 4, '9/21 体剖面可用');
  c.close();
}

console.log('--- 散布回退（缺道补零）---');
{
  const cache = path.join(tmpRoot, 'cache-scat');
  const fp = path.join(tmpRoot, 'scat.sgy');
  writeSegy(fp, {
    nIl: 5,
    nXl: 5,
    ns: 16,
    skip: [
      [2, 2],
      [3, 3],
    ],
  });
  const meta = buildCube(fp, cache);
  assert(meta.scatter && !meta.regular, '缺道 → 散布模式');
  assertEq(meta.nIl, 5, '散布体仍 5×5 网格');
  const c = new CubeReader(cache);
  const sec = c.inlineSection(1002);
  assertEq(sec.data[0 * 5 + 2], 0, '缺失 (1002,502) 补零');
  assertEq(sec.data[0 * 5 + 1], 1002 * 100 + 501, '其余道正常');
  c.close();
}

console.log('--- 任意测线剖面（双线性）---');
{
  const cache = path.join(tmpRoot, 'cache-reg');
  const c = new CubeReader(cache);
  // 固定 il=1001，沿 xl 从 500 到 507 的直线路径：线性值函数下双线性精确
  const { section, cols } = c.pathSection([
    [1001, 500],
    [1001, 507],
  ]);
  assert(section.cols >= 2, `列数 ≥ 2 (got ${section.cols})`);
  assertEq(cols[0][1], 500, '首列 xl = 500');
  assertEq(cols[cols.length - 1][1], 507, '末列 xl = 507（末段含终点）');
  assertEq(section.data[0], 1001 * 100 + 500, '首列样值 = trace(1001,500)[0]');
  assertClose(
    section.data[section.cols - 1],
    1001 * 100 + 507,
    1e-6,
    '末列样值 = trace(1001,507)[0]',
  );
  // 斜线路径：中间列的 il/xl 线号应在两端之间
  const diag = c.pathSection([
    [1000, 500],
    [1005, 507],
  ]);
  const midCol = diag.cols[Math.floor(diag.cols.length / 2)];
  assert(midCol[0] > 1000 && midCol[0] < 1005, `斜线中列 il ∈ (1000,1005): ${midCol[0]}`);
  // 越界路径点钳边
  const clamped = c.pathSection([
    [0, 0],
    [2000, 503],
  ]);
  assertEq(clamped.cols[0][0], 1000, '越界 il 钳到首线 1000');
  assertEq(clamped.cols[clamped.cols.length - 1][0], 1005, '越界 il 钳到末线 1005');
  c.close();
}

console.log('--- 幂等重建 ---');
{
  const cache = path.join(tmpRoot, 'cache-reg');
  const mtime = fs.statSync(path.join(cache, 'meta.json')).mtimeMs;
  const meta2 = buildCube(path.join(tmpRoot, 'reg.sgy'), cache);
  assertEq(fs.statSync(path.join(cache, 'meta.json')).mtimeMs, mtime, '缓存已存在 → 跳过重建');
  assertEq(meta2.nIl, 6, '幂等返回同一 meta');
}

fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
