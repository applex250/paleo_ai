// 地震相 API 路由（地震相功能 docs/seismic-facies-plan.md §6）。
// 剖面/切片/任意测线：小端 int16 二进制 + X-* 自描述头（协议移植自 PaleolithoSystem
// _to_int16_response——amplitude = int16 × X-Scale，前端按 X-Signed 选灰阶映射）。
// 标注 CRUD：手写严格校验（词表/必填/ROI 不相交），写走 enqueue 单写者队列。
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { enqueue } from './queue';
import { DATA_DIR, formatBytes } from './util';
import { resolveProjectScope, toDanjingAccessScope, type DanjingAccessScope } from './authz';
import {
  cachedPrepare,
  deleteSeismicImageReg,
  findFileDatasetScoped,
  getSeismicAnnotation,
  getSeismicCube,
  getSeismicImageReg,
  failSeismicCube,
  finishSeismicCube,
  insertSeismicCube,
  listDizhenOverview,
  listFileDatasets,
  listSeismicAnnotations,
  registerCubeCacheCloser,
  updateDizhenAnnoStatus,
  updateSeismicCubeProgress,
  upsertSeismicImageReg,
} from './db';
import { CubeReader, SegyError, cubeMetaReady } from './segyCore';
import { computeAttr, isAttrName } from './seismicAttr';
import { runKmeans, runParse, type KmeansSpec } from './seismicCube';
import { buildSectionSegy } from './segyWrite';
import { sendZipDownload } from './zipDownload';
import type { ZipSource } from './zipWrite';
import { pairSliceExports } from './sliceExports';
import { checkSeismicFacets } from '../shared/seismicFacets';
import { isImageExt, validateImageRegistration, type ImageRegistration } from '../shared/seismicImage';

type Section2D = { data: Float32Array; rows: number; cols: number };

// ---- 共用工具 ----

const CACHE_ROOT = path.join(DATA_DIR, 'seismic-cache');
const SEGY_EXTS = new Set(['sgy', 'segy', 'seg']);
// 剖面图片（PNG/JPG）：不经 SEG-Y 解析，直接原图渲染 + 二维剖面配准
const IMG_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };

/** 体读取器进程级缓存（sha1 → reader）；解析中的文件由 activeParses 防并发。
 *  LRU 上限：reader 持有打开的 cube 文件 fd。Windows 不允许删除被占用的文件——
 *  无上限缓存会让地震数据删除时的缓存目录清理（rmSync）静默失败，缓存永久残留；
 *  超上限淘汰最久未用的 reader（关闭 fd）。 */
const READERS_LRU_MAX = 8;
const readers = new Map<string, CubeReader>(); // 插入序即 LRU 序
const activeParses = new Set<string>();

const closeCubeReader = (sha1: string): void => {
  const r = readers.get(sha1);
  if (!r) return;
  readers.delete(sha1);
  try {
    r.close();
  } catch {
    /* fd 已关闭则忽略 */
  }
};

const getReader = (sha1: string): CubeReader => {
  let r = readers.get(sha1);
  if (r) {
    // 触碰 LRU（移到队尾）
    readers.delete(sha1);
    readers.set(sha1, r);
    return r;
  }
  r = new CubeReader(path.join(CACHE_ROOT, sha1));
  readers.set(sha1, r);
  while (readers.size > READERS_LRU_MAX) {
    const oldest = readers.keys().next().value as string | undefined;
    if (oldest == null) break;
    closeCubeReader(oldest);
  }
  return r;
};

// db.ts 删除地震数据时先释放对应 reader 的 fd，再 rmSync 缓存目录
//（注册式回调，避免 db ↔ seismic 运行时循环依赖）。
registerCubeCacheCloser(closeCubeReader);

interface ScopedFile {
  fileName: string;
  filePath: string;
  scope: DanjingAccessScope;
}

/** 校验数据集可见性（file_dataset scoped）并返回磁盘路径；不可见 → null（→404 隐藏存在性）。 */
const scopedDizhenFile = (name: string, userId: number): ScopedFile | null => {
  const safe = path.basename(String(name ?? ''));
  const scope = toDanjingAccessScope(resolveProjectScope(userId));
  const found = findFileDatasetScoped('dizhen', safe, scope);
  if (!found) return null;
  return { fileName: found, filePath: path.join(DATA_DIR, 'dizhen', found), scope };
};

const percentile = (data: Float32Array, pct: number): number => {
  const abs = new Float32Array(data.length);
  for (let i = 0; i < data.length; i++) abs[i] = Math.abs(data[i]);
  abs.sort();
  if (abs.length === 0) return 0;
  return abs[Math.min(abs.length - 1, Math.floor((pct / 100) * (abs.length - 1)))];
};

/** %g 风格数字（6 位有效数字，去尾零）——响应头里的轴值/线号格式。 */
const g = (v: number): string => String(Number(v.toPrecision(6)));

