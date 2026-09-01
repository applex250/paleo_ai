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
      <div className="flex items-center gap-2 text-[#f40404] mb-7"><ShieldCheck size={20} /><span className="text-sm font-bold tracking-wide">身份验证</span></div>
      <h2 className="text-3xl font-bold text-[#282828]">欢迎登录</h2>
      <p className="text-sm text-stone-500 mt-2 mb-8">请使用您的作业账户继续。</p>
      <form onSubmit={submit} className="space-y-5">
        <label className="block text-sm font-medium text-stone-700">用户名<input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus className="mt-2 w-full px-4 py-3 border border-stone-300 focus:border-[#f40404] focus:ring-1 focus:ring-[#f40404] outline-none text-sm" placeholder="请输入用户名" /></label>
        <label className="block text-sm font-medium text-stone-700">密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-2 w-full px-4 py-3 border border-stone-300 focus:border-[#f40404] focus:ring-1 focus:ring-[#f40404] outline-none text-sm" placeholder="请输入密码" /></label>
        {error && <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border-l-4 border-[#f40404] px-3 py-3"><AlertCircle size={15} /> {error}</div>}
        <button type="submit" disabled={loading} className="w-full bg-[#f40404] hover:bg-[#c90000] disabled:opacity-60 text-white py-3.5 text-sm font-bold flex items-center justify-center gap-2 transition-colors">
          {loading ? <Loader2 size={17} className="animate-spin" /> : <LogIn size={17} />}{loading ? '登录中…' : '进入作业平台'}
        </button>
        <p className="text-sm text-stone-500 text-center pt-1">
          还没有账号？<a href="#/register" className="text-[#f40404] hover:underline font-medium">使用邀请码注册</a>
        </p>
      </form>
    </AuthShell>
  );
};

export default Login;
