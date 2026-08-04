import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LogIn, Loader2, AlertCircle, ShieldCheck } from 'lucide-react';
import { apiFetch } from '../services/http';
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
    <div className="min-h-screen grid grid-cols-[1.2fr_.8fr] bg-[#282828]">
      <section className="relative overflow-hidden flex flex-col justify-end p-16 bg-cover bg-center" style={{ backgroundImage: "url('/oil-assets/login-background.png')" }}>
        <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/55 to-black/35" />
        <div className="absolute inset-0 oil-log-grid-dark opacity-40" />
        <div className="absolute left-8 top-0 bottom-0 oil-depth-ruler w-3 text-[#ffb800]/50" aria-hidden="true" />
        <div className="relative max-w-2xl text-white">
          <div className="w-12 h-1 bg-[#ffb800] mb-7" />
          <p className="text-sm tracking-[.22em] text-[#ffb800] mb-4">CNOOC · WELL LOG INTELLIGENCE</p>
          <h1 className="text-5xl font-bold leading-tight">油气数据智能标注<br />与模型作业平台</h1>
          <p className="mt-6 text-stone-200 max-w-lg leading-7">贯通测井数据、沉积相标注、模型训练与应用，为油气勘探开发提供可信赖的作业能力。</p>
        </div>
      </section>
      <section className="relative flex items-center justify-center bg-[#f4f2ef] px-14">
        <div className="absolute inset-0 oil-log-grid" aria-hidden="true" />
        <div className="absolute top-0 left-0 right-0 h-2 bg-[#ffb800]" />
        <div className="relative w-full max-w-md">
          <div className="flex items-center gap-4 mb-12">
            <img src="/oil-assets/cnooc-logo.png" alt="中国海油" className="w-14 h-14 object-contain" />
            <div className="border-l-2 border-[#f40404] pl-4"><p className="font-bold text-xl text-[#282828]">油气智能作业平台</p><p className="text-xs tracking-widest text-stone-500 mt-1">安全作业入口</p></div>
          </div>
          <div className="bg-white border border-[#e7e2dc] shadow-2xl shadow-stone-300/40 px-10 py-11">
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
            </form>
          </div>
        </div>
      </section>
    </div>
  );
};

export default Login;
