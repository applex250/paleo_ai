import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, sanitize, listFiles } from './util';
import {
  listDanjingScoped,
  getDanjingFileScoped,
  importDanjing,
  deleteDanjingScoped,
  listFileDatasets,
  findFileDatasetScoped,
  addFileDataset,
  deleteFileDatasetScoped,
  getDanjingExportMetaScoped,
  closeDb,
  db,
  deletePredictionResultDatasets,
  findProjectByName,
  type DanjingDataUsage,
} from './db';
import { runConvert } from './convert';
import { isValidationFailure } from './convertCore';
import { enqueue, flush } from './queue';
import { FOLDERS, isFolderKey } from './types';
import { authRouter, requireAuth, bootstrapAuth, purgeExpiredSessions } from './auth';
import { adminRouter } from './accountAdmin';
import { projectsRouter, usersLookupRouter } from './projects';
import { contactsRouter } from './contacts';
import {
  resolveProjectScope,
  toDanjingAccessScope,
  checkProjectRole,
} from './authz';
import { makeUploadLimiter } from './uploadLimiter';
import { sendZipDownload } from './zipDownload';
import type { ZipSource } from './zipWrite';
import { annotationRouter, sweepExpiredLocks } from './annotation';
import { seismicRouter } from './seismic';
import { isImageExt } from '../shared/seismicImage';
import {
  mlInternalRouter,
  modelRouter,
  predictionRouter,
  sweepMlLeases,
  trainingRouter,
} from './ml';
import {
  apiKeyMgmtRouter,
  buildMonitoringOverview,
  externalV1Router,
} from './apiGateway';

const app = express();
const PORT = Number(process.env.PORT ?? 2999);
const serverStartedAt = Date.now();
const HOST = process.env.HOST ?? (process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0');

// 安全响应头（plan §14.5）：零依赖手动设置。Cookie 安全(HttpOnly/SameSite/Secure)由 auth.ts 控制。
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // Cache-Control: API 响应不缓存（SSE/任务状态实时性）
  if (res.getHeader('Cache-Control') == null) res.setHeader('Cache-Control', 'no-store');
  next();
});

// 上传资源边界（plan §6.4.3）：默认体积上限 50MB（由 200MB 下调，仍 ≥ §15.3 的 35MB 用例），
// 全局并发上传上限 4，均可经环境变量覆盖。
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 50);
const MAX_CONCURRENT_UPLOADS = Number(process.env.MAX_CONCURRENT_UPLOADS ?? 4);
const uploadLimiter = makeUploadLimiter(MAX_CONCURRENT_UPLOADS);

// 所有 /api/datasets 需登录，且鉴权必须在任何 body 解析之前（plan §6.4.1/§6.4.4）：
// 未认证请求在读取主体前返回 401，避免大请求体撑大进程 RSS。
app.use('/api/datasets', requireAuth);

// POST /api/datasets/batch/zip —— 数据标注页批量导出原始数据：
// 单井按 ids（导出友好名 .xlsx），地震按 names（导出原始文件，含大 SEG-Y 时流式打包）。
// 每个条目仍按项目成员范围校验；ZIP 内为扁平文件，单井重名时追加 (id) 防覆盖。
const batchZipStamp = (): string => {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const d = new Date();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
};
const zipSafeSegment = (raw: string, fallback: string): string => {
  const s = String(raw ?? '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  return s && s !== '.' && s !== '..' ? s : fallback;
};
app.post('/api/datasets/batch/zip', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    const body = req.body as { key?: unknown; ids?: unknown; names?: unknown } | null;
    const key = body?.key;
    if (key !== 'danjing' && key !== 'dizhen') {
      return send(res, 400, { error: '批量导出仅支持单井数据与地震数据' });
    }
    const scope = resolveProjectScope(req.user!.id);
    const access = toDanjingAccessScope(scope);
    const dir = path.join(DATA_DIR, key);
    const sources: ZipSource[] = [];
    const usedNames = new Set<string>();
    const MAX_BATCH = 200;

    if (key === 'danjing') {
      const raw = body?.ids;
      if (!Array.isArray(raw) || raw.length === 0) {
        return send(res, 400, { error: '请选择要导出的单井数据' });
      }
      if (raw.length > MAX_BATCH) {
        return send(res, 400, { error: `一次最多导出 ${MAX_BATCH} 条数据，请分批选择` });
      }
      const ids: number[] = [];
      for (const v of raw) {
        if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
          return send(res, 400, { error: '单井数据 ID 格式错误' });
        }
        if (!ids.includes(v)) ids.push(v);
      }
      for (const id of ids) {
        const meta = getDanjingExportMetaScoped(id, access);
        if (!meta) return send(res, 404, { error: '部分数据不存在或无权访问' });
        const safeStored = path.basename(meta.storedFile);
        if (!safeStored || safeStored !== meta.storedFile || safeStored.includes('..')) {
          return send(res, 400, { error: '非法数据文件名' });
        }
        const fp = path.join(dir, safeStored);
        if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          return send(res, 404, { error: `数据文件不存在：${safeStored}` });
        }
        const friendly = zipSafeSegment(meta.name, String(id));
        let entryName = `${friendly}.xlsx`;
        if (usedNames.has(entryName)) entryName = `${friendly} (${id}).xlsx`;
        usedNames.add(entryName);
        sources.push({ name: entryName, filePath: fp });
      }
    } else {
      const raw = body?.names;
      if (!Array.isArray(raw) || raw.length === 0) {
        return send(res, 400, { error: '请选择要导出的地震数据' });
      }
      if (raw.length > MAX_BATCH) {
        return send(res, 400, { error: `一次最多导出 ${MAX_BATCH} 条数据，请分批选择` });
      }
      for (const v of raw) {
        if (typeof v !== 'string') return send(res, 400, { error: '地震数据名称格式错误' });
        const name = v.trim();
        if (
          !name ||
          name.length > 240 ||
          name !== path.basename(name) ||
          name.includes('..') ||
          name.includes('/') ||
          name.includes('\\') ||
          name.includes('\0')
        ) {
          return send(res, 400, { error: '地震数据名称格式错误' });
        }
        if (usedNames.has(name)) continue;
        const found = findFileDatasetScoped('dizhen', name, access);
        if (!found) return send(res, 404, { error: '部分数据不存在或无权访问' });
        const safe = path.basename(found);
        if (!safe || safe !== found || safe.includes('..')) {
          return send(res, 400, { error: '非法数据文件名' });
        }
        const fp = path.join(dir, safe);
        if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          return send(res, 404, { error: `数据文件不存在：${safe}` });
        }
        usedNames.add(name);
        sources.push({ name, filePath: fp });
      }
    }
    if (sources.length === 0) return send(res, 400, { error: '请选择要导出的数据' });
    const zipName = `${key}-export-${batchZipStamp()}.zip`;
    await sendZipDownload(res, sources, { zipName, count: sources.length });
  } catch (e) {
    if (!res.headersSent) {
      return send(res, 500, { error: `批量导出失败：${e instanceof Error ? e.message : String(e)}` });
    }
    res.destroy();
  }
});

