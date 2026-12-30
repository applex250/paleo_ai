// 轻量 ZIP（store，不压缩）写出器：用于结果批量下载。
// 支持先计算各文件 CRC/大小（供 Content-Length 与本地头使用），再以异步生成器流式输出：
// 本地文件头 + 文件内容 + 中央目录 + EOCD；不把整个 ZIP/大文件载入内存。
// 文件名按 UTF-8 写入（通用标志位 0x0800），压缩方法 0（store）。
// 仅支持 ZIP32（单文件/总大小 < 4GB），超限由调用方先校验并提示分批导出。
import fs from 'node:fs';

const U32_MAX = 0xffff_ffff;
const U16_MAX = 0xffff;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** 标准 CRC32（ZIP 用的 IEEE 802.3 多项式 0xEDB88320）。 */
export const zipCrc32 = (data: Uint8Array): number => {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

export interface ZipSource {
  /** ZIP 内路径（使用 '/' 分隔；不允许绝对路径或 '..'） */
  name: string;
  /** 磁盘文件或内存数据二选一 */
  filePath?: string;
  data?: Uint8Array;
  /** 缺省用文件 mtime 或当前时间 */
  mtime?: Date;
}

export interface ZipEntry {
  name: string;
  filePath?: string;
  data?: Uint8Array;
  size: number;
  crc32: number;
  mtime: Date;
}

const validEntryName = (name: string): boolean => {
  if (!name || name.endsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  if (name.startsWith('/')) return false;
  const parts = name.split('/');
  return parts.every((p) => p.length > 0 && p !== '.' && p !== '..');
};

const dosDateTime = (input: Date): { time: number; date: number } => {
  let d = Number.isFinite(input.getTime()) ? new Date(input.getTime()) : new Date();
  const y = d.getFullYear();
  if (y < 1980) d = new Date(1980, 0, 1, 0, 0, 0);
  else if (y > 2107) d = new Date(2107, 11, 31, 23, 59, 58);
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2));
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
};

const crcOfFile = async (filePath: string): Promise<number> => {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    let c = 0xffffffff;
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      for (let i = 0; i < bytesRead; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
      pos += bytesRead;
    }
    return (c ^ 0xffffffff) >>> 0;
  } finally {
    await fh.close();
  }
};

/** 预处理：校验路径、读取文件大小/CRC。任何超 ZIP32 上限的情况直接抛 RangeError。 */
export const prepareZipEntries = async (sources: ZipSource[]): Promise<ZipEntry[]> => {
  const out: ZipEntry[] = [];
  for (const s of sources) {
    if (!validEntryName(s.name)) throw new Error(`ZIP 条目路径非法: ${s.name}`);
    const nameBytes = Buffer.byteLength(s.name, 'utf8');
    if (nameBytes > U16_MAX) throw new RangeError(`ZIP 条目名过长: ${s.name}`);
    if ((s.data == null) === (s.filePath == null)) {
      throw new Error(`ZIP 条目需要且仅需要 data 或 filePath: ${s.name}`);
    }
    let size: number;
    let crc: number;
    let mtime = s.mtime ?? new Date();
    if (s.data != null) {
      size = s.data.byteLength;
      crc = zipCrc32(s.data);
    } else {
      const st = await fs.promises.stat(s.filePath!);
      if (!st.isFile()) throw new Error(`ZIP 条目不是文件: ${s.filePath}`);
      if (!s.mtime) mtime = st.mtime;
      size = st.size;
      crc = await crcOfFile(s.filePath!);
    }
    if (size > U32_MAX) throw new RangeError(`ZIP32 条目超过 4GB 上限: ${s.name}`);
    out.push({ ...s, size, crc32: crc, mtime });
  }
  if (out.length > U16_MAX) throw new RangeError('ZIP 条目数量超过 65535');
  // 总大小预检：本地头 + 数据 + 中央目录 + EOCD 不能超过 ZIP32 偏移上限
  zipArchiveSize(out);
  return out;
};

