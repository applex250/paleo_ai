# 账号系统:邀请码注册 + 用户/权限管理

> 实现文件:`server/auth.ts`(注册/改密)、`server/accountAdmin.ts`(管理 API)、
> `server/db.ts`(`migrateAccountSystem` 迁移)、前端 `pages/Register.tsx` / `pages/Settings.tsx` / `services/account.ts`。
> 自测:`npm run test:account`(`server/account.selftest.ts`,临时 DATA_DIR + spawn 真服务)。
> 零新增依赖,全部复用既有 scrypt/session/限流/RBAC 设施。

## 1. 数据模型(db.ts `migrateAccountSystem`,幂等)

```sql
invite_codes (
  code         TEXT PRIMARY KEY,   -- 10 位大写随机码(无 0/O/1/I 易混淆字符)
  note         TEXT,               -- 备注
  role         TEXT DEFAULT 'member',  -- 注册后授予的平台角色
  max_uses     INTEGER DEFAULT 1,  -- 最大使用次数
  used_count   INTEGER DEFAULT 0,
  last_used_at TEXT,
  expires_at   TEXT,               -- NULL = 永不过期
  created_by   INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);
-- users 加列:disabled INTEGER NOT NULL DEFAULT 0(软删除)
```

不变量(沿用 phase2/phase3):
- 密码仍为异步 scrypt(`salt:hash`),session 仍为 httpOnly cookie + 7 天 TTL;
- session 不载 role,角色按请求查库(`authz.getUserRole`),角色变更即时生效;
- 无权访问数据资源仍返回 404(不泄露存在性),仅 /api/admin 管理面返回 403。

## 2. 注册流程(POST /api/auth/register,公开)

1. **限流**:独立 `LoginThrottle` 实例(IP 维度 1 小时 20 次,失败退避),与登录限流互不影响。
2. **校验**(与前端 Register.tsx 同构,后端为准):
   - 用户名:规范化小写后 2-32 位,字符集 `[a-z0-9_\-\u4e00-\u9fa5]`;
   - 密码:8-72 位、非弱口令黑名单、须同时含字母和数字;
   - 邀请码:输入大写化并去掉分隔符后查表;未过期(`expires_at`)且 `used_count < max_uses` 才可用,否则 403「邀请码无效或已过期」;
   - 用户名占用(COLLATE NOCASE)→ 400。
3. **建号 + 自动登录**:按邀请码 `role` 建用户 → `used_count+1` → 复用 `createSession` + cookie,注册即登录。
4. 日志:`register_success` / `register_rejected`(JSON 结构化,不含密码)。

## 3. 管理面 API(/api/admin,`requireAdmin` = 登录 + admin 角色 → 403)

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/users` | 用户列表(含角色/禁用态/所属项目) |
| PATCH | `/api/admin/users/:id` | 改 `role` / `displayName` / `disabled` |
| POST | `/api/admin/users/:id/reset-password` | 重置密码(校验同注册),清其全部会话 |
| GET/POST | `/api/admin/invites`、DELETE `/:code` | 邀请码列表 / 生成(备注、角色、次数、有效天数)/ 吊销 |
| GET/POST | `/api/admin/projects` | 项目列表(含成员)/ 新建(重名 409) |
| POST/DELETE | `/api/admin/projects/:id/members/:userId` | 添加 / 移除项目成员 |

保护规则:
- 不能修改自己的角色、不能禁用自己;
- 降级或禁用管理员时,系统必须至少保留一名可用管理员(enabled+非本人);
- 禁用即时生效:删除该用户全部会话,登录返回 403「账户已被禁用」。

## 4. 权限模型(与 phase3 RBAC 的关系)

- 平台角色仍只有 `admin` / `member`;member 的数据可见范围 = 所属项目(project_members)+ 本人创建(created_by),逻辑不变;
- 注册用户默认 `member` 且不属于任何项目——管理员须在「系统设置 → 项目与成员」中将其加入项目后才能看到项目数据;
- `invite_codes.role` 可签发"注册即管理员"的邀请码(慎用)。

## 5. 自助功能

- `POST /api/auth/change-password`(登录态):验旧密码 → 改哈希 → 删除本人其他会话(仅保留当前);
- `/api/auth/login`、`/api/auth/me`、`/api/auth/register` 响应的 `user` 均带 `role`,前端据此控制 UI。

## 6. 前端

- `pages/auth/AuthShell.tsx`:登录/注册共享的品牌外壳;
- `pages/Register.tsx`(路由 `/register`,公开):登录页有「使用邀请码注册」入口;
- `types.ts AuthUser` 增加 `role`;`App.tsx` 对 `/settings` 做角色守卫(member 直达 → 重定向首页);
- `components/Sidebar.tsx`:「系统设置」仅 admin 可见;`Layout.tsx`:用户区新增「修改密码」;
- `pages/Settings.tsx`(系统管理,admin):用户管理(改角色/禁用/重置密码)、邀请码(生成/复制/吊销)、项目与成员(建项目/成员增删)三个页签,全部基于既有 OilUI/Modal/ConfirmDialog/Toast。

## 7. 验证记录(2026-08)

- `npm run typecheck:server`、`npx tsc --noEmit`、`npm run build` 通过;
- `test:account` / `test:auth` / `test:authz` / `test:rbac` 全部 PASS;
- 真实开发服务端到端:admin 登录(role 返回)→ 生成邀请码 → 小写加分隔符输入注册成功且自动登录 → member 访问 /api/admin 403 → 一次性码复用 403 → 禁用后登录 403、存量会话 401 → 项目成员增删 200;测试数据已从 data01 清理。
