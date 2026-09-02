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
  /** 是否收起（约 80px）；展开为 256px */
  collapsed: boolean;
  /** 切换收起 / 展开 */
  onToggle: () => void;
  /** 是否管理员（控制「系统设置」入口可见性） */
  isAdmin?: boolean;
}

/**
 * 桌面端固定侧栏。
 * - 展开宽度 w-64 (256px)，收起宽度 w-20 (约 80px)。
 * - 两态下均保留：导航图标、当前项高亮、品牌 Logo/缩写、系统设置入口。
 * - 收起时仅显示图标，鼠标悬停可见 title 提示。
 */
const Sidebar: React.FC<SidebarProps> = ({ collapsed, onToggle, isAdmin }) => {
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;

  return (
    <aside
      aria-label="主导航"
      className={`${
        collapsed ? 'w-20' : 'w-64'
      } bg-oil-deep text-white h-screen flex flex-col fixed left-0 top-0 overflow-y-auto overflow-x-hidden z-30 border-r border-black transition-[width] duration-200 ease-out`}
    >
      {/* 品牌 / Logo */}
      <Link
        to="/"
        aria-label="返回平台首页"
        title="返回平台首页"
        className={`h-[104px] flex items-center gap-3 border-b-4 border-oil-gold bg-oil-red ${
          collapsed ? 'justify-center px-2' : 'px-5'
        } transition-colors hover:bg-oil-red-dark focus-visible:outline focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-oil-gold`}
      >
        <img
          src="/oil-assets/cnooc-logo.png"
          alt="中国海油"
          className="w-11 h-11 object-contain bg-white rounded-sm p-1 shrink-0"
        />
        {collapsed ? null : (
          <div className="min-w-0">
            <span className="block font-bold text-base tracking-tight">岩相古地理AI智能服务</span>
            <span className="text-[10px] text-red-100 tracking-[.14em]">AI Intelligent Service</span>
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
        className={`mx-3 mt-3 mb-1 flex items-center gap-3 py-2 text-stone-300 hover:text-white hover:bg-oil-deep rounded-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-gold ${
          collapsed ? 'justify-center px-0' : 'px-4'
        }`}
      >
        <ToggleIcon size={19} className="shrink-0" />
        {!collapsed ? <span className="text-sm font-medium">收起菜单</span> : null}
      </button>

      {/* 导航 */}
      <nav className="flex-1 p-3 space-y-1" aria-label="功能导航">
        {!collapsed ? (
          <p className="px-4 pt-2 pb-1 text-[10px] tracking-[.18em] text-stone-500">作业导航</p>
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
                `flex items-center gap-3 py-3 transition-colors ${
                  collapsed ? 'justify-center px-0' : 'px-4'
                } ${
                  isActive
                    ? 'bg-oil-red text-white shadow-lg shadow-red-950/40 rounded-sm border-l-4 border-oil-gold'
                    : 'text-stone-400 hover:bg-oil-deep hover:text-white rounded-sm'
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
        <div className="p-3 border-t border-stone-700">
          <NavLink
            to="/settings"
            title={collapsed ? '系统设置' : undefined}
            className={({ isActive }) =>
              `flex items-center gap-3 py-3 w-full rounded-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-gold ${
                collapsed ? 'justify-center px-0' : 'px-4'
              } ${
                isActive
                  ? 'bg-oil-red text-white border-l-4 border-oil-gold'
                  : 'text-stone-400 hover:bg-oil-deep hover:text-white'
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
