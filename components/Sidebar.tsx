import React from 'react';
import { Link, NavLink } from 'react-router-dom';
import {
  LayoutDashboard, Database, PenTool, BrainCircuit, BarChart2,
  Box, Server, Activity, BookOpen, Settings, PanelLeftClose, PanelLeftOpen,
  Presentation, FolderKanban, Users, Layers,
} from 'lucide-react';
import { useProjects } from './ProjectContext';
import { PROJECT_ROLE_LABEL, PROJECT_ROLE_STYLE } from '../types';

const navItems = [
  { name: '作业总览', path: '/overview', icon: LayoutDashboard },
  { name: '数据与样本管理', path: '/data', icon: Database },
  { name: '数据标注', path: '/annotation', icon: PenTool },
  { name: '模型训练', path: '/training', icon: BrainCircuit },
  { name: '模型评估', path: '/evaluation', icon: BarChart2 },
  { name: '模型注册与版本', path: '/models', icon: Box },
  { name: '推理服务', path: '/serving', icon: Server },
  { name: '监控与日志', path: '/monitoring', icon: Activity },
  { name: '接口文档', path: '/api-docs', icon: BookOpen },
  { name: '推理展示', path: '/prediction-results', icon: Presentation },
];

export interface SidebarProps {
  /** 是否收起（80px）；展开为 240px */
  collapsed: boolean;
  /** 切换收起 / 展开 */
  onToggle: () => void;
  /** 是否管理员（控制「系统设置」入口可见性） */
  isAdmin?: boolean;
}

/**
 * 桌面端固定侧栏。
 * - 展开宽度 240px，收起宽度 80px，符合工作台侧边导航规范。
 * - 两态下均保留：导航图标、当前项高亮、品牌 Logo/缩写、系统设置入口。
 * - 收起时仅显示图标，鼠标悬停可见 title 提示。
 * - v3：底部「项目」面板是全站唯一的项目选择入口（选定后所有页面只显示该项目数据）。
 */
