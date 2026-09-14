import React, { useCallback, useEffect, useState } from 'react';
import {
  FolderKanban, Plus, RefreshCw, Loader2, Users, UserPlus, Trash2,
  LogOut, Pencil, Copy, ChevronRight, ChevronDown,
} from 'lucide-react';
import { PageHeader, SurfaceCard, PrimaryButton, SecondaryButton, oilInputClass } from '../components/ui/OilUI';
import { Modal } from '../components/ui/Modal';
import { ConfirmDialog } from '../components/ui/ConfirmDialog';
import { useToast } from '../components/ui/Toast';
import { useProjects } from '../components/ProjectContext';
import {
  fetchProjectDetail, createProject, updateProject, deleteProject,
  addProjectMember, updateProjectMemberRole, removeProjectMember, leaveProject,
  fetchContacts, lookupUser,
  type ProjectDetailPayload,
} from '../services/projects';
import type { ContactInfo, ProjectRole } from '../types';
import { PROJECT_ROLE_LABEL, PROJECT_ROLE_STYLE } from '../types';

const fmtDate = (iso: string | null): string => (iso ? iso.slice(0, 10) : '—');

const roleChip = (role: ProjectRole): React.ReactElement => (
  <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${PROJECT_ROLE_STYLE[role]}`}>
    {PROJECT_ROLE_LABEL[role]}
  </span>
);

/** 我的项目（v3）：人人可建项目；所有者管成员/改名/删项目；非所有者可退出。 */
const Projects: React.FC = () => {
  const toast = useToast();
  const { projects, loading, refresh } = useProjects();

  // 展开详情
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ProjectDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // 新建项目
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [createError, setCreateError] = useState('');

  // 加成员
  const [memberOpen, setMemberOpen] = useState(false);
  const [memberBusy, setMemberBusy] = useState(false);
  const [memberUid, setMemberUid] = useState('');
  const [memberRole, setMemberRole] = useState<'maintainer' | 'annotator'>('annotator');
  const [memberError, setMemberError] = useState('');
  const [contacts, setContacts] = useState<ContactInfo[]>([]);

  // 改名/改描述
  const [editOpen, setEditOpen] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editError, setEditError] = useState('');

  // 删除项目 / 退出项目
  const [deleteTarget, setDeleteTarget] = useState<{ id: number; name: string } | null>(null);
  const [leaveTarget, setLeaveTarget] = useState<{ id: number; name: string } | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const loadDetail = useCallback(async (id: number): Promise<void> => {
    setDetailLoading(true);
    try {
      setDetail(await fetchProjectDetail(id));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '加载项目详情失败');
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (expandedId != null) void loadDetail(expandedId);
    else setDetail(null);
  }, [expandedId, loadDetail]);

  const openCreate = (): void => {
    setNewName(''); setNewDesc(''); setCreateError('');
    setCreateOpen(true);
  };

  const submitCreate = async (): Promise<void> => {
    setCreateError('');
    const name = newName.trim();
    if (!name) { setCreateError('请输入项目名'); return; }
    setCreateBusy(true);
    try {
      await createProject(name, newDesc.trim() || undefined);
      toast.success(`项目「${name}」已创建`);
      setCreateOpen(false);
      await refresh();
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : '创建失败');
    } finally {
      setCreateBusy(false);
    }
  };

  const openMember = async (): Promise<void> => {
    setMemberUid(''); setMemberRole('annotator'); setMemberError('');
    setMemberOpen(true);
    try {
      setContacts(await fetchContacts());
    } catch {
      setContacts([]);
    }
  };

  const submitMember = async (): Promise<void> => {
    setMemberError('');
    const uid = memberUid.trim().toUpperCase();
    if (uid.length < 4) { setMemberError('请输入对方 8 位用户 ID'); return; }
    if (expandedId == null) return;
    setMemberBusy(true);
    try {
      await addProjectMember(expandedId, uid, memberRole);
      toast.success('成员已加入项目');
      setMemberOpen(false);
      await loadDetail(expandedId);
      await refresh();
    } catch (e) {
      setMemberError(e instanceof Error ? e.message : '添加失败');
    } finally {
      setMemberBusy(false);
    }
  };

  const changeRole = async (uid: string, role: 'maintainer' | 'annotator'): Promise<void> => {
    if (expandedId == null) return;
    try {
      await updateProjectMemberRole(expandedId, uid, role);
      toast.success('成员角色已更新');
      await loadDetail(expandedId);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '更新失败');
    }
  };

  const removeMember = async (uid: string, displayName: string): Promise<void> => {
    if (expandedId == null) return;
    try {
      await removeProjectMember(expandedId, uid);
      toast.success(`已移除成员「${displayName}」`);
      await loadDetail(expandedId);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '移除失败');
    }
  };

  const openEdit = (): void => {
    if (!detail) return;
    setEditName(detail.project.name);
    setEditDesc(detail.project.description ?? '');
    setEditError('');
    setEditOpen(true);
  };

  const submitEdit = async (): Promise<void> => {
    setEditError('');
    if (expandedId == null) return;
    const name = editName.trim();
    if (!name) { setEditError('项目名不能为空'); return; }
    setEditBusy(true);
    try {
      await updateProject(expandedId, { name, description: editDesc.trim() });
      toast.success('项目信息已更新');
      setEditOpen(false);
      await refresh();
      await loadDetail(expandedId);
    } catch (e) {
      setEditError(e instanceof Error ? e.message : '更新失败');
    } finally {
      setEditBusy(false);
    }
  };

  const submitDelete = async (): Promise<void> => {
    if (deleteTarget == null) return;
    setConfirmBusy(true);
    try {
      await deleteProject(deleteTarget.id);
      toast.success(`项目「${deleteTarget.name}」已删除`);
      setDeleteTarget(null);
      setExpandedId(null);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '删除失败');
    } finally {
      setConfirmBusy(false);
    }
  };

  const submitLeave = async (): Promise<void> => {
    if (leaveTarget == null) return;
    setConfirmBusy(true);
    try {
      await leaveProject(leaveTarget.id);
      toast.success(`已退出项目「${leaveTarget.name}」`);
      setLeaveTarget(null);
      setExpandedId(null);
      await refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '退出失败');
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

  return (
    <div className="space-y-6">
      <PageHeader
        title="我的项目"
        subtitle="数据以项目为单位管理：创建项目、邀请工友协作、按角色分配权限"
        actions={
          <>
            <SecondaryButton icon={RefreshCw} onClick={() => void refresh()}>刷新</SecondaryButton>
            <PrimaryButton icon={Plus} onClick={openCreate}>新建项目</PrimaryButton>
          </>
        }
      />

      <SurfaceCard>
        {loading && projects.length === 0 ? (
          <p className="flex items-center gap-2 py-10 justify-center text-sm text-slate-400">
            <Loader2 size={16} className="animate-spin" /> 加载中…
          </p>
        ) : projects.length === 0 ? (
          <div className="py-14 text-center">
            <FolderKanban size={36} className="mx-auto text-slate-300" />
            <p className="mt-3 text-sm text-slate-500">还没有参与任何项目</p>
            <p className="mt-1 text-xs text-slate-400">点击右上角「新建项目」开始，或在被邀请加入项目后在此查看</p>
            <div className="mt-4"><PrimaryButton icon={Plus} onClick={openCreate}>新建项目</PrimaryButton></div>
          </div>
        ) : (
          <div className="divide-y divide-oil-border">
            {projects.map((p) => {
              const expanded = expandedId === p.id;
              const isOwner = p.role === 'owner';
              return (
                <div key={p.id}>
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : p.id)}
                    className="flex w-full items-center gap-3 px-2 py-3.5 text-left transition-colors hover:bg-stone-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red rounded"
                  >
                    {expanded ? <ChevronDown size={16} className="shrink-0 text-slate-400" /> : <ChevronRight size={16} className="shrink-0 text-slate-400" />}
                    <FolderKanban size={18} className={`shrink-0 ${expanded ? 'text-oil-red' : 'text-slate-400'}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold text-slate-800">{p.name}</span>
                        {roleChip(p.role)}
                        <span className="shrink-0 text-xs text-slate-400">{p.memberCount} 名成员</span>
                      </div>
                      {p.description ? <p className="mt-0.5 truncate text-xs text-slate-400">{p.description}</p> : null}
                    </div>
                    <span className="shrink-0 text-xs text-slate-300">创建于 {fmtDate(p.createdAt)}</span>
                  </button>

                  {expanded ? (
                    <div className="px-4 pb-5 pt-1">
                      {detailLoading && !detail ? (
                        <p className="flex items-center gap-2 py-6 text-sm text-slate-400"><Loader2 size={14} className="animate-spin" /> 加载详情…</p>
                      ) : detail ? (
                        <div className="space-y-4">
                          <div className="flex flex-wrap items-center gap-3">
                            <span className="text-xs text-slate-500">
                              所有者：{(() => {
                                const ownerRow = detail.members.find((m) => m.userId === detail.project.createdBy);
                                return ownerRow ? `${ownerRow.displayName || ownerRow.username}（${ownerRow.uid}）` : '—';
                              })()}
                            </span>
                            <span className="text-xs text-slate-300">|</span>
                            <span className="text-xs text-slate-500">数据/任务记录：{detail.dataCount} 条</span>
                            <div className="ml-auto flex items-center gap-2">
                              {isOwner ? (
                                <>
                                  <SecondaryButton icon={UserPlus} onClick={() => void openMember()}>添加成员</SecondaryButton>
                                  <SecondaryButton icon={Pencil} onClick={openEdit}>项目信息</SecondaryButton>
                                  <SecondaryButton
                                    icon={Trash2}
                                    className="!text-oil-red !border-oil-red-line hover:!bg-oil-red-soft"
                                    onClick={() => setDeleteTarget({ id: p.id, name: p.name })}
                                  >
                                    删除项目
                                  </SecondaryButton>
                                </>
                              ) : (
                                <SecondaryButton icon={LogOut} onClick={() => setLeaveTarget({ id: p.id, name: p.name })}>退出项目</SecondaryButton>
                              )}
                            </div>
                          </div>

                          <div className="overflow-x-auto rounded border border-oil-border">
                            <table className="w-full text-sm">
                              <thead>
                                <tr className="border-b border-oil-border bg-stone-50 text-left text-xs text-slate-500">
                                  <th className="px-4 py-2.5 font-medium">成员</th>
                                  <th className="px-4 py-2.5 font-medium">用户 ID</th>
                                  <th className="px-4 py-2.5 font-medium">项目身份</th>
                                  <th className="px-4 py-2.5 font-medium text-right">操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {detail.members.map((m) => (
                                  <tr key={m.userId} className="border-b border-oil-border/60 last:border-0">
                                    <td className="px-4 py-2.5">
                                      <span className="font-medium text-slate-700">{m.displayName || m.username}</span>
                                      <span className="ml-2 text-xs text-slate-400">@{m.username}</span>
                                    </td>
                                    <td className="px-4 py-2.5">
                                      <button
                                        type="button"
                                        title="点击复制用户 ID"
                                        onClick={() => copyUid(m.uid)}
                                        className="inline-flex items-center gap-1 rounded border border-oil-border bg-stone-50 px-1.5 py-0.5 font-mono text-xs text-slate-500 transition-colors hover:border-oil-red hover:text-oil-red"
                                      >
                                        {m.uid} <Copy size={10} />
                                      </button>
                                    </td>
                                    <td className="px-4 py-2.5">{roleChip(m.role)}</td>
                                    <td className="px-4 py-2.5 text-right">
                                      {isOwner && m.role !== 'owner' ? (
                                        <div className="inline-flex items-center gap-2">
                                          <select
                                            value={m.role}
                                            onChange={(e) => void changeRole(m.uid, e.target.value as 'maintainer' | 'annotator')}
                                            className="rounded border border-oil-border bg-white px-2 py-1 text-xs text-slate-600 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-oil-red"
                                          >
                                            <option value="maintainer">可编辑</option>
                                            <option value="annotator">标注员</option>
                                          </select>
                                          <button
                                            type="button"
                                            title="移除成员"
                                            onClick={() => void removeMember(m.uid, m.displayName || m.username)}
                                            className="rounded p-1 text-slate-300 transition-colors hover:bg-oil-red-soft hover:text-oil-red"
                                          >
                                            <Trash2 size={14} />
                                          </button>
                                        </div>
                                      ) : (
                                        <span className="text-xs text-slate-300">—</span>
                                      )}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          <p className="text-xs leading-relaxed text-slate-400">
                            权限说明：「标注员」可标注、预览数据并发起推理；「可编辑」另可上传/删除数据、训练与管理模型；「所有者」另可管理成员与项目信息。
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </SurfaceCard>

      {/* 新建项目 */}
      <Modal
        open={createOpen}
        onClose={() => { if (!createBusy) setCreateOpen(false); }}
        closable={!createBusy}
        eyebrow="NEW PROJECT"
        title="新建项目"
        footer={
          <>
            <SecondaryButton onClick={() => setCreateOpen(false)} disabled={createBusy}>取消</SecondaryButton>
            <PrimaryButton onClick={() => void submitCreate()} disabled={createBusy}>{createBusy ? '创建中…' : '创建'}</PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">项目名称
            <input value={newName} onChange={(e) => setNewName(e.target.value)} maxLength={64} className={`mt-1.5 ${oilInputClass}`} placeholder="如：鄂尔多斯盆地东部工区" />
          </label>
          <label className="block text-sm font-medium text-slate-700">描述（可选）
            <textarea value={newDesc} onChange={(e) => setNewDesc(e.target.value)} maxLength={500} rows={3} className={`mt-1.5 ${oilInputClass}`} placeholder="一句话说明项目用途" />
          </label>
          {createError ? <p className="text-sm text-oil-red">{createError}</p> : null}
          <p className="text-xs text-stone-400">项目名全平台唯一；创建后你就是项目「所有者」，可随时邀请工友加入。</p>
        </div>
      </Modal>

      {/* 添加成员 */}
      <Modal
        open={memberOpen}
        onClose={() => { if (!memberBusy) setMemberOpen(false); }}
        closable={!memberBusy}
        eyebrow="ADD MEMBER"
        title="添加项目成员"
        subtitle={detail?.project.name}
        footer={
          <>
            <SecondaryButton onClick={() => setMemberOpen(false)} disabled={memberBusy}>取消</SecondaryButton>
            <PrimaryButton onClick={() => void submitMember()} disabled={memberBusy}>{memberBusy ? '添加中…' : '添加'}</PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">对方用户 ID
            <div className="mt-1.5 flex gap-2">
              <input value={memberUid} onChange={(e) => setMemberUid(e.target.value.toUpperCase())} maxLength={12} className={oilInputClass} placeholder="8 位用户 ID（见对方顶栏 ID 徽章）" />
              <SecondaryButton onClick={async () => {
                const uid = memberUid.trim().toUpperCase();
                if (uid.length < 4) { setMemberError('请先输入用户 ID'); return; }
                try {
                  const u = await lookupUser(uid);
                  setMemberError('');
                  toast.success(`找到用户：${u.displayName || u.username}`);
                } catch (e) {
                  setMemberError(e instanceof Error ? e.message : '未找到该用户');
                }
              }}>查找</SecondaryButton>
            </div>
          </label>
          <div>
            <p className="text-sm font-medium text-slate-700">项目身份</p>
            <div className="mt-1.5 flex gap-3">
              {(['maintainer', 'annotator'] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setMemberRole(r)}
                  className={`flex-1 rounded border px-3 py-2.5 text-left text-sm transition-colors ${
                    memberRole === r ? 'border-oil-red bg-oil-red-soft' : 'border-oil-border bg-white hover:border-oil-red'
                  }`}
                >
                  <span className="font-medium text-slate-700">{PROJECT_ROLE_LABEL[r]}</span>
                  <span className="mt-0.5 block text-xs leading-snug text-slate-400">
                    {r === 'maintainer' ? '可增删改查项目内所有数据与模型' : '仅可标注、预览、发起推理'}
                  </span>
                </button>
              ))}
            </div>
          </div>
          {contacts.length > 0 ? (
            <div>
              <p className="flex items-center gap-1.5 text-xs text-slate-400"><Users size={12} /> 从工友列表快速填入</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {contacts.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setMemberUid(c.uid)}
                    className="rounded border border-oil-border bg-stone-50 px-2 py-1 text-xs text-slate-600 transition-colors hover:border-oil-red hover:text-oil-red"
                  >
                    {c.displayName || c.username} <span className="font-mono text-slate-400">{c.uid}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {memberError ? <p className="text-sm text-oil-red">{memberError}</p> : null}
          <p className="text-xs text-stone-400">按用户 ID 直接添加会同时把对方存入你的工友通讯录。</p>
        </div>
      </Modal>

      {/* 项目信息编辑 */}
      <Modal
        open={editOpen}
        onClose={() => { if (!editBusy) setEditOpen(false); }}
        closable={!editBusy}
        eyebrow="PROJECT SETTINGS"
        title="项目信息"
        subtitle={detail?.project.name}
        footer={
          <>
            <SecondaryButton onClick={() => setEditOpen(false)} disabled={editBusy}>取消</SecondaryButton>
            <PrimaryButton onClick={() => void submitEdit()} disabled={editBusy}>{editBusy ? '保存中…' : '保存'}</PrimaryButton>
          </>
        }
      >
        <div className="space-y-4">
          <label className="block text-sm font-medium text-slate-700">项目名称
            <input value={editName} onChange={(e) => setEditName(e.target.value)} maxLength={64} className={`mt-1.5 ${oilInputClass}`} />
          </label>
          <label className="block text-sm font-medium text-slate-700">描述
            <textarea value={editDesc} onChange={(e) => setEditDesc(e.target.value)} maxLength={500} rows={3} className={`mt-1.5 ${oilInputClass}`} />
          </label>
          {editError ? <p className="text-sm text-oil-red">{editError}</p> : null}
          <p className="text-xs text-stone-400">改名会同步更新全部数据的归属，过程事务性、不会丢数据。</p>
        </div>
      </Modal>

      {/* 删除项目确认 */}
      <ConfirmDialog
        open={deleteTarget != null}
        title="删除项目"
        danger
        busy={confirmBusy}
        confirmText="确认删除"
        description={
          <>
            确定删除项目「{deleteTarget?.name}」吗？
            <br />
            仅允许删除不含任何数据集、地震体、标注与训练/推理记录的空项目；删除后不可恢复。
          </>
        }
        onConfirm={() => void submitDelete()}
        onCancel={() => { if (!confirmBusy) setDeleteTarget(null); }}
      />

      {/* 退出项目确认 */}
      <ConfirmDialog
        open={leaveTarget != null}
        title="退出项目"
        busy={confirmBusy}
        confirmText="确认退出"
        description={<>确定退出项目「{leaveTarget?.name}」吗？退出后将无法访问该项目内的数据。</>}
        onConfirm={() => void submitLeave()}
        onCancel={() => { if (!confirmBusy) setLeaveTarget(null); }}
      />
    </div>
  );
};

export default Projects;
