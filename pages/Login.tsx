import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogIn, Loader2, AlertCircle, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../services/http';
import AuthShell from './auth/AuthShell';
import type { AuthUser } from '../types';

const Login: React.FC<{ onLogin: (u: AuthUser) => void }> = ({ onLogin }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username || !password) { setError('请输入用户名和密码'); return; }
    setLoading(true); setError('');
    try {
      const res = await apiFetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
      const data = await res.json();
      if (!res.ok) { setError(data.error || '登录失败'); return; }
      onLogin(data.user as AuthUser);
      const from = new URLSearchParams(window.location.hash.split('?')[1] || '').get('from') || '/';
      navigate(from, { replace: true });
    } catch { setError('网络错误，请重试'); }
    finally { setLoading(false); }
  };

  return (
    <AuthShell>
      <div className="flex items-center gap-2 text-oil-red mb-7"><ShieldCheck size={20} /><span className="text-sm font-bold tracking-wide">身份验证</span></div>
      <h2 className="text-3xl font-bold text-oil-ink">欢迎登录</h2>
      <p className="text-sm text-stone-500 mt-2 mb-8">请使用您的作业账户继续。</p>
      <form onSubmit={submit} className="space-y-5">
        <label className="block text-sm font-medium text-stone-700">用户名<input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus className="mt-2 min-h-11 w-full rounded px-4 py-3 border border-oil-border hover:border-oil-red focus:border-oil-red focus:ring-2 focus:ring-oil-red/15 outline-none text-sm" placeholder="请输入用户名" /></label>
        <label className="block text-sm font-medium text-stone-700">密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-2 min-h-11 w-full rounded px-4 py-3 border border-oil-border hover:border-oil-red focus:border-oil-red focus:ring-2 focus:ring-oil-red/15 outline-none text-sm" placeholder="请输入密码" /></label>
        {error && <div className="flex items-center gap-2 text-sm text-[#CC0033] bg-[#FFF0F2] border-l-4 border-[#CC0033] px-3 py-3"><AlertCircle size={15} /> {error}</div>}
        <button type="submit" disabled={loading} className="w-full rounded bg-oil-red hover:bg-oil-red-dark disabled:bg-[#BBDDFF] text-white py-3.5 text-sm font-bold flex items-center justify-center gap-2 transition-colors">
          {loading ? <Loader2 size={17} className="animate-spin" /> : <LogIn size={17} />}{loading ? '登录中…' : '进入作业平台'}
        </button>
        <p className="text-sm text-stone-500 text-center pt-1">
          还没有账号？<a href="#/register" className="text-oil-red hover:underline font-medium">使用邀请码注册</a>
        </p>
      </form>
    </AuthShell>
  );
};

export default Login;
