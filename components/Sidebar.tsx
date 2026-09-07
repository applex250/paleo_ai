import React from 'react';
import { Link, NavLink } from 'react-router-dom';
import {
  LayoutDashboard, Database, PenTool, BrainCircuit, BarChart2,
  Box, Server, Activity, BookOpen, Settings, PanelLeftClose, PanelLeftOpen,
  Presentation,
} from 'lucide-react';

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
 */
const Sidebar: React.FC<SidebarProps> = ({ collapsed, onToggle, isAdmin }) => {
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;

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

      {/* 系统设置入口（仅管理员）：用户 / 邀请码 / 项目成员管理 */}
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
