// 登录系统：异步 scrypt 密码 + 服务端 session（httpOnly cookie）+ requireAuth 中间件
// + 登录限流（IP/用户名 + 指数退避）+ 默认账户治理（plan §6）。零新依赖。
import express, { Router, type Request, Response, NextFunction } from 'express';
import { randomBytes, scrypt, timingSafeEqual, type BinaryLike } from 'node:crypto';
import { promisify } from 'node:util';
import { cachedPrepare, db, allocateUserUid } from './db';
import { getUserRole } from './authz';

// 扩展 Express 的 Request，注入当前登录用户
declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

export interface AuthUser {
  id: number;
  username: string;
  displayName?: string;
  /** 用户短 ID（8 位，全平台唯一）：登录名之外的对外标识，用于展示与添加工友。 */
  uid: string;
}

const KEY_LEN = 64;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天
const COOKIE_NAME = 'sid';

const scryptAsync = promisify(scrypt) as (
  password: BinaryLike,
  salt: BinaryLike,
  keylen: number,
) => Promise<Buffer>;

const isoNow = (): string => new Date().toISOString();
const isoPlus = (ms: number): string => new Date(Date.now() + ms).toISOString();

// ---------- 密码哈希（异步 scrypt，格式 salt:hash；plan §6.3.1 不阻塞事件循环） ----------
export const hashPassword = async (pw: string): Promise<string> => {
  const salt = randomBytes(16).toString('hex');
  const hash = (await scryptAsync(pw, salt, KEY_LEN)).toString('hex');
  return `${salt}:${hash}`;
};

export const verifyPassword = async (pw: string, stored: string): Promise<boolean> => {
  const sep = stored.indexOf(':');
  if (sep < 0) return false;
  const salt = stored.slice(0, sep);
  const key = stored.slice(sep + 1);
  const buf = await scryptAsync(pw, salt, KEY_LEN);
  const storedBuf = Buffer.from(key, 'hex');
  if ((buf as Buffer).length !== storedBuf.length) return false;
  return timingSafeEqual(buf as Buffer, storedBuf);
};

// 用户不存在时仍跑一次 scrypt（对固定 dummy 哈希），均衡耗时，避免时序泄露用户名是否存在（§6.3.4）。
let _dummyHash: Promise<string> | null = null;
const dummyHash = (): Promise<string> => (_dummyHash ??= hashPassword('__equalize_timing__'));

// ---------- 默认账户治理（plan §6.2） ----------
const WEAK_PASSWORDS = new Set(['', 'changeme123', '12345', '123456', 'password', 'admin']);
const isProduction = (): boolean => process.env.NODE_ENV === 'production';

export const normalizeUsername = (username: string): string => String(username ?? '').trim().toLowerCase();

// ---------- 注册输入校验（注册与自助改密共用） ----------
const USERNAME_RE = /^[a-z0-9_\-\u4e00-\u9fa5]{2,32}$/;
/** 校验用户名（已被 normalizeUsername 规范化）；返回错误文案或 null。 */
export const validateUsername = (normUser: string): string | null => {
  if (!USERNAME_RE.test(normUser)) return '用户名需 2-32 位，可包含字母、数字、下划线、连字符或中文';
  return null;
};
/** 校验密码：长度 8-72、非弱口令、须同时含字母与数字；返回错误文案或 null。 */
export const validatePassword = (password: string): string | null => {
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    return '密码长度需在 8-72 位之间';
  }
  if (WEAK_PASSWORDS.has(password)) return '密码过于简单，请更换常见弱口令';
  if (!/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) return '密码需同时包含字母和数字';
  return null;
};

