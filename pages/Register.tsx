import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { UserPlus, Loader2, AlertCircle, Ticket } from 'lucide-react';
import { apiFetch } from '../services/http';
import AuthShell from './auth/AuthShell';
import type { AuthUser } from '../types';

const USERNAME_RE = /^[a-zA-Z0-9_\-\u4e00-\u9fa5]{2,32}$/;

/**
 * 邀请码注册页：与登录页共用 AuthShell 外壳。
 * 前端做同构校验（用户名 2-32 位、密码 ≥8 位且含字母数字、两次一致），最终以后端校验为准。
 */
const Register: React.FC<{ onRegister: (u: AuthUser) => void }> = ({ onRegister }) => {
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const inputCls =
    'mt-2 w-full px-4 py-3 border border-stone-300 focus:border-[#f40404] focus:ring-1 focus:ring-[#f40404] outline-none text-sm';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!username || !password || !inviteCode) { setError('请填写用户名、密码和邀请码'); return; }
    if (!USERNAME_RE.test(username.trim())) { setError('用户名需 2-32 位，可包含字母、数字、下划线、连字符或中文'); return; }
    if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
      setError('密码需至少 8 位，且同时包含字母和数字'); return;
    }
    if (password !== password2) { setError('两次输入的密码不一致'); return; }
    setLoading(true);
    try {
      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, displayName, inviteCode }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error || '注册失败'); return; }
      onRegister(data.user as AuthUser);
      navigate('/', { replace: true });
    } catch { setError('网络错误，请重试'); }
    finally { setLoading(false); }
  };

  return (
    <AuthShell>
      <div className="flex items-center gap-2 text-[#f40404] mb-7"><Ticket size={20} /><span className="text-sm font-bold tracking-wide">账号注册</span></div>
      <h2 className="text-3xl font-bold text-[#282828]">邀请码注册</h2>
      <p className="text-sm text-stone-500 mt-2 mb-8">请向管理员索取邀请码后注册账户。</p>
      <form onSubmit={submit} className="space-y-4">
        <label className="block text-sm font-medium text-stone-700">用户名<input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoFocus className={inputCls} placeholder="2-32 位，字母 / 数字 / 中文" /></label>
        <label className="block text-sm font-medium text-stone-700">显示名<span className="text-stone-400 font-normal">（选填）</span><input type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={inputCls} placeholder="他人可见的昵称" /></label>
        <label className="block text-sm font-medium text-stone-700">密码<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} className={inputCls} placeholder="至少 8 位，含字母和数字" /></label>
        <label className="block text-sm font-medium text-stone-700">确认密码<input type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} className={inputCls} placeholder="再次输入密码" /></label>
        <label className="block text-sm font-medium text-stone-700">邀请码<input type="text" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} className={`${inputCls} font-mono uppercase tracking-widest`} placeholder="如 7K2M9-XQA3F（不区分大小写）" /></label>
        {error && <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border-l-4 border-[#f40404] px-3 py-3"><AlertCircle size={15} /> {error}</div>}
        <button type="submit" disabled={loading} className="w-full bg-[#f40404] hover:bg-[#c90000] disabled:opacity-60 text-white py-3.5 text-sm font-bold flex items-center justify-center gap-2 transition-colors">
          {loading ? <Loader2 size={17} className="animate-spin" /> : <UserPlus size={17} />}{loading ? '注册中…' : '注册并进入平台'}
        </button>
        <p className="text-sm text-stone-500 text-center pt-1">
          已有账号？<a href="#/login" className="text-[#f40404] hover:underline font-medium">返回登录</a>
        </p>
      </form>
    </AuthShell>
  );
};

export default Register;
