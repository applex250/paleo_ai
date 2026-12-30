// SEG-Y rev1 读取与 float32 体数据构建（地震相功能 docs/seismic-facies-plan.md §2）。
// 移植自 PaleolithoSystem backend/app/registration/{segy.py,cube.py}（纯 NumPy 自研读取器），
// 保留其字节级语义：IBM 浮点位运算转换、任意字节位道头、(il,xl) 几何自动探测、散布回退缺道补零。
// 全程按道界对齐的分块 IO + 定位读，不整卷载入内存；cube.f32 形状 [n_il, n_xl, n_samp] 小端 float32。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class SegyError extends Error {}
export class SegyFormatError extends SegyError {}

// ---- 卷头常量（SEG-Y rev1；字节号从 1 计）----
export const TEXT_HEADER_SIZE = 3200;
export const BIN_HEADER_SIZE = 400;
export const TRACE_HEADER_SIZE = 240;
const DEFAULT_DATA_START = TEXT_HEADER_SIZE + BIN_HEADER_SIZE; // 3600
const BIN_SAMPLE_INTERVAL = 3217; // 3217–3218 int16 采样间隔 μs
const BIN_SAMPLE_COUNT = 3221; // 3221–3222 int16 每道采样数
const BIN_FORMAT_CODE = 3225; // 3225–3226 int16 数据样值格式码
const BIN_EXT_HEADERS = 3505; // 3505–3506 int16 扩展文本卷头个数
const TRACE_SAMPLE_COUNT = 115; // 道头 115–116 本道采样数
const TRACE_SAMPLE_INTERVAL = 117; // 道头 117–118 本道采样间隔 μs
const DELAY_RECORDING_TIME = 109; // 道头 109–110 延迟记录时间 ms
const SCALAR_TRACE_HEADER = 215; // 道头 215–216 比例因子（delay 用）

// 数据样值格式码 → 每样值字节数 + 中文名
const FORMAT_TABLE: Record<number, { bytes: number; name: string }> = {
  1: { bytes: 4, name: '4 字节 IBM 浮点' },
  2: { bytes: 4, name: '4 字节二进制补码整数' },
  3: { bytes: 2, name: '2 字节二进制补码整数' },
  5: { bytes: 4, name: '4 字节 IEEE 浮点' },
  8: { bytes: 1, name: '1 字节二进制补码整数' },
};
const KNOWN_FORMATS = new Set([
  ...Object.keys(FORMAT_TABLE).map(Number),
  4, 6, 7, 9, 10, 11, 12, 15, 16,
]);

// (il, xl) 道头字节位候选：先试标准位 189/193，再试源项目工区实测的 9/21 与 17/21
const IL_XL_CANDIDATES: Array<{ il: number; xl: number }> = [
  { il: 189, xl: 193 },
  { il: 9, xl: 21 },
  { il: 17, xl: 21 },
];

/** IBM System/360 单精度浮点 → IEEE（数值 = (-1)^S · M · 2^(4E-280)）。
 *  M ≤ 2^24 与 2 的幂缩放在 float64 内均精确，写入 Float32Array 时舍入到最近 f32，
 *  与 numpy float32 结果一致；尾数全 0 时不论阶码数值都是 0（IBM 硬件语义）。 */
export const ibmToF32 = (u: number): number => {
  const mant = u & 0x00ff_ffff;
  const v = mant === 0 ? 0 : mant * Math.pow(2, 4 * ((u >>> 24) & 0x7f) - 280);
  return u & 0x8000_0000 ? -v : v;
};

export interface SegyHeaderInfo {
  formatCode: number;
  formatName: string;
  sampleBytes: number;
  nSamples: number;
  sampleIntervalUs: number; // 与 segyio 对齐的推断值（μs）
  t0Ms: number;
  dataStart: number;
  stride: number; // 每道总字节数 = 240 + ns × sampleBytes
  nTraces: number;
  littleEndian: boolean;
  fileSize: number;
}

const readHeaderFieldI2 = (
  buf: Buffer,
  absByte: number,
  littleEndian: boolean,
): number =>
  littleEndian ? buf.readInt16LE(absByte - 1) : buf.readInt16BE(absByte - 1);