// ---------- 邀请码 ----------
/** 邀请码规范化：大写 + 去掉分隔符（用户可带连字符/空格输入）。 */
export const normalizeInviteCode = (raw: string): string =>
  String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export interface InviteCodeRow {
  code: string;
  note: string | null;
  role: string;
  maxUses: number;
  usedCount: number;
  lastUsedAt: string | null;
  expiresAt: string | null;
  created_by: number;
  created_at: string;
}
export const findInviteCode = (code: string): InviteCodeRow | null =>
  (cachedPrepare(
    `SELECT code, note, role, max_uses AS maxUses, used_count AS usedCount,
            last_used_at AS lastUsedAt, expires_at AS expiresAt, created_by, created_at
     FROM invite_codes WHERE code = ?`,
  ).get(code) as InviteCodeRow | undefined) ?? null;

// 注册限流：复用 LoginThrottle（仅 IP 维度；username 传 undefined 即跳过用户名计数）。
// 实例化见 loginThrottle 之后（registerThrottle）。

// 默认开发预置（仅显式 ALLOW_DEV_SEED_USERS=true 时创建）。
const DEFAULT_SEED_ENTRIES: ReadonlyArray<SeedEntry> = [
  { username: 'admin', pass: 'changeme123', displayName: '管理员', role: 'admin' },
  { username: 'user1', pass: '12345', displayName: '用户1', role: 'member' },
  { username: 'user2', pass: '12345', displayName: '用户2', role: 'member' },
  { username: 'user3', pass: '12345', displayName: '用户3', role: 'member' },
  { username: 'user4', pass: '12345', displayName: '用户4', role: 'member' },
  { username: 'user5', pass: '12345', displayName: '用户5', role: 'member' },
];

interface SeedEntry {
  username: string;
  pass: string;
  displayName: string;
  role: string; // 'admin' | 'member'
}

const parseSeedEnv = (raw: string | undefined): SeedEntry[] => {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((e) => {
      const parts = e.split(':');
      const username = (parts[0] ?? '').trim();
      const pass = parts[1] ?? '';
      const displayName = (parts[2] ?? '').trim() || username;
      const role = (parts[3] ?? '').trim().toLowerCase() === 'member' ? 'member' : 'admin';
      return { username, pass, displayName, role };
    })
    .filter((e) => e.username);
};

// 显式管理员初始化：优先 SEED_USER；其次 ADMIN_USERNAME/ADMIN_PASSWORD（§6.2.5 一次性初始化）。
const collectExplicitSeed = (): SeedEntry[] => {
  const fromSeedUser = parseSeedEnv(process.env.SEED_USER);
  const adminUser = (process.env.ADMIN_USERNAME ?? '').trim();
  const adminPass = process.env.ADMIN_PASSWORD ?? '';
  if (adminUser && !fromSeedUser.some((e) => e.username === adminUser.toLowerCase())) {
    fromSeedUser.push({ username: adminUser, pass: adminPass, displayName: adminUser, role: 'admin' });
  }
  return fromSeedUser;
};

/**
 * 启动期认证初始化（替代旧的无条件 seedUsers）。由 index.ts 在 listen 前 await。
 * - 生产：必须显式配置管理员；禁止弱口令；否则抛错拒绝启动（§6.2.1/§6.2.2）。
 * - 开发：默认弱口令预置仅在 ALLOW_DEV_SEED_USERS=true 时创建（§6.2.3）；显式 SEED_USER 始终受理。
 * - 日志只输出用户名，不输出密码（§6.2.5）。
 */