// SEG-Y 流式上传（地震相功能 §7）：体数据可达数 GB，express.raw 的内存缓冲不适用——
// 按扩展名拦截流式写盘 + 字节计数；非 SEG-Y 扩展名 next() 走下方通用 raw 上传。
// 必须注册在通用 /api/datasets/:key POST 之前（本路由未消费流的分支才能正确下传）。
const SEGY_MAX_MB = Number(process.env.SEGY_MAX_MB ?? 2048);
const SEGY_EXTS = new Set(['sgy', 'segy', 'seg']);
app.post('/api/datasets/dizhen', uploadLimiter, (req, res, next) => {
  const filename = (req.query.filename as string | undefined) ?? '';
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  if (!SEGY_EXTS.has(ext)) return next(); // 非 SEG-Y → 通用上传路径
  const outName = sanitize(filename);
  // 早期拒绝（缺项目/无权限/非法文件名）必须排空请求体再响应：否则 GB 级上传还在进行时
  // 连接被拆，浏览器 fetch 报「Failed to fetch」而拿不到真实错误信息
  const reject = (code: number, error: string): express.Response => {
    req.on('data', () => {}); // 丢弃剩余上传字节
    req.resume();
    return res.status(code).json({ error });
  };
  const scope = resolveProjectScope(req.user!.id);
  const project = String((req.query.project as string | undefined) ?? '').trim();
  if (!project) return reject(400, '项目名称不能为空');
  const denied = checkProjectRole(scope, project, 'maintainer');
  if (denied) return reject(denied.status, denied.error);
  if (outName !== filename || outName.includes('..')) {
    return reject(400, '非法文件名');
  }
  const dir = path.join(DATA_DIR, 'dizhen');
  fs.mkdirSync(dir, { recursive: true });
  const finalPath = path.join(dir, outName);
  const tmpPath = path.join(dir, `.${outName}.${Date.now()}.part`);
  const stream = fs.createWriteStream(tmpPath);
  const limitBytes = SEGY_MAX_MB * 1024 * 1024;
  let bytes = 0;
  let settled = false;
  const cleanup = (): void => {
    stream.destroy();
    fs.unlink(tmpPath, () => {});
  };
  req.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > limitBytes && !settled) {
      settled = true;
      res.status(413).json({ error: `文件超过上限 ${SEGY_MAX_MB} MB` });
      cleanup();
      req.destroy();
    }
  });
  req.on('aborted', () => {
    if (!settled) {
      settled = true;
      cleanup();
    }
  });
  // 请求流异常（连接层错误）不带监听会让进程崩溃
  req.on('error', () => {
    if (!settled) {
      settled = true;
      cleanup();
      try {
        res.status(500).json({ error: '上传连接中断' });
      } catch { /* 响应已不可写则忽略 */ }
    }
  });
  stream.on('error', (e) => {
    if (!settled) {
      settled = true;
      res.status(500).json({ error: `写入失败: ${e.message}` });
    }
    cleanup();
  });
  stream.on('finish', () => {
    if (settled) return;
    settled = true;
    fs.rename(tmpPath, finalPath, (renErr) => {
      if (renErr) {
        res.status(500).json({ error: `落盘失败: ${renErr.message}` });
        return;
      }
      // 元数据登记失败必须显式回应（enqueue 拒绝若不接住会成为未处理拒绝）
      enqueue(() => {
        addFileDataset('dizhen', outName, project, req.user!.id, bytes);
      })
        .then(() => {
          res.status(200).json({ ok: true, key: 'dizhen', savedAs: outName, toXlsx: false, project, sizeBytes: bytes });
        })
        .catch((e: unknown) => {
          res.status(500).json({ error: `登记元数据失败: ${e instanceof Error ? e.message : String(e)}` });
        });
    });
  });
  req.pipe(stream);
});

