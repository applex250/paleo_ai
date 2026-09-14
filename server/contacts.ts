// 工友通讯录（v3）：单向联系人，无聊天、无通知。owner 按 uid 单方面添加 contact，
// 对方无感知；通讯录仅自己可见。「我的项目」加成员时也会自动把对方存入通讯录。
import express, { Router, type Request, type Response } from 'express';
import { addContact, findUserByUid, listContacts, removeContact, normalizeUid } from './db';
import { requireAuth } from './auth';

export const contactsRouter = (): Router => {
  const r = Router();
  r.use(requireAuth);
  r.use(express.json());

  // GET /api/contacts —— 我的工友列表
  r.get('/', (req: Request, res: Response) => {
    return res.json({ contacts: listContacts(req.user!.id) });
  });

  // POST /api/contacts  { uid, note? } —— 按 uid 单方面添加工友
  r.post('/', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { uid?: string; note?: string };
    const uid = normalizeUid(String(body.uid ?? ''));
    if (uid.length < 4) return res.status(400).json({ error: '用户 ID 至少 4 位' });
    const target = findUserByUid(uid);
    if (!target || target.disabled) return res.status(404).json({ error: '未找到该用户' });
    if (target.id === req.user!.id) return res.status(400).json({ error: '不能添加自己为工友' });
    addContact(req.user!.id, target.id, body.note);
    const contacts = listContacts(req.user!.id);
    const added = contacts.find((c) => c.id === target.id);
    return res.status(201).json({ contact: added ?? null });
  });

  // DELETE /api/contacts/:uid —— 移除工友（仅影响我的通讯录，不影响任何项目成员关系）
  r.delete('/:uid', (req: Request, res: Response) => {
    const uid = normalizeUid(req.params.uid ?? '');
    const target = findUserByUid(uid);
    if (!target) return res.status(404).json({ error: '工友不存在' });
    const changes = removeContact(req.user!.id, target.id);
    if (!changes) return res.status(404).json({ error: '该用户不在你的工友列表中' });
    return res.json({ ok: true });
  });

  return r;
};