export const bootstrapAuth = async (): Promise<void> => {
  const explicit = collectExplicitSeed();
  const allowDevSeed = process.env.ALLOW_DEV_SEED_USERS === 'true';
  const prod = isProduction();

  if (prod) {
    if (explicit.length === 0) {
      throw new Error(
        '[auth] 生产环境必须显式配置管理员初始化（SEED_USER 或 ADMIN_USERNAME/ADMIN_PASSWORD），拒绝使用默认账户启动',
      );
    }
    for (const e of explicit) {
      if (WEAK_PASSWORDS.has(e.pass)) {
        throw new Error(`[auth] 生产环境禁止弱口令账户：${e.username}`);
      }
    }
  }

  const toCreate: SeedEntry[] = [];
  if (prod) {
    toCreate.push(...explicit);
  } else if (allowDevSeed) {
    toCreate.push(...DEFAULT_SEED_ENTRIES, ...explicit);
  } else {
    toCreate.push(...explicit);
  }

  if (toCreate.length === 0) {
    // 无可建账户：不自动建弱口令；如已无任何用户，提示一次性初始化（不抛错，避免阻塞开发）。
    const total = (
      db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }
    ).n;
    if (total === 0) {
      console.warn('[auth] 当前无用户；请用 SEED_USER 或 ADMIN_USERNAME/ADMIN_PASSWORD 完成一次性管理员初始化');
    }
    return;
  }

  const existing = new Set(
    (db.prepare('SELECT username FROM users').all() as Array<{ username: string }>).map(
      (r) => r.username,
    ),
  );
  const stmt = db.prepare(
    'INSERT OR IGNORE INTO users (username, password_hash, display_name, created_at, role, uid) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const now = isoNow();
  const created: string[] = [];
  for (const e of toCreate) {
    if (existing.has(e.username)) continue; // 已存在不重置密码
    stmt.run(e.username, await hashPassword(e.pass), e.displayName, now, e.role, allocateUserUid());
    created.push(e.username);
  }
  if (created.length > 0) {
    // 仅输出用户名，不输出密码（§6.2.5）。
    console.log(`[auth] 预置用户已创建：${created.join(', ')}（已存在用户不重置密码）`);
  }
};

// ---------- 登录限流（plan §6.3.2-6.3.4） ----------
interface FailCounter {
  fails: number[]; // 窗口内失败时间戳（升序）
  lastFail: number;
  consecutive: number;
}

export class LoginThrottle {
  private ip = new Map<string, FailCounter>();
  private user = new Map<string, FailCounter>();
  constructor(
    private readonly opts: {
      now?: () => number;
      ipWindowMs?: number;
      ipMax?: number;
      userWindowMs?: number;
      userMax?: number;
      backoffThreshold?: number;
      baseBackoffSec?: number;
      maxBackoffSec?: number;
    } = {},
  ) {}

  private get now(): number {
    return this.opts.now?.() ?? Date.now();
  }
  private get ipWindowMs(): number {
    return this.opts.ipWindowMs ?? 60_000;
  }
  private get ipMax(): number {
    return this.opts.ipMax ?? 20;
  }
  private get userWindowMs(): number {
    return this.opts.userWindowMs ?? 15 * 60_000;
  }
  private get userMax(): number {
    return this.opts.userMax ?? 10;
  }
  private get backoffThreshold(): number {
    return this.opts.backoffThreshold ?? 5;
  }
  private get baseBackoffSec(): number {
    return this.opts.baseBackoffSec ?? 2;
  }
  private get maxBackoffSec(): number {
    return this.opts.maxBackoffSec ?? 300;
  }

  private blockedFor(counter: FailCounter, windowMs: number, max: number): number {
    const t = this.now;
    counter.fails = counter.fails.filter((ts) => ts > t - windowMs);
    // 窗口已清空且无近期失败 → 连续计数随窗口一起衰减，避免退避永久挂起。
    if (counter.fails.length === 0 && counter.consecutive > 0 && t - counter.lastFail > windowMs) {
      counter.consecutive = 0;
    }
    let retryAfterSec = 0;
    if (counter.fails.length >= max) {
      retryAfterSec = Math.max(retryAfterSec, Math.ceil((counter.fails[0] + windowMs - t) / 1000));
    }
    if (counter.consecutive >= this.backoffThreshold) {
      const required = Math.min(
        this.maxBackoffSec,
        this.baseBackoffSec * 2 ** (counter.consecutive - this.backoffThreshold),
      );
      const sinceLast = (t - counter.lastFail) / 1000;
      if (sinceLast < required) retryAfterSec = Math.max(retryAfterSec, Math.ceil(required - sinceLast));
    }
    return retryAfterSec;
  }