const Sidebar: React.FC<SidebarProps> = ({ collapsed, onToggle, isAdmin }) => {
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const { projects, loading, selectedProject, setSelectedProject } = useProjects();

  return (
    <aside
      aria-label="主导航"
      className={`${
        collapsed ? 'w-20' : 'w-[240px]'
      } bg-white text-oil-ink h-screen flex flex-col fixed left-0 top-0 overflow-y-auto overflow-x-hidden z-30 border-r border-oil-border transition-[width] duration-200 ease-out`}
    >
      {/* 品牌 / Logo */}
      <Link
        to="/"
        aria-label="返回平台首页"
        title="返回平台首页"
        className={`h-16 flex items-center gap-3 border-b border-[#BBDDFF] bg-oil-red-soft ${
          collapsed ? 'justify-center px-2' : 'px-5'
        } transition-colors hover:bg-[#D8EAFF] focus-visible:outline focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-oil-red`}
      >
        <img
          src="/oil-assets/logo.png"
          alt="岩相古地理AI智能服务"
          className="w-10 h-10 object-contain rounded-sm p-1 shrink-0"
        />
        {collapsed ? null : (
          <div className="min-w-0">
            <span className="block font-bold text-sm tracking-tight text-oil-red-dark">岩相古地理AI智能服务</span>
          </div>
        )}
      </Link>

      {/* 收起 / 展开按钮 */}
      <button
        type="button"
        onClick={onToggle}
        aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
        aria-expanded={!collapsed}
        title={collapsed ? '展开侧栏' : '收起侧栏'}
        className={`mx-3 mt-3 mb-1 flex items-center gap-3 py-2 text-slate-500 hover:text-oil-red hover:bg-oil-red-soft rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red ${
          collapsed ? 'justify-center px-0' : 'px-4'
        }`}
      >
        <ToggleIcon size={19} className="shrink-0" />
        {!collapsed ? <span className="text-sm font-medium">收起菜单</span> : null}
      </button>

      {/* 导航 */}
      <nav className="flex-1 p-3 space-y-1" aria-label="功能导航">
        {!collapsed ? (
          <p className="px-4 pt-2 pb-1 text-[10px] tracking-[.18em] text-slate-400">作业导航</p>
        ) : null}
        {navItems.map((item) => {
          const Icon = item.icon;
          return (
            <NavLink
              key={item.path}
              to={item.path}
              end
              title={collapsed ? item.name : undefined}
              className={({ isActive }) =>
                `flex items-center gap-3 py-3 transition-colors rounded ${
                  collapsed ? 'justify-center px-0' : 'px-4'
                } ${
                  isActive
                    ? 'bg-oil-red text-white shadow-sm shadow-blue-900/20'
                    : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
                }`
              }
            >
              <Icon size={19} className="shrink-0" />
              {!collapsed ? <span className="text-sm font-medium">{item.name}</span> : null}
            </NavLink>
          );
        })}
      </nav>

      {/* 我的项目 / 工友 + 全局项目选择器（v3） */}
      <div className="p-3 border-t border-oil-border space-y-1">
        {!collapsed ? (
          <p className="px-4 pt-1 pb-1 text-[10px] tracking-[.18em] text-slate-400">协作</p>
        ) : null}
        <NavLink
          to="/projects"
          title={collapsed ? '我的项目' : undefined}
          className={({ isActive }) =>
            `flex items-center gap-3 py-3 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red ${
              collapsed ? 'justify-center px-0' : 'px-4'
            } ${
              isActive
                ? 'bg-oil-red text-white'
                : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
            }`
          }
        >
          <FolderKanban size={19} className="shrink-0" />
          {!collapsed ? <span className="text-sm font-medium">我的项目</span> : null}
        </NavLink>
        <NavLink
          to="/contacts"
          title={collapsed ? '工友' : undefined}
          className={({ isActive }) =>
            `flex items-center gap-3 py-3 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red ${
              collapsed ? 'justify-center px-0' : 'px-4'
            } ${
              isActive
                ? 'bg-oil-red text-white'
                : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
            }`
          }
        >
          <Users size={19} className="shrink-0" />
          {!collapsed ? <span className="text-sm font-medium">工友</span> : null}
        </NavLink>

        {/* 项目选择器：全站唯一的项目维度入口（仅展开态显示；收起态经「我的项目」页管理） */}
        {!collapsed ? (
          <div className="mt-2 rounded border border-oil-border bg-stone-50 px-2 py-2" role="group" aria-label="项目选择">
            <p className="flex items-center gap-1.5 px-2 pb-1.5 text-[10px] tracking-[.14em] text-slate-400">
              <Layers size={11} /> 当前项目
            </p>
            <button
              type="button"
              onClick={() => setSelectedProject(null)}
              className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] transition-colors ${
                selectedProject == null
                  ? 'bg-oil-red text-white'
                  : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
              }`}
            >
              <span className="flex-1 truncate">全部项目</span>
            </button>
            {loading && projects.length === 0 ? (
              <p className="px-2 py-1.5 text-xs text-slate-300">加载中…</p>
            ) : null}
            {projects.map((p) => (
              <button
                key={p.id}
                type="button"
                title={`切换到「${p.name}」（我的身份：${PROJECT_ROLE_LABEL[p.role]}）`}
                onClick={() => setSelectedProject(p.name)}
                className={`mt-0.5 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] transition-colors ${
                  selectedProject === p.name
                    ? 'bg-oil-red text-white'
                    : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
                }`}
              >
                <span className="flex-1 truncate">{p.name}</span>
                <span
                  className={`shrink-0 rounded px-1 py-px text-[9px] leading-none ${
                    selectedProject === p.name ? 'bg-white/25 text-white' : PROJECT_ROLE_STYLE[p.role]
                  }`}
                >
                  {PROJECT_ROLE_LABEL[p.role]}
                </span>
              </button>
            ))}
            {projects.length === 0 && !loading ? (
              <p className="px-2 py-1.5 text-xs leading-relaxed text-slate-400">
                还没有项目，到「我的项目」创建一个吧
              </p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 系统设置入口（仅管理员）：用户 / 邀请码管理 */}
      {isAdmin ? (
        <div className="p-3 border-t border-oil-border">
          <NavLink
            to="/settings"
            title={collapsed ? '系统设置' : undefined}
            className={({ isActive }) =>
              `flex items-center gap-3 py-3 w-full rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red ${
                collapsed ? 'justify-center px-0' : 'px-4'
              } ${
                isActive
                  ? 'bg-oil-red text-white'
                  : 'text-slate-600 hover:bg-oil-red-soft hover:text-oil-red'
              }`
            }
          >
            <Settings size={19} className="shrink-0" />
            {!collapsed ? <span className="text-sm font-medium">系统设置</span> : null}
          </NavLink>
        </div>
      ) : null}
    </aside>
  );
};

export default Sidebar;
