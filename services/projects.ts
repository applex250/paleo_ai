// 项目自助管理 / 工友通讯录 / 用户查找（v3）的 API 封装。
// 权限约定：写操作失败由后端返回 403 + 中文原因，http.ts 全局弹「无法使用」；
// 这里只做数据解析与轻量错误传递。
import { apiFetch } from './http';
import type { ContactInfo, ProjectMemberInfo, ProjectWithRole } from '../types';

const json = async <T>(res: Response): Promise<T> => {
  if (!res.ok) {
    let error = `请求失败（${res.status}）`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) error = body.error;
    } catch {
      /* 非 JSON 响应用通用文案 */
    }
    throw new Error(error);
  }
  return (await res.json()) as T;
};

// ---- 我的项目 ----

export const fetchMyProjects = async (): Promise<ProjectWithRole[]> => {
  const data = await json<{ projects: ProjectWithRole[] }>(
    await apiFetch('/api/projects'),
  );
  return data.projects ?? [];
};

export const createProject = async (name: string, description?: string): Promise<void> => {
  await json(await apiFetch('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, description }),
  }));
};

export interface ProjectDetailPayload {
  project: { id: number; name: string; description: string | null; createdAt: string; createdBy: number | null };
  myRole: ProjectWithRole['role'];
  members: ProjectMemberInfo[];
  dataCount: number;
}

export const fetchProjectDetail = async (id: number): Promise<ProjectDetailPayload> =>
  json(await apiFetch(`/api/projects/${id}`));

export const updateProject = async (
  id: number,
  patch: { name?: string; description?: string },
): Promise<void> => {
  await json(await apiFetch(`/api/projects/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }));
};

export const deleteProject = async (id: number): Promise<void> => {
  await json(await apiFetch(`/api/projects/${id}`, { method: 'DELETE' }));
};

export const addProjectMember = async (
  projectId: number,
  uid: string,
  role: 'maintainer' | 'annotator',
): Promise<void> => {
  await json(await apiFetch(`/api/projects/${projectId}/members`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uid, role }),
  }));
};

export const updateProjectMemberRole = async (
  projectId: number,
  uid: string,
  role: 'maintainer' | 'annotator',
): Promise<void> => {
  await json(await apiFetch(`/api/projects/${projectId}/members/${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role }),
  }));
};

export const removeProjectMember = async (projectId: number, uid: string): Promise<void> => {
  await json(
    await apiFetch(`/api/projects/${projectId}/members/${encodeURIComponent(uid)}`, {
      method: 'DELETE',
    }),
  );
};

export const leaveProject = async (projectId: number): Promise<void> => {
  await json(await apiFetch(`/api/projects/${projectId}/leave`, { method: 'POST' }));
};

// ---- 工友 ----

export const fetchContacts = async (): Promise<ContactInfo[]> => {
  const data = await json<{ contacts: ContactInfo[] }>(await apiFetch('/api/contacts'));
  return data.contacts ?? [];
};

export const addContact = async (uid: string, note?: string): Promise<void> => {
  await json(await apiFetch('/api/contacts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uid, note }),
  }));
};

export const removeContact = async (uid: string): Promise<void> => {
  await json(await apiFetch(`/api/contacts/${encodeURIComponent(uid)}`, { method: 'DELETE' }));
};

// ---- 用户查找（添加工友第一步：按 uid 精确匹配）----

export interface UserBrief {
  id: number;
  username: string;
  displayName: string | null;
  uid: string;
}

export const lookupUser = async (uid: string): Promise<UserBrief> => {
  const data = await json<{ user: UserBrief }>(
    await apiFetch(`/api/users/lookup?uid=${encodeURIComponent(uid)}`),
  );
  return data.user;
};
