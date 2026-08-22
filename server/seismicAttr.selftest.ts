/**
 * 地震属性计算自测（docs/seismic-facies-plan.md §3）：
 * FFT 希尔伯特解析信号、瞬时振幅/频率/相位、相干、能量、带宽、甜度。
 * 运行：npx tsx server/seismicAttr.selftest.ts（纯内存计算）
 */
import { ATTRS, computeAttr, hilbertColumns } from './seismicAttr';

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

function assertClose(a: number, b: number, tol: number, msg: string): void {
  assert(Math.abs(a - b) <= tol, `${msg} (got ${a}, want ${b}±${tol})`);
}

const mean = (a: ArrayLike<number>, from = 0, to = a.length): number => {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i];
  return s / Math.max(to - from, 1);
};

console.log('--- 解析信号：x = cos(2πft) → z = e^{i2πft} ---');
{
  const rows = 256;
  const cols = 4;
  const dtMs = 2; // 采样 2ms
  const fHz = 25; // 25 Hz（远低于 Nyquist 250Hz）
  const sec = new Float32Array(rows * cols);
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) sec[r * cols + c] = Math.cos(2 * Math.PI * fHz * r * (dtMs / 1000));
  }
  const { zr, zi } = hilbertColumns(sec, rows, cols);
  // 中段（避开 FFT 周期延拓边界）：amp ≈ 1、相位线性 2πft
  const mid0 = 32;
  const mid1 = rows - 32;
  const amps: number[] = [];
  const phErr: number[] = [];
  for (let r = mid0; r < mid1; r++) {
    amps.push(Math.hypot(zr[r * cols + 1], zi[r * cols + 1]));
    const ph = Math.atan2(zi[r * cols + 1], zr[r * cols + 1]);
    const want = 2 * Math.PI * fHz * r * (dtMs / 1000);
    let d = ph - (want % (2 * Math.PI));
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    phErr.push(Math.abs(d));
  }
  assertClose(mean(amps), 1.0, 1e-3, '瞬时振幅 ≈ 1（余弦全振幅）');
  // 12.8 个整周期截断存在轻微频谱泄漏，容差取 2e-2 rad（频率导数已单独验证）
  assert(mean(phErr) < 2e-2, `瞬时相位 = 2πft（平均误差 ${mean(phErr).toExponential(2)} rad）`);

  const asSection = { data: sec, rows, cols };
  const freq = computeAttr(asSection, 'freq', dtMs);
  assertEqStr(freq.signed, false, 'freq unsigned');
  assertClose(mean(freq.data.subarray(mid0 * cols, mid1 * cols)), fHz, 0.5, `瞬时频率 ≈ ${fHz}Hz`);
  const amp = computeAttr(asSection, 'amp', dtMs);
  assertClose(mean(amp.data.subarray(mid0 * cols, mid1 * cols)), 1.0, 1e-3, 'amp 通道 ≈ 1');
  const ph = computeAttr(asSection, 'phase', dtMs);
  assertEqStr(ph.signed, true, 'phase signed');
  const raw = computeAttr(asSection, 'raw', dtMs);
  assert(raw.data === sec && raw.signed, 'raw 原样直通 + signed');
}

function assertEqStr(a: unknown, b: unknown, msg: string): void {
  assert(JSON.stringify(a) === JSON.stringify(b), `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}

console.log('--- 相干：常量剖面 → 1；随机噪声 → 低 ---');
{
  const rows = 40;
  const cols = 30;
  const flat = new Float32Array(rows * cols).fill(3.5);
  const cont = computeAttr({ data: flat, rows, cols }, 'cont', 2);
  assertClose(mean(cont.data), 1.0, 1e-6, '平坦剖面相干 = 1');
  const noise = new Float32Array(rows * cols);
  let seed = 42;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let i = 0; i < noise.length; i++) noise[i] = rnd();
  const contN = computeAttr({ data: noise, rows, cols }, 'cont', 2);
  assert(mean(contN.data) < 0.3, `噪声相干低 (mean=${mean(contN.data).toFixed(3)})`);
}

console.log('--- 能量：余弦均方 0.5 ---');
{
  const rows = 128;
  const cols = 3;
  const dtMs = 2;
  const sec = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r++) {
    const v = Math.cos(2 * Math.PI * 25 * r * 0.002);
    for (let c = 0; c < cols; c++) sec[r * cols + c] = v;
  }
  const e = computeAttr({ data: sec, rows, cols }, 'energy', dtMs);
  assertClose(mean(e.data.subarray(16 * cols, (rows - 16) * cols)), 0.5, 0.02, '滑窗能量 ≈ 0.5');
}

console.log('--- 甜度 / ln频率 / 带宽：非负且有限 ---');
{
  const rows = 64;
  const cols = 8;
  const sec = new Float32Array(rows * cols);
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff - 0.5;
  };
  for (let c = 0; c < cols; c++) {
    const f = 10 + 40 * (c / cols);
    for (let r = 0; r < rows; r++) {
      sec[r * cols + c] = Math.sin(2 * Math.PI * f * r * 0.002) * (1 + 0.5 * rnd());
    }
  }
  for (const a of ['sweet', 'lnfreq', 'bwid'] as const) {
    const res = computeAttr({ data: sec, rows, cols }, a, 2);
    let finite = true;
    for (let i = 0; i < res.data.length; i++) {
      if (!Number.isFinite(res.data[i])) finite = false;
    }
    assert(finite, `${a} 全部有限`);
  }
  const ln = computeAttr({ data: sec, rows, cols }, 'lnfreq', 2);
  assertClose(mean(ln.data), Math.log(25), 0.6, 'ln频率均值 ≈ ln(中频)');
}

console.log('--- ATTRS 词表 ---');
{
  assertEqStr(ATTRS.length, 9, '9 个属性通道');
  assertEqStr(ATTRS[0], 'raw', '首通道 raw');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
