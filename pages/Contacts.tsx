import React, { useCallback, useEffect, useState } from 'react';
import { Users, UserPlus, RefreshCw, Loader2, Trash2, Copy, Search } from 'lucide-react';
import { PageHeader, SurfaceCard, PrimaryButton, SecondaryButton, oilInputClass } from '../components/ui/OilUI';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { useToast } from '../components/ui/Toast';
import { fetchContacts, addContact, removeContact, lookupUser, type UserBrief } from '../services/projects';
import type { ContactInfo } from '../types';

/**
 * 工友（v3）：单向通讯录——按对方用户 ID 单方面添加，无需对方同意、无聊天无通知；
 * 列表仅自己可见。添加项目成员时会自动收录，也可在这里预先管理。
 */
const Contacts: React.FC = () => {
  const toast = useToast();
  const [contacts, setContacts] = useState<ContactInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('');

  // 添加流程：输入 uid → lookup 预览确认 → 添加
  const [uidInput, setUidInput] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [preview, setPreview] = useState<UserBrief | null>(null);
  const [addError, setAddError] = useState('');
  const [addBusy, setAddBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<ContactInfo | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setContacts(await fetchContacts());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '加载工友失败');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const doLookup = async (): Promise<void> => {
    setAddError('');
    setPreview(null);
    const uid = uidInput.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (uid.length < 4) { setAddError('请输入对方 8 位用户 ID'); return; }
    setLookupBusy(true);
    try {
      setPreview(await lookupUser(uid));
    } catch (e) {
      setAddError(e instanceof Error ? e.message : '未找到该用户');
    } finally {
      setLookupBusy(false);
    }
  };

  const submitAdd = async (): Promise<void> => {
    if (!preview) return;
    setAddBusy(true);
    try {
      await addContact(preview.uid);
      toast.success(`已把「${preview.displayName || preview.username}」加为工友`);
      setPreview(null);
      setUidInput('');
      await load();
    } catch (e) {
      setAddError(e instanceof Error ? e.message : '添加失败');
    } finally {
      setAddBusy(false);
    }
  };

  const submitRemove = async (): Promise<void> => {
    if (removeTarget == null) return;
    setConfirmBusy(true);
    try {
      await removeContact(removeTarget.uid);
      toast.success(`已移除工友「${removeTarget.displayName || removeTarget.username}」`);
      setRemoveTarget(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '移除失败');
    } finally {
      setConfirmBusy(false);
    }
  };

  const copyUid = (uid: string): void => {
    void navigator.clipboard?.writeText(uid).then(
      () => toast.success(`用户 ID ${uid} 已复制`),
      () => toast.error('复制失败'),
    );
  };

  const shown = contacts.filter((c) => {
    if (!filter.trim()) return true;
    const q = filter.trim().toLowerCase();
    return (
      (c.displayName ?? '').toLowerCase().includes(q) ||
      c.username.toLowerCase().includes(q) ||
      c.uid.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="工友"
        subtitle="按用户 ID 单方面添加工友（对方无需确认）；在「我的项目」里把工友加为项目成员一起协作"
        actions={<SecondaryButton icon={RefreshCw} onClick={() => void load()}>刷新</SecondaryButton>}
      />

      <SurfaceCard title="添加工友" description="输入对方的 8 位用户 ID（对方顶栏 ID 徽章可复制），先查找确认再添加">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <div className="flex flex-1 gap-2">
            <input
              value={uidInput}
              onChange={(e) => setUidInput(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === 'Enter') void doLookup(); }}
              maxLength={12}
              className={oilInputClass}
              placeholder="如 7QK2M4XN"
            />
            <SecondaryButton icon={lookupBusy ? undefined : Search} onClick={() => void doLookup()} disabled={lookupBusy}>
              {lookupBusy ? <Loader2 size={16} className="animate-spin" /> : null}
              查找
            </SecondaryButton>
          </div>
        </div>
        {preview ? (
          <div className="mt-3 flex items-center gap-3 rounded border border-oil-border bg-stone-50 px-4 py-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-full bg-oil-red-soft text-sm font-bold text-oil-red">
              {(preview.displayName || preview.username || '?').slice(0, 1)}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-slate-700">{preview.displayName || preview.username}</p>
              <p className="font-mono text-xs text-slate-400">@{preview.username} · {preview.uid}</p>
            </div>
            <PrimaryButton icon={UserPlus} onClick={() => void submitAdd()} disabled={addBusy}>
              {addBusy ? '添加中…' : '加为工友'}
            </PrimaryButton>
          </div>
        ) : null}
        {addError ? <p className="mt-2 text-sm text-oil-red">{addError}</p> : null}
      </SurfaceCard>

      <SurfaceCard
        title={`工友列表（${contacts.length}）`}
        description="通讯录仅自己可见；移除工友不影响任何项目中的成员关系"
        headerExtra={
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="搜索姓名 / 用户名 / ID"
            className="w-52 rounded border border-oil-border bg-white px-3 py-1.5 text-sm text-slate-600 placeholder:text-slate-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red"
          />
        }
      >
        {loading ? (
          <p className="flex items-center gap-2 py-10 justify-center text-sm text-slate-400">
            <Loader2 size={16} className="animate-spin" /> 加载中…
          </p>
        ) : shown.length === 0 ? (
          <div className="py-14 text-center">
            <Users size={36} className="mx-auto text-slate-300" />
            <p className="mt-3 text-sm text-slate-500">{contacts.length === 0 ? '还没有工友' : '没有匹配的工友'}</p>
            <p className="mt-1 text-xs text-slate-400">用上方输入框按用户 ID 添加；你的 ID 在顶栏头像旁，点击可复制</p>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {shown.map((c) => (
              <div key={c.id} className="flex items-center gap-3 rounded border border-oil-border bg-white px-4 py-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-oil-red-soft text-sm font-bold text-oil-red">
                  {(c.displayName || c.username || '?').slice(0, 1)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-slate-700">{c.displayName || c.username}</p>
                  <button
                    type="button"
                    title="点击复制用户 ID"
                    onClick={() => copyUid(c.uid)}
                    className="mt-0.5 inline-flex items-center gap-1 font-mono text-xs text-slate-400 transition-colors hover:text-oil-red"
                  >
                    {c.uid} <Copy size={10} />
                  </button>
                </div>
                <button
                  type="button"
                  title="移除工友"
                  onClick={() => setRemoveTarget(c)}
                  className="rounded p-1.5 text-slate-300 transition-colors hover:bg-oil-red-soft hover:text-oil-red"
                >
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}
      </SurfaceCard>

      <ConfirmDialog
        open={removeTarget != null}
        title="移除工友"
        danger
        busy={confirmBusy}
        confirmText="确认移除"
        description={<>确定把「{removeTarget?.displayName || removeTarget?.username}」从工友列表移除吗？若对方在项目中仍是成员，其项目权限不受影响。</>}
        onConfirm={() => void submitRemove()}
        onCancel={() => { if (!confirmBusy) setRemoveTarget(null); }}
      />
    </div>
  );
};

export default Contacts;
