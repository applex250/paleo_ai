// 授权核心（v3：扁平用户 + 项目为中心）。
// 项目内三级角色 owner ⊃ maintainer ⊃ annotator；数据可见性 = 项目成员资格；
// 系统管理员（users.role='admin'，隐藏运维角色）全量可见且视为 owner 级权限。
// 项目内角色不足 → 403 + 中文原因（前端全局弹「无法使用」）；
// 非成员/不存在 → 404（不暴露存在性）。
import { cachedPrepare, listProjectRolesForUser } from './db';

/** 项目内角色：所有者（创建者）/ 可编辑 / 标注员。 */
export type ProjectRole = 'owner' | 'maintainer' | 'annotator';

export const PROJECT_ROLE_LABEL: Record<ProjectRole, string> = {
  owner: '所有者',
  maintainer: '可编辑',
  annotator: '标注员',
};

const ROLE_RANK: Record<ProjectRole, number> = { annotator: 1, maintainer: 2, owner: 3 };

export const roleAtLeast = (
  role: ProjectRole | null | undefined,
  min: ProjectRole,
): boolean => role != null && ROLE_RANK[role] >= ROLE_RANK[min];

export const isProjectRole = (v: unknown): v is ProjectRole =>
  v === 'owner' || v === 'maintainer' || v === 'annotator';

export type ProjectScope =
  | { admin: true }
  | {
      admin: false;
      userId: number;
      /** 项目名 → 项目内角色 */
      memberships: Map<string, ProjectRole>;
      /** memberships 的键集合（供旧调用点 scope.projects.includes(...) 直接复用）。 */
      projects: string[];
    };

/** 数据集访问范围的扁平表示（供 db.ts 的 scoped 查询使用，避免 db↔authz 运行时循环依赖）。 */
export interface DanjingAccessScope {
  admin: boolean;
  userId: number;
  projects: string[];
}

export const toDanjingAccessScope = (scope: ProjectScope): DanjingAccessScope =>
  scope.admin
    ? { admin: true, userId: 0, projects: [] }
    : { admin: false, userId: scope.userId, projects: [...scope.memberships.keys()] };

/** 查用户全局角色（session 不载 role，按 id 查库；主键查询 + cachedPrepare，每请求都会调用）。 */
export const getUserRole = (userId: number): string =>
  (
    cachedPrepare('SELECT role FROM users WHERE id = ?').get(userId) as
      | { role?: string }
      | undefined
  )?.role ?? 'member';

export const isAdminUser = (userId: number): boolean => getUserRole(userId) === 'admin';

/**
 * 计算用户的项目访问范围。系统管理员 → 全部；普通用户 → 成员资格映射（项目名 → 角色）。
 */
export const resolveProjectScope = (userId: number): ProjectScope => {
  if (isAdminUser(userId)) return { admin: true };
  const memberships = listProjectRolesForUser(userId);
  return { admin: false, userId, memberships, projects: [...memberships.keys()] };
};

/** 该用户能否访问某个项目（可见性 = 成员资格；系统管理员全见）。 */
export const canAccessProject = (
  scope: ProjectScope,
  projectName: string | null | undefined,
): boolean =>
  scope.admin || (projectName != null && scope.memberships?.has(String(projectName).trim()) === true);

/** 项目内角色；系统管理员视为 owner，非成员返回 null。 */
export const getProjectRole = (
  scope: ProjectScope,
  projectName: string | null | undefined,
): ProjectRole | null => {
  if (scope.admin) return 'owner';
  const name = projectName == null ? '' : String(projectName).trim();
  if (!name) return null;
  return scope.memberships.get(name) ?? null;
};

export interface ProjectRoleDenied {
  status: 403 | 404;
  error: string;
}

/**
 * 校验「项目内角色是否达到最低要求」。通过返回 null；否则返回应答：
 * 非成员/项目不存在 → 404（不暴露存在性）；角色不足 → 403 + 中文原因。
 * 系统管理员直接放行（视为 owner）。
 */
export const checkProjectRole = (
  scope: ProjectScope,
  projectName: string | null | undefined,
  min: ProjectRole,
): ProjectRoleDenied | null => {
  if (scope.admin) return null;
  const name = projectName == null ? '' : String(projectName).trim();
  const role = name ? scope.memberships.get(name) : undefined;
  if (name === '' || role == null) {
    return { status: 404, error: '项目不存在或无权访问' };
  }
  if (!roleAtLeast(role, min)) {
    return {
      status: 403,
      error: `无法使用：该操作需要「${PROJECT_ROLE_LABEL[min]}」权限`,
    };
  }
  return null;
};

/**
 * 生成 SQL 过滤片段（前缀含 ' AND '），在 project 列上按成员资格过滤。
 * 系统管理员返回空片段（不过滤）；无任何成员资格返回恒假片段。
 * creatorCol 仅为兼容旧调用签名保留：成员资格模型下不再按创建者放行。
 */
export const projectScopeClause = (
  scope: ProjectScope,
  projectCol = 'project',
  _creatorCol = 'created_by',
): { sql: string; params: Array<number | string> } => {
  if (scope.admin) return { sql: '', params: [] };
  if (scope.projects.length === 0) return { sql: ' AND 0', params: [] };
  const placeholders = scope.projects.map(() => '?').join(',');
  return {
    sql: ` AND ${projectCol} IN (${placeholders})`,
    params: [...scope.projects],
  };
};