  private getCounter(store: Map<string, FailCounter>, key: string): FailCounter {
    let c = store.get(key);
    if (!c) {
      c = { fails: [], lastFail: 0, consecutive: 0 };
      store.set(key, c);
    }
    return c;
  }

  /**
   * 惰性清理已完全失效的计数器：ip/user Map 的键（IP/用户名）只增不减，
   * 登录风暴或大量一次性客户端会让 Map 无限增长（内存泄漏）。
   * 仅删除「窗口内无失败记录 且 指数退避也不可能再生效」的条目——
   * 退避最长 maxBackoffSec（默认 300s），超过该时长未再失败的计数器不可能再阻断任何请求。
   * 低频执行（每分钟至多一次），不影响限流语义。
   */
  private lastPruneMs = 0;
  private pruneStale(now: number): void {
    const inert = (c: FailCounter, windowMs: number): boolean => {
      const hasRecentFail = c.fails.some((ts) => ts > now - windowMs);
      if (hasRecentFail) return false;
      if (c.consecutive >= this.backoffThreshold) {
        const sinceLastSec = (now - c.lastFail) / 1000;
        if (sinceLastSec < this.maxBackoffSec) return false; // 退避仍可能阻断
      }
      return true;
    };
    for (const [key, c] of this.ip) {
      if (inert(c, this.ipWindowMs)) this.ip.delete(key);
    }
    for (const [key, c] of this.user) {
      if (inert(c, this.userWindowMs)) this.user.delete(key);
    }
  }

  /** 返回是否放行；不放行时给出 Retry-After 秒。 */
  check(ip: string, username: string | undefined): { allowed: boolean; retryAfterSec: number } {
    const t = this.now;
    if (t - this.lastPruneMs > 60_000) {
      this.lastPruneMs = t;
      this.pruneStale(t);
    }
    const ipRetry = this.blockedFor(this.getCounter(this.ip, ip), this.ipWindowMs, this.ipMax);
    const u = username ? normalizeUsername(username) : '';
    const uRetry = u
      ? this.blockedFor(this.getCounter(this.user, u), this.userWindowMs, this.userMax)
      : 0;
    const retryAfterSec = Math.max(ipRetry, uRetry);
    return { allowed: retryAfterSec <= 0, retryAfterSec };
  }

  recordFailure(ip: string, username: string | undefined): void {
    const t = this.now;
    const bump = (store: Map<string, FailCounter>, key: string) => {
      const c = this.getCounter(store, key);
      c.fails = c.fails.filter((ts) => ts > t - this.userWindowMs); // 用较长窗口合并保留
      c.fails.push(t);
      c.lastFail = t;
      c.consecutive += 1;
    };
    bump(this.ip, ip);
    const u = username ? normalizeUsername(username) : '';
    if (u) bump(this.user, u);
  }

  recordSuccess(ip: string, username: string | undefined): void {
    this.ip.delete(ip);
    const u = username ? normalizeUsername(username) : '';
    if (u) this.user.delete(u);
  }

  /** 清空全部计数（仅用于测试隔离）。 */
  reset(): void {
    this.ip.clear();
    this.user.clear();
  }
}

export const loginThrottle = new LoginThrottle();

// 注册端点专用限流（IP 维度 1 小时 20 次）；与登录限流相互独立。
const registerThrottle = new LoginThrottle({ ipWindowMs: 60 * 60_000, ipMax: 20 });

const clientIp = (req: Request): string => {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0]!.trim();
  return req.socket?.remoteAddress ?? 'unknown';
};

type AuthEventType =
  | 'login_success'
  | 'login_failed'
  | 'login_throttled'
  | 'login_blocked_disabled'
  | 'register_success'
  | 'register_rejected'
  | 'password_changed';
const logAuthEvent = (type: AuthEventType, details: Record<string, unknown>): void => {
  // 结构化日志：不含密码、Cookie、完整 session token（§6.3.5）。
  console.log(JSON.stringify({ scope: 'auth', event: type, ...details }));
};

