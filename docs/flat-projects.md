# 扁平用户 + 项目为中心的权限体系（v3）

> 实现文件：`server/authz.ts`（授权核心）、`server/projects.ts`（项目自助管理 + 用户查找）、
> `server/contacts.ts`（工友通讯录）、`server/db.ts`（迁移与助手）、`server/auth.ts`（uid）；
> 前端 `pages/Projects.tsx` / `pages/Contacts.tsx` / `components/ProjectContext.tsx` /
> `components/Sidebar.tsx`（全局项目选择器）。
> 自测：`npm run test:authz` / `npm run test:rbac` / `npm run test:account`。

## 1. 模型总览

- **全扁平用户**：人人平等，人人可建项目、管自己的项目。`users.role` 的 `admin` 退化为
  **隐藏系统管理员**，仅负责运维（用户管理/禁用、邀请码、监控日志 `/api/ops`）；数据可见性
  维持全见，且在项目内视为 owner 级。注册维持邀请码制。
  微相规则导入（`/api/annotation/micro-phase-rules`）与相颜色登记（`/api/annotation/facies-colors`）
  是标注工作流的一部分，对全体登录用户开放（颜色按序号确定性自动生成，不构成管理面权限）。
- **用户短 ID（uid）**：8 位去混淆大写字母数字（与邀请码同字母表），全平台唯一，
  `users.uid` + UNIQUE 索引。username 用于登录，uid 用于展示与添加工友。
  `/api/auth/me`、登录/注册响应均携带 uid；顶栏显示 `ID XXXXXXXX` 徽章（点击复制）。
- **工友（单向通讯录）**：`contacts(owner_id, contact_id, note, created_at)`，
  按 uid 单方面添加（lookup 预览确认 → 添加），对方无感知、无聊天无通知；
  列表仅自己可见，可移除；移除不影响项目成员关系。
- **项目**：`projects(name 全局唯一, description, created_by)`；`projects.name` 是各业务表
  的反规范化引用键（改名走 `renameProjectTx` 事务同步更新全部引用列）。
  删除仅限**空项目**（无数据集/地震体/标注/训练与推理任务）。

## 2. 项目内三级角色

`project_members.role ∈ {owner, maintainer, annotator}`，权限为包含关系 owner ⊃ maintainer ⊃ annotator：

| 能力 | 标注员 annotator | 可编辑 maintainer | 所有者 owner |
|---|---|---|---|
| 查看/预览/下载数据 | ✓ | ✓ | ✓（owner=创建者，隐含） |
| 标注（单井锁/保存/完成、地震相标注、anno-status） | ✓ | ✓ | ✓ |
| 发起推理、查看/下载推理结果 | ✓ | ✓ | ✓ |
| 上传/删除数据集（含 SEG-Y） | ✗ | ✓ | ✓ |
| 创建/取消/重试训练任务；formation-groups/coordinates/preflight | ✗ | ✓ | ✓ |
| 编辑/删除模型版本 | ✗ | ✓ | ✓ |
| 管理成员、改名/描述、删项目 | ✗ | ✗ | ✓ |
| 退出项目（非 owner） | ✓ | ✓ | — |

推理任务的取消/删除：创建者本人或项目 maintainer+。成员管理仅 owner（系统管理员视为 owner 级）。

## 3. 授权语义（authz.ts）

- 可见性 = **项目成员资格**（`resolveProjectScope` → `Map<项目名, ProjectRole>`）。
  旧模型的「created_by = 本人 OR 所属项目」子句已删除；存量数据创建者由一次性启动迁移
  `flat_projects_enroll_creators` 补登为所属项目 maintainer（`schema_migrations` 表防重放，
  此后 owner 移除成员不会被启动迁移回滚）。
- `checkProjectRole(scope, project, min)`：项目内角色不足 → **403 + 中文原因**
  （如「无法使用：该操作需要『可编辑』权限」）；非成员/项目不存在 → **404**（不暴露存在性）；
  系统管理员直接放行。
- 模型的项目归属经其来源训练任务推导（`model_versions → training_jobs.project`）；
  推理任务归属经其输入数据集推导（`prediction_job_datasets.project`）。
- 对外推理 `/api/v1`：API Key 可见/可调用范围 = 持有人所属项目的模型（不再按创建者）。

## 4. API 一览

新路由（均 `requireAuth`）：

| 端点 | 说明 |
|---|---|
| `GET/POST /api/projects` | 我参与的项目（含自建，带角色/成员数/所有者）/ 新建（全局唯一名） |
| `GET/PATCH/DELETE /api/projects/:id` | 详情+成员（成员可见）/ owner 改名（事务）改描述 / 删空项目 |
| `POST /api/projects/:id/members {uid, role}` | owner 按 uid 加成员（自动存入发起者通讯录） |
| `PATCH/DELETE /api/projects/:id/members/:uid` | owner 改角色 / 移除成员（owner 行不可动） |
| `POST /api/projects/:id/leave` | 非 owner 成员退出 |
| `GET/POST/DELETE /api/contacts` | 工友列表 / 按 uid 添加 / 移除 |
| `GET /api/users/lookup?uid=` | 精确匹配 `{uid, displayName}`（每 IP 每分钟 30 次限流） |

`/api/admin` 移除了项目与成员管理端点（被上表取代），保留用户/邀请码。
列表接口支持 `project` 过滤参数：`/api/datasets?key=&project=`、`/api/training/jobs?project=`、
`/api/prediction/jobs?project=`、`/api/models?project=`、`/api/seismic/overview?project=`；
不存在的项目名返回空列表（不回退成全部数据）。

## 5. 前端交互约定

- **全局项目选择器**：侧边栏底部「项目」面板 = 全站唯一项目入口。
  「全部项目」+ 我参与的项目（名称 + 角色徽章），单选高亮全局生效；
  选择按用户持久化 localStorage。选定后所有页面只显示该项目数据
  （作业总览/数据管理/标注/训练/评估/模型注册/推理服务/推理展示；监控与接口文档为平台级不过滤）。
  侧栏折叠(80px)时退化为「我的项目」页入口。
- **页面内不再有项目选择/分组 UI**：数据管理/标注页平铺直出（行上保留所属项目徽章）；
  训练页项目只读展示（全局选择）；上传弹窗从「我的项目」中选归属项目（唯一例外——上传必须归属项目）。
- **无权限不隐藏按钮**：所有操作按钮始终可见可点；权限不足由后端返回 403 + 中文原因，
  `services/http.ts` 全局拦截 → `ForbiddenProvider` 弹「无法使用」对话框。仅 401 跳登录。

## 6. 迁移与安全网

- 迁移幂等随启动执行：users.uid 回填、contacts 表、projects.description、
  `project_members.role` 旧值(member/admin)→maintainer、`projects.created_by`→owner 成员行（每次启动校准）。
- seed 用户保留；「默认项目」owner = 首位 admin。
- `danjing_dataset.locked_by` 存 username 不变；被移出项目的成员若有编辑锁，靠 10 分钟 TTL 自然过期。
