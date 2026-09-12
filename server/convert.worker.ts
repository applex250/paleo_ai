import { parentPort, threadId } from 'node:worker_threads';
import { convertCore, type SourceFormat } from './convertCore.ts';

// worker 线程入口（由主线程 runConvert 每次请求 new 一个，跑完 terminate）
console.log('[worker] started tid', threadId);

type InMsg = { buf: Uint8Array; format: SourceFormat };

parentPort?.on('message', (msg: InMsg) => {
  try {
    const buf =
      msg?.buf instanceof Uint8Array
        ? msg.buf
        : new Uint8Array(msg?.buf as ArrayLike<number>);
    const format = msg?.format;
    const out = convertCore(buf, format);
    // 独立 ArrayBuffer，便于 transfer 零拷贝回主线程
    const ab = out.bytes.buffer.slice(
      out.bytes.byteOffset,
      out.bytes.byteOffset + out.bytes.byteLength,
    );
    const bytes = new Uint8Array(ab);
    parentPort?.postMessage(
      { bytes, converted: out.converted, wellName: out.wellName },
      [ab as ArrayBuffer],
    );
  } catch (e) {
    console.error('[worker] convertCore threw:', e);
    throw e; // 重新抛出 → 触发主线程 'error' → 降级同步
  }
});
