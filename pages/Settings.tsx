import React, { useCallback, useEffect, useState } from 'react';
import {
  Users, Ticket, RefreshCw, UserPlus, KeyRound, Ban, CheckCircle2,
  Copy, Trash2, Loader2,
} from 'lucide-react';
import {
  listUsers, updateUser, resetUserPassword,
  listInvites, createInvite, deleteInvite, formatInviteCode,
  type AdminUser, type InviteSummary,
} from '../services/account';
import { PageHeader, SurfaceCard, StatusBadge, PrimaryButton, SecondaryButton, oilInputClass } from '../components/ui/OilUI';
import { Modal } from '../components/ui/Modal';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { useToast } from '../components/ui/Toast';
import { apiFetch } from '../services/http';




type Tab = 'users' | 'invites';

const ROLE_BADGE: Record<string, { tone: 'info' | 'neutral'; label: string }> = {
  admin: { tone: 'info', label: '管理员' },
  member: { tone: 'neutral', label: '成员' },
};

const INVITE_STATUS: Record<InviteSummary['status'], { tone: 'success' | 'warning' | 'danger'; label: string }> = {
  valid: { tone: 'success', label: '有效' },
  exhausted: { tone: 'warning', label: '已用尽' },
  expired: { tone: 'danger', label: '已过期' },
};