/** 计算最终 ZIP 的精确字节数（用于 Content-Length）。 */
export const zipArchiveSize = (entries: ZipEntry[]): number => {
  if (entries.length > U16_MAX) throw new RangeError('ZIP 条目数量超过 65535');
  let total = 22;
  for (const e of entries) {
    const n = Buffer.byteLength(e.name, 'utf8');
    total += 30 + n + e.size; // local header + name + stored data
    total += 46 + n; // central directory
  }
  if (total > U32_MAX - 1) {
    throw new RangeError('批量导出内容超过 ZIP32 的 4GB 上限，请分批选择后再导出');
  }
  return total;
};

const makeLocalHeader = (e: ZipEntry, nameBytes: Buffer): Buffer => {
  const b = Buffer.alloc(30);
  const { time, date } = dosDateTime(e.mtime);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4); // version needed
  b.writeUInt16LE(0x0800, 6); // UTF-8 names
  b.writeUInt16LE(0, 8); // store
  b.writeUInt16LE(time, 10);
  b.writeUInt16LE(date, 12);
  b.writeUInt32LE(e.crc32, 14);
  b.writeUInt32LE(e.size, 18);
  b.writeUInt32LE(e.size, 22);
  b.writeUInt16LE(nameBytes.length, 26);
  b.writeUInt16LE(0, 28);
  return Buffer.concat([b, nameBytes]);
};

const makeCentralHeader = (e: ZipEntry, nameBytes: Buffer, localOffset: number): Buffer => {
  const b = Buffer.alloc(46);
  const { time, date } = dosDateTime(e.mtime);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4); // version made by
  b.writeUInt16LE(20, 6); // version needed
  b.writeUInt16LE(0x0800, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt16LE(time, 12);
  b.writeUInt16LE(date, 14);
  b.writeUInt32LE(e.crc32, 16);
  b.writeUInt32LE(e.size, 20);
  b.writeUInt32LE(e.size, 24);
  b.writeUInt16LE(nameBytes.length, 28);
  b.writeUInt16LE(0, 30); // extra
  b.writeUInt16LE(0, 32); // comment
  b.writeUInt16LE(0, 34); // disk start
  b.writeUInt16LE(0, 36); // internal attrs
  b.writeUInt32LE(0, 38); // external attrs
  b.writeUInt32LE(localOffset, 42);
  return Buffer.concat([b, nameBytes]);
};

const readFileChunks = async function* (filePath: string, expectedSize: number): AsyncGenerator<Buffer> {
  const fh = await fs.promises.open(filePath, 'r');
  let pos = 0;
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      if (pos > expectedSize) {
        throw new Error(`文件在打包过程中被修改（超出预检大小）: ${filePath}`);
      }
      yield Buffer.from(buf.subarray(0, bytesRead));
    }
    if (pos !== expectedSize) {
      throw new Error(`文件在打包过程中被修改（大小变化）: ${filePath}`);
    }
  } finally {
    await fh.close();
  }
};

/**
 * 流式生成 ZIP store 字节：先输出各条本地头与数据，最后输出中央目录和 EOCD。
 * 输入必须是 prepareZipEntries() 的返回值（CRC/大小已固定）。
 */
export async function* streamStoredZip(entries: ZipEntry[]): AsyncGenerator<Buffer> {
  zipArchiveSize(entries); // 生成前再校验一次 ZIP32 限制
  let offset = 0;
  const centrals: Buffer[] = [];
  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, 'utf8');
    const local = makeLocalHeader(e, nameBytes);
    centrals.push(makeCentralHeader(e, nameBytes, offset));
    yield local;
    offset += local.length;
    if (e.data != null) {
      if (e.data.byteLength !== e.size) throw new Error(`ZIP 内存条目大小不一致: ${e.name}`);
      const chunk = Buffer.from(e.data);
      yield chunk;
      offset += chunk.length;
    } else {
      for await (const chunk of readFileChunks(e.filePath!, e.size)) {
        yield chunk;
        offset += chunk.length;
      }
    }
  }
  const centralOffset = offset;
  let centralSize = 0;
  for (const c of centrals) {
    yield c;
    centralSize += c.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);
  yield eocd;
}