const send = (res: express.Response, code: number, data: unknown) =>
  res.status(code).json(data);

// GET /api/datasets?key=danjing|dizhen|qiepian&project=<项目名>  —— 列表（project 可选过滤）
app.get('/api/datasets', (req, res) => {
  const key = req.query.key as string | undefined;
  if (!isFolderKey(key)) return send(res, 400, { error: 'invalid key' });
  const scope = resolveProjectScope(req.user!.id);
  const projectRaw = String(req.query.project ?? '').trim();
  let project: string | undefined;
  if (projectRaw) {
    const found = findProjectByName(projectRaw);
    if (!found) {
      // 不存在的项目 → 空列表（不暴露存在性，且不得回退成「全部数据」）
      return send(res, 200, { key, label: FOLDERS[key].label, toXlsx: FOLDERS[key].toXlsx, files: [] });
    }
    project = found.name;
  }
  let files;
  if (FOLDERS[key].useDb) {
    const rawUsage = String(req.query.usage ?? 'training');
    if (!['training', 'inference', 'prediction_result'].includes(rawUsage)) {
      return send(res, 400, { error: 'invalid usage' });
    }
    files = listDanjingScoped(
      toDanjingAccessScope(scope),
      rawUsage as DanjingDataUsage,
      project,
    );
  } else {
    // 地震/切片（plan §7.2）：file_dataset 元数据 + 成员资格 scope。
    files = listFileDatasets(key, toDanjingAccessScope(scope), project);
  }
  return send(res, 200, {
    key,
    label: FOLDERS[key].label,
    toXlsx: FOLDERS[key].toXlsx,
    files,
  });
});

// GET /api/datasets/danjing/:id/summary  —— 服务端解析摘要（plan §13.3）：浏览器预览不下载/解析完整 XLSX。
// 返回 井号、曲线列、深度范围、行数；鉴权 + RBAC scope 同下载。
// 两级加速：
// 1) 内存缓存按 (id, mtime, size) 失效——标注保存/区间写入都会改 mtime，自动失效；
//    前端每次打开同一文件不再重复整本解析（单文件约 0.5-2s 的同步 CPU）。
// 2) miss 时精读：`sheets: []` 只拿表名，再仅解析「测井曲线」一张表——摘要不需要其余
//    四张道表的单元格反序列化（与 mlCore 的坐标/井号轻量读取同一手法）。
interface DanjingSummaryCacheEntry {
  key: string;
  payload: Record<string, unknown>;
}
const danjingSummaryLru = new Map<number, DanjingSummaryCacheEntry>(); // datasetId → entry（插入序即 LRU 序）
const DANJING_SUMMARY_LRU_MAX = 32;