/** 解析 SEG-Y 卷头（不读样值）。endian 省略时按格式码自洽性自动判定。 */
export const openSegyHeader = (
  fp: string,
  endian?: 'be' | 'le',
): SegyHeaderInfo => {
  const size = fs.statSync(fp).size;
  if (size < DEFAULT_DATA_START) {
    throw new SegyError(`文件太小(${size} B)，连 3600 B 卷头都放不下: ${fp}`);
  }
  const fd = fs.openSync(fp, 'r');
  try {
    const head = Buffer.alloc(4096);
    fs.readSync(fd, head, 0, head.length, 0);
    // 字节序：SEG-Y 标准大端；个别软件写小端，靠格式码是否落在已知集合判定
    let littleEndian = false;
    if (endian === 'le') littleEndian = true;
    else if (endian === 'be') littleEndian = false;
    else {
      const be = head.readInt16BE(BIN_FORMAT_CODE - 1);
      if (!KNOWN_FORMATS.has(be)) {
        const le = head.readInt16LE(BIN_FORMAT_CODE - 1);
        if (KNOWN_FORMATS.has(le)) littleEndian = true;
      }
    }
    const formatCode = readHeaderFieldI2(head, BIN_FORMAT_CODE, littleEndian);
    const entry = FORMAT_TABLE[formatCode];
    if (!entry) {
      throw new SegyFormatError(
        `不支持的 SEG-Y 数据格式码 ${formatCode}；本读取器支持 1=IBM 浮点、2=int32、3=int16、5=IEEE 浮点、8=int8`,
      );
    }
    const nExt = readHeaderFieldI2(head, BIN_EXT_HEADERS, littleEndian);
    if (nExt < 0) {
      throw new SegyError('扩展文本卷头个数为 -1(可变)，无法定位道数据起点');
    }
    const dataStart = DEFAULT_DATA_START + TEXT_HEADER_SIZE * nExt;
    let nSamples = readHeaderFieldI2(head, BIN_SAMPLE_COUNT, littleEndian);
    if (nSamples <= 0) {
      // 少数导出软件把卷头采样数写 0，以首道道头 115–116 为准
      const first = Buffer.alloc(TRACE_HEADER_SIZE);
      fs.readSync(fd, first, 0, first.length, dataStart);
      nSamples = readHeaderFieldI2(first, TRACE_SAMPLE_COUNT, littleEndian);
    }
    if (nSamples <= 0) throw new SegyError('无法确定每道采样数(卷头与首道道头均为 0)');

    const binDt = readHeaderFieldI2(head, BIN_SAMPLE_INTERVAL, littleEndian);
    const firstTr = Buffer.alloc(TRACE_HEADER_SIZE);
    fs.readSync(fd, firstTr, 0, firstTr.length, dataStart);
    const trDt = readHeaderFieldI2(firstTr, TRACE_SAMPLE_INTERVAL, littleEndian);
    // dt 推断规则与 segyio 1.9 对齐：一方为 0 取另一方，矛盾回退 4000 μs
    let dtUs: number;
    if (binDt === 0 && trDt === 0) dtUs = 4000;
    else if (binDt === 0) dtUs = trDt;
    else if (trDt === 0) dtUs = binDt;
    else if (binDt !== trDt) dtUs = 4000;
    else dtUs = binDt;
    let scalar = readHeaderFieldI2(firstTr, SCALAR_TRACE_HEADER, littleEndian);
    if (scalar === 0) scalar = 1;
    else if (scalar < 0) scalar = 1 / scalar;
    const t0Ms =
      readHeaderFieldI2(firstTr, DELAY_RECORDING_TIME, littleEndian) * Math.abs(scalar);

    const stride = TRACE_HEADER_SIZE + nSamples * entry.bytes;
    const body = size - dataStart;
    if (body < 0) throw new SegyError(`文件比卷头还短: ${fp}`);
    const nTraces = Math.floor(body / stride);
    if (nTraces === 0) throw new SegyError(`文件里一道数据都没有: ${fp}`);
    return {
      formatCode,
      formatName: entry.name,
      sampleBytes: entry.bytes,
      nSamples,
      sampleIntervalUs: dtUs,
      t0Ms,
      dataStart,
      stride,
      nTraces,
      littleEndian,
      fileSize: size,
    };
  } finally {
    fs.closeSync(fd);
  }
};

