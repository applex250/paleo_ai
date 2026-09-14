// 项目自助管理（v3：扁平用户 + 项目为中心）。所有登录用户可建项目、管自己的项目；
// 成员管理仅 owner（系统管理员视为 owner 级，用于运维兜底）。
// 项目名全局唯一且是业务表的反规范化引用键：改名走 renameProjectTx 事务。
import express, { Router, type Request, type Response } from 'express';
import {
  db,
  addProject,
  findProjectByName,
  getProjectById,
  listProjectMembers,
  listProjectsWithRole,
  countProjectData,
  renameProjectTx,
  addProjectMember,
  addContact,
  findUserByUid,
  normalizeUid,
} from './db';
import { requireAuth } from './auth';
import { getProjectRole, isProjectRole, resolveProjectScope } from './authz';

const PROJECT_NAME_MAX = 64;
const PROJECT_DESC_MAX = 500;

const validateProjectName = (name: string): string | null => {
  if (!name) return '项目名不能为空';
  if (name.length > PROJECT_NAME_MAX) return `项目名不能超过 ${PROJECT_NAME_MAX} 个字符`;
  if (/[\\/:*?"<>|\u0000]/.test(name)) return '项目名不能包含 \\ / : * ? " < > | 等字符';
  return null;
};

/** 项目详情可见性：成员或系统管理员；否则 404（不暴露存在性）。 */
const projectVisible = (req: Request, projectId: number) => {
  const project = getProjectById(projectId);
  if (!project) return { project: null, denied: { status: 404, error: '项目不存在' } };
  const role = getProjectRole(resolveProjectScope(req.user!.id), project.name);
  if (role == null) return { project: null, denied: { status: 404, error: '项目不存在' } };
  return { project, role, denied: null };
};

export const projectsRouter = (): Router => {
  const r = Router();
  r.use(requireAuth);
  r.use(express.json());

  // GET /api/projects —— 我参与的项目（含自建），带角色/成员数/所有者
  r.get('/', (req, res) => {
    return res.json({ projects: listProjectsWithRole(req.user!.id) });
  });

  // POST /api/projects  { name, description? }
  r.post('/', (req, res) => {
    const name = String((req.body ?? {}).name ?? '').trim().slice(0, PROJECT_NAME_MAX);
    const nameErr = validateProjectName(name);
    if (nameErr) return res.status(400).json({ error: nameErr });
    if (findProjectByName(name)) return res.status(409).json({ error: '同名项目已存在' });
    const description =
      String((req.body ?? {}).description ?? '').trim().slice(0, PROJECT_DESC_MAX) || null;
    const project = addProject(name, req.user!.id, description);
    // 创建者即所有者成员行
    addProjectMember(project.id, req.user!.id, 'owner');
    return res.status(201).json({ project: getProjectById(project.id) });
  });

  // GET /api/projects/:id —— 详情 + 成员列表（成员可见）
  r.get('/:id', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    return res.json({
      project,
      myRole: role,
      members: listProjectMembers(pid),
      dataCount: countProjectData(project.name),
    });
  });

  // PATCH /api/projects/:id  { name?, description? } —— 仅 owner；改名走事务同步全部引用列
  r.patch('/:id', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role !== 'owner') {
      return res.status(403).json({ error: '无法使用：只有项目「所有者」可以修改项目信息' });
    }
    const body = (req.body ?? {}) as { name?: string; description?: string };
    if (body.name !== undefined) {
      const name = String(body.name).trim().slice(0, PROJECT_NAME_MAX);
      const nameErr = validateProjectName(name);
      if (nameErr) return res.status(400).json({ error: nameErr });
      if (name !== project.name) {
        if (findProjectByName(name)) return res.status(409).json({ error: '同名项目已存在' });
        renameProjectTx(pid, name);
      }
    }
    if (body.description !== undefined) {
      const description = String(body.description).trim().slice(0, PROJECT_DESC_MAX) || null;
      db.prepare('UPDATE projects SET description = ? WHERE id = ?').run(description, pid);
    }
    return res.json({ project: getProjectById(pid) });
  });

  // DELETE /api/projects/:id —— 仅 owner，且仅限空项目（防止误删海量数据）
  r.delete('/:id', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role !== 'owner') {
      return res.status(403).json({ error: '无法使用：只有项目「所有者」可以删除项目' });
    }
    const n = countProjectData(project.name);
    if (n > 0) {
      return res.status(409).json({
        error: `项目下仍有 ${n} 条数据/任务记录，请先清空数据后再删除项目`,
      });
    }
    db.prepare('DELETE FROM project_members WHERE project_id = ?').run(pid);
    db.prepare('DELETE FROM projects WHERE id = ?').run(pid);
    return res.json({ ok: true });
  });

  // POST /api/projects/:id/members  { uid, role } —— 仅 owner；按 uid 直接加人自动存入通讯录
  r.post('/:id/members', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role !== 'owner') {
      return res.status(403).json({ error: '无法使用：只有项目「所有者」可以管理成员' });
    }
    const body = (req.body ?? {}) as { uid?: string; role?: string };
    const target = findUserByUid(String(body.uid ?? ''));
    if (!target || target.disabled) return res.status(404).json({ error: '用户不存在' });
    if (!isProjectRole(body.role) || body.role === 'owner') {
      return res.status(400).json({ error: '成员角色必须是「可编辑」或「标注员」' });
    }
    const existing = db
      .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
      .get(pid, target.id) as { role: string } | undefined;
    if (existing) return res.status(409).json({ error: '该用户已是项目成员' });
    // 直接按 uid 加人：顺手存入我的工友通讯录，便于下次选择
    addContact(req.user!.id, target.id);
    db.prepare(
      'INSERT INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)',
    ).run(pid, target.id, body.role);
    return res.status(201).json({ ok: true });
  });

  // PATCH /api/projects/:id/members/:uid  { role } —— 仅 owner；owner 行不可改
  r.patch('/:id/members/:uid', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role !== 'owner') {
      return res.status(403).json({ error: '无法使用：只有项目「所有者」可以管理成员' });
    }
    const target = findUserByUid(req.params.uid ?? '');
    if (!target) return res.status(404).json({ error: '成员不存在' });
    const row = db
      .prepare('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?')
      .get(pid, target.id) as { role: string } | undefined;
    if (!row) return res.status(404).json({ error: '成员不存在' });
    if (row.role === 'owner') {
      return res.status(400).json({ error: '不能修改所有者的角色' });
    }
    const newRole = String((req.body ?? {}).role ?? '');
    if (!isProjectRole(newRole) || newRole === 'owner') {
      return res.status(400).json({ error: '成员角色必须是「可编辑」或「标注员」' });
    }
    db.prepare('UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?').run(
      newRole,
      pid,
      target.id,
    );
    return res.json({ ok: true });
  });

  // DELETE /api/projects/:id/members/:uid —— 仅 owner；不能移除 owner
  r.delete('/:id/members/:uid', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role !== 'owner') {
      return res.status(403).json({ error: '无法使用：只有项目「所有者」可以管理成员' });
    }
    const target = findUserByUid(req.params.uid ?? '');
    if (!target) return res.status(404).json({ error: '成员不存在' });
    if (target.id === project.createdBy) {
      return res.status(400).json({ error: '不能移除项目所有者' });
    }
    const result = db
      .prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?')
      .run(pid, target.id);
    if (!result.changes) return res.status(404).json({ error: '成员不存在' });
    return res.json({ ok: true });
  });

  // POST /api/projects/:id/leave —— 非 owner 成员退出项目
  r.post('/:id/leave', (req, res) => {
    const pid = Number(req.params.id);
    if (!Number.isInteger(pid)) return res.status(400).json({ error: 'invalid id' });
    const { project, role, denied } = projectVisible(req, pid);
    if (denied || !project) return res.status(denied!.status).json({ error: denied!.error });
    if (role === 'owner') {
      return res.status(400).json({ error: '所有者不能退出自己的项目；如需放弃请先处理项目数据' });
    }
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND user_id = ?').run(
      pid,
      req.user!.id,
    );
    return res.json({ ok: true });
  });

  return r;
};

