// 管理员账号系统路由：用户管理（角色/禁用/重置密码）+ 邀请码管理。
// 项目与成员管理已迁至 /api/projects（v3 扁平用户自助管理；admin 仅保留运维职责）。
// 复用 auth.ts 的 requireAuth/密码工具、authz.ts 的 isAdminUser。
import express, { Router, type Request, Response, NextFunction } from 'express';
import { randomBytes } from 'node:crypto';
import { cachedPrepare, db } from './db';
import { requireAuth, hashPassword, validatePassword, normalizeInviteCode } from './auth';
import { isAdminUser } from './authz';

const isoNow = (): string => new Date().toISOString();

/** 需管理员（登录 + admin 角色），否则 403。 */
export const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
  requireAuth(req, res, () => {
    if (!isAdminUser(req.user!.id)) {
      res.status(403).json({ error: '仅管理员可访问' });
      return;
    }
    next();
  });
};

// ---------- 用户管理 ----------
interface AdminUserRow {
  id: number;
  username: string;
  displayName: string | null;
  role: string;
  disabled: number;
  createdAt: string;
}

const listUsersWithProjects = () => {
  const users = db
    .prepare(
      `SELECT id, username, display_name AS displayName, role, disabled, created_at AS createdAt
       FROM users ORDER BY id`,
    )
    .all() as unknown as AdminUserRow[];
  const memberships = db
    .prepare(
      `SELECT m.project_id AS pid, m.user_id AS uid, m.role AS role, p.name AS name
       FROM project_members m JOIN projects p ON p.id = m.project_id ORDER BY p.id`,
    )
    .all() as Array<{ pid: number; uid: number; role: string; name: string }>;
  const byUser = new Map<number, Array<{ id: number; name: string; role: string }>>();
  for (const m of memberships) {
    const list = byUser.get(m.uid) ?? [];
    list.push({ id: m.pid, name: m.name, role: m.role });
    byUser.set(m.uid, list);
  }
  return users.map((u) => ({ ...u, projects: byUser.get(u.id) ?? [] }));
};

/** 除某用户外的可用管理员数（防最后一个管理员被降级/禁用）。 */
const enabledAdminCountExcept = (userId: number): number =>
  (
    cachedPrepare(
      `SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?`,
    ).get(userId) as { n: number }
  ).n;

const deleteUserSessions = (userId: number): void => {
  cachedPrepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
};

const findUserById = (id: number): AdminUserRow | null =>
  (db
    .prepare(
      `SELECT id, username, display_name AS displayName, role, disabled, created_at AS createdAt
       FROM users WHERE id = ?`,
    )
    .get(id) as AdminUserRow | undefined) ?? null;

// ---------- 邀请码 ----------
// 去掉易混淆字符（0/O、1/I）的字母表；10 位随机码，展示时前端可按 5 位分组。
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const genInviteCode = (): string => {
  const bytes = randomBytes(10);
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length]!;
  return s;
};

export interface InviteSummary {
  code: string;
  note: string | null;
  role: string;
  maxUses: number;
  usedCount: number;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  createdBy: number;
  status: 'valid' | 'exhausted' | 'expired';
}

const inviteStatus = (usedCount: number, maxUses: number, expiresAt: string | null): InviteSummary['status'] => {
  if (expiresAt && new Date(expiresAt).getTime() <= Date.now()) return 'expired';
  if (usedCount >= maxUses) return 'exhausted';
  return 'valid';
};

