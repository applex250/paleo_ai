// 账号系统 API：注册（Login/Register 页直连 /api/auth）与系统管理页（/api/admin）。
// 统一走 apiFetch（带 cookie + 401 全局拦截）；类型与 server/accountAdmin.ts 响应对齐。
import { apiFetch } from './http';

export interface AdminUser {
  id: number;
  username: string;
  displayName: string | null;
  role: 'admin' | 'member';
  disabled: number;
  createdAt: string;
  projects: Array<{ id: number; name: string; role: string }>;
}

export interface InviteSummary {
  code: string;
  note: string | null;
  role: 'admin' | 'member';
  maxUses: number;
  usedCount: number;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  createdBy: number;
  status: 'valid' | 'exhausted' | 'expired';
}

export interface ProjectMember {
  userId: number;
  username: string;
  displayName: string | null;
  role: string;
}

export interface AdminProject {
  id: number;
  name: string;
  createdBy: number | null;
  createdAt: string;
  members: ProjectMember[];
}

const jsonError = async (res: Response): Promise<string> => {
  try {
    const data = (await res.json()) as { error?: string };
    return data.error || `请求失败（${res.status}）`;
  } catch {
    return `请求失败（${res.status}）`;
  }
};

const post = async (url: string, body?: unknown, method: 'POST' | 'PATCH' | 'DELETE' = 'POST'): Promise<void> => {
  const res = await apiFetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(await jsonError(res));
};

// ---- 用户管理 ----
export const listUsers = async (): Promise<AdminUser[]> => {
  const res = await apiFetch('/api/admin/users');
  if (!res.ok) throw new Error(await jsonError(res));
  return ((await res.json()) as { users: AdminUser[] }).users;
};

export const updateUser = (id: number, patch: { role?: string; displayName?: string; disabled?: number }): Promise<void> =>
  post(`/api/admin/users/${id}`, patch, 'PATCH');

export const resetUserPassword = (id: number, newPassword: string): Promise<void> =>
  post(`/api/admin/users/${id}/reset-password`, { newPassword });

// ---- 邀请码 ----
export const listInvites = async (): Promise<InviteSummary[]> => {
  const res = await apiFetch('/api/admin/invites');
  if (!res.ok) throw new Error(await jsonError(res));
  return ((await res.json()) as { invites: InviteSummary[] }).invites;
};

export const createInvite = async (opts: {
  note?: string;
  role?: 'admin' | 'member';
  maxUses?: number;
  expiresInDays?: number | null;
}): Promise<InviteSummary> => {
  const res = await apiFetch('/api/admin/invites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts),
  });
  if (!res.ok) throw new Error(await jsonError(res));
  return ((await res.json()) as { invite: InviteSummary }).invite;
};

export const deleteInvite = (code: string): Promise<void> => post(`/api/admin/invites/${code}`, undefined, 'DELETE');

// ---- 项目与成员 ----
export const listProjects = async (): Promise<AdminProject[]> => {
  const res = await apiFetch('/api/admin/projects');
  if (!res.ok) throw new Error(await jsonError(res));
  return ((await res.json()) as { projects: AdminProject[] }).projects;
};

export const createProject = async (name: string): Promise<AdminProject> => {
  const res = await apiFetch('/api/admin/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!res.ok) throw new Error(await jsonError(res));
  return ((await res.json()) as { project: AdminProject }).project;
};

export const addProjectMember = (projectId: number, userId: number, role?: string): Promise<void> =>
  post(`/api/admin/projects/${projectId}/members`, { userId, role });

export const removeProjectMember = (projectId: number, userId: number): Promise<void> =>
  post(`/api/admin/projects/${projectId}/members/${userId}`, undefined, 'DELETE');

// ---- 自助修改密码 ----
export const changeMyPassword = async (oldPassword: string, newPassword: string): Promise<void> => {
  const res = await apiFetch('/api/auth/change-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oldPassword, newPassword }),
  });
  if (!res.ok) throw new Error(await jsonError(res));
};

// 邀请码展示：5 位分组（存储为 10 位连续大写）。
export const formatInviteCode = (code: string): string =>
  code.length === 10 ? `${code.slice(0, 5)}-${code.slice(5)}` : code;