// ---------- 用户表访问 ----------
// 用户名按大小写不敏感查找（COLLATE NOCASE）：normalizeUsername 已将登录名规范化为小写，
// SEED_USER/ADMIN_USERNAME 配置的大小写混合用户名也必须能用任意大小写登录，否则账户“存在却登不进”。
// users 表行数级为百级，登录频率低（scrypt 占主导），NOCASE 全表比较无性能问题。
const findUserByName = (
  username: string,
): {
  id: number;
  username: string;
  passwordHash: string;
  displayName?: string;
  role: string;
  disabled: number;
  uid: string;
} | null => {
  const row = cachedPrepare(
    'SELECT id, username, password_hash AS passwordHash, display_name AS displayName, role, disabled, uid FROM users WHERE username = ? COLLATE NOCASE',
  )
    .get(username) as
    | {
        id: number;
        username: string;
        passwordHash: string;
        displayName?: string;
        role: string;
        disabled: number;
        uid: string;
      }
    | undefined;
  return row ?? null;
};

// ---------- 会话表访问 ----------
export const createSession = (userId: number): string => {
  const token = randomBytes(32).toString('hex');
  cachedPrepare(
    'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
  ).run(token, userId, isoNow(), isoPlus(SESSION_TTL_MS));
  return token;
};

