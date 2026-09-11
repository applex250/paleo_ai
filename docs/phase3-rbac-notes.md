> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# 阶段三实施说明：用户与项目授权隔离（plan §7）

## 模型（§7.1）
- `admin`：管理全部用户、项目、资源。
- `member`：仅访问其所属项目（`project_members`）内资源 + 本人创建（`created_by`）的资源。
- 无权资源统一返回 **404**（§7.3，不暴露存在性）。
- Worker 内部接口（`/api/internal/ml`）沿用令牌 + 租约耦合，不引入用户概念（worker 共享，租约顺序与 owner 无关）。

## 基础（本提交，`feat(authz)` part 1）

### 迁移（server/db.ts，可重入、向后兼容）
- `users.role TEXT NOT NULL DEFAULT 'member'`，存量用户 → `admin`（单租户存量部署保持可用）。
- 新增 `projects(id,name UNIQUE,created_by,created_at)`、`project_members(project_id,user_id,role, PK(project_id,user_id))`。
- `danjing_dataset.created_by INTEGER`，存量数据归给首位 admin。
- **删除随机项目分配**（§7.2 禁止）：`migrateProjectColumn`/`migrateDanjingIfNeeded` 改为统一写入「默认项目」（原随机 项目A/B/C）。
- 复合索引：`danjing_dataset(created_by,project)`、`project_members(user_id)`。
- 项目成员管理函数：`listProjects/findProjectByName/addProject/addProjectMember/listProjectsForUser`。

### 角色（server/auth.ts）
- `SeedEntry` 加 `role`；`DEFAULT_SEED_ENTRIES`：admin→admin、user1-5→member；显式 `SEED_USER` 默认 admin（第 4 段可指定 member）；`ADMIN_USERNAME` → admin。`bootstrapAuth` 写入 `role`。

### 授权辅助（server/authz.ts）
- `getUserRole/isAdminUser`（按 id 查库，session 不载 role）。
- `resolveProjectScope(userId)`：admin→`{admin:true}`；member→`{admin:false,userId,projects}`。
- `canAccessProject(scope,name)`、`projectScopeClause(scope)` → ` AND (created_by=? OR project IN (...))` 片段（admin 返回空）。

### 测试
- `test:authz`：迁移表/列、默认项目、角色分配、项目成员、授权范围/clause。

全回归（build/typecheck/9 项自检含 mlFlow）通过。

## 路由改造计划（后续提交，依据 ml.ts/annotation.ts 映射）

`req.user.id`(INTEGER) 与各 `created_by`(INTEGER) 直接匹配，可绑定 `WHERE created_by=?`。

**training（ml.ts）**：list(L356) / detail `trainingJobRow`(L210) / events(L370) / cancel(L409,414 加 `AND created_by=?`) / retry(L426) — retry 新任务 `created_by` 改为**沿用原 owner**（当前 bug：silent ownership transfer to requester，L476）；`POST /jobs` 的 `project` 校验用户可访问。

**models（ml.ts）**：list(L494 加 created_by 过滤) / detail(L527) / download(L513)。

**prediction（ml.ts）**：list(L619) / detail `predictionJobRow`(L226) / events(L624) / download(L628) / cancel(L663,668)；`POST /jobs` 的 `selectDatasetRows`(mlCore.ts) + model 查找加项目/owner 过滤（当前可对任意 datasetId/modelId 发起推理）。

**datasets（index.ts）**：list/download/delete 加 `projectScopeClause`；upload 写 `created_by=req.user.id` + 校验项目可访问；dizhen/qiepian 暂限 admin（见风险）。

**annotation（annotation.ts）**：`/:id/lock` 等加 dataset 所有权/项目校验（当前仅按 `locked_by` 互斥，任意用户可锁任意 dataset）；全局规则/颜色改 admin-only。

**授权矩阵测试**：admin / 项目A member / 项目B member / creator 四身份，覆盖 read/create/modify/delete/cancel/retry/download；确认项目B 用户无法推断项目A 资源是否存在（404）。

## 风险 / 暂缓（§18.6 诚实报告）
- **地震/切片（dizhen/qiepian）所有权**：当前为 DATA_DIR 下纯文件、无 DB 元数据。§7.2 要求其具备 owner/project 归属，需新增文件元数据表 + 迁移 + list/download/delete 改造（独立子系统）。本阶段将其对 member 暂不可见（admin 可用），杜绝跨用户泄露；完整元数据归属作为后续工作。
- **annotation 全局规则/颜色**：现任何登录用户可改；计划改 admin-only。
- mlCore.ts（`selectDatasetRows/preflightTraining/listFormationGroups/snapshotDatasets`）为训练/推理的数据访问层，需在路由改造中一并加项目过滤。