app.get('/api/datasets/danjing/:id/summary', async (req, res) => {
  const idRaw = req.params.id;
  if (!/^\d+$/.test(idRaw)) return send(res, 400, { error: 'invalid id' });
  const scope = resolveProjectScope(req.user!.id);
  const file = getDanjingFileScoped(Number(idRaw), toDanjingAccessScope(scope));
  if (!file) return send(res, 404, { error: '记录不存在' }); // 不存在/无权 → 404
  const fp = path.join(DATA_DIR, 'danjing', path.basename(file));
  let statKey: string;
  try {
    const st = fs.statSync(fp);
    if (!st.isFile()) return send(res, 404, { error: '文件不存在' });
    statKey = `${st.mtimeMs}:${st.size}`;
  } catch {
    return send(res, 404, { error: '文件不存在' });
  }
  const datasetId = Number(idRaw);
  const cached = danjingSummaryLru.get(datasetId);
  if (cached && cached.key === statKey) {
    // 触碰 LRU（移到队尾）
    danjingSummaryLru.delete(datasetId);
    danjingSummaryLru.set(datasetId, cached);
    return send(res, 200, cached.payload);
  }
  try {
    const XLSX = await import('xlsx');
    // 异步读文件：几十 MB 的 xlsx 同步 readFileSync 会阻塞事件循环，拖慢所有并发请求。
    //（XLSX.read 解析本身仍为同步 CPU 工作，受预检/体积上限约束。）
    const bytes = await fs.promises.readFile(fp);
    const names = XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: [] }).SheetNames as string[];
    const sheetName =
      names.find((s) => String(s).includes('测井曲线')) ?? names[0];
    const wb = sheetName
      ? XLSX.read(bytes, { type: 'buffer', cellDates: false, sheets: [sheetName] })
      : null;
    const ws = wb?.Sheets[sheetName ?? ''] ?? null;
    if (!ws) {
      const empty = { wellName: null, columns: [], depthMin: null, depthMax: null, rowCount: 0 };
      return send(res, 200, empty);
    }
    const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false }) as unknown[][];
    const headers = (matrix[0] ?? []).map((h) => String(h ?? '').trim()).filter(Boolean);
    const depthIdx = headers.indexOf('深度');
    let depthMin: number | null = null;
    let depthMax: number | null = null;
    if (depthIdx >= 0) {
      for (let r = 1; r < matrix.length; r++) {
        const v = Number((matrix[r] as unknown[])[depthIdx]);
        if (Number.isFinite(v)) {
          depthMin = depthMin == null ? v : Math.min(depthMin, v);
          depthMax = depthMax == null ? v : Math.max(depthMax, v);
        }
      }
    }
    const wellName = (() => {
      const wellIdx = headers.indexOf('井号');
      for (let r = 1; r < matrix.length; r++) {
        const v = wellIdx >= 0 ? (matrix[r] as unknown[])[wellIdx] : null;
        if (v != null && String(v).trim() !== '') return String(v).trim();
      }
      return null;
    })();
    const payload = {
      wellName,
      columns: headers,
      depthMin,
      depthMax,
      rowCount: Math.max(0, matrix.length - 1),
    };
    danjingSummaryLru.delete(datasetId);
    danjingSummaryLru.set(datasetId, { key: statKey, payload });
    while (danjingSummaryLru.size > DANJING_SUMMARY_LRU_MAX) {
      const oldest = danjingSummaryLru.keys().next().value as number | undefined;
      if (oldest == null) break;
      danjingSummaryLru.delete(oldest);
    }
    return send(res, 200, payload);
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

// GET /api/datasets/:key/file?id=<id> | &name=<name>  —— 下载真实文件
app.get('/api/datasets/:key/file', (req, res) => {
  const key = req.params.key;
  if (!isFolderKey(key)) return send(res, 400, { error: 'invalid key' });
  const scope = resolveProjectScope(req.user!.id);
  let fileName: string | null = null;
  if (FOLDERS[key].useDb) {
    const idRaw = req.query.id as string | undefined;
    if (idRaw == null || !/^\d+$/.test(idRaw)) return send(res, 400, { error: 'invalid id' });
    const f = getDanjingFileScoped(Number(idRaw), toDanjingAccessScope(scope));
    if (!f) return send(res, 404, { error: '记录不存在' }); // 不存在或无权 → 404
    fileName = f;
  } else {
    // 地震/切片（plan §7.2）：按 file_dataset 元数据 + scope 查找；不存在/无权 → 404。
    const name = (req.query.name as string | undefined) ?? '';
    const found = findFileDatasetScoped(key, name, toDanjingAccessScope(scope));
    if (!found) return send(res, 404, { error: '文件不存在' });
    fileName = found;
  }
  if (!fileName) return send(res, 400, { error: '缺少文件名' });
  // 防路径穿越：只允许裸文件名
  const safe = path.basename(fileName);
  if (!safe || safe !== fileName || safe.includes('..')) return send(res, 400, { error: '非法文件名' });
  const fp = path.join(DATA_DIR, key, safe);
  if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) return send(res, 404, { error: '文件不存在' });
  return res.download(fp, safe); // 流式 + 自带 Content-Disposition
});