// ---- 几何探测 ----------------------------------------------------------------

interface Geometry {
  ilines: Int32Array;
  xlines: Int32Array;
  regular: boolean;
  sorting: 'inline' | 'crossline' | null;
  ilByte: number;
  xlByte: number;
  /** 逐道 (i,j)；无效道为 -1（仅散布模式出现） */
  ii: Int32Array;
  xi: Int32Array;
  validCount: number;
}

const sortedUnique = (a: Int32Array, mask: Uint8Array): Int32Array => {
  const set = new Set<number>();
  for (let t = 0; t < a.length; t++) {
    if (mask[t] && a[t] > 0) set.add(a[t]);
  }
  const out = Int32Array.from(set);
  out.sort();
  return out;
};

export const lowerBound = (sorted: ArrayLike<number>, v: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** 语义与源项目 SegyGeometry 一致：规整 = 全道有效 + 道数 = n_il·n_xl + 道序为字典序之一。 */
const evalGeometry = (
  il: Int32Array,
  xl: Int32Array,
  ilByte: number,
  xlByte: number,
): Geometry => {
  const n = il.length;
  const valid = new Uint8Array(n);
  let validCount = 0;
  for (let t = 0; t < n; t++) {
    if (il[t] > 0 && xl[t] > 0) {
      valid[t] = 1;
      validCount++;
    }
  }
  const ilines = sortedUnique(il, valid);
  const xlines = sortedUnique(xl, valid);
  const ii = new Int32Array(n);
  const xi = new Int32Array(n);
  let regular = false;
  let sorting: 'inline' | 'crossline' | null = null;
  if (validCount === n && n > 0 && n === ilines.length * xlines.length) {
    for (let t = 0; t < n; t++) {
      ii[t] = lowerBound(ilines, il[t]);
      xi[t] = lowerBound(xlines, xl[t]);
    }
    const nIl = ilines.length;
    const nXl = xlines.length;
    let okInline = true;
    let okCrossline = true;
    for (let t = 0; t < n; t++) {
      if (ii[t] !== Math.floor(t / nXl) || xi[t] !== t % nXl) okInline = false;
      if (xi[t] !== Math.floor(t / nIl) || ii[t] !== t % nIl) okCrossline = false;
      if (!okInline && !okCrossline) break;
    }
    sorting = okInline ? 'inline' : okCrossline ? 'crossline' : null;
    regular = sorting !== null;
  }
  if (!regular) {
    // 散布模式：ii/xi 仅对有效道有意义
    for (let t = 0; t < n; t++) {
      ii[t] = valid[t] ? lowerBound(ilines, il[t]) : -1;
      xi[t] = valid[t] ? lowerBound(xlines, xl[t]) : -1;
    }
  }
  return { ilines, xlines, regular, sorting, ilByte, xlByte, ii, xi, validCount };
};

// ---- 体构建 ------------------------------------------------------------------

export interface CubeMeta {
  ilines: number[];
  xlines: number[];
  samplesMs: number[];
  nIl: number;
  nXl: number;
  nSamp: number;
  dtMs: number;
  t0Ms: number;
  formatCode: number;
  formatName: string;
  regular: boolean;
  ilByte: number;
  xlByte: number;
  nTraces: number;
  scatter: boolean; // 散布回退（缺道补零）
  /**
   * 二维单测线（nIl === 1 或 nXl === 1，含无 Inline/Crossline 道头时的道序回退）。
   * 旧缓存没有该字段，调用方需按 nIl/nXl 兜底判断。
   */
  dimension?: '2d' | '3d';
  /**
   * 道头缺少可用的 Inline/Crossline 时的二维回退：横向坐标是道序号（1..nTraces），
   * 内部用虚拟 ilines=[1]、xlines=[1..nTraces] 存放，不代表真实线号。
   */
  traceOrdered?: boolean;
}

export const CUBE_FILE = 'cube.f32';
export const META_FILE = 'meta.json';

export const cubeMetaReady = (cacheDir: string): boolean => {
  try {
    fs.statSync(path.join(cacheDir, CUBE_FILE));
    fs.statSync(path.join(cacheDir, META_FILE));
    return true;
  } catch {
    return false;
  }
};

export const writeMetaAtomic = (cacheDir: string, meta: CubeMeta): void => {
  const tmp = path.join(cacheDir, `${META_FILE}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(meta), 'utf-8');
  fs.renameSync(tmp, path.join(cacheDir, META_FILE));
};

export const readCubeMeta = (cacheDir: string): CubeMeta => {
  const meta = JSON.parse(
    fs.readFileSync(path.join(cacheDir, META_FILE), 'utf-8'),
  ) as CubeMeta;
  const expect = meta.nIl * meta.nXl * meta.nSamp * 4;
  const actual = fs.statSync(path.join(cacheDir, CUBE_FILE)).size;
  if (actual < expect) {
    throw new SegyError(
      `cube 缓存不完整(${actual} < ${expect} B)，请删除 ${cacheDir} 后重新解析`,
    );
  }
  return meta;
};

const CHUNK_TRACES = 2048;

/** 完整读满 [pos, pos+len) 到 buf（处理短读）。 */
const readFully = (fd: number, buf: Buffer, len: number, pos: number): void => {
  let got = 0;
  while (got < len) {
    const r = fs.readSync(fd, buf, got, len - got, pos + got);
    if (r <= 0) throw new SegyError(`SEG-Y 读取越界 pos=${pos} want=${len} got=${got}`);
    got += r;
  }
};

type SampleDecoder = (src: Buffer, srcOff: number, n: number, out: Float32Array) => void;

const makeDecoder = (h: SegyHeaderInfo): SampleDecoder => {
  const le = h.littleEndian;
  switch (h.formatCode) {
    case 1:
      return (src, off, n, out) => {
        for (let i = 0; i < n; i++) out[i] = ibmToF32(src.readUInt32BE(off + i * 4));
      };
    case 2:
      return (src, off, n, out) => {
        for (let i = 0; i < n; i++) out[i] = le ? src.readInt32LE(off + i * 4) : src.readInt32BE(off + i * 4);
      };
    case 3:
      return (src, off, n, out) => {
        for (let i = 0; i < n; i++) out[i] = le ? src.readInt16LE(off + i * 2) : src.readInt16BE(off + i * 2);
      };
    case 5:
      return (src, off, n, out) => {
        for (let i = 0; i < n; i++) out[i] = le ? src.readFloatLE(off + i * 4) : src.readFloatBE(off + i * 4);
      };
    case 8:
      return (src, off, n, out) => {
        for (let i = 0; i < n; i++) out[i] = src.readInt8(off + i);
      };
    default:
      throw new SegyFormatError(`不支持格式码 ${h.formatCode}`);
  }
};

/** 文件内容 sha1（流式，8MB 块）——体缓存目录的隔离键。 */
export const sha1File = (fp: string): string => {
  const hash = crypto.createHash('sha1');
  const fd = fs.openSync(fp, 'r');
  try {
    const buf = Buffer.alloc(8 << 20);
    let pos = 0;
    for (;;) {
      const got = fs.readSync(fd, buf, 0, buf.length, pos);
      if (got <= 0) break;
      hash.update(buf.subarray(0, got));
      pos += got;
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * 一次性 SEGY → cube.f32 转换（幂等：cube+meta 已存在则跳过）。
 * 按道界对齐分块扫描：A 遍读道头候选字段探测 (il,xl) 几何，B 遍解码样值写入体文件。
 * onProgress 收到 0..1（A 遍 ~20%，B 遍 ~80%）。
 */
export const buildCube = (
  sgyPath: string,
  cacheDir: string,
  onProgress?: (frac: number) => void,
): CubeMeta => {
  fs.mkdirSync(cacheDir, { recursive: true });
  if (cubeMetaReady(cacheDir)) return readCubeMeta(cacheDir);
  const h = openSegyHeader(sgyPath);
  const samplesMs = Array.from(
    { length: h.nSamples },
    (_, i) => h.t0Ms + i * (h.sampleIntervalUs / 1000),
  );

  const fd = fs.openSync(sgyPath, 'r');
  const cubeTmp = path.join(cacheDir, `${CUBE_FILE}.tmp`);
  let outFd = -1;
  try {
    // ---- A 遍：道头候选字段 ----
    const cands = IL_XL_CANDIDATES.map(() => ({
      il: new Int32Array(h.nTraces),
      xl: new Int32Array(h.nTraces),
    }));
    const chunkBytes = h.stride * CHUNK_TRACES;
    const bufA = Buffer.alloc(chunkBytes);
    const readI32 = (b: Buffer, off: number): number =>
      h.littleEndian ? b.readInt32LE(off) : b.readInt32BE(off);
    for (let t0 = 0; t0 < h.nTraces; t0 += CHUNK_TRACES) {
      const nT = Math.min(CHUNK_TRACES, h.nTraces - t0);
      readFully(fd, bufA, nT * h.stride, h.dataStart + t0 * h.stride);
      for (let t = 0; t < nT; t++) {
        const off = t * h.stride;
        for (let c = 0; c < cands.length; c++) {
          const { il, xl } = IL_XL_CANDIDATES[c];
          cands[c].il[t0 + t] = readI32(bufA, off + il - 1);
          cands[c].xl[t0 + t] = readI32(bufA, off + xl - 1);
        }
      }
      onProgress?.((t0 + nT) / h.nTraces * 0.2);
    }

    // 候选评分：第一个构成规整体的；单测线且无可用规整网格 → 按道序回退为二维剖面；
    // 其余情况 → 有效道最多的（三维散布回退）。
    let geom: Geometry | null = null;
    for (let c = 0; c < cands.length; c++) {
      const g = evalGeometry(
        cands[c].il,
        cands[c].xl,
        IL_XL_CANDIDATES[c].il,
        IL_XL_CANDIDATES[c].xl,
      );
      if (g.regular) {
        geom = g;
        break;
      }
      if (!geom || g.validCount > geom.validCount) geom = g;
    }
    const sequential2d = (nTraces: number): Geometry => ({
      ilines: Int32Array.of(1),
      xlines: Int32Array.from({ length: nTraces }, (_, i) => i + 1),
      regular: true,
      sorting: 'inline',
      ilByte: 0,
      xlByte: 0,
      ii: new Int32Array(nTraces),
      xi: Int32Array.from({ length: nTraces }, (_, i) => i),
      validCount: nTraces,
    });
    let traceOrdered = false;
    if (!geom || geom.validCount === 0 || geom.ilines.length === 0 || geom.xlines.length === 0) {
      // 常见二维 SEG-Y：道头没有 Inline/Crossline（全 0），或只有一条线号、没有道坐标。
      // 整个文件就是一条二维测线，按物理道序铺成单行剖面，不丢弃重复/无效线号的道。
      geom = sequential2d(h.nTraces);
      traceOrdered = true;
    } else if (!geom.regular && (geom.ilines.length === 1 || geom.xlines.length === 1)) {
      // 有 Inline/Crossline 但只构成单条线且道数对不上网格（例如整条线复用同一组线号）：
      // 仍按道序保留全部道，避免散布回退把同格的后续道覆盖掉。
      geom = sequential2d(h.nTraces);
      traceOrdered = true;
    }
    const nIl = geom.ilines.length;
    const nXl = geom.xlines.length;
    const nSamp = h.nSamples;
    const cellBytes = nSamp * 4;

    // 散布模式：道 → 体字节偏移查表（正线号 < 2^26，key = il·2^26 + xl 在安全整数内）
    const offsets = new Map<number, number>();
    if (!geom.regular) {
      for (let t = 0; t < h.nTraces; t++) {
        if (geom.ii[t] < 0) continue;
        offsets.set(geom.ii[t] * 0x400_0000 + geom.xi[t], (geom.ii[t] * nXl + geom.xi[t]) * cellBytes);
      }
    }

    // ---- B 遍：解码样值写 cube ----
    const decode = makeDecoder(h);
    const trace = new Float32Array(nSamp);
    const traceBuf = Buffer.from(trace.buffer, trace.byteOffset, cellBytes);
    outFd = fs.openSync(cubeTmp, 'w');
    let seqOffset = 0; // 规整 + inline 排序时的顺序写偏移
    const bufB = bufA; // 复用同一缓冲（A 遍已结束）
    for (let t0 = 0; t0 < h.nTraces; t0 += CHUNK_TRACES) {
      const nT = Math.min(CHUNK_TRACES, h.nTraces - t0);
      readFully(fd, bufB, nT * h.stride, h.dataStart + t0 * h.stride);
      for (let t = 0; t < nT; t++) {
        decode(bufB, t * h.stride + TRACE_HEADER_SIZE, nSamp, trace);
        if (geom.regular && geom.sorting === 'inline') {
          fs.writeSync(outFd, traceBuf, 0, cellBytes, seqOffset);
          seqOffset += cellBytes;
        } else {
          let off: number;
          if (geom.regular) {
            const i = t % nIl; // crossline 排序：j = t/nIl, i = t%nIl
            const j = Math.floor(t / nIl);
            off = (i * nXl + j) * cellBytes;
          } else {
            const key = geom.ii[t0 + t] < 0 ? -1 : geom.ii[t0 + t] * 0x400_0000 + geom.xi[t0 + t];
            const v = key >= 0 ? offsets.get(key) : undefined;
            if (v === undefined) continue; // 无效道：体中留零
            off = v;
          }
          fs.writeSync(outFd, traceBuf, 0, cellBytes, off);
        }
      }
      onProgress?.(0.2 + ((t0 + nT) / h.nTraces) * 0.8);
    }
    fs.fsyncSync(outFd);
    const expectBytes = nIl * nXl * cellBytes;
    const haveBytes = fs.fstatSync(outFd).size;
    if (haveBytes < expectBytes) {
      // 补齐尾部/中部空洞（writeSync 只写到最远写入处）
      const zeros = Buffer.alloc(1 << 20);
      let pos = haveBytes;
      while (pos < expectBytes) {
        const n = Math.min(zeros.length, expectBytes - pos);
        fs.writeSync(outFd, zeros, 0, n, pos);
        pos += n;
      }
    }
    fs.closeSync(outFd);
    outFd = -1;
    fs.renameSync(cubeTmp, path.join(cacheDir, CUBE_FILE));
    const meta: CubeMeta = {
      ilines: Array.from(geom.ilines),
      xlines: Array.from(geom.xlines),
      samplesMs,
      nIl,
      nXl,
      nSamp,
      dtMs: h.sampleIntervalUs / 1000,
      t0Ms: h.t0Ms,
      formatCode: h.formatCode,
      formatName: h.formatName,
      regular: geom.regular,
      ilByte: geom.ilByte,
      xlByte: geom.xlByte,
      nTraces: h.nTraces,
      scatter: !geom.regular,
      dimension: geom.ilines.length === 1 || geom.xlines.length === 1 ? '2d' : '3d',
      traceOrdered,
    };
    writeMetaAtomic(cacheDir, meta);
    onProgress?.(1);
    return meta;
  } catch (e) {
    if (outFd >= 0) {
      try {
        fs.closeSync(outFd);
      } catch { /* 已关 */ }
    }
    try {
      fs.unlinkSync(cubeTmp);
    } catch { /* 无临时文件则忽略 */ }
    throw e;
  } finally {
    fs.closeSync(fd);
  }
};

// ---- 体读取（CubeReader；每次 readSync 独立定位，无共享游标）------------------

export interface Section2D {
  data: Float32Array; // [rows, cols] 行主序
  rows: number;
  cols: number;
}

const interpClamp = (x: number, xs: number[]): number => {
  const n = xs.length;
  if (n === 1) return 0;
  if (x <= xs[0]) return 0;
  if (x >= xs[n - 1]) return n - 1;
  let lo = 0;
  while (lo + 1 < n && xs[lo + 1] < x) lo++;
  const span = xs[lo + 1] - xs[lo];
  return span === 0 ? lo : lo + (x - xs[lo]) / span;
};

const idxToLine = (idx: number, xs: number[]): number => {
  const n = xs.length;
  if (n === 1) return xs[0];
  const i = Math.min(Math.max(idx, 0), n - 1);
  const i0 = Math.floor(i);
  if (i0 >= n - 1) return xs[n - 1];
  const f = i - i0;
  return xs[i0] * (1 - f) + xs[i0 + 1] * f;
};

export class CubeReader {
  readonly meta: CubeMeta;
  private fd: number;
  private clipCache = new Map<number, number>();
  private traceCache = new Map<number, Float32Array>();
  private ilinesArr: Int32Array;
  private xlinesArr: Int32Array;

  constructor(cacheDir: string) {
    this.meta = readCubeMeta(cacheDir);
    this.fd = fs.openSync(path.join(cacheDir, CUBE_FILE), 'r');
    this.ilinesArr = Int32Array.from(this.meta.ilines);
    this.xlinesArr = Int32Array.from(this.meta.xlines);
  }

  close(): void {
    fs.closeSync(this.fd);
    this.traceCache.clear();
  }

  private readFloats(bytePos: number, count: number): Float32Array {
    const buf = Buffer.alloc(count * 4);
    let got = 0;
    while (got < buf.length) {
      const r = fs.readSync(this.fd, buf, got, buf.length - got, bytePos + got);
      if (r <= 0) throw new SegyError(`cube 读取越界 pos=${bytePos} count=${count}`);
      got += r;
    }
    return new Float32Array(buf.buffer, buf.byteOffset, count);
  }

  ilIndex(il: number): number {
    const i = lowerBound(this.ilinesArr, il);
    return i < this.ilinesArr.length && this.ilinesArr[i] === il ? i : -1;
  }

  xlIndex(xl: number): number {
    const j = lowerBound(this.xlinesArr, xl);
    return j < this.xlinesArr.length && this.xlinesArr[j] === xl ? j : -1;
  }

  /** inline 剖面 [nSamp, nXl]。 */
  inlineSection(il: number): Section2D {
    const i = this.ilIndex(il);
    if (i < 0) {
      const { ilines } = this.meta;
      throw new SegyError(`inline ${il} 不在 [${ilines[0]}..${ilines[ilines.length - 1]}]`);
    }
    const { nXl, nSamp } = this.meta;
    const flat = this.readFloats(i * nXl * nSamp * 4, nXl * nSamp);
    const out = new Float32Array(nSamp * nXl);
    for (let j = 0; j < nXl; j++) {
      for (let r = 0; r < nSamp; r++) out[r * nXl + j] = flat[j * nSamp + r];
    }
    return { data: out, rows: nSamp, cols: nXl };
  }

  /** crossline 剖面 [nSamp, nIl]。 */
  xlineSection(xl: number): Section2D {
    const j = this.xlIndex(xl);
    if (j < 0) {
      const { xlines } = this.meta;
      throw new SegyError(`xline ${xl} 不在 [${xlines[0]}..${xlines[xlines.length - 1]}]`);
    }
    const { nIl, nXl, nSamp } = this.meta;
    const out = new Float32Array(nSamp * nIl);
    for (let i = 0; i < nIl; i++) {
      const tr = this.readFloats((i * nXl + j) * nSamp * 4, nSamp);
      for (let r = 0; r < nSamp; r++) out[r * nIl + i] = tr[r];
    }
    return { data: out, rows: nSamp, cols: nIl };
  }

  /** 时间切片 [nIl, nXl]，取最近样点；返回实际时刻。
   *  切片元素在体内按道散布（每隔 nSamp 一个样点），逐 inline 读整片后跨取。 */
  timeSlice(tMs: number): { section: Section2D; actualMs: number } {
    const { samplesMs, nIl, nXl, nSamp } = this.meta;
    let best = 0;
    let bestD = Infinity;
    for (let r = 0; r < samplesMs.length; r++) {
      const d = Math.abs(samplesMs[r] - tMs);
      if (d < bestD) {
        bestD = d;
        best = r;
      }
    }
    const out = new Float32Array(nIl * nXl);
    for (let i = 0; i < nIl; i++) {
      const slab = this.readFloats(i * nXl * nSamp * 4, nXl * nSamp);
      for (let j = 0; j < nXl; j++) out[i * nXl + j] = slab[j * nSamp + best];
    }
    return { section: { data: out, rows: nIl, cols: nXl }, actualMs: samplesMs[best] };
  }

  private trace(i: number, j: number): Float32Array {
    const key = i * 0x400_0000 + j;
    const hit = this.traceCache.get(key);
    if (hit) return hit;
    const tr = this.readFloats((i * this.meta.nXl + j) * this.meta.nSamp * 4, this.meta.nSamp);
    if (this.traceCache.size > 64) this.traceCache.clear(); // 简单上限防膨胀
    this.traceCache.set(key, tr);
    return tr;
  }

  /** 任意折线剖面（双线性，语义与源项目 path_section 一致）：
   *  线号→分数索引钳边，逐段等距铺列（仅末段含终点），逐列双线性采样。 */
  pathSection(points: Array<[number, number]>): { section: Section2D; cols: Array<[number, number]> } {
    const { ilines, xlines, nIl, nXl, nSamp } = this.meta;
    const pi = points.map((p) => interpClamp(p[0], ilines));
    const pj = points.map((p) => interpClamp(p[1], xlines));
    const segs: Array<{ s: number; len: number }> = [];
    for (let s = 0; s + 1 < points.length; s++) {
      const len = Math.hypot(pi[s + 1] - pi[s], pj[s + 1] - pj[s]);
      if (len > 1e-9) segs.push({ s, len });
    }
    const fiParts: number[] = [];
    const fjParts: number[] = [];
    for (let k = 0; k < segs.length; k++) {
      const { s, len } = segs[k];
      const nPts = Math.max(2, Math.floor(len));
      const endpoint = k === segs.length - 1;
      for (let p = 0; p < nPts; p++) {
        const t = endpoint ? p / (nPts - 1) : p / nPts;
        fiParts.push(pi[s] + t * (pi[s + 1] - pi[s]));
        fjParts.push(pj[s] + t * (pj[s + 1] - pj[s]));
      }
    }
    if (fiParts.length === 0) {
      fiParts.push(pi[0]);
      fjParts.push(pj[0]);
    }
    const nCols = fiParts.length;
    const colMajor = new Float32Array(nSamp * nCols);
    for (let k = 0; k < nCols; k++) {
      const fi = Math.min(Math.max(fiParts[k], 0), nIl - 1);
      const fj = Math.min(Math.max(fjParts[k], 0), nXl - 1);
      const i0 = Math.max(0, Math.min(Math.floor(fi), nIl - 2));
      const j0 = Math.max(0, Math.min(Math.floor(fj), nXl - 2));
      const tx = nIl > 1 ? fi - i0 : 0;
      const ty = nXl > 1 ? fj - j0 : 0;
      const t00 = this.trace(i0, j0);
      const t10 = nIl > 1 ? this.trace(i0 + 1, j0) : t00;
      const t01 = nXl > 1 ? this.trace(i0, j0 + 1) : t00;
      const t11 = nIl > 1 && nXl > 1 ? this.trace(i0 + 1, j0 + 1) : nIl > 1 ? t10 : t01;
      const base = k * nSamp;
      for (let r = 0; r < nSamp; r++) {
        const a = t00[r] + (t10[r] - t00[r]) * tx;
        const b = t01[r] + (t11[r] - t01[r]) * tx;
        colMajor[base + r] = a + (b - a) * ty;
      }
    }
    // 列主序 [col, sample] → 行主序 [sample, col]
    const out = new Float32Array(nSamp * nCols);
    for (let k = 0; k < nCols; k++) {
      for (let r = 0; r < nSamp; r++) out[r * nCols + k] = colMajor[k * nSamp + r];
    }
    const cols = fiParts.map(
      (fi, k) => [idxToLine(fi, ilines), idxToLine(fjParts[k], xlines)] as [number, number],
    );
    return { section: { data: out, rows: nSamp, cols: nCols }, cols };
  }

  /** 体级对称振幅分位裁剪（抽样中部 inline slab ~2M 样点，按 pct 缓存）。 */
  globalClip(pct = 99): number {
    const key = Math.round(pct * 1000) / 1000;
    const hit = this.clipCache.get(key);
    if (hit !== undefined) return hit;
    const { nIl, nXl, nSamp } = this.meta;
    const perIl = Math.max(nXl * nSamp, 1);
    const nNeed = Math.max(1, Math.min(nIl, Math.ceil(2_000_000 / perIl)));
    const start = Math.floor((nIl - nNeed) / 2);
    const slab = this.readFloats(start * perIl * 4, nNeed * perIl);
    const abs = new Float32Array(slab.length);
    let n = 0;
    for (let i = 0; i < slab.length; i++) {
      const v = slab[i];
      if (Number.isFinite(v)) abs[n++] = Math.abs(v);
    }
    const part = abs.subarray(0, n);
    part.sort();
    let clip = n > 0 ? part[Math.min(part.length - 1, Math.floor((key / 100) * (n - 1)))] : 0;
    if (!Number.isFinite(clip) || clip <= 0) clip = 1;
    this.clipCache.set(key, clip);
    return clip;
  }
}
