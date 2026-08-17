// 授权辅助（plan §7 RBAC）：角色判定 + 项目访问范围 + SQL 过滤片段。
// 设计：admin 可见全部；member 仅可见其所属项目（project_members）内的资源，
// 以及本人创建（created_by）的资源。资源无权访问时由调用方返回 404（§7.3，不暴露存在性）。
import { cachedPrepare, listProjectsForUser } from './db';

export type ProjectScope =
  | { admin: true }
  | { admin: false; userId: number; projects: string[] };

/** 数据集访问范围的扁平表示（供 db.ts 的 scoped 查询使用，避免 db↔authz 运行时循环依赖）。 */
export interface DanjingAccessScope {
  admin: boolean;
  userId: number;
  projects: string[];
}

export const toDanjingAccessScope = (scope: ProjectScope): DanjingAccessScope =>
  scope.admin
    ? { admin: true, userId: 0, projects: [] }
    : { admin: false, userId: scope.userId, projects: scope.projects };

/** 查用户角色（session 不载 role，按 id 查库；主键查询 + cachedPrepare，每请求都会调用）。 */
export const getUserRole = (userId: number): string =>
  (
    cachedPrepare('SELECT role FROM users WHERE id = ?').get(userId) as
      | { role?: string }
      | undefined
  )?.role ?? 'member';

export const isAdminUser = (userId: number): boolean => getUserRole(userId) === 'admin';

/**
 * 计算用户的项目访问范围。admin → 全部；member → 其所属项目名集合。
 */
export const resolveProjectScope = (userId: number): ProjectScope =>
  isAdminUser(userId)
    ? { admin: true }
    : { admin: false, userId, projects: listProjectsForUser(userId) };

/** 该用户能否访问某个项目名（admin 总是允许；member 须在所属集合内）。 */
export const canAccessProject = (
  scope: ProjectScope,
  projectName: string | null | undefined,
): boolean => scope.admin || (projectName != null && scope.projects.includes(projectName));

/**
 * 生成 SQL 过滤片段（前缀含 ' AND '），用于在 project/created_by 列上做成员级授权。
 * admin 返回空片段（不过滤）。member 可见：created_by = 本人 OR project IN 所属集合。
 */
export const projectScopeClause = (
  scope: ProjectScope,
  projectCol = 'project',
  creatorCol = 'created_by',
): { sql: string; params: Array<number | string> } => {
  if (scope.admin) return { sql: '', params: [] };
  const placeholders = scope.projects.map(() => '?').join(',');
  const projectIn = scope.projects.length ? ` OR ${projectCol} IN (${placeholders})` : '';
  return {
    sql: ` AND (${creatorCol} = ?${projectIn})`,
    params: [scope.userId, ...scope.projects],
  };
};