// POST /api/datasets/:key?filename=<原名>  body=原始文件字节
// raw body parser 仅挂在上传路由（requireAuth 已在前全局拦截未认证请求），位于并发限流之后：
// 顺序 requireAuth → uploadLimiter → express.raw → handler。
app.post('/api/datasets/:key', uploadLimiter, express.raw({ type: '*/*', limit: `${MAX_UPLOAD_MB}mb` }), async (req, res) => {
  const key = req.params.key;
  if (!isFolderKey(key)) return send(res, 400, { error: 'invalid key' });
  const scope = resolveProjectScope(req.user!.id);
  const filename = (req.query.filename as string | undefined) || 'upload';
  const ext = filename.includes('.') ? (filename.split('.').pop() as string).toLowerCase() : '';
  const buf = req.body as Buffer;
  if (!Buffer.isBuffer(buf)) return send(res, 400, { error: '空请求体' });
  const friendlyName = sanitize(filename.replace(/\.[^.]+$/, ''));

  try {
    if (FOLDERS[key].useDb) {
      // 单井：必须提供修剪后非空的 project；上传需「可编辑」及以上角色
      const project = String((req.query.project as string | undefined) ?? '').trim();
      if (!project) return send(res, 400, { error: '项目名称不能为空' });
      const denied = checkProjectRole(scope, project, 'maintainer');
      if (denied) return send(res, denied.status, { error: denied.error });
      // 单井：仅接受 xls/xlsx；校验失败 → 400；xls→xlsx 转换，xlsx 原样入库
      if (ext !== 'xls' && ext !== 'xlsx') {
        return send(res, 400, { error: '仅支持 .xls 或 .xlsx 文件' });
      }
      const usage = String(req.query.usage ?? 'training');
      if (usage !== 'training' && usage !== 'inference') {
        return send(res, 400, { error: '单井导入用途仅支持 training 或 inference' });
      }
      const result = await runConvert(Uint8Array.from(buf), ext);
      const data = Buffer.from(result.bytes);
      const { id, storedFile } = await enqueue(() =>
        importDanjing(data, friendlyName, project, req.user!.id, {
          dataUsage: usage,
        }),
      );
      return send(res, 200, {
        ok: true,
        key,
        id,
        savedAs: storedFile,
        toXlsx: true,
        converted: result.converted,
        project,
        usage,
        wellName: result.wellName,
      });
    }
    // 地震/切片（plan §7.2）：须为项目「可编辑」及以上；原样落盘 + 登记 file_dataset 元数据。
    const project = String((req.query.project as string | undefined) ?? '').trim();
    if (!project) return send(res, 400, { error: '项目名称不能为空' });
    const denied = checkProjectRole(scope, project, 'maintainer');
    if (denied) return send(res, denied.status, { error: denied.error });
    if (key === 'dizhen' && !SEGY_EXTS.has(ext) && !isImageExt(ext)) {
      return send(res, 400, {
        error:
          '地震数据仅支持二维 / 三维 SEG-Y（.sgy / .segy / .seg）或剖面图片（.png / .jpg / .jpeg）',
      });
    }
    const outName = sanitize(filename);
    await enqueue(() => {
      const dir = path.join(DATA_DIR, key);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, outName), buf);
      addFileDataset(key, outName, project, req.user!.id, buf.length);
      return outName;
    });
    return send(res, 200, { ok: true, key, savedAs: outName, toXlsx: false, project });
  } catch (e) {
    if (isValidationFailure(e)) {
      const msg = e instanceof Error && e.message ? e.message : '工作簿校验失败';
      return send(res, 400, { error: msg });
    }
    return send(res, 500, { error: String(e) });
  }
});

// DELETE /api/datasets/:key?id=<id> | &name=<name> —— 删除需「可编辑」及以上角色
app.delete('/api/datasets/:key', async (req, res) => {
  const key = req.params.key;
  if (!isFolderKey(key)) return send(res, 400, { error: 'invalid key' });
  const scope = resolveProjectScope(req.user!.id);
  try {
    if (FOLDERS[key].useDb) {
      const idRaw = req.query.id as string | undefined;
      if (idRaw == null || !/^\d+$/.test(idRaw)) return send(res, 400, { error: 'invalid id' });
      const id = Number(idRaw);
      const row = db
        .prepare('SELECT project FROM danjing_dataset WHERE id = ?')
        .get(id) as { project?: string | null } | undefined;
      if (!row) return send(res, 404, { error: '记录不存在' });
      const denied = checkProjectRole(scope, row.project, 'maintainer');
      if (denied) return send(res, denied.status, { error: denied.error });
      const deleted = await enqueue(() => deleteDanjingScoped(id, toDanjingAccessScope(scope)));
      if (!deleted) return send(res, 404, { error: '记录不存在' });
      return send(res, 200, { ok: true, deletedFile: deleted });
    }
    // 地震/切片：按 file_dataset 归属项目校验「可编辑」角色后删除。
    const name = (req.query.name as string | undefined) ?? '';
    const row = db
      .prepare('SELECT project FROM file_dataset WHERE category = ? AND filename = ?')
      .get(key, name) as { project?: string | null } | undefined;
    if (!row) return send(res, 404, { error: '文件不存在' });
    const denied = checkProjectRole(scope, row.project, 'maintainer');
    if (denied) return send(res, denied.status, { error: denied.error });
    const deleted = await enqueue(() =>
      deleteFileDatasetScoped(key, name, toDanjingAccessScope(scope)),
    );
    if (!deleted) return send(res, 404, { error: '文件不存在' });
    return send(res, 200, { ok: true, deletedFile: deleted });
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

// ---- 认证 ----
app.use('/api/auth', authRouter());

// ---- 项目自助管理 / 工友通讯录 / 用户查找（v3：扁平用户 + 项目为中心）----
app.use('/api/projects', projectsRouter());
app.use('/api/users', usersLookupRouter());
app.use('/api/contacts', contactsRouter());

// ---- 管理员账号系统（用户/邀请码；路由内自带 requireAdmin）----
app.use('/api/admin', adminRouter());

// ---- 运维指标（plan §14.4，仅管理员）----
// 目录体积统计：data01 含 GB 级地震体缓存与全部单井 xlsx，同步 readdirSync/statSync
// 全量遍历会阻塞事件循环数秒（300+ 并发下拖垮所有请求）。改为异步遍历（线程池执行），
// 并加 30s TTL 缓存——监控页自动刷新（通常 5-10s 一次）不再每次重扫磁盘。
const DIR_SIZE_TTL_MS = 30_000;
const dirSizeCache = new Map<string, { at: number; bytes: number; inflight: Promise<number> | null }>();
const dirSizeBytes = async (dir: string): Promise<number> => {
  const hit = dirSizeCache.get(dir);
  if (hit) {
    if (Date.now() - hit.at < DIR_SIZE_TTL_MS) return hit.bytes;
    if (hit.inflight) return hit.inflight; // 已有遍历在进行：共享同一次结果
  }
  const inflight = (async (): Promise<number> => {
    let total = 0;
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const children: Array<Promise<number>> = [];
      for (const entry of entries) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) children.push(dirSizeBytes(p));
        else if (entry.isFile()) {
          children.push(
            fs.promises.stat(p).then((st) => st.size, () => 0),
          );
        }
      }
      for (const n of await Promise.all(children)) total += n;
    } catch {
      /* 目录不存在/不可读 → 0 */
    }
    dirSizeCache.set(dir, { at: Date.now(), bytes: total, inflight: null });
    return total;
  })();
  dirSizeCache.set(dir, { at: hit?.at ?? 0, bytes: hit?.bytes ?? 0, inflight });
  return inflight;
};
const eventLoopLagMs = (): Promise<number> =>
  new Promise((resolve) => {
    const start = Date.now();
    setImmediate(() => resolve(Date.now() - start));
  });