// ---------- 路由 ----------
export const adminRouter = (): Router => {
  const r = Router();
  // 鉴权先于 body 解析（同 /api/datasets 的 plan §6.4.1 原则）：未授权请求不读主体。
  r.use(requireAdmin);
  r.use(express.json());

  // ---- 用户 ----
  r.get('/users', (_req, res) => {
    return res.json({ users: listUsersWithProjects() });
  });

  // PATCH /api/admin/users/:id  { role?, displayName?, disabled? }
  r.patch('/users/:id', (req, res) => {
    const id = Number(req.params.id);
    const target = findUserById(id);
    if (!target) return res.status(404).json({ error: '用户不存在' });
    const me = req.user!.id;
    const { role, displayName, disabled } = (req.body ?? {}) as {
      role?: string;
      displayName?: string;
      disabled?: number | boolean;
    };

    if (role !== undefined) {
      if (role !== 'admin' && role !== 'member') {
        return res.status(400).json({ error: '角色必须是 admin 或 member' });
      }
      if (id === me) return res.status(400).json({ error: '不能修改自己的角色' });
      if (target.role === 'admin' && role === 'member' && enabledAdminCountExcept(id) === 0) {
        return res.status(400).json({ error: '系统至少需要一名可用管理员' });
      }
      cachedPrepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
    }

    if (displayName !== undefined) {
      const name = String(displayName).trim().slice(0, 64);
      cachedPrepare('UPDATE users SET display_name = ? WHERE id = ?').run(name || null, id);
    }

    if (disabled !== undefined) {
      const flag = disabled === true || disabled === 1 ? 1 : 0;
      if (id === me && flag === 1) return res.status(400).json({ error: '不能禁用自己' });
      if (flag === 1 && target.role === 'admin' && enabledAdminCountExcept(id) === 0) {
        return res.status(400).json({ error: '系统至少需要一名可用管理员' });
      }
      cachedPrepare('UPDATE users SET disabled = ? WHERE id = ?').run(flag, id);
      if (flag === 1) deleteUserSessions(id); // 禁用即时生效
    }

    return res.json({ user: findUserById(id) });
  });

  // POST /api/admin/users/:id/reset-password  { newPassword }
  r.post('/users/:id/reset-password', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const target = findUserById(id);
      if (!target) return res.status(404).json({ error: '用户不存在' });
      const { newPassword } = (req.body ?? {}) as { newPassword?: string };
      const pErr = validatePassword(String(newPassword ?? ''));
      if (pErr) return res.status(400).json({ error: pErr });
      cachedPrepare('UPDATE users SET password_hash = ? WHERE id = ?').run(
        await hashPassword(String(newPassword)),
        id,
      );
      deleteUserSessions(id); // 重置密码后强制全部重新登录
      return res.json({ ok: true });
    } catch (e) {
      // 异步 handler 的 reject 不会被 Express 4 捕获，兜底转 500 防unhandledRejection 退出进程。
      console.error('[admin] reset-password 异常:', e);
      return res.status(500).json({ error: '重置密码失败，请稍后重试' });
    }
  });

  // ---- 邀请码 ----
  r.get('/invites', (_req, res) => {
    const rows = db
      .prepare(
        `SELECT code, note, role, max_uses AS maxUses, used_count AS usedCount,
                last_used_at AS lastUsedAt, expires_at AS expiresAt, created_by AS createdBy, created_at AS createdAt
         FROM invite_codes ORDER BY created_at DESC, code`,
      )
      .all() as Array<Omit<InviteSummary, 'status'>>;
    return res.json({
      invites: rows.map((row) => ({ ...row, status: inviteStatus(row.usedCount, row.maxUses, row.expiresAt) })),
    });
  });

  // POST /api/admin/invites  { note?, role?, maxUses?, expiresInDays? }
  r.post('/invites', (req, res) => {
    const { note, role, maxUses, expiresInDays } = (req.body ?? {}) as {
      note?: string;
      role?: string;
      maxUses?: number;
      expiresInDays?: number | null;
    };
    const roleV = role === 'admin' ? 'admin' : 'member';
    const maxUsesV = Math.min(100, Math.max(1, Math.floor(Number(maxUses ?? 1)) || 1));
    const days = Number(expiresInDays ?? 0);
    const expiresAt =
      Number.isFinite(days) && days > 0
        ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString()
        : null;
    const noteV = String(note ?? '').trim().slice(0, 128) || null;
    const me = req.user!.id;

    const insert = db.prepare(
      `INSERT OR IGNORE INTO invite_codes
       (code, note, role, max_uses, used_count, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    );
    let code = genInviteCode();
    for (let i = 0; i < 5; i++) {
      if (insert.run(code, noteV, roleV, maxUsesV, expiresAt, me, isoNow()).changes > 0) break;
      code = genInviteCode(); // 撞码重试（10 位 30^8+ 空间，概率可忽略）
    }
    return res.status(201).json({
      invite: {
        code,
        note: noteV,
        role: roleV,
        maxUses: maxUsesV,
        usedCount: 0,
        lastUsedAt: null,
        expiresAt,
        createdAt: isoNow(),
        createdBy: me,
        status: 'valid' as const,
      },
    });
  });

  // DELETE /api/admin/invites/:code （吊销：直接删除，未用尽的码立即失效）
  r.delete('/invites/:code', (req, res) => {
    const code = normalizeInviteCode(req.params.code ?? '');
    const result = cachedPrepare('DELETE FROM invite_codes WHERE code = ?').run(code);
    if (!result.changes) return res.status(404).json({ error: '邀请码不存在' });
    return res.json({ ok: true });
  });

  return r;
};