// 用户查找（添加工友第一步）：按 uid 精确匹配，仅返回展示信息；限流防枚举。
export const usersLookupRouter = (): Router => {
  const r = Router();
  r.use(requireAuth);

  // 简单固定窗口限流：每 IP 每分钟 30 次
  const WINDOW_MS = 60_000;
  const MAX_HITS = 30;
  const hits = new Map<string, number[]>();
  const rateLimited = (ip: string): boolean => {
    const now = Date.now();
    const list = (hits.get(ip) ?? []).filter((t) => t > now - WINDOW_MS);
    if (list.length >= MAX_HITS) {
      hits.set(ip, list);
      return true;
    }
    list.push(now);
    hits.set(ip, list);
    return false;
  };
  setInterval(() => {
    const now = Date.now();
    for (const [ip, list] of hits) {
      const alive = list.filter((t) => t > now - WINDOW_MS);
      if (alive.length === 0) hits.delete(ip);
      else hits.set(ip, alive);
    }
  }, WINDOW_MS).unref();

  r.get('/lookup', (req: Request, res: Response) => {
    const xff = req.headers['x-forwarded-for'];
    const ip =
      (typeof xff === 'string' && xff.trim() ? xff.split(',')[0]!.trim() : '') ||
      req.socket?.remoteAddress ||
      'unknown';
    if (rateLimited(ip)) {
      return res.status(429).json({ error: '查询过于频繁，请稍后再试' });
    }
    const uid = normalizeUid(String(req.query.uid ?? ''));
    if (uid.length < 4) return res.status(400).json({ error: '用户 ID 至少 4 位' });
    const user = findUserByUid(uid);
    if (!user || user.disabled) return res.status(404).json({ error: '未找到该用户' });
    return res.json({ user: { id: user.id, username: user.username, displayName: user.displayName, uid: user.uid } });
  });

  return r;
};
