import React, { useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import Sidebar from './Sidebar';
import { Bell, Search, UserCircle, Radio, KeyRound } from 'lucide-react';
import { Modal } from './ui/Modal';
import { PrimaryButton, SecondaryButton, oilInputClass } from './ui/OilUI';
import { useToast } from './ui/Toast';
import { changeMyPassword } from '../services/account';
import type { AuthUser } from '../types';

/**
 * 应用外壳布局。
 * - 桌面端固定侧栏：展开 240px / 收起 80px，符合 UI 规范工作台布局。
 * - 收起状态由 Layout 持有并下发给 Sidebar；主内容区左外边距同步切换，
 *   避免被 fixed 侧栏遮挡。
 * - 保留顶部状态栏、搜索、通知、用户（修改密码/登出）入口。
 */
const Layout: React.FC<{ user: AuthUser; onLogout: () => void }> = ({ user, onLogout }) => {
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 1366);
  const location = useLocation();
  const isPlatformHome = location.pathname === '/';
  const toast = useToast();

  // 修改密码弹窗状态
  const [pwOpen, setPwOpen] = useState(false);
  const [pwBusy, setPwBusy] = useState(false);
  const [oldPw, setOldPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [newPw2, setNewPw2] = useState('');
  const [pwError, setPwError] = useState('');

  const closePwModal = (): void => {
    if (pwBusy) return;
    setPwOpen(false);
    setOldPw(''); setNewPw(''); setNewPw2(''); setPwError('');
  };

  const submitChangePassword = async (): Promise<void> => {
    setPwError('');
    if (!oldPw || !newPw || !newPw2) { setPwError('请填写完整'); return; }
    if (newPw.length < 8 || !/[a-zA-Z]/.test(newPw) || !/[0-9]/.test(newPw)) {
      setPwError('新密码需至少 8 位，且同时包含字母和数字'); return;
    }
    if (newPw !== newPw2) { setPwError('两次输入的新密码不一致'); return; }
    setPwBusy(true);
    try {
      await changeMyPassword(oldPw, newPw);
      toast.success('密码已修改，其他设备需重新登录');
      closePwModal();
    } catch (e) {
      setPwError(e instanceof Error ? e.message : '修改失败');
    } finally {
      setPwBusy(false);
    }
  };

  return (
    <div className="flex bg-oil-paper min-h-screen">
      <Sidebar collapsed={collapsed} onToggle={() => setCollapsed((v) => !v)} isAdmin={user.role === 'admin'} />

      {/* 主内容区：左外边距随侧栏宽度同步 */}
      <div
        className={`flex-1 min-w-0 flex flex-col transition-[margin] duration-200 ease-out ${
          collapsed ? 'ml-20' : 'ml-[240px]'
        }`}
      >
        {/* 顶部状态栏 */}
        <div className="h-8 border-b border-oil-border bg-white px-8 text-slate-600 hidden lg:flex items-center justify-between text-[11px]">
          <span className="flex items-center gap-2">
            <Radio size={12} className="text-oil-gold" /> 油气数据智能标注与模型作业平台 · 系统运行正常
          </span>
          <span>数据安全等级：受控 · 生产环境</span>
        </div>

        {/* 顶部操作栏 */}
        <header className="h-16 bg-white border-b border-oil-border sticky top-0 z-20 px-4 sm:px-6 lg:px-8 flex items-center justify-end sm:justify-between gap-4 shadow-sm">
          <div className="hidden sm:flex items-center bg-[#F5F5F5] border border-oil-border rounded px-4 py-2 w-full max-w-96">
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
                <p className="font-medium text-slate-700 flex items-center gap-1.5 justify-end">
                  <button
                    type="button"
                    title={`用户 ID：${user.uid ?? ''}（点击复制，用于添加工友）`}
                    onClick={() => {
                      if (!user.uid) return;
                      void navigator.clipboard?.writeText(user.uid).then(
                        () => toast.success(`用户 ID ${user.uid} 已复制`),
                        () => toast.error('复制失败，请手动选择复制'),
                      );
                    }}
                    className="rounded border border-oil-border bg-stone-50 px-1.5 py-px font-mono text-[10px] tracking-wide text-slate-500 transition-colors hover:border-oil-red hover:text-oil-red focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red"
                  >
                    ID {user.uid}
                  </button>
                  <span className="truncate max-w-40">{user.displayName || user.username}</span>
                  {user.role === 'admin' ? <span className="ml-1.5 text-[10px] text-oil-red align-middle">管理员</span> : null}
                </p>
                <div className="flex items-center gap-2 justify-end">
                  <button
                    onClick={() => setPwOpen(true)}
                    className="flex items-center gap-1 text-xs text-stone-400 hover:text-oil-red transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red rounded-sm"
                  >
                    <KeyRound size={11} /> 修改密码
                  </button>
                  <span className="text-stone-300">|</span>
                  <button
                    onClick={onLogout}
                    className="text-xs text-stone-400 hover:text-oil-red transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red rounded-sm"
                  >
                    登出
                  </button>
                </div>
              </div>
            </div>
          </div>
        </header>

        {/* 内容区 */}
        <main className={`${isPlatformHome ? 'p-0' : 'p-4 sm:p-6 lg:p-8'} min-w-0`}>
          <Outlet />
        </main>
      </div>

      {/* 修改密码弹窗 */}
      <Modal
        open={pwOpen}
        onClose={closePwModal}
        closable={!pwBusy}
        eyebrow="ACCOUNT SECURITY"
        title="修改密码"
        subtitle={user.username}
        footer={
          <>
            <SecondaryButton onClick={closePwModal} disabled={pwBusy}>取消</SecondaryButton>
            <PrimaryButton onClick={submitChangePassword} disabled={pwBusy}>{pwBusy ? '提交中…' : '确认修改'}</PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">旧密码
            <input type="password" value={oldPw} onChange={(e) => setOldPw(e.target.value)} autoComplete="current-password" className={`mt-1.5 ${oilInputClass}`} />
          </label>
          <label className="block text-sm font-medium text-slate-700">新密码
            <input type="password" value={newPw} onChange={(e) => setNewPw(e.target.value)} autoComplete="new-password" className={`mt-1.5 ${oilInputClass}`} placeholder="至少 8 位，含字母和数字" />
          </label>
          <label className="block text-sm font-medium text-slate-700">确认新密码
            <input type="password" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} autoComplete="new-password" className={`mt-1.5 ${oilInputClass}`} />
          </label>
          {pwError ? <p className="text-sm text-oil-red">{pwError}</p> : null}
          <p className="text-xs text-stone-400">修改成功后，其他已登录设备将自动退出。</p>
        </div>
      </Modal>
    </div>
  );
};

export default Layout;