/** HTTP 头仅限 latin-1：中文（X-Meta 建议词等）必须 \u 转义。 */
const asciiJson = (s: string): string =>
  s.replace(/[\u0080-\uFFFF]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** W2 线协议：小端 int16，真实值 = raw × X-Scale；signed=0 时值域 0..32000。 */
const sendInt16 = (
  res: express.Response,
  section: Section2D,
  headers: Record<string, string>,
  signed: boolean,
  fixedScale?: number,
): void => {
  let clip = fixedScale ?? percentile(section.data, 99);
  if (!Number.isFinite(clip) || clip === 0) clip = 1; // 全零/异常剖面守护
  const scale = clip / 32000;
  const n = section.rows * section.cols;
  const buf = Buffer.alloc(n * 2);
  const i16 = new Int16Array(buf.buffer, buf.byteOffset, n);
  const lim = signed ? 32000 : 0;
  for (let i = 0; i < n; i++) {
    let v = section.data[i] / scale;
    if (!Number.isFinite(v)) v = 0;
    if (signed) i16[i] = v > 32000 ? 32000 : v < -32000 ? -32000 : v;
    else i16[i] = v > 32000 ? 32000 : v < lim ? lim : v;
  }
  res.set({
    'X-Rows': String(section.rows),
    'X-Cols': String(section.cols),
    'X-Scale': scale.toPrecision(6),
    'Access-Control-Expose-Headers': '*',
    ...headers,
  });
  res.status(200).send(buf);
};

const sectionError = (res: express.Response, e: unknown): express.Response => {
  const msg = e instanceof Error ? e.message : String(e);
  return res.status(404).json({ error: msg });
};

/** 解析参数里的剖面选择（il= 或 xl=，恰好一个）。 */
const parseIlXl = (
  req: express.Request,
): { kind: 'il' | 'xl'; pos: number } | { error: string } => {
  const il = req.query.il as string | undefined;
  const xl = req.query.xl as string | undefined;
  if ((il == null) === (xl == null)) return { error: '需要且仅需要 il= 或 xl= 之一' };
  const raw = il ?? xl;
  const pos = Number(raw);
  if (!Number.isFinite(pos) || !Number.isInteger(pos)) return { error: `${il != null ? 'il' : 'xl'} 必须是整数` };
  return { kind: il != null ? 'il' : 'xl', pos };
};

/** 解析 points=il,xl;il,xl 折线参数。 */
const parsePoints = (raw: unknown): Array<[number, number]> | { error: string } => {
  if (typeof raw !== 'string' || !raw.trim()) return { error: '缺少 points 参数' };
  const pts: Array<[number, number]> = [];
  try {
    for (const part of raw.split(';')) {
      if (!part.trim()) continue;
      const [a, b] = part.split(',').map(Number);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return { error: 'points 格式错误' };
      pts.push([a, b]);
    }
  } catch {
    return { error: 'points 格式错误' };
  }
  if (pts.length < 2) return { error: '至少两个路径点' };
  return pts;
};

// ---- 标注校验（手写严格校验，风格同 annotation.ts）----

type Pt = [number, number];

export const KIND_MIN_PTS: Record<string, number> = { point: 1, line: 2, polygon: 3, roi: 2 };
export const KIND_MAX_PTS: Record<string, number> = { point: 1, line: 500, polygon: 500, roi: 2 };
export const CERTAINTY = ['确定', '较确定', '存疑'];

export const parsePts = (v: unknown, kind: string): { ok: true; pts: Pt[] } | { ok: false; error: string } => {
  if (!Array.isArray(v)) return { ok: false, error: 'pts 必须是数组' };
  if (v.length < KIND_MIN_PTS[kind]) {
    return { ok: false, error: `${kind} 至少 ${KIND_MIN_PTS[kind]} 个点` };
  }
  if (v.length > KIND_MAX_PTS[kind]) return { ok: false, error: `点数超上限 ${KIND_MAX_PTS[kind]}` };
  const pts: Pt[] = [];
  for (const p of v) {
    if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) {
      return { ok: false, error: '每个点必须是 [x, y] 数字对' };
    }
  }
  for (const p of v) pts.push([Number(p[0]), Number(p[1])]);
  return { ok: true, pts };
};

interface SectionSel {
  kind: 'il' | 'xl' | 'path';
  pos?: number;
  points?: Array<[number, number]>;
}

export const sectionKey = (s: SectionSel): string =>
  s.kind === 'path' ? `path:${JSON.stringify(s.points)}` : `${s.kind}:${s.pos}`;

export const parseSectionSel = (v: unknown): { ok: true; sel: SectionSel } | { ok: false; error: string } => {
  if (typeof v !== 'object' || v == null || Array.isArray(v)) return { ok: false, error: 'section 必须是对象' };
  const s = v as Record<string, unknown>;
  if (s.kind === 'il' || s.kind === 'xl') {
    const pos = Number(s.pos);
    if (!Number.isFinite(pos) || !Number.isInteger(pos)) return { ok: false, error: 'pos 必须是整数' };
    return { ok: true, sel: { kind: s.kind, pos } };
  }
  if (s.kind === 'path') {
    if (!Array.isArray(s.points) || s.points.length < 2) {
      return { ok: false, error: 'path 剖面至少两个路径点' };
    }
    const points: Array<[number, number]> = [];
    for (const p of s.points) {
      if (!Array.isArray(p) || p.length !== 2 || !Number.isFinite(Number(p[0])) || !Number.isFinite(Number(p[1]))) {
        return { ok: false, error: '路径点必须是 [il, xl] 数字对' };
      }
      points.push([Number(p[0]), Number(p[1])]);
    }
    return { ok: true, sel: { kind: 'path', points } };
  }
  return { ok: false, error: 'section.kind 必须是 il | xl | path' };
};

