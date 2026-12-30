// 共用的 ZIP 流式下载响应：计算 CRC/大小 → 设置响应头 → 管道输出 ZIP store 流。
// 调用方负责先完成鉴权、路径校验与文件存在性检查，并把条目构造成 ZipSource[]。
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type express from 'express';
import {
  prepareZipEntries,
  streamStoredZip,
  zipArchiveSize,
  type ZipEntry,
  type ZipSource,
} from './zipWrite';

export const sendZipDownload = async (
  res: express.Response,
  sources: ZipSource[],
  opts: { zipName: string; count: number },
): Promise<void> => {
  let entries: ZipEntry[];
  let totalBytes: number;
  try {
    entries = await prepareZipEntries(sources);
    totalBytes = zipArchiveSize(entries);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const code = e instanceof RangeError ? 413 : 500;
    res.status(code).json({ error: `ZIP 打包失败：${msg}` });
    return;
  }

  res.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${opts.zipName}"`,
    'Content-Length': String(totalBytes),
    'X-Batch-Count': String(opts.count),
  });
  res.status(200);
  try {
    await pipeline(Readable.from(streamStoredZip(entries)), res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ error: `ZIP 流式输出失败：${e instanceof Error ? e.message : String(e)}` });
    } else {
      res.destroy(e instanceof Error ? e : new Error(String(e)));
    }
  }
};
