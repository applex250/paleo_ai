// XLSX（ZIP 容器）预检：在 SheetJS 解析前阻挡 zip bomb 与异常结构（plan §8.1.3）。
// 不引入新依赖，仅按 ZIP(APPNOTE 6.3.1) 扫描 End-of-Central-Directory + Central Directory，
// 累加压缩/解压体积、条目数，校验压缩比。失败抛 ZipPreflightError（由 convertCore 包成 400）。

/** 预检失败错误（避免与 convertCore 循环依赖，独立类型）。 */
export class ZipPreflightError extends Error {
  readonly code = 'ZIP_PREFLIGHT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'ZipPreflightError';
  }
}

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const ZIP64_MARK = 0xffffffff;

/** 默认上限（可按真实数据基线调整并写入部署文档，plan §8.1）。 */
export const ZIP_PREFLIGHT_LIMITS = {
  maxEntries: 200, // Sheet/内部条目数上限
  maxDecompressedBytes: 200 * 1024 * 1024, // 解压后总字节上限
  maxCompressedBytes: 60 * 1024 * 1024, // 压缩字节上限（与上传 50MB 量级匹配，留余量）
  maxRatio: 100, // 解压/压缩比上限（zip bomb 典型 >100）
};

const readU16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const readU32 = (b: Uint8Array, o: number): number =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

/** 在 buf 末尾查找 EOCD 签名，返回其偏移；找不到返回 -1。 */
const findEocd = (b: Uint8Array): number => {
  const maxBack = Math.min(b.length, 65_522); // EOCD + 最大注释 65535
  for (let i = b.length - 22; i >= b.length - maxBack; i--) {
    if (i < 0) break;
    if (readU32(b, i) === EOCD_SIG) return i;
  }
  return -1;
};

/**
 * 校验 xlsx 的 ZIP 结构与体积边界。仅对 xlsx（ZIP）调用；xls（OLE2）不适用。
 * 命中 zip bomb / 超限 → 抛 ZipPreflightError（由 convertCore 包成 WorkbookValidationError → 路由 400）。
 */
export function preflightXlsxZip(buf: Uint8Array, limits = ZIP_PREFLIGHT_LIMITS): void {
  if (!buf || buf.length < 22) {
    throw new ZipPreflightError('XLSX 文件过小或已损坏');
  }
  const eocd = findEocd(buf);
  if (eocd < 0) {
    throw new ZipPreflightError('XLSX 不是有效的 ZIP 容器（缺少结束目录记录）');
  }
  const totalEntries = readU16(buf, eocd + 10);
  const cdSize = readU32(buf, eocd + 12);
  const cdOffset = readU32(buf, eocd + 16);
  if (totalEntries > limits.maxEntries) {
    throw new ZipPreflightError(
      `XLSX 内部条目过多（${totalEntries} > ${limits.maxEntries}），已拒绝`,
    );
  }

  let sumCompressed = 0;
  let sumDecompressed = 0;
  let off = cdOffset >>> 0;
  for (let i = 0; i < totalEntries; i++) {
    if (off + 46 > buf.length) {
      throw new ZipPreflightError('XLSX 中央目录损坏，已拒绝');
    }
    if (readU32(buf, off) !== CDH_SIG) {
      throw new ZipPreflightError('XLSX 中央目录条目签名异常，已拒绝');
    }
    const compressed = readU32(buf, off + 20);
    const uncompressed = readU32(buf, off + 24);
    // ZIP64（0xFFFFFFFF）视为超限，直接拒绝（zip bomb 高风险区）。
    if (compressed === ZIP64_MARK || uncompressed === ZIP64_MARK) {
      throw new ZipPreflightError('XLSX 含 ZIP64 扩展条目，超出安全上限，已拒绝');
    }
    sumCompressed += compressed;
    sumDecompressed += uncompressed;
    const nameLen = readU16(buf, off + 28);
    const extraLen = readU16(buf, off + 30);
    const commentLen = readU16(buf, off + 32);
    off += 46 + nameLen + extraLen + commentLen;
  }

  if (sumCompressed > limits.maxCompressedBytes) {
    throw new ZipPreflightError(
      `XLSX 压缩体积超限（${sumCompressed} > ${limits.maxCompressedBytes}），已拒绝`,
    );
  }
  if (sumDecompressed > limits.maxDecompressedBytes) {
    throw new ZipPreflightError(
      `XLSX 解压体积超限（${sumDecompressed} > ${limits.maxDecompressedBytes}），已拒绝`,
    );
  }
  if (sumCompressed > 0 && sumDecompressed / sumCompressed > limits.maxRatio) {
    throw new ZipPreflightError(
      `XLSX 压缩比异常（${(sumDecompressed / sumCompressed).toFixed(1)} 倍），疑似 zip bomb，已拒绝`,
    );
  }
  // cdSize 一致性（防伪造小 EOCD 藏大目录）
  if (cdSize > limits.maxCompressedBytes) {
    throw new ZipPreflightError('XLSX 中央目录体积异常，已拒绝');
  }
}