/** 同剖面完备区矩形不得相交（移植源项目 _check_roi_no_overlap）。 */
export const roiOverlaps = (a: Pt[], b: Pt[]): boolean => {
  const norm = (p: Pt[]): [number, number, number, number] => [
    Math.min(p[0][0], p[1][0]),
    Math.max(p[0][0], p[1][0]),
    Math.min(p[0][1], p[1][1]),
    Math.max(p[0][1], p[1][1]),
  ];
  const [ax0, ax1, ay0, ay1] = norm(a);
  const [bx0, bx1, by0, by1] = norm(b);
  return ax0 < bx1 && bx0 < ax1 && ay0 < by1 && by0 < ay1;
};

export const checkRoiNoOverlap = (filename: string, sel: SectionSel, pts: Pt[], excludeId?: number): string | null => {
  const key = sectionKey(sel);
  for (const row of listSeismicAnnotations(filename)) {
    if (row.kind !== 'roi' || row.id === excludeId) continue;
    let rowSel: SectionSel;
    try {
      rowSel = JSON.parse(row.section);
    } catch {
      continue;
    }
    if (sectionKey(rowSel) !== key) continue;
    let rowPts: Pt[];
    try {
      rowPts = JSON.parse(row.geometry);
    } catch {
      continue;
    }
    if (roiOverlaps(pts, rowPts)) {
      return `完备区与已有 #${row.id} 相交（同一剖面的完备区不得重叠）`;
    }
  }
  return null;
};

// ---- 路由 ----

