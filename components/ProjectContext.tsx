import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AuthUser, ProjectWithRole } from '../types';
import { fetchMyProjects } from '../services/projects';

/**
 * 全局项目上下文（v3）：侧边栏底部「项目」面板是全站唯一的项目选择入口。
 * selectedProject = null 表示「全部项目」（各页显示全部可见数据）；
 * 选定某项目后所有页面只显示该项目数据。选择按用户持久化 localStorage。
 */
export interface ProjectContextApi {
  /** 我参与的项目（含自建；owner 在前） */
  projects: ProjectWithRole[];
  loading: boolean;
  /** 当前选定项目名；null = 全部项目 */
  selectedProject: string | null;
  setSelectedProject: (name: string | null) => void;
  /** 重新拉取（新建/改名/退出项目后调用） */
  refresh: () => Promise<void>;
}

const ProjectContext = createContext<ProjectContextApi | null>(null);

export const useProjects = (): ProjectContextApi => {
  const ctx = useContext(ProjectContext);
  if (!ctx) throw new Error('useProjects 必须在 ProjectProvider 内使用');
  return ctx;
};

const storageKey = (userId: number): string => `aiops.selectedProject.${userId}`;

export const ProjectProvider: React.FC<{ user: AuthUser; children: React.ReactNode }> = ({
  user,
  children,
}) => {
  const [projects, setProjects] = useState<ProjectWithRole[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedProject, setSelected] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(storageKey(user.id));
    } catch {
      return null;
    }
  });

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const list = await fetchMyProjects();
      setProjects(list);
      // 选定的项目已不存在（被删/退出）时回退到「全部项目」
      setSelected((cur) => (cur != null && !list.some((p) => p.name === cur) ? null : cur));
    } catch {
      setProjects([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, user.id]);

  const setSelectedProject = useCallback(
    (name: string | null): void => {
      setSelected(name);
      try {
        if (name == null) window.localStorage.removeItem(storageKey(user.id));
        else window.localStorage.setItem(storageKey(user.id), name);
      } catch {
        /* localStorage 不可用时仅保留内存态 */
      }
    },
    [user.id],
  );

  const api = useMemo<ProjectContextApi>(
    () => ({ projects, loading, selectedProject, setSelectedProject, refresh }),
    [projects, loading, selectedProject, setSelectedProject, refresh],
  );

  return <ProjectContext.Provider value={api}>{children}</ProjectContext.Provider>;
};