export const getSession = (token: string): AuthUser | null => {
  // 每个认证请求都会走到这里：使用 cachedPrepare 复用预编译语句。
  const row = cachedPrepare(
    `SELECT s.user_id AS uid, s.expires_at AS exp,
              u.username AS uname, u.display_name AS dname, u.disabled AS disabled, u.uid AS ucode
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
  )
    .get(token) as { uid: number; exp: string; uname: string; dname?: string; disabled: number; ucode: string } | undefined;
  if (!row) return null;
  // 被禁用账户：存量会话立即失效（软删除语义）。
  if (row.disabled) {
    cachedPrepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  if (new Date(row.exp).getTime() < Date.now()) {
    cachedPrepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return { id: row.uid, username: row.uname, displayName: row.dname, uid: row.ucode };
};

export const deleteSession = (token: string): void => {
  cachedPrepare('DELETE FROM sessions WHERE token = ?').run(token);
};

/**
 * 批量清理过期会话。过期 token 只有在持有者恰好再次携带时才被单条删除，
 * 否则 sessions 表会随登录次数无限增长（7 天 TTL 内累积的所有废弃会话）。
 * 由 index.ts 定时调用（低频全表删除，sessions 行数千级，代价可忽略）。
 */
export const purgeExpiredSessions = (): number =>
  (
    cachedPrepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString()) as {
      changes: number;
    }
  ).changes;

// ---------- cookie ----------
const parseCookies = (h?: string): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
};

export const readSessionToken = (req: Request): string | null => {
  return parseCookies(req.headers.cookie)[COOKIE_NAME] ?? null;
};

const setSessionCookie = (res: Response, token: string): void => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
  );
};

const clearSessionCookie = (res: Response): void => {
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
  );
};

// ---------- 中间件 ----------
export const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
  const token = readSessionToken(req);
  const user = token ? getSession(token) : null;
  if (!user) {
    res.status(401).json({ error: '未登录' });
    return;
  }
  req.user = user;
  next();
};

// ---------- 路由 ----------
export const authRouter = (): Router => {
  const r = Router();
  r.use(express.json());

  // POST /api/auth/login  { username, password }
  r.post('/login', async (req, res) => {
    try {
      const { username, password } = (req.body ?? {}) as { username?: string; password?: string };
      const ip = clientIp(req);
      if (!username || !password) {
        return res.status(400).json({ error: '缺少用户名或密码' });
      }
      const normUser = normalizeUsername(String(username));

      const gate = loginThrottle.check(ip, normUser);
      if (!gate.allowed) {
        logAuthEvent('login_throttled', { username: normUser, ip, retryAfterSec: gate.retryAfterSec });
        res.setHeader('Retry-After', String(gate.retryAfterSec));
        return res.status(429).json({ error: `登录尝试过于频繁，请 ${gate.retryAfterSec} 秒后重试` });
      }

      const u = findUserByName(String(username));
      // 用户不存在也对 dummy 哈希跑 scrypt，均衡耗时（§6.3.4 不泄露用户名是否存在）。
      const stored = u ? u.passwordHash : await dummyHash();
      const ok = u ? await verifyPassword(String(password), stored) : false;
      if (!u || !ok) {
        loginThrottle.recordFailure(ip, normUser);
        logAuthEvent('login_failed', { username: normUser, ip });
        return res.status(401).json({ error: '用户名或密码错误' });
      }

      loginThrottle.recordSuccess(ip, normUser);
      // 密码正确但账户被禁用：明确告知（此时已不泄露信息，账户确实存在）。
      if (u.disabled) {
        logAuthEvent('login_blocked_disabled', { username: normUser, ip });
        return res.status(403).json({ error: '账户已被禁用，请联系管理员' });
      }
      const token = createSession(u.id);
      setSessionCookie(res, token);
      logAuthEvent('login_success', { username: normUser, ip });
      return res.json({
        user: {
          id: u.id,
          username: u.username,
          displayName: u.displayName,
          role: u.role,
          uid: u.uid,
        },
      });
    } catch (e) {
      // Express 4 不捕获异步 handler 的 reject：未处理拒绝会按 Node 默认策略直接退出进程。
      console.error('[auth] login 异常:', e);
      return res.status(500).json({ error: '登录服务异常，请稍后重试' });
    }
  });

  // POST /api/auth/register  { username, password, displayName?, inviteCode }
  // 邀请码注册：校验通过即建号并自动登录（复用 session 机制）。
  r.post('/register', async (req, res) => {
    try {
      const { username, password, displayName, inviteCode } = (req.body ?? {}) as {
        username?: string;
        password?: string;
        displayName?: string;
        inviteCode?: string;
      };
      const ip = clientIp(req);
      if (!username || !password || !inviteCode) {
        return res.status(400).json({ error: '缺少用户名、密码或邀请码' });
      }

      const gate = registerThrottle.check(ip, undefined);
      if (!gate.allowed) {
        logAuthEvent('login_throttled', { flow: 'register', ip, retryAfterSec: gate.retryAfterSec });
        res.setHeader('Retry-After', String(gate.retryAfterSec));
        return res.status(429).json({ error: `注册尝试过于频繁，请 ${gate.retryAfterSec} 秒后重试` });
      }

      const normUser = normalizeUsername(String(username));
      const uErr = validateUsername(normUser);
      if (uErr) {
        return res.status(400).json({ error: uErr });
      }
      const pErr = validatePassword(String(password));
      if (pErr) {
        return res.status(400).json({ error: pErr });
      }
      const display = String(displayName ?? '').trim().slice(0, 64) || normUser;

      const code = normalizeInviteCode(String(inviteCode));
      const inv = code ? findInviteCode(code) : null;
      const expired = inv?.expiresAt ? new Date(inv.expiresAt).getTime() <= Date.now() : false;
      if (!inv || expired || inv.usedCount >= inv.maxUses) {
        registerThrottle.recordFailure(ip, undefined);
        logAuthEvent('register_rejected', {
          ip,
          reason: !inv ? 'bad_code' : expired ? 'expired' : 'exhausted',
        });
        return res.status(403).json({ error: '邀请码无效或已过期' });
      }

      if (findUserByName(normUser)) {
        return res.status(400).json({ error: '用户名已被占用' });
      }

      // 先完成全部异步工作（scrypt），此后至 INSERT 不再 await——
      // node:sqlite 同步执行，检查/消费/插入之间不存在事件循环让位，竞态窗口为零。
      const passwordHash = await hashPassword(String(password));

      // 原子消费邀请码：条件更新防并发超用（两个请求同时通过上方读检查时，只有一个 +1 成功）。
      const consumed = cachedPrepare(
        'UPDATE invite_codes SET used_count = used_count + 1, last_used_at = ? WHERE code = ? AND used_count < max_uses',
      ).run(isoNow(), inv.code);
      if (consumed.changes === 0) {
        registerThrottle.recordFailure(ip, undefined);
        logAuthEvent('register_rejected', { ip, reason: 'exhausted' });
        return res.status(403).json({ error: '邀请码无效或已过期' });
      }

      const role = inv.role === 'admin' ? 'admin' : 'member';
      const newUid = allocateUserUid();
      let newId: number;
      try {
        const info = db
          .prepare(
            'INSERT INTO users (username, password_hash, display_name, created_at, role, disabled, uid) VALUES (?, ?, ?, ?, ?, 0, ?)',
          )
          .run(normUser, passwordHash, display, isoNow(), role, newUid);
        newId = Number(info.lastInsertRowid);
      } catch (e) {
        // 兜底同名竞态（理论上上方检查后无 await，不会走到）：UNIQUE 冲突 → 400 而非 500/崩溃。
        if (e instanceof Error && e.message.includes('UNIQUE constraint failed')) {
          return res.status(400).json({ error: '用户名已被占用' });
        }
        throw e;
      }
      registerThrottle.recordSuccess(ip, undefined);
      const token = createSession(newId);
      setSessionCookie(res, token);
      logAuthEvent('register_success', { username: normUser, role, ip });
      return res.json({
        user: { id: newId, username: normUser, displayName: display, role, uid: newUid },
      });
    } catch (e) {
      console.error('[auth] register 异常:', e);
      return res.status(500).json({ error: '注册服务异常，请稍后重试' });
    }
  });

  // POST /api/auth/change-password  { oldPassword, newPassword }（需登录）
  // 改密成功后清除本人其他会话（仅保留当前会话），其余设备需重新登录。
  r.post('/change-password', requireAuth, async (req, res) => {
    try {
      const { oldPassword, newPassword } = (req.body ?? {}) as {
        oldPassword?: string;
        newPassword?: string;
      };
      if (!oldPassword || !newPassword) {
        return res.status(400).json({ error: '缺少旧密码或新密码' });
      }
      const row = cachedPrepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(
        req.user!.id,
      ) as { passwordHash: string } | undefined;
      if (!row) return res.status(401).json({ error: '未登录' });
      if (!(await verifyPassword(String(oldPassword), row.passwordHash))) {
        return res.status(403).json({ error: '旧密码错误' });
      }
      const pErr = validatePassword(String(newPassword));
      if (pErr) {
        return res.status(400).json({ error: pErr });
      }
      if (await verifyPassword(String(newPassword), row.passwordHash)) {
        return res.status(400).json({ error: '新密码不能与旧密码相同' });
      }
      cachedPrepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
        await hashPassword(String(newPassword)),
        req.user!.id,
      );
      const cur = readSessionToken(req);
      cachedPrepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(req.user!.id, cur ?? '');
      logAuthEvent('password_changed', { username: req.user!.username });
      return res.json({ ok: true });
    } catch (e) {
      console.error('[auth] change-password 异常:', e);
      return res.status(500).json({ error: '修改密码服务异常，请稍后重试' });
    }
  });

  // POST /api/auth/logout
  r.post('/logout', (req, res) => {
    const token = readSessionToken(req);
    if (token) deleteSession(token);
    clearSessionCookie(res);
    return res.json({ ok: true });
  });

  // GET /api/auth/me  （需登录；role 每请求查库，角色变更即时生效）
  r.get('/me', requireAuth, (req, res) => {
    return res.json({ user: { ...req.user, role: getUserRole(req.user!.id) } });
  });

  return r;
};