export const seismicRouter = (): express.Router => {
  const router = express.Router();
  router.use(express.json({ limit: '2mb' }));

  // GET /overview?project= —— 数据标注页·地震数据页签单请求载荷：
  // 文件元数据 + anno_status（0/1/2/3 对齐单井状态机）+ cube 解析状态 + 标注统计。
  // project 可选：全局项目选择器选定后按项目过滤。
  router.get('/overview', (req, res) => {
    const scope = toDanjingAccessScope(resolveProjectScope(req.user!.id));
    const projectRaw = String(req.query.project ?? '').trim();
    const rows = listDizhenOverview(scope, projectRaw || undefined);
    const out = rows.map((r) => {
      const cubeRow = getSeismicCube(r.filename);
      const annos = listSeismicAnnotations(r.filename);
      const confirmed = annos.filter((a) => a.status === 'confirmed').length;
      const ext = r.filename.includes('.')
        ? (r.filename.split('.').pop() as string).toLowerCase()
        : '';
      // 剖面图片：format=image，附配准状态（未配准则前端进工作台引导配准）
      const regRow = isImageExt(ext) ? getSeismicImageReg(r.filename) : null;
      let regParsed: ImageRegistration | null = null;
      if (regRow) {
        try {
          regParsed = JSON.parse(regRow.reg) as ImageRegistration;
        } catch {
          regParsed = null;
        }
      }
      return {
        filename: r.filename,
        name: r.filename.replace(/\.[^.]+$/, ''),
        ext,
        sizeText: formatBytes(r.sizeBytes || 0),
        date: r.createdAt,
        project: r.project ?? undefined,
        annoStatus: r.annoStatus ?? 0,
        format: isImageExt(ext) ? ('image' as const) : ('segy' as const),
        registered: isImageExt(ext) ? regParsed != null : undefined,
        regInfo: regParsed ? { kind: regParsed.kind, pos: regParsed.pos } : undefined,
        cube: !cubeRow
          ? { status: 'none' as const, progress: 0, error: null }
          : {
              status: cubeRow.status,
              progress: cubeRow.status === 'parsing' ? cubeRow.progress : cubeRow.status === 'ready' ? 1 : 0,
              error: cubeRow.error,
            },
        annoCounts: { total: annos.length, confirmed, draft: annos.length - confirmed },
      };
    });
    return res.json({ files: out });
  });

  // PATCH /anno-status {name, status} —— 标注状态流转：进入标注→2，退出→1，完成→3。
  router.patch('/anno-status', async (req, res) => {
    const name = String((req.body as Record<string, unknown>)?.name ?? '');
    const status = Number((req.body as Record<string, unknown>)?.status);
    if (![1, 2, 3].includes(status)) {
      return res.status(400).json({ error: 'status 必须是 1|2|3' });
    }
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    await enqueue(() => updateDizhenAnnoStatus(file.fileName, status));
    return res.json({ ok: true });
  });

  // GET /cubes?name= —— 解析状态轮询（parsing 进度 / ready 元数据 / error 原因）
  router.get('/cubes', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row) return res.json({ status: 'none' as const });
    return res.json({
      status: row.status,
      progress: row.status === 'parsing' ? row.progress : row.status === 'ready' ? 1 : 0,
      meta: row.status === 'ready' ? JSON.parse(row.meta ?? '{}') : null,
      error: row.error,
    });
  });

  // POST /cubes {name} —— 触发（或复用）SEG-Y 解析；异步执行，前端轮询状态
  router.post('/cubes', async (req, res) => {
    const name = String(req.body?.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const ext = file.fileName.includes('.')
      ? (file.fileName.split('.').pop() as string).toLowerCase()
      : '';
    if (!SEGY_EXTS.has(ext)) {
      return res.status(400).json({ error: '仅支持 .sgy / .segy / .seg 文件' });
    }
    if (!fs.existsSync(file.filePath)) return res.status(404).json({ error: '文件不存在' });

    const existing = getSeismicCube(file.fileName);
    if (existing?.status === 'parsing') {
      return res.json({ ok: true, status: 'parsing', progress: existing.progress });
    }
    if (
      existing?.status === 'ready' &&
      existing.sha1 &&
      cubeMetaReady(path.join(CACHE_ROOT, existing.sha1))
    ) {
      return res.json({ ok: true, status: 'ready' });
    }
    if (activeParses.has(file.fileName)) {
      return res.json({ ok: true, status: 'parsing' });
    }

    const project = projectOf(file);
    await enqueue(() => {
      insertSeismicCube(file.fileName, project, req.user!.id);
    });
    activeParses.add(file.fileName);
    // 异步执行：立即返回 parsing，前端轮询 GET /cubes
    void (async () => {
      let lastProgress = 0;
      try {
        const done = await runParse(file.filePath, CACHE_ROOT, (frac) => {
          if (frac - lastProgress >= 0.05 || frac >= 1) {
            lastProgress = frac;
            try {
              enqueue(() => updateSeismicCubeProgress(file.fileName, frac));
            } catch { /* 进度写失败忽略 */ }
          }
        });
        await enqueue(() => finishSeismicCube(file.fileName, done.sha1, done.meta));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        try {
          await enqueue(() => failSeismicCube(file.fileName, msg));
        } catch { /* 忽略 */ }
      } finally {
        activeParses.delete(file.fileName);
      }
    })();
    return res.json({ ok: true, status: 'parsing' });
  });

  // ---- 剖面图片（PNG/JPG）+ 二维剖面配准（图片导入功能）----

  // GET /img?name= —— 原图内联输出（<img> 直连；cookie 鉴权）。仅放行 png/jpg/jpeg。
  router.get('/img', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const ext = file.fileName.includes('.')
      ? (file.fileName.split('.').pop() as string).toLowerCase()
      : '';
    const mime = IMG_MIME[ext];
    if (!mime) return res.status(400).json({ error: '仅支持 .png / .jpg / .jpeg 图片' });
    if (!fs.existsSync(file.filePath) || !fs.statSync(file.filePath).isFile()) {
      return res.status(404).json({ error: '文件不存在' });
    }
    const st = fs.statSync(file.filePath);
    res.set({ 'Content-Type': mime, 'Content-Length': String(st.size) });
    fs.createReadStream(file.filePath).pipe(res);
  });

  // GET /registration?name= —— 取配准（无则 reg=null，前端进引导配准流程）
  router.get('/registration', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicImageReg(file.fileName);
    if (!row) return res.json({ reg: null });
    try {
      return res.json({ reg: JSON.parse(row.reg) as ImageRegistration });
    } catch {
      return res.status(500).json({ error: '配准数据损坏' });
    }
  });

  // PUT /registration {name, kind, pos, imgW, imgH, pts} —— 配准确认落库。
  // 服务端用与前端同一份共享校验重算（恰好 2/4 点、标定点对角、裁切范围；轴向递增/递减均可），
  // 防绕过；重复提交 = 覆盖（重新配准）。
  router.put('/registration', async (req, res) => {
    const body = req.body as Record<string, unknown> | null;
    const name = String(body?.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const ext = file.fileName.includes('.')
      ? (file.fileName.split('.').pop() as string).toLowerCase()
      : '';
    if (!isImageExt(ext)) return res.status(400).json({ error: '仅图片格式支持配准' });
    const v = validateImageRegistration({
      kind: body?.kind,
      pos: body?.pos,
      imgW: body?.imgW,
      imgH: body?.imgH,
      pts: body?.pts,
    });
    if (!v.ok) return res.status(400).json({ error: v.error });
    const proj = projectOf(file);
    await enqueue(() => {
      upsertSeismicImageReg(file.fileName, v.reg.kind, v.reg.pos, v.reg, proj, req.user!.id);
    });
    return res.json({ ok: true, reg: v.reg });
  });

  // DELETE /registration?name= —— 清除配准（重新配准前的手动清理；级联删除另有 db 钩子）
  router.delete('/registration', async (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    await enqueue(() => deleteSeismicImageReg(file.fileName));
    return res.json({ ok: true });
  });

  // ---- 切片数据：标注导出对（PNG + GeoJSON mask）列表 ----

  // GET /exports?project= —— qiepian 分类下 png+json 成对的导出记录，附 JSON 元数据
  //（来源/剖面/尺寸/标注统计）。上传/下载/删除复用 /api/datasets/qiepian 通用路由。
  router.get('/exports', (req, res) => {
    const scope = toDanjingAccessScope(resolveProjectScope(req.user!.id));
    const projectRaw = String(req.query.project ?? '').trim();
    const rows = listFileDatasets('qiepian', scope, projectRaw || undefined);
    const dir = path.join(DATA_DIR, 'qiepian');
    const pairs = pairSliceExports(
      rows.map((r) => ({
        filename: r.filename,
        project: r.project,
        sizeBytes: r.sizeBytes ?? 0,
        date: r.date,
      })),
      (fn) => JSON.parse(fs.readFileSync(path.join(dir, path.basename(fn)), 'utf8')) as unknown,
    );
    return res.json({ pairs });
  });

  // POST /exports/zip {names: [结果基名]} —— 多选结果打包下载：
  // 每条结果一个文件夹（<基名>/<基名>.png、.json、存在则 .sgy）；ZIP store 流式输出，
  // 不把整个压缩包/大文件载入内存。逐文件按 qiepian 的 scope 校验，文件缺失/无权返回明确错误。
  const BATCH_EXPORT_MAX_GROUPS = 200;
  router.post('/exports/zip', async (req, res) => {
    const body = req.body as { names?: unknown } | null;
    const raw = body?.names;
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ error: '请选择要导出的标注结果' });
    }
    if (raw.length > BATCH_EXPORT_MAX_GROUPS) {
      return res.status(400).json({ error: `一次最多导出 ${BATCH_EXPORT_MAX_GROUPS} 条结果，请分批选择` });
    }
    const names: string[] = [];
    for (const v of raw) {
      if (typeof v !== 'string') return res.status(400).json({ error: '结果名称格式错误' });
      const n = v.trim();
      if (
        !n ||
        n.length > 240 ||
        n !== path.basename(n) ||
        n.includes('..') ||
        n.includes('/') ||
        n.includes('\\') ||
        n.includes('\0')
      ) {
        return res.status(400).json({ error: '结果名称格式错误' });
      }
      if (!names.includes(n)) names.push(n);
    }
    if (names.length === 0) return res.status(400).json({ error: '请选择要导出的标注结果' });

    const dir = path.join(DATA_DIR, 'qiepian');
    const scope = toDanjingAccessScope(resolveProjectScope(req.user!.id));
    const sources: ZipSource[] = [];
    for (const base of names) {
      for (const [ext, required] of [
        ['.png', true],
        ['.json', true],
        ['.sgy', false],
      ] as const) {
        const filename = `${base}${ext}`;
        const found = findFileDatasetScoped('qiepian', filename, scope);
        if (!found) {
          if (required) return res.status(404).json({ error: '部分结果不存在或无权访问' });
          continue;
        }
        const safe = path.basename(found);
        if (!safe || safe !== found || safe.includes('..')) {
          return res.status(400).json({ error: '非法结果文件名' });
        }
        const fp = path.join(dir, safe);
        if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) {
          return res.status(404).json({ error: `结果文件不存在：${safe}` });
        }
        sources.push({ name: `${base}/${filename}`, filePath: fp });
      }
    }

    const pad = (n: number): string => String(n).padStart(2, '0');
    const d = new Date();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const zipName = `seismic-annotation-results-${stamp}.zip`;
    await sendZipDownload(res, sources, { zipName, count: names.length });
  });

  // GET /info?name= —— 几何信息（三维视图初始化）
  router.get('/info', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') {
      return res.status(409).json({ error: '尚未解析完成，请先触发解析并等待 ready' });
    }
    const meta = JSON.parse(row.meta ?? '{}');
    const ilines = meta.ilines as number[];
    const xlines = meta.xlines as number[];
    const samplesMs = meta.samplesMs as number[];
    return res.json({
      ilines: [ilines[0], ilines[ilines.length - 1]],
      xlines: [xlines[0], xlines[xlines.length - 1]],
      n_samples: samplesMs.length,
      t_range_ms: [samplesMs[0], samplesMs[samplesMs.length - 1]],
      dt_ms: meta.dtMs,
      scatter: Boolean(meta.scatter),
      n_traces: meta.nTraces,
      format: meta.formatName,
      // 单测线二维：有 Inline/Crossline 时 nIl 或 nXl 为 1；无道头回退时 traceOrdered=true
      dimension: (meta.dimension ?? (meta.nIl === 1 || meta.nXl === 1 ? '2d' : '3d')) as '2d' | '3d',
      traceOrdered: Boolean(meta.traceOrdered),
    });
  });

  // GET /section.bin?name=&il=|&xl=&attr=&fixed=
  router.get('/section.bin', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') return res.status(409).json({ error: '尚未解析完成' });
    const attr = String(req.query.attr ?? 'raw');
    if (!isAttrName(attr)) return res.status(400).json({ error: `attr 必须是 raw|amp|freq|phase|cont|bwid|energy|sweet|lnfreq` });
    const sel = parseIlXl(req);
    if ('error' in sel) return res.status(400).json({ error: sel.error });
    const fixed = req.query.fixed === '1';
    if (fixed && attr !== 'raw') return res.status(400).json({ error: 'fixed=1 仅支持 attr=raw' });
    try {
      const reader = getReader(row.sha1);
      let section: Section2D;
      let axis0: number;
      let axis1: number;
      if (sel.kind === 'il') {
        section = reader.inlineSection(sel.pos);
        axis0 = reader.meta.xlines[0];
        axis1 = reader.meta.xlines[reader.meta.xlines.length - 1];
      } else {
        section = reader.xlineSection(sel.pos);
        axis0 = reader.meta.ilines[0];
        axis1 = reader.meta.ilines[reader.meta.ilines.length - 1];
      }
      const out = computeAttr(section, attr, reader.meta.dtMs);
      const t0 = reader.meta.samplesMs[0];
      const t1 = reader.meta.samplesMs[reader.meta.samplesMs.length - 1];
      return sendInt16(
        res,
        { data: out.data, rows: section.rows, cols: section.cols },
        {
          'X-Kind': sel.kind,
          'X-Pos': String(sel.pos),
          'X-Attr': attr,
          'X-Signed': out.signed ? '1' : '0',
          // 无 Inline/Crossline 道头的二维单测线：横向是道号，导出 JSON 也按此语义
          'X-Trace-Ordered': reader.meta.traceOrdered ? '1' : '0',
          'X-Trace-Axis': `${axis0},${axis1}`,
          'X-Time-Axis': `${g(t0)},${g(t1)}`,
        },
        out.signed,
        fixed ? reader.globalClip(99) : undefined,
      );
    } catch (e) {
      if (e instanceof SegyError) return sectionError(res, e);
      throw e;
    }
  });

  // GET /timeslice.bin?name=&tMs=&fixed=
  router.get('/timeslice.bin', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') return res.status(409).json({ error: '尚未解析完成' });
    const tMs = Number(req.query.tMs ?? req.query.t_ms);
    if (!Number.isFinite(tMs)) return res.status(400).json({ error: '缺少 tMs 参数' });
    const fixed = req.query.fixed === '1';
    try {
      const reader = getReader(row.sha1);
      const { section, actualMs } = reader.timeSlice(tMs);
      const { ilines, xlines } = reader.meta;
      return sendInt16(
        res,
        section,
        {
          'X-Kind': 'timeslice',
          'X-T-Ms': g(actualMs),
          'X-Il-Axis': `${ilines[0]},${ilines[ilines.length - 1]}`,
          'X-Xl-Axis': `${xlines[0]},${xlines[xlines.length - 1]}`,
        },
        true,
        fixed ? reader.globalClip(99) : undefined,
      );
    } catch (e) {
      if (e instanceof SegyError) return sectionError(res, e);
      throw e;
    }
  });

  // GET /path_section.bin?name=&points=il,xl;…&attr=
  router.get('/path_section.bin', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') return res.status(409).json({ error: '尚未解析完成' });
    const attr = String(req.query.attr ?? 'raw');
    if (!isAttrName(attr)) return res.status(400).json({ error: 'attr 不合法' });
    const pts = parsePoints(req.query.points);
    if ('error' in pts) return res.status(400).json({ error: pts.error });
    try {
      const reader = getReader(row.sha1);
      const { section, cols } = reader.pathSection(pts);
      const out = computeAttr(section, attr, reader.meta.dtMs);
      const t0 = reader.meta.samplesMs[0];
      const t1 = reader.meta.samplesMs[reader.meta.samplesMs.length - 1];
      return sendInt16(
        res,
        { data: out.data, rows: section.rows, cols: section.cols },
        {
          'X-Kind': 'path',
          'X-Attr': attr,
          'X-Signed': out.signed ? '1' : '0',
          'X-Sampling': 'bilinear',
          'X-Cols-Il': cols.map((c) => g(c[0])).join(','),
          'X-Cols-Xl': cols.map((c) => g(c[1])).join(','),
          'X-Trace-Axis': `0,${section.cols - 1}`,
          'X-Time-Axis': `${g(t0)},${g(t1)}`,
        },
        out.signed,
      );
    } catch (e) {
      if (e instanceof SegyError) return sectionError(res, e);
      throw e;
    }
  });

  // ---- 2D 剖面 SEG-Y 导出（原始振幅 raw；单卷 2D 剖面，不是整个数据体）----
  // 供工作台「导出标注数据」随 PNG/JSON 一起写入 qiepian（.sgy 伴生文件）。
  type SegySelection =
    | { kind: 'il' | 'xl'; pos: number }
    | { kind: 'path'; points: Array<[number, number]> };
  const serveSectionSegy = (
    req: express.Request,
    res: express.Response,
    sel: SegySelection,
  ): void => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) {
      res.status(404).json({ error: '文件不存在' });
      return;
    }
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') {
      res.status(409).json({ error: '尚未解析完成' });
      return;
    }
    try {
      const reader = getReader(row.sha1);
      const buf = buildSectionSegy(reader, sel, file.fileName);
      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
        'X-Segy-Format': 'rev1-ibm-float',
      });
      res.status(200).send(buf);
    } catch (e) {
      if (e instanceof SegyError) {
        sectionError(res, e);
        return;
      }
      throw e;
    }
  };

  // GET /section.sgy?name=&il=|xl= —— 原始 inline / crossline 剖面 SEG-Y
  router.get('/section.sgy', (req, res) => {
    const sel = parseIlXl(req);
    if ('error' in sel) {
      res.status(400).json({ error: sel.error });
      return;
    }
    serveSectionSegy(req, res, sel);
  });

  // GET /path_section.sgy?name=&points=il,xl;… —— 任意测线剖面 SEG-Y
  router.get('/path_section.sgy', (req, res) => {
    const pts = parsePoints(req.query.points);
    if ('error' in pts) {
      res.status(400).json({ error: pts.error });
      return;
    }
    serveSectionSegy(req, res, { kind: 'path', points: pts });
  });

  // GET /kmeans.bin?name=&il=|&xl=|&points=&k=&seed= —— uint8 标签 + X-Meta 统计/建议词
  router.get('/kmeans.bin', async (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const row = getSeismicCube(file.fileName);
    if (!row || row.status !== 'ready') return res.status(409).json({ error: '尚未解析完成' });
    const k = Number(req.query.k ?? 5);
    if (!Number.isInteger(k) || k < 2 || k > 10) return res.status(400).json({ error: 'k 必须是 2..10 的整数' });
    const seed = Number(req.query.seed ?? 0) || 0;
    let spec: KmeansSpec;
    if (req.query.points != null) {
      const pts = parsePoints(req.query.points);
      if ('error' in pts) return res.status(400).json({ error: pts.error });
      spec = { kind: 'path', points: pts };
    } else {
      const sel = parseIlXl(req);
      if ('error' in sel) return res.status(400).json({ error: sel.error });
      spec = { kind: sel.kind, pos: sel.pos };
    }
    try {
      const outcome = await runKmeans(path.join(CACHE_ROOT, row.sha1), spec, k, seed);
      res.set({
        'X-Rows': String(outcome.rows),
        'X-Cols': String(outcome.cols),
        'X-K': String(k),
        'X-Meta': asciiJson(JSON.stringify(outcome.stats)),
        'Access-Control-Expose-Headers': '*',
      });
      return res.status(200).send(Buffer.from(outcome.labels));
    } catch (e) {
      return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // ---- 标注 CRUD ----

  // GET /annotations?name=
  router.get('/annotations', (req, res) => {
    const name = String(req.query.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const rows = listSeismicAnnotations(file.fileName).map((r) => ({
      id: r.id,
      filename: r.filename,
      kind: r.kind,
      section: JSON.parse(r.section),
      pts: JSON.parse(r.geometry),
      sf: r.sf ? JSON.parse(r.sf) : null,
      confidence: r.confidence,
      certainty: r.certainty,
      status: r.status,
      description: r.description,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    return res.json(rows);
  });

  // POST /annotations —— 新建（status 默认 draft；confirmed 需把握度）
  router.post('/annotations', async (req, res) => {
    const body = req.body as Record<string, unknown> | null;
    const name = String(body?.name ?? '');
    const file = scopedDizhenFile(name, req.user!.id);
    if (!file) return res.status(404).json({ error: '文件不存在' });
    const kind = String(body?.kind ?? '');
    if (!(kind in KIND_MIN_PTS)) return res.status(400).json({ error: 'kind 必须是 point|line|polygon|roi' });
    const selRes = parseSectionSel(body?.section);
    if (!selRes.ok) return res.status(400).json({ error: selRes.error });
    const ptsRes = parsePts(body?.pts, kind);
    if (!ptsRes.ok) return res.status(400).json({ error: ptsRes.error });

    // 观察属性：roi 无需；其余必填三项 + 词表
    let sfValue: Record<string, string> = {};
    if (kind !== 'roi') {
      const sfRes = checkSeismicFacets(body?.sf, true);
      if (!sfRes.ok) return res.status(400).json({ error: sfRes.error });
      sfValue = sfRes.value;
    }
    const certainty = body?.certainty == null ? null : String(body.certainty);
    if (certainty != null && !CERTAINTY.includes(certainty)) {
      return res.status(400).json({ error: '把握度必须是 确定|较确定|存疑' });
    }
    const status = body?.status == null ? 'draft' : String(body.status);
    if (status !== 'draft' && status !== 'confirmed') {
      return res.status(400).json({ error: 'status 必须是 draft|confirmed' });
    }
    if (status === 'confirmed' && certainty == null) {
      return res.status(400).json({ error: '确认前必须填写把握度' });
    }
    const confidence = body?.confidence == null ? null : Number(body.confidence);
    if (confidence != null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      return res.status(400).json({ error: 'confidence 必须在 0..1' });
    }
    const description = body?.description == null ? null : String(body.description).slice(0, 2000);
    if (kind === 'roi') {
      const overlap = checkRoiNoOverlap(file.fileName, selRes.sel, ptsRes.pts);
      if (overlap) return res.status(400).json({ error: overlap });
    }

    const proj = projectOf(file);
    const id = await enqueue(() =>
      Number(
        cachedPrepare(
          `INSERT INTO seismic_annotations
           (filename, kind, section, geometry, sf, confidence, certainty, status, description, project, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          file.fileName,
          kind,
          JSON.stringify(selRes.sel),
          JSON.stringify(ptsRes.pts),
          kind === 'roi' ? null : JSON.stringify(sfValue),
          confidence,
          certainty,
          status,
          description,
          proj,
          req.user!.id,
          new Date().toISOString(),
        ).lastInsertRowid,
      ),
    );
    return res.status(201).json({ ok: true, id });
  });

  // PATCH /annotations/:id —— 部分更新（确认前把握度必填；roi 改点重查相交）
  router.patch('/annotations/:id', async (req, res) => {
    const idRaw = req.params.id;
    if (!/^\d+$/.test(idRaw)) return res.status(400).json({ error: 'invalid id' });
    const id = Number(idRaw);
    const row = getSeismicAnnotation(id);
    if (!row) return res.status(404).json({ error: '标注不存在' });
    const file = scopedDizhenFile(row.filename, req.user!.id);
    if (!file) return res.status(404).json({ error: '标注不存在' });

    const body = req.body as Record<string, unknown> | null;
    let sel: SectionSel;
    try {
      sel = JSON.parse(row.section);
    } catch {
      return res.status(500).json({ error: '标注数据损坏' });
    }
    let pts: Pt[];
    try {
      pts = JSON.parse(row.geometry);
    } catch {
      return res.status(500).json({ error: '标注数据损坏' });
    }
    if (body?.pts != null) {
      const ptsRes = parsePts(body.pts, row.kind);
      if (!ptsRes.ok) return res.status(400).json({ error: ptsRes.error });
      pts = ptsRes.pts;
    }

    let sfValue: Record<string, string> | null = null;
    if (body?.sf !== undefined) {
      if (row.kind === 'roi') {
        return res.status(400).json({ error: '完备区不携带观察属性' });
      }
      const sfRes = checkSeismicFacets(body.sf, true);
      if (!sfRes.ok) return res.status(400).json({ error: sfRes.error });
      sfValue = sfRes.value;
    }

    const certainty = body?.certainty === undefined ? row.certainty : body.certainty == null ? null : String(body.certainty);
    if (certainty != null && !CERTAINTY.includes(certainty)) {
      return res.status(400).json({ error: '把握度必须是 确定|较确定|存疑' });
    }
    const status = body?.status === undefined ? row.status : String(body.status);
    if (status !== 'draft' && status !== 'confirmed') {
      return res.status(400).json({ error: 'status 必须是 draft|confirmed' });
    }
    if (status === 'confirmed' && certainty == null) {
      return res.status(400).json({ error: '确认前必须填写把握度，且不得清空' });
    }
    const confidence = body?.confidence === undefined ? row.confidence : body.confidence == null ? null : Number(body.confidence);
    if (confidence != null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) {
      return res.status(400).json({ error: 'confidence 必须在 0..1' });
    }
    const description = body?.description === undefined ? row.description : body.description == null ? null : String(body.description).slice(0, 2000);

    if (row.kind === 'roi' && body?.pts != null) {
      const overlap = checkRoiNoOverlap(row.filename, sel, pts, id);
      if (overlap) return res.status(400).json({ error: overlap });
    }

    await enqueue(() => {
      cachedPrepare(
        `UPDATE seismic_annotations
         SET geometry = ?, sf = ?, confidence = ?, certainty = ?, status = ?, description = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(pts),
        sfValue === null ? row.sf : row.kind === 'roi' ? null : JSON.stringify(sfValue),
        confidence,
        certainty,
        status,
        description,
        new Date().toISOString(),
        id,
      );
    });
    return res.json({ ok: true });
  });

  // DELETE /annotations/:id
  router.delete('/annotations/:id', async (req, res) => {
    const idRaw = req.params.id;
    if (!/^\d+$/.test(idRaw)) return res.status(400).json({ error: 'invalid id' });
    const id = Number(idRaw);
    const row = getSeismicAnnotation(id);
    if (!row) return res.status(404).json({ error: '标注不存在' });
    const file = scopedDizhenFile(row.filename, req.user!.id);
    if (!file) return res.status(404).json({ error: '标注不存在' });
    await enqueue(() => {
      cachedPrepare('DELETE FROM seismic_annotations WHERE id = ?').run(id);
    });
    return res.json({ ok: true });
  });

  return router;
};

const projectOf = (file: ScopedFile): string => {
  const row = cachedPrepare(
    'SELECT project FROM file_dataset WHERE category = ? AND filename = ?',
  ).get('dizhen', file.fileName) as { project?: string } | undefined;
  return row?.project ?? '';
};