const fmtTime = (iso: string | null): string => {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** 系统设置（仅管理员，路由已守卫，后端 /api/admin 仍为权威校验）。 */
const Settings: React.FC = () => {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('users');
  const [loading, setLoading] = useState(false);
  const [meId, setMeId] = useState<number | null>(null);

  const [users, setUsers] = useState<AdminUser[]>([]);
  const [invites, setInvites] = useState<InviteSummary[]>([]);

  // ---- 数据加载 ----
  const fetchUsers = useCallback(async () => {
    setLoading(true);
    try { setUsers(await listUsers()); } catch (e) { toast.error(e instanceof Error ? e.message : '加载用户失败'); } finally { setLoading(false); }
  }, [toast]);

  const fetchInvites = useCallback(async () => {
    setLoading(true);
    try { setInvites(await listInvites()); } catch (e) { toast.error(e instanceof Error ? e.message : '加载邀请码失败'); } finally { setLoading(false); }
  }, [toast]);


  useEffect(() => {
    apiFetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { user?: { id: number } } | null) => setMeId(d?.user?.id ?? null))
      .catch(() => setMeId(null));
    void fetchUsers();
    void fetchInvites();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reloadCurrent = (): void => {
    if (tab === 'users') void fetchUsers();
    else void fetchInvites();
  };

  const copyText = async (text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success('已复制到剪贴板');
    } catch {
      toast.error('复制失败，请手动选择复制');
    }
  };

  // ---- 用户管理状态 ----
  const [resetTarget, setResetTarget] = useState<AdminUser | null>(null);
  const [resetPw, setResetPw] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [disableTarget, setDisableTarget] = useState<AdminUser | null>(null);

  const changeRole = async (u: AdminUser, role: string): Promise<void> => {
    try {
      await updateUser(u.id, { role });
      toast.success(`${u.username} 角色已改为 ${ROLE_BADGE[role]?.label ?? role}`);
      void fetchUsers();
    } catch (e) { toast.error(e instanceof Error ? e.message : '修改失败'); }
  };

  const submitResetPassword = async (): Promise<void> => {
    if (!resetTarget) return;
    if (resetPw.length < 8 || !/[a-zA-Z]/.test(resetPw) || !/[0-9]/.test(resetPw)) {
      toast.error('密码需至少 8 位，且同时包含字母和数字');
      return;
    }
    setResetBusy(true);
    try {
      await resetUserPassword(resetTarget.id, resetPw);
      toast.success(`已重置 ${resetTarget.username} 的密码（其所有会话已注销）`);
      setResetTarget(null); setResetPw('');
    } catch (e) { toast.error(e instanceof Error ? e.message : '重置失败'); } finally { setResetBusy(false); }
  };

  const submitDisable = async (): Promise<void> => {
    if (!disableTarget) return;
    try {
      await updateUser(disableTarget.id, { disabled: 1 });
      toast.success(`已禁用 ${disableTarget.username}`);
      setDisableTarget(null);
      void fetchUsers();
    } catch (e) { toast.error(e instanceof Error ? e.message : '禁用失败'); }
  };

  const enableUser = async (u: AdminUser): Promise<void> => {
    try {
      await updateUser(u.id, { disabled: 0 });
      toast.success(`已启用 ${u.username}`);
      void fetchUsers();
    } catch (e) { toast.error(e instanceof Error ? e.message : '启用失败'); }
  };

  // ---- 邀请码状态 ----
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [invNote, setInvNote] = useState('');
  const [invRole, setInvRole] = useState<'admin' | 'member'>('member');
  const [invMaxUses, setInvMaxUses] = useState(1);
  const [invDays, setInvDays] = useState<number>(30);
  const [invBusy, setInvBusy] = useState(false);
  const [createdInvite, setCreatedInvite] = useState<InviteSummary | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<InviteSummary | null>(null);

  const submitCreateInvite = async (): Promise<void> => {
    setInvBusy(true);
    try {
      const inv = await createInvite({
        note: invNote || undefined,
        role: invRole,
        maxUses: invMaxUses,
        expiresInDays: invDays > 0 ? invDays : null,
      });
      setCreatedInvite(inv);
      setInviteModalOpen(false);
      setInvNote(''); setInvRole('member'); setInvMaxUses(1); setInvDays(30);
      void fetchInvites();
    } catch (e) { toast.error(e instanceof Error ? e.message : '创建失败'); } finally { setInvBusy(false); }
  };

  const submitRevoke = async (): Promise<void> => {
    if (!revokeTarget) return;
    try {
      await deleteInvite(revokeTarget.code);
      toast.success('邀请码已吊销');
      setRevokeTarget(null);
      void fetchInvites();
    } catch (e) { toast.error(e instanceof Error ? e.message : '吊销失败'); }
  };

  const tabs: Array<{ key: Tab; label: string; icon: typeof Users }> = [
    { key: 'users', label: '用户管理', icon: Users },
    { key: 'invites', label: '邀请码', icon: Ticket },
  ];

  const th = 'px-3 py-2.5 text-left text-xs font-semibold text-stone-500 tracking-wide whitespace-nowrap';
  const td = 'px-3 py-2.5 text-sm text-slate-700 align-middle whitespace-nowrap';

  return (
    <div className="space-y-6">
      <PageHeader
        title="系统设置"
        subtitle="系统运维：用户账号与注册邀请码管理（仅系统管理员可见）；项目请到「我的项目」页自助管理"
        actions={<SecondaryButton icon={RefreshCw} onClick={reloadCurrent} disabled={loading}>{loading ? '加载中…' : '刷新'}</SecondaryButton>}
      />

      {/* 页签 */}
      <div className="flex items-center gap-1 border-b border-oil-border">
        {tabs.map(({ key, label, icon: Icon }) => (
          <button
            key={key}
            type="button"
            onClick={() => setTab(key)}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
              tab === key
                ? 'border-oil-red text-oil-red'
                : 'border-transparent text-stone-500 hover:text-slate-700'
            }`}
          >
            <Icon size={15} /> {label}
          </button>
        ))}
      </div>

      {/* ---- 用户管理 ---- */}
      {tab === 'users' ? (
        <SurfaceCard padded={false} title="平台用户" description="角色决定数据可见范围：管理员全量可见；成员仅见所属项目与本人创建的资源。">
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead className="bg-[#faf9f7] border-b border-oil-border">
                <tr>
                  <th className={th}>用户名</th>
                  <th className={th}>显示名</th>
                  <th className={th}>角色</th>
                  <th className={th}>状态</th>
                  <th className={th}>所属项目</th>
                  <th className={th}>注册时间</th>
                  <th className={`${th} text-right`}>操作</th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => {
                  const isSelf = u.id === meId;
                  return (
                    <tr key={u.id} className={`border-b border-oil-border/60 ${u.disabled ? 'opacity-60' : ''}`}>
                      <td className={`${td} font-medium`}>
                        {u.username}
                        {isSelf ? <span className="ml-1.5 text-[10px] text-stone-400">（我）</span> : null}
                      </td>
                      <td className={td}>{u.displayName || '—'}</td>
                      <td className={td}>
                        <StatusBadge tone={ROLE_BADGE[u.role]?.tone ?? 'neutral'}>
                          {ROLE_BADGE[u.role]?.label ?? u.role}
                        </StatusBadge>
                      </td>
                      <td className={td}>
                        {u.disabled
                          ? <StatusBadge tone="danger">已禁用</StatusBadge>
                          : <StatusBadge tone="success">正常</StatusBadge>}
                      </td>
                      <td className={`${td} max-w-64 truncate`}>
                        {u.projects.length ? u.projects.map((p) => p.name).join('、') : <span className="text-stone-400">未分配</span>}
                      </td>
                      <td className={`${td} text-stone-500`}>{fmtTime(u.createdAt)}</td>
                      <td className={`${td} text-right`}>
                        <div className="inline-flex items-center gap-1.5">
                          <select
                            value={u.role}
                            disabled={isSelf}
                            onChange={(e) => void changeRole(u, e.target.value)}
                            title={isSelf ? '不能修改自己的角色' : '调整平台角色'}
                            className="rounded-sm border border-oil-border bg-white px-2 py-1 text-xs text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <option value="member">成员</option>
                            <option value="admin">管理员</option>
                          </select>
                          <button
                            type="button"
                            onClick={() => { setResetTarget(u); setResetPw(''); }}
                            title="重置密码"
                            className="p-1.5 text-stone-400 hover:text-oil-red rounded-sm transition-colors"
                          >
                            <KeyRound size={15} />
                          </button>
                          {u.disabled ? (
                            <button
                              type="button"
                              onClick={() => void enableUser(u)}
                              title="启用账户"
                              className="p-1.5 text-stone-400 hover:text-emerald-600 rounded-sm transition-colors"
                            >
                              <CheckCircle2 size={15} />
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isSelf}
                              onClick={() => setDisableTarget(u)}
                              title={isSelf ? '不能禁用自己' : '禁用账户'}
                              className="p-1.5 text-stone-400 hover:text-oil-red disabled:opacity-40 disabled:cursor-not-allowed rounded-sm transition-colors"
                            >
                              <Ban size={15} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {users.length === 0 ? (
                  <tr><td colSpan={7} className="px-3 py-10 text-center text-sm text-stone-400">暂无用户</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </SurfaceCard>
      ) : null}

      {/* ---- 邀请码 ---- */}
      {tab === 'invites' ? (
        <SurfaceCard
          padded={false}
          title="注册邀请码"
          description="持有有效邀请码的用户可在登录页自助注册；吊销后未用完的码立即失效。"
          headerExtra={<PrimaryButton icon={UserPlus} onClick={() => { setCreatedInvite(null); setInviteModalOpen(true); }}>生成邀请码</PrimaryButton>}
        >
          {createdInvite ? (
            <div className="mx-6 mt-2 mb-4 flex flex-wrap items-center gap-3 border border-emerald-200 bg-emerald-50 px-4 py-3 rounded-sm">
              <span className="text-sm text-emerald-800">新邀请码：</span>
              <code className="font-mono text-base font-bold tracking-widest text-emerald-900">{formatInviteCode(createdInvite.code)}</code>
              <SecondaryButton size="sm" icon={Copy} onClick={() => void copyText(createdInvite.code)}>复制</SecondaryButton>
              <span className="text-xs text-emerald-700">
                {createdInvite.role === 'admin' ? '注册即管理员' : '注册为成员'} · 可用 {createdInvite.maxUses} 次
                {createdInvite.expiresAt ? ` · ${fmtTime(createdInvite.expiresAt)} 过期` : ' · 永不过期'}
              </span>
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse">
              <thead className="bg-[#faf9f7] border-b border-oil-border">
                <tr>
                  <th className={th}>邀请码</th>
                  <th className={th}>备注</th>
                  <th className={th}>注册角色</th>
                  <th className={th}>用量</th>
                  <th className={th}>状态</th>
                  <th className={th}>过期时间</th>
                  <th className={th}>创建时间</th>
                  <th className={`${th} text-right`}>操作</th>
                </tr>
              </thead>
              <tbody>
                {invites.map((inv) => (
                  <tr key={inv.code} className="border-b border-oil-border/60">
                    <td className={td}>
                      <span className="inline-flex items-center gap-1.5">
                        <code className="font-mono font-semibold tracking-wider">{formatInviteCode(inv.code)}</code>
                        <button type="button" onClick={() => void copyText(inv.code)} title="复制" className="p-1 text-stone-400 hover:text-oil-red rounded-sm transition-colors">
                          <Copy size={13} />
                        </button>
                      </span>
                    </td>
                    <td className={td}>{inv.note || '—'}</td>
                    <td className={td}>{inv.role === 'admin' ? '管理员' : '成员'}</td>
                    <td className={td}>{inv.usedCount} / {inv.maxUses}</td>
                    <td className={td}><StatusBadge tone={INVITE_STATUS[inv.status].tone}>{INVITE_STATUS[inv.status].label}</StatusBadge></td>
                    <td className={`${td} text-stone-500`}>{inv.expiresAt ? fmtTime(inv.expiresAt) : '永不过期'}</td>
                    <td className={`${td} text-stone-500`}>{fmtTime(inv.createdAt)}</td>
                    <td className={`${td} text-right`}>
                      {inv.status === 'valid' ? (
                        <button
                          type="button"
                          onClick={() => setRevokeTarget(inv)}
                          title="吊销"
                          className="inline-flex items-center gap-1 p-1.5 text-stone-400 hover:text-oil-red rounded-sm transition-colors"
                        >
                          <Trash2 size={15} />
                        </button>
                      ) : <span className="text-xs text-stone-300">—</span>}
                    </td>
                  </tr>
                ))}
                {invites.length === 0 ? (
                  <tr><td colSpan={8} className="px-3 py-10 text-center text-sm text-stone-400">暂无邀请码，点击右上角生成</td></tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </SurfaceCard>
      ) : null}

      {/* ---- 重置密码弹窗 ---- */}
      <Modal
        open={resetTarget !== null}
        onClose={() => { if (!resetBusy) { setResetTarget(null); setResetPw(''); } }}
        closable={!resetBusy}
        eyebrow="ACCOUNT"
        title="重置密码"
        subtitle={resetTarget ? `${resetTarget.displayName || ''} (@${resetTarget.username})` : ''}
        footer={
          <>
            <SecondaryButton disabled={resetBusy} onClick={() => { setResetTarget(null); setResetPw(''); }}>取消</SecondaryButton>
            <PrimaryButton disabled={resetBusy} onClick={() => void submitResetPassword()}>
              {resetBusy ? <Loader2 size={15} className="animate-spin" /> : null}{resetBusy ? '提交中…' : '确认重置'}
            </PrimaryButton>
          </>
        }
      >
        <label className="block text-sm font-medium text-slate-700">
          新密码
          <input type="text" value={resetPw} onChange={(e) => setResetPw(e.target.value)} className={`mt-1.5 ${oilInputClass}`} placeholder="至少 8 位，含字母和数字" autoFocus />
        </label>
        <p className="text-xs text-stone-400 mt-3">重置后该用户的所有登录会话将立即注销，需用新密码重新登录。</p>
      </Modal>

      {/* ---- 禁用确认 ---- */}
      <ConfirmDialog
        open={disableTarget !== null}
        title="禁用账户"
        danger
        description={disableTarget ? `确定禁用「${disableTarget.displayName || disableTarget.username}」？其所有会话将立即失效，且无法再登录。` : ''}
        confirmText="确认禁用"
        onConfirm={() => void submitDisable()}
        onCancel={() => setDisableTarget(null)}
      />

      {/* ---- 生成邀请码弹窗 ---- */}
      <Modal
        open={inviteModalOpen}
        onClose={() => { if (!invBusy) setInviteModalOpen(false); }}
        closable={!invBusy}
        eyebrow="INVITATION"
        title="生成注册邀请码"
        footer={
          <>
            <SecondaryButton disabled={invBusy} onClick={() => setInviteModalOpen(false)}>取消</SecondaryButton>
            <PrimaryButton disabled={invBusy} onClick={() => void submitCreateInvite()}>
              {invBusy ? <Loader2 size={15} className="animate-spin" /> : null}{invBusy ? '生成中…' : '生成'}
            </PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">
            备注（选填）
            <input type="text" value={invNote} onChange={(e) => setInvNote(e.target.value)} className={`mt-1.5 ${oilInputClass}`} placeholder="如：签发给新同事张三" />
          </label>
          <div className="grid grid-cols-2 gap-4">
            <label className="block text-sm font-medium text-slate-700">
              注册后角色
              <select value={invRole} onChange={(e) => setInvRole(e.target.value as 'admin' | 'member')} className={`mt-1.5 ${oilInputClass}`}>
                <option value="member">成员</option>
                <option value="admin">管理员</option>
              </select>
            </label>
            <label className="block text-sm font-medium text-slate-700">
              可用次数
              <input type="number" min={1} max={100} value={invMaxUses} onChange={(e) => setInvMaxUses(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} className={`mt-1.5 ${oilInputClass}`} />
            </label>
          </div>
          <label className="block text-sm font-medium text-slate-700">
            有效期
            <select value={invDays} onChange={(e) => setInvDays(Number(e.target.value))} className={`mt-1.5 ${oilInputClass}`}>
              <option value={7}>7 天</option>
              <option value={30}>30 天</option>
              <option value={90}>90 天</option>
              <option value={0}>永不过期</option>
            </select>
          </label>
        </div>
      </Modal>

      {/* ---- 吊销邀请码确认 ---- */}
      <ConfirmDialog
        open={revokeTarget !== null}
        title="吊销邀请码"
        danger
        description={revokeTarget ? `确定吊销 ${formatInviteCode(revokeTarget.code)}？未用完的次数将立即失效，已注册的账号不受影响。` : ''}
        confirmText="确认吊销"
        onConfirm={() => void submitRevoke()}
        onCancel={() => setRevokeTarget(null)}
      />

    </div>
  );
};

export default Settings;
