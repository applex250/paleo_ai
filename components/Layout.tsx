import React, { useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import { Bell, Search, UserCircle, Radio } from 'lucide-react';
import type { AuthUser } from '../types';

/**
 * 应用外壳布局。
 * - 桌面端固定侧栏：展开 256px (w-64) / 收起约 80px (w-20)。
 * - 收起状态由 Layout 持有并下发给 Sidebar；主内容区左外边距同步切换，
 *   避免被 fixed 侧栏遮挡。
 * - 保留顶部状态栏、搜索、通知、用户与登出入口。
 */
const Layout: React.FC<{ user: AuthUser; onLogout: () => void }> = ({ user, onLogout }) => {
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1024);
  const location = useLocation();
  const isPlatformHome = location.pathname === '/';

  return (
    <div className="flex bg-oil-paper min-h-screen">
      <Sidebar collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} />

      {/* 主内容区：左外边距随侧栏宽度同步 */}
      <div
        className={`flex-1 min-w-0 flex flex-col transition-[margin] duration-200 ease-out ${
          collapsed ? 'ml-20' : 'ml-64'
        }`}
      >
        {/* 顶部状态栏 */}
        <div className="h-8 bg-oil-ink text-stone-300 px-8 hidden lg:flex items-center justify-between text-[11px]">
          <span className="flex items-center gap-2">
            <Radio size={12} className="text-oil-gold" /> 油气数据智能标注与模型作业平台 · 系统运行正常
          </span>
          <span>数据安全等级：受控 · 生产环境</span>
        </div>

        {/* 顶部操作栏 */}
        <header className="h-[72px] bg-white border-b-4 border-oil-red sticky top-0 z-20 px-4 sm:px-6 lg:px-8 flex items-center justify-end sm:justify-between gap-4 shadow-sm">
          <div className="hidden sm:flex items-center bg-[#f5f3f0] border border-oil-border rounded-sm px-4 py-2.5 w-full max-w-96">
            <Search size={18} className="text-slate-400 mr-2" />
            <input
              type="text"
              placeholder="搜索数据集、模型或任务..."
              className="bg-transparent border-none outline-none text-sm w-full text-slate-700 placeholder:text-slate-400"
            />
          </div>

          <div className="flex items-center gap-6">
            <button
              type="button"
              aria-label="通知"
              className="relative text-stone-500 hover:text-oil-red focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red rounded-full"
            >
              <Bell size={20} />
              <span className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-oil-gold rounded-full border-2 border-white"></span>
            </button>
            <div className="flex items-center gap-2">
              <UserCircle size={30} className="text-oil-red" />
              <div className="text-sm text-right hidden sm:block">
                <p className="font-medium text-slate-700">{user.displayName || user.username}</p>
                <button
                  onClick={onLogout}
                  className="text-xs text-stone-400 hover:text-oil-red transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red rounded-sm"
                >
                  登出
                </button>
              </div>
            </div>
          </div>
        </header>

        {/* 内容区 */}
        <main className={`${isPlatformHome ? 'p-0' : 'p-4 sm:p-6 lg:p-8'} min-w-0`}>
          <Outlet />
        </main>
      </div>
    </div>
  );
};

export default Layout;