app.get('/api/ops/metrics', requireAuth, async (req, res) => {
  if (!resolveProjectScope(req.user!.id).admin) {
    return send(res, 403, { error: '仅管理员可访问运维指标' });
  }
  const { db } = await import('./db');
  const active = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE status NOT IN ('completed','failed','canceled')`).get() as { n: number }).n;
  const mlDir = path.join(DATA_DIR, 'ml');
  const metrics = {
    diskBytes: {
      data: await dirSizeBytes(DATA_DIR),
      mlSnapshots: await dirSizeBytes(path.join(mlDir, 'snapshots')),
      preflightCache: await dirSizeBytes(path.join(mlDir, 'preflight-cache')),
    },
    queue: { activeTraining: active('training_jobs'), activePrediction: active('prediction_jobs') },
    uploadConcurrency: uploadLimiter.active, // §14.4 当前并发上传数
    // §14.4 任务平均耗时（已完成任务的 finished - started，毫秒）
    taskDurationMs: (() => {
      const avg = (table: string): number | null => {
        const rows = db
          .prepare(
            `SELECT started_at AS s, finished_at AS f FROM ${table} WHERE status='completed' AND started_at IS NOT NULL AND finished_at IS NOT NULL`,
          )
          .all() as Array<{ s: string; f: string }>;
        if (rows.length === 0) return null;
        const sum = rows.reduce((acc, r) => acc + (new Date(r.f).getTime() - new Date(r.s).getTime()), 0);
        return Math.round(sum / rows.length);
      };
      return { trainingAvg: avg('training_jobs'), predictionAvg: avg('prediction_jobs') };
    })(),
    eventLoopLagMs: await eventLoopLagMs(),
    uploadedAt: new Date().toISOString(),
  };
  return send(res, 200, metrics);
});

// ---- 监控聚合（监控与日志页单请求取全量数据；密钥明细仅管理员）----
const avgDurationMs = (table: string): number | null => {
  const rows = db
    .prepare(
      `SELECT started_at AS s, finished_at AS f FROM ${table}
       WHERE status='completed' AND started_at IS NOT NULL AND finished_at IS NOT NULL`,
    )
    .all() as Array<{ s: string; f: string }>;
  if (rows.length === 0) return null;
  const sum = rows.reduce((acc, r) => acc + (new Date(r.f).getTime() - new Date(r.s).getTime()), 0);
  return Math.round(sum / rows.length);
};
app.get('/api/ops/monitoring', requireAuth, async (req, res) => {
  const scope = resolveProjectScope(req.user!.id);
  const mlDir = path.join(DATA_DIR, 'ml');
  const overview = buildMonitoringOverview(
    {
      diskBytes: {
        data: await dirSizeBytes(DATA_DIR),
        mlSnapshots: await dirSizeBytes(path.join(mlDir, 'snapshots')),
        preflightCache: await dirSizeBytes(path.join(mlDir, 'preflight-cache')),
      },
      uploadConcurrency: uploadLimiter.active,
      taskDurationMs: {
        trainingAvg: avgDurationMs('training_jobs'),
        predictionAvg: avgDurationMs('prediction_jobs'),
      },
      eventLoopLagMs: await eventLoopLagMs(),
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
    },
    { admin: scope.admin },
  );
  return send(res, 200, overview);
});

// ---- 保留策略与清理（plan §14.2/§14.3，仅管理员；默认 dryRun）----
const RETENTION_DAYS = {
  failed: Math.max(0, Number(process.env.ML_RETENTION_FAILED_DAYS ?? 30)),
  canceled: Math.max(0, Number(process.env.ML_RETENTION_CANCELED_DAYS ?? 30)),
  completed: Math.max(0, Number(process.env.ML_RETENTION_COMPLETED_DAYS ?? 365)),
};
const retentionCandidates = (db: DatabaseSync) => {
  const now = Date.now();
  const referenced = new Set(
    (db.prepare('SELECT training_job_id AS j FROM model_versions').all() as Array<{ j: string }>).map(
      (r) => r.j,
    ),
  );
  const out: Array<{ kind: string; table: string; id: string; status: string; ageDays: number; workspace: string; modelReferenced: boolean }> = [];
  for (const { kind, table } of [
    { kind: 'training', table: 'training_jobs' },
    { kind: 'prediction', table: 'prediction_jobs' },
  ]) {
    const rows = db
      .prepare(
        `SELECT id, status, finished_at AS finishedAt, workspace FROM ${table} WHERE status IN ('completed','failed','canceled')`,
      )
      .all() as Array<{ id: string; status: string; finishedAt: string | null; workspace: string }>;
    for (const r of rows) {
      const modelRef = kind === 'training' && referenced.has(r.id);
      if (modelRef) continue; // §14.3：仍被模型引用 → 不清理
      if (!r.finishedAt) continue;
      const ageDays = (now - new Date(r.finishedAt).getTime()) / 86_400_000;
      const period = r.status === 'completed' ? RETENTION_DAYS.completed : RETENTION_DAYS[r.status as 'failed' | 'canceled'] ?? Infinity;
      if (ageDays >= period) {
        out.push({ kind, table, id: r.id, status: r.status, ageDays: Math.round(ageDays), workspace: r.workspace, modelReferenced: false });
      }
    }
  }
  return out;
};
app.post('/api/ops/retention/cleanup', requireAuth, async (req, res) => {
  if (!resolveProjectScope(req.user!.id).admin) {
    return send(res, 403, { error: '仅管理员可执行保留策略清理' });
  }
  const apply = req.query.apply === '1';
  try {
    const { db } = await import('./db');
    const cands = retentionCandidates(db);
    if (!apply) {
      return send(res, 200, {
        dryRun: true,
        retentionDays: RETENTION_DAYS,
        count: cands.length,
        candidates: cands.map((c) => ({ kind: c.kind, id: c.id, status: c.status, ageDays: c.ageDays })),
      });
    }
    // §14.3 先标记（候选）后删除；逐任务再次校验「仍终态 + 未被模型引用」，防删除活跃/被引用工件。
    let deleted = 0;
    let skipped = 0;
    for (const c of cands) {
      const row = db.prepare(`SELECT status FROM ${c.table} WHERE id = ?`).get(c.id) as { status?: string } | undefined;
      if (!row || !['completed', 'failed', 'canceled'].includes(row.status ?? '')) {
        skipped += 1; // 已变活跃 → 跳过
        continue;
      }
      if (c.kind === 'training') {
        const ref = db.prepare('SELECT 1 AS x FROM model_versions WHERE training_job_id = ?').get(c.id);
        if (ref) {
          skipped += 1;
          continue;
        }
      }
      db.exec('BEGIN');
      try {
        if (c.kind === 'training') {
          db.prepare('DELETE FROM training_metrics WHERE job_id = ?').run(c.id);
          db.prepare('DELETE FROM training_job_datasets WHERE job_id = ?').run(c.id);
        } else {
          db.prepare('DELETE FROM prediction_job_datasets WHERE job_id = ?').run(c.id);
        }
        db.prepare('DELETE FROM ml_job_events WHERE job_id = ?').run(c.id);
        db.prepare(`DELETE FROM ${c.table} WHERE id = ?`).run(c.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        return send(res, 500, { error: `清理 ${c.id} 失败：${String(e)}` });
      }
      if (c.kind === 'prediction') deletePredictionResultDatasets(c.id);
      try {
        fs.rmSync(c.workspace, { recursive: true, force: true });
      } catch {
        /* workspace 缺失则忽略 */
      }
      deleted += 1;
    }
    // 清理任务删除后产生的孤儿 canonical 快照（plan §12.2.5）。
    let snapshotCleanup = { removed: 0, kept: 0 };
    try {
      const { cleanOrphanSnapshots } = await import('./mlCore');
      const sc = cleanOrphanSnapshots();
      snapshotCleanup = { removed: sc.removed.length, kept: sc.kept };
    } catch {
      /* 快照清理失败不影响任务清理结果 */
    }
    return send(res, 200, { dryRun: false, deleted, skipped, snapshotCleanup, retentionDays: RETENTION_DAYS });
  } catch (e) {
    // 异步 handler 兜底：候选扫描/快照清理抛错不得变成未处理拒绝。
    console.error('[ops] retention cleanup 异常:', e);
    return send(res, 500, { error: `保留策略清理失败：${String(e)}` });
  }
});

// 清理无引用的 canonical 快照（plan §12.2.5，仅管理员；可独立调用，也可在保留清理后自动执行）。
app.post('/api/ops/snapshots/cleanup', requireAuth, async (req, res) => {
  if (!resolveProjectScope(req.user!.id).admin) {
    return send(res, 403, { error: '仅管理员可清理快照' });
  }
  try {
    const { cleanOrphanSnapshots } = await import('./mlCore');
    const result = cleanOrphanSnapshots();
    return send(res, 200, result);
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

// 历史快照迁移（plan §12.2.6，仅管理员；幂等可重复）。
app.post('/api/ops/snapshots/migrate', requireAuth, async (req, res) => {
  if (!resolveProjectScope(req.user!.id).admin) {
    return send(res, 403, { error: '仅管理员可执行快照迁移' });
  }
  try {
    const { migrateLegacySnapshots } = await import('./mlCore');
    return send(res, 200, migrateLegacySnapshots());
  } catch (e) {
    return send(res, 500, { error: String(e) });
  }
});

// ---- 数据编辑（锁 + 状态机）---- 需登录
app.use('/api/annotation', requireAuth, annotationRouter());

// ---- 地震相可视化与标注（SEG-Y 解析/剖面/切片/无监督/标注 CRUD）----
app.use('/api/seismic', requireAuth, seismicRouter());

// ---- 单井训练 / 模型注册 / 批量推理 ----
app.use('/api/training', requireAuth, trainingRouter());
app.use('/api/models', requireAuth, modelRouter());
app.use('/api/prediction', requireAuth, predictionRouter());
// Worker 内部接口仅使用独立令牌，不使用浏览器会话。
app.use('/api/internal/ml', mlInternalRouter());
// 对外推理 API：API 密钥或浏览器会话双通道鉴权（内部自带鉴权/用量记录，勿加 requireAuth）。
app.use('/api/v1', externalV1Router());
// API 密钥管理（浏览器会话）。
app.use('/api/api-keys', requireAuth, apiKeyMgmtRouter());

// 过期锁巡检：每 60s 扫一次，status=2→1 并清锁
const sweepTimer = setInterval(() => {
  sweepExpiredLocks()
    .then((n) => {
      if (n > 0) console.log(`[annotation] 巡检清理 ${n} 个过期锁`);
    })
    .catch(() => {
      /* ignore */
    });
}, 60_000);

const mlSweepTimer = setInterval(() => {
  try {
    const n = sweepMlLeases();
    if (n > 0) console.log(`[ml] 已恢复 ${n} 个租约过期任务`);
  } catch (error) {
    console.error('[ml] 租约巡检失败:', error);
  }
}, 30_000);

// 过期会话清扫（每 10 分钟）：sessions 表的过期 token 只有被再次携带时才逐条删除，
// 不主动清理会随登录次数无限增长。
const sessionPurgeTimer = setInterval(() => {
  try {
    const n = purgeExpiredSessions();
    if (n > 0) console.log(`[auth] 已清理 ${n} 个过期会话`);
  } catch (error) {
    console.error('[auth] 会话清扫失败:', error);
  }
}, 10 * 60_000);

// 生产：可选静态托管前端产物（默认关，由 Nginx 托管；开发/单进程直连时设 SERVE_STATIC=true）
if (process.env.SERVE_STATIC === 'true') {
  const dist = path.resolve(process.cwd(), 'dist');
  app.use(express.static(dist));
  console.log(`[api] 静态托管已开启: ${dist}`);
}

// 启动期认证初始化（生产拒绝弱口令/默认账户；开发按 ALLOW_DEV_SEED_USERS / SEED_USER 初始化）。
await bootstrapAuth();

const server = app.listen(PORT, HOST, () => console.log(`[api] listening on ${HOST}:${PORT}`));
server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') {
    console.error(
      `[api] 端口 ${PORT} 已被占用。请释放该端口，或用 PORT=<其它端口> npm start 指定别的端口。`,
    );
  } else {
    console.error('[api] 监听异常:', e);
  }
  process.exit(1);
});

// 优雅关闭：SIGTERM/SIGINT（PM2 reload / 重启）→ 停 HTTP → 等队列排空 → 关库
const shutdown = async (sig: string) => {
  console.log(`[api] 收到 ${sig}，开始优雅关闭...`);
  clearInterval(sweepTimer);
  clearInterval(mlSweepTimer);
  clearInterval(sessionPurgeTimer);
  server.close(() => console.log('[api] HTTP 已关闭'));
  try {
    await flush();
    console.log('[api] 写入队列已排空');
  } catch {
    /* ignore */
  }
  try {
    closeDb();
    console.log('[api] SQLite 已关闭');
  } catch {
    /* ignore */
  }
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// 兜底防线：Express 4 不捕获异步 handler 的 reject，任何漏网的未处理拒绝
// 在 Node ≥15 默认策略下会直接退出进程（300+ 并发下不可接受）。
// 记录后吞掉，让对应请求超时/断开而不是整个服务崩溃（已知异步路由均已加 try/catch）。
process.on('unhandledRejection', (reason) => {
  console.error('[api] unhandledRejection（已拦截，服务继续运行）:', reason);
});
