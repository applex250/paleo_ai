> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# AILabeling 模型与推理结果全生命周期管理（CRUD）实施计划

> 本计划供 GLM-5.2 直接执行。执行前先通读「§2 执行约束」与「§13 常见陷阱」。

## 1. 执行目标

在不改变现有训练/推理业务语义、不破坏既有 26 项测试的前提下，为两类资源补齐完整管理闭环：

1. **训练产出的模型（`model_versions`）**：现状只有「训练完成自动注册 + 列表 + 详情 + 4 个白名单文件下载」。补齐：重命名/备注/生命周期状态/上线开关/标签（Update）、保护式删除（Delete）、列表搜索/过滤/排序（Read 增强）。
2. **推理结果（`prediction_jobs`）**：现状有创建/列表/详情/SSE/下载/取消。补齐：删除 + 批量删除（Delete）、结果详情（事件日志 + 摘要统计）、列表过滤、创建时队列容量检查。

前端为两者提供完整管理 UI，并沉淀 3 个共享组件（ConfirmDialog / Toast / Pagination）。

## 2. 仓库与执行约束

- 工作目录：`F:\paleo_work\AILabeling-main`，分支 `security-perf-optimization`。
- 前端：React 18 + Vite + TypeScript（`tsc && vite build` 须通过）。
- 服务端：Express + `node:sqlite` 的 `DatabaseSync`（**同步 API**，不是 better-sqlite3）。
- ML Worker：Python + PyTorch（本阶段仅 `ml/platform_pipeline.py` 一处小改）。
- **开始前运行 `git status --short`。当前有未提交修改（`components/Layout.tsx`、`pages/ModelRegistry.tsx`、`pages/Training.tsx`、`server/mlCore.ts`、`server/mlFlow.selftest.ts`、`server/preflightCache.selftest.ts`、`styles/oil-theme.css`）和一个未跟踪文件（`ml/src/train/losses_原来的.py`）。一律不得回滚、不得覆盖、不得提交它们以外的杂项；在 `pages/ModelRegistry.tsx` / `pages/Training.tsx` 上工作时，在现有未提交内容之上增量扩展。**
- 不修改 `data01/` 下任何数据文件；所有测试使用隔离临时目录。
- 所有新增限制必须返回**稳定错误码 + 中文错误信息**（见各节定义）。
- **先写失败测试，再实现功能**（TDD）。每个阶段独立提交，可单独回滚。
- 每阶段完成后运行该阶段测试 + 全量回归（§11），全绿再进入下一阶段。

## 3. 现状基线（不要重复造轮子）

### 3.1 已有服务端能力（`server/ml.ts`）

| 能力 | 位置 |
|---|---|
| `modelRouter()`：GET `/api/models`（分页 limit/offset，admin 全见/member 仅本人）、GET `/api/models/:id`、GET `/api/models/:id/download`（白名单 4 文件） | `server/ml.ts:575-648` |
| `predictionRouter()`：POST `/jobs`、GET `/jobs`（分页）、GET `/jobs/:id`、GET `/jobs/:id/events`（SSE）、GET `/jobs/:id/download`、POST `/jobs/:id/cancel` | `server/ml.ts:650-804` |
| 训练完成自动注册模型（INSERT model_versions） | `server/ml.ts:1018-1055` |

### 3.2 必须复用的现有 helper（`server/ml.ts`）

- `jobRowAccessible(row, scope)`（:29）、`parsePagination(req)`（:40）、`now()`（:56）、`parseJson(value, fallback)`（:58）、`insertEvent(jobId, kind, event)`（:94）、`safeWorkspaceChild(workspace, candidate)`（:124）、`begin()/commit()/rollback()`（:133-145，`BEGIN IMMEDIATE`）
- `predictionJobRow(id)`（:270）、`streamEvents(req, res, jobId)`（:291）
- `resolveProjectScope / canAccessProject`（`server/authz.ts`）
- `assertQueueCapacity(createdBy, project?, datasetCount)`（`server/mlCore.ts:232`，当前只统计 `training_jobs`）
- `cleanOrphanSnapshots()`（`server/mlCore.ts:804`，删除任务后回收孤儿 canonical 快照）
- 训练路由队列超限 → 429 的映射写法（`server/ml.ts:397-399`）
- retention 清理的「事务删行 → 提交后 `fs.rmSync(workspace, {recursive:true, force:true})` → `cleanOrphanSnapshots()`」顺序（`server/index.ts:371-401`）

### 3.3 已有前端基础

- 共享组件：`components/ui/OilUI.tsx` 的 `PageHeader / SurfaceCard / PrimaryButton(tone: 'primary'|'danger') / SecondaryButton / StatusBadge(tone)`。
- `services/usePolling.ts`：`usePolling(fn, intervalMs, enabled)`（in-flight 防重 + 不可见暂停 + 错误退避）。
- `services/ml.ts`：`json()` 封装（非 2xx 抛 `Error(data.error)`）、全部 ML API 函数。
- `pages/Training.tsx:230-242`：EventSource 消费 `/api/training/jobs/:id/events` 的现成写法。
- `recharts` 已是依赖，可直接用于图表。
- 路由为 `HashRouter`（`App.tsx`），读取 URL 参数用 `react-router-dom` v7 的 `useSearchParams`。

### 3.4 worker 已写入的摘要（无需重算 CSV）

`ml/platform_pipeline.py:1114-1126` 在推理完成时把 `{wellCount, rowCount, formationGroup, meanConfidence, classCounts}` 写入 `result.summary`，服务端 `complete` 处理器原样存入 `prediction_jobs.result_json`（`server/ml.ts:1061-1066`）。摘要接口直接读库即可。

## 4. 已与需求方确认的设计决策

| 决策点 | 结论 |
|---|---|
| 删除策略 | **保护式删除**：已上线模型、被推理结果引用的模型禁止删除（409 + 错误码）；删除模型时清理磁盘 artifact 目录；删除推理任务时清理 workspace。不做级联、不做软删除 |
| 模型可编辑字段 | 全部四项：重命名 + 备注、生命周期状态（`开发中/已验证/已废弃`）、`deployed` 上线开关（Serving 默认只列已上线模型）、`tags` 标签 |
| 推理结果增强范围 | 仅：删除 + 批量删除、结果详情 + 日志。**不做**重命名/备注/重跑克隆/应用到数据集 |
| 可见性权限 | 保持现状：创建者本人 + admin。`model_versions` 不加 project 列，authz 模式不变 |

## 5. 阶段一：服务端模型 CRUD

### 5.1 目标文件

- `server/db.ts`（迁移）
- `server/ml.ts`（`modelRouter`）
- 新增 `server/modelCrud.selftest.ts`；`package.json` 加 `test:model-crud`

### 5.2 数据库迁移（`server/db.ts`）

仿照 `migrateMlTrainingColumns`（`db.ts:225-232`）的 PRAGMA + ALTER 幂等模式，新增并在 `migrateMlTrainingColumns();` 之后立即调用：

```ts
const migrateModelCrudColumns = (): void => {
  const cols = db.prepare('PRAGMA table_info(model_versions)').all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === 'tags')) {
    db.exec(`ALTER TABLE model_versions ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`);
  }
  if (!cols.some((c) => c.name === 'notes')) {
    db.exec(`ALTER TABLE model_versions ADD COLUMN notes TEXT NOT NULL DEFAULT ''`);
  }
};
migrateModelCrudColumns();
```

注意：`ml.ts:1022` 的注册 INSERT 不需要改（新列有 DEFAULT）。

### 5.3 `PATCH /api/models/:id`（新增）

- 鉴权：路由挂在 `app.use('/api/models', requireAuth, modelRouter())`（`server/index.ts:437`）之下，天然要求登录。
- 访问校验：先 `SELECT ... FROM model_versions WHERE id = ?`，`!row || !jobRowAccessible(row, scope)` → **404** `{error:'模型不存在'}`（不泄露存在性）。
- body 仅接受 `{name?, status?, deployed?, tags?, notes?}`，全空 → 400 `{code:'EMPTY_PATCH', error:'没有需要更新的字段'}`。逐字段校验：

| 字段 | 规则 | 非法时响应 |
|---|---|---|
| `name` | string，trim 后 1–80 字符 | 400 `{code:'INVALID_NAME', error:'模型名称需为 1-80 个字符'}` |
| `status` | 枚举 `开发中 / 已验证 / 已废弃` | 400 `{code:'INVALID_STATUS', error:'非法模型状态，仅支持：开发中/已验证/已废弃'}` |
| `deployed` | 严格 boolean | 400 `{code:'INVALID_DEPLOYED', error:'deployed 需为布尔值'}` |
| `tags` | 数组 ≤10 项，每项 string trim 后 1–20 字符；存储前去重 | 400 `{code:'INVALID_TAGS', error:'标签需为不超过 10 个、每个 1-20 字符的字符串'}` |
| `notes` | string ≤500 字符 | 400 `{code:'INVALID_NOTES', error:'备注不能超过 500 字符'}` |

- 更新：动态拼装 `SET` 子句（只为出现的字段生成片段），全部参数化；`tags` 存 `JSON.stringify` 后的字符串。
- 响应：`{ ok: true, model: <与 GET /:id 相同的序列化结构> }`。

### 5.4 `DELETE /api/models/:id`（新增，保护式）

严格按以下顺序：

1. `SELECT id, artifact_dir AS artifactDir, deployed, created_by AS createdBy FROM model_versions WHERE id = ?`；`!row || !jobRowAccessible(row, scope)` → 404 `{error:'模型不存在'}`。
2. `Number(row.deployed) === 1` → 409 `{code:'MODEL_DEPLOYED', error:'模型已上线，请先下线再删除'}`。
3. `SELECT COUNT(*) AS n FROM prediction_jobs WHERE model_version_id = ?`，`n > 0` → 409 `{code:'MODEL_REFERENCED', references: n, error:'模型被 ${n} 条推理结果引用，请先删除对应推理结果'}`。
4. 磁盘清理（先磁盘后 DB，fs 失败则整体中止、DB 不动）：
   - 安全校验：`const root = path.resolve(TRAINING_ROOT); const dir = path.resolve(String(row.artifactDir));`，仅当 `dir.startsWith(root + path.sep)` 时执行 `fs.rmSync(dir, { recursive: true, force: true })`；否则返回 500 `{error:'模型产物目录异常，已中止删除'}`。
5. `DELETE FROM model_versions WHERE id = ?` → 200 `{ ok: true }`。

说明：训练任务行与 `training_metrics` 保留；模型删除后既有 retention 保护（`server/index.ts:312-316, 365`）自动解除，训练任务可由运维清理回收，无需本功能处理。

### 5.5 `GET /api/models` 过滤增强（改造 `ml.ts:577-609`）

- 改为动态 where 组装：`const conds: string[] = []; const params: Array<number | string> = [];` member 场景 `conds.push('created_by = ?')`；`where = conds.length ? 'WHERE ' + conds.join(' AND ') : ''`。
- 新增 query 参数（全部可选、全部参数化）：
  - `q`：`conds.push('name LIKE ?')`，params `'%' + q + '%'`
  - `status`：`conds.push('status = ?')`
  - `deployed`：仅接受 `'0'|'1'`，`conds.push('deployed = ?')`
  - `tag`：`conds.push('tags LIKE ?')`，params `'%"' + tag + '"%'`
  - `sort`：白名单映射 `{ created_at: 'created_at', name: 'name' }`，非法/缺省 = `created_at`；`order`：`'asc'|'desc'` 缺省 `desc`。**列名只从白名单取，禁止拼接用户输入。**
- SELECT 列与序列化补充 `tags`（`parseJson(..., [])` 输出数组）与 `notes`；`GET /:id` 同步补充。
- 响应结构不变：`{ models, total, limit, offset }`（`total` 用同一 where 的 COUNT）。

### 5.6 测试用例（`server/modelCrud.selftest.ts`，先写后实现）

harness 完全仿照 `server/rbacMatrix.selftest.ts`（`mkdtemp` 隔离 `DATA_DIR`、`SEED_USER` 建 admin/alice/bob、进程内插库后 `closeDb()`、`spawn` 起服务、cookie 登录请求）；端口用 **30992**（避开 30991）。插库数据：alice/bob 各一个训练任务 + 模型（artifact_dir 指向临时目录内真实创建的目录，里面放一个 dummy `model.pt`），alice 的模型 B 额外配一条 `prediction_jobs` 引用。

断言清单：
1. PATCH 重命名 + 备注 + 标签 → 200，GET 详情可见新值；`deployed` 切换生效。
2. PATCH 非法 `status` → 400 且 `code='INVALID_STATUS'`；空 body → 400 `EMPTY_PATCH`；tags 11 个 → 400 `INVALID_TAGS`。
3. alice PATCH bob 的模型 → 404。
4. DELETE 已上线模型 → 409 `MODEL_DEPLOYED`。
5. DELETE 被引用模型 → 409 `MODEL_REFERENCED` 且 `references === 1`。
6. DELETE 成功路径 → `{ok:true}`；DB 行消失；artifact 目录被删除；对应 `training_jobs` 行与 `training_metrics` 保留。
7. alice DELETE bob 的模型 → 404。
8. 列表：`q` 命中/不命中、`status='已验证'` 过滤、`deployed=1` 过滤、`tag` 过滤、`sort=name&order=asc` 顺序正确、`total` 与过滤后数量一致。
9. 未带 cookie 请求 PATCH/DELETE → 401。

## 6. 阶段二：服务端推理结果删除与摘要

### 6.1 目标文件

- `server/ml.ts`（`predictionRouter` + 共享删除 helper）
- `server/mlCore.ts`（`assertQueueCapacity` 扩展）
- `ml/platform_pipeline.py:1114`（summary 增加 perWell）
- 新增 `server/predictionCrud.selftest.ts`；`package.json` 加 `test:prediction-crud`

### 6.2 共享删除 helper（`server/ml.ts` 模块级新增）

```ts
const TERMINAL = ['completed', 'failed', 'canceled'];
type DeleteResult = { ok: true } | { ok: false; status: number; code?: string; error: string };
function deletePredictionJobCascade(id: string, scope: ProjectScope): DeleteResult { ... }
```

逻辑顺序：
1. `predictionJobRow(id)`；`!row || !jobRowAccessible(row, scope)` → `{ ok:false, status:404, error:'任务不存在' }`。
2. `!TERMINAL.includes(String(row.status))` → `{ ok:false, status:409, code:'JOB_ACTIVE', error:'任务仍在进行，请先取消' }`。
3. `begin()` → 依次 `DELETE FROM ml_job_events WHERE job_id=?`、`DELETE FROM prediction_job_datasets WHERE job_id=?`、`DELETE FROM prediction_jobs WHERE id=?` → `commit()`（异常 `rollback()` 并抛错，路由映射 500）。
4. workspace 清理：仅当 `path.resolve(String(row.workspace)).startsWith(path.resolve(PREDICTION_ROOT) + path.sep)` 时 `fs.rmSync(workspace, { recursive: true, force: true })`，否则跳过。
5. `try { cleanOrphanSnapshots(); } catch { /* 不影响删除结果 */ }`（从 `./mlCore` 增加导入）。
6. 返回 `{ ok: true }`。

### 6.3 `DELETE /api/prediction/jobs/:id`（新增）

调用 6.2 helper；按返回的 `status` 映射响应体，成功 200 `{ ok: true }`。

### 6.4 `POST /api/prediction/jobs/batch-delete`（新增）

- body `{ids: unknown}`：必须是 1–100 个 string 的数组，否则 400 `{error:'ids 需为 1-100 个任务 ID 的数组'}`。
- 对每个 id 调用 6.2 helper（各自独立成败），收集 `{id, ok, error?}`。
- **始终 200**：`{ ok: true, results: [...] }`。失败项 `error` 用 helper 返回的中文原因（活动任务带 `code:'JOB_ACTIVE'` 时也把 code 透出：`{id, ok:false, code, error}`）。

### 6.5 `GET /api/prediction/jobs` 过滤增强（改造 `ml.ts:728-745`）

同 5.5 的动态 where 模式，新增：`q`（`name LIKE`）、`status`（精确匹配）、`modelVersionId`（精确匹配）。分页与响应结构不变。

### 6.6 `GET /api/prediction/jobs/:id/summary`（新增）

- 404 无权/不存在 `{error:'任务不存在'}`（同 `:id` 详情路由写法）。
- `row.result?.summary` 不存在 → 404 `{error:'结果摘要不存在'}`。
- 否则 200 `{ summary }`（原样透传，含 perWell 时一并返回）。

### 6.7 队列容量覆盖推理任务（`server/mlCore.ts:232`）

- 签名扩展为 `assertQueueCapacity(createdBy: number, project?: string, datasetCount = 0, kind: 'training' | 'prediction' = 'training')`。
- `kind === 'prediction'` 时，`userActive` 与 `globalActive` 的统计 = `training_jobs` 活跃数 + `prediction_jobs` 活跃数（两条 COUNT 分别查后相加；活跃口径沿用现有 `status NOT IN ('completed','failed','canceled')`）。每项目检查保持仅在传入 `project` 时执行（预测路由不传 project）。
- 默认参数保证训练调用点与 `server/resourceLimits.selftest.ts` 行为不变。
- `POST /api/prediction/jobs`（`ml.ts:654`）：在全部校验通过、`snapshotDatasets` 之前插入 `assertQueueCapacity(req.user!.id, undefined, datasetIds.length, 'prediction')`；**单独 try/catch 映射 429**（写法对齐 `ml.ts:397-399`），不要被现有兜底 `catch → 400`（`ml.ts:723-725`）吞掉。

### 6.8 worker 摘要扩展（`ml/platform_pipeline.py:1114`）

在现有 `summary = {...}` 字面量中追加（不改变现有键）：

```python
"perWell": [
    {
        "wellName": str(well),
        "rowCount": int(len(grp)),
        "meanConfidence": float(grp["预测置信度"].mean()),
        "classCounts": {str(k): int(v) for k, v in grp["预测微相"].value_counts().items()},
    }
    for well, grp in result.groupby("井号")
],
```

只对**新**推理任务生效；服务端与前端必须对缺失 `perWell` 的历史结果优雅降级。

### 6.9 测试用例（`server/predictionCrud.selftest.ts`，先写后实现）

harness 同 5.6，端口 **30993**。插库：alice 一个完成推理任务（临时 workspace 目录真实存在、内置 dummy 文件 + 一条 `ml_job_events` + 一条 `prediction_job_datasets`）、alice 一个 `queued` 推理任务、bob 一个完成推理任务；模型若干。

断言清单：
1. DELETE 完成任务 → 200；`prediction_jobs` / `prediction_job_datasets` / `ml_job_events` 三表相关行清零；workspace 目录消失。
2. DELETE `queued` 任务 → 409 `JOB_ACTIVE`。
3. alice DELETE bob 任务 → 404。
4. batch-delete `[完成, queued, bob的]` → 200；三项分别为 ok / `JOB_ACTIVE` / '任务不存在'。
5. batch-delete `ids` 非数组 / 空数组 / 101 个 → 400。
6. summary：完成任务返回 `{summary.wellCount ...}`；未完成任务 → 404 '结果摘要不存在'；他人任务 → 404。
7. 队列容量：`ML_QUEUE_PER_USER=1` 环境下，已有一个活跃训练任务 → POST 创建推理 → 429；已有一个活跃推理任务 → POST 创建训练 → 429（后者可复用 resourceLimits 的插库手法）。
8. 列表过滤：`q`、`status`、`modelVersionId` 各自生效且 `total` 正确。

## 7. 阶段三：前端共享组件与模型库管理 UI

### 7.1 目标文件

- 新增：`components/ui/ConfirmDialog.tsx`、`components/ui/Toast.tsx`、`components/ui/Pagination.tsx`
- 修改：`services/ml.ts`、`types.ts`（如 `ModelVersion` 类型定义在此；否则改 `services/ml.ts` 的 `RegisteredModel`）、`App.tsx`、`pages/ModelRegistry.tsx`、`pages/Training.tsx`

### 7.2 共享组件 API 规范（样式用 `oil-*` 类 + Tailwind，对齐 OilUI.tsx 风格，零新依赖）

**ConfirmDialog.tsx**

```tsx
export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  confirmText?: string; // 默认 '确认'
  cancelText?: string;  // 默认 '取消'
  danger?: boolean;     // 确认按钮用 tone="danger"
  busy?: boolean;       // 确认中：两按钮禁用，确认文案 '处理中…'
  onConfirm: () => void;
  onCancel: () => void;
}
```

- `fixed inset-0 z-50` 半透明遮罩 + 居中面板（`oil-surface` 风格，`max-w-md`）；`busy` 时禁止关闭；Esc 关闭可选。
- 确认按钮用 `PrimaryButton`（danger 时 `tone="danger"`），取消用 `SecondaryButton`。

**Toast.tsx**

```tsx
export const ToastProvider: React.FC<{ children: React.ReactNode }>;
export const useToast: () => { success: (msg: string) => void; error: (msg: string) => void };
```

- context + 右下角堆叠渲染；每条 4 秒自动消失，最多同时 3 条；success 绿色 / error 红色左边条样式（参考现有错误 banner：`border-l-4 border-red-600 bg-red-50 text-red-700`）。
- `App.tsx`：用 `ToastProvider` 包裹路由内容（放在 Router 内层，确保所有页面可用 `useToast`）。

**Pagination.tsx**

```tsx
export interface PaginationProps {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
}
```

- 渲染「上一页 / 第 x / y 页 · 共 N 条 / 下一页」；边界禁用；`total <= limit` 时不渲染。

### 7.3 `services/ml.ts` 改造与新增

- `RegisteredModel` 增加 `tags: string[]; notes: string`。
- **签名重构（ breaking，必须同步更新所有调用点，改完 grep 确认无遗漏）**：

```ts
export interface ModelListParams { q?: string; status?: string; deployed?: 0 | 1; tag?: string; sort?: 'created_at' | 'name'; order?: 'asc' | 'desc'; limit?: number; offset?: number; }
export const fetchModels = (params?: ModelListParams): Promise<{ models: RegisteredModel[]; total: number; limit: number; offset: number }>;
export interface PredictionListParams { q?: string; status?: string; modelVersionId?: string; limit?: number; offset?: number; }
export const fetchPredictionJobs = (params?: PredictionListParams): Promise<{ jobs: PredictionJob[]; total: number; limit: number; offset: number }>;
```

- 新增：

```ts
export const updateModel = (id: string, patch: { name?: string; status?: string; deployed?: boolean; tags?: string[]; notes?: string }): Promise<RegisteredModel>; // 取响应里的 model
export const deleteModel = (id: string): Promise<void>;
export const deletePredictionJob = (id: string): Promise<void>;
export const batchDeletePredictionJobs = (ids: string[]): Promise<Array<{ id: string; ok: boolean; code?: string; error?: string }>>; // 取响应里的 results
export const fetchPredictionSummary = (id: string): Promise<Record<string, any>>; // 取响应里的 summary
```

- 全部走既有 `apiFetch` + `json()` 封装；PATCH/DELETE 用 `method: 'PATCH' | 'DELETE'` + JSON body（PATCH）。

### 7.4 `pages/ModelRegistry.tsx` 改造（在未提交改动之上增量扩展，禁止回退现有内容）

- state：`filters: { q, status, deployed, tag, sort, order }`、`offset`（`limit` 固定 20）；`q` 输入 300ms 防抖后入 filters。
- 数据加载：`fetchModels({...filters, limit, offset})`，任一 filter/offset 变化重新加载；总数驱动底部分页条。
- 工具栏（列表卡片 `headerExtra`）：搜索框、状态下拉（全部/开发中/已验证/已废弃）、上线状态下拉（全部/已上线/未上线）、排序下拉（最近创建↓/最早创建↑/名称 A→Z）。
- 列表行新增信息：标签小徽章（`StatusBadge tone="neutral"`）、状态徽章（开发中=info，已验证=success，已废弃=neutral）、已上线徽章（success）。
- 行操作（`SecondaryButton size="sm"`）：
  - **重命名**：小对话框（input 默认值）→ `updateModel(id, {name})` → `toast.success('已重命名')`；错误 `toast.error(e.message)`。
  - **编辑**：对话框内含 tags（逗号分隔 input，提交时切分去空）、notes（textarea）、status（select）→ 一次 `updateModel` 提交。
  - **上线/下线**：直接 `updateModel(id, {deployed: !m.deployed})`，按钮文案随状态切换。
  - **删除**：`ConfirmDialog danger`（描述：「将同时删除磁盘上的模型产物文件，训练任务与指标保留」）→ `deleteModel`；捕获错误时 `toast.error(e.message)`（后端 409 的中文原因会直接展示）。
  - 下载 4 个文件保留现状。
- 详情弹窗：补充显示 notes 与 tags；`trainingJobId` 渲染为 `<Link to={`/training?job=${trainingJobId}`}>来源训练任务</Link>`。
- URL 联动：`useSearchParams` 读 `focus` 参数 → 存在时 `fetchModel(focus)` 并自动打开详情弹窗。
- 空态/加载态沿用现有模式。

### 7.5 `pages/Training.tsx` 联动小改

- `:122-128` 的裸 `setInterval` 替换为 `usePolling(async () => { /* 现有刷新逻辑 */ }, 3000, 存在非终态任务)`（对齐 Serving.tsx:50-56 用法）。
- 已完成且 `modelVersionId` 非空的任务行，追加 `<Link to={`/models?focus=${modelVersionId}`}>查看模型</Link>`。
- `useSearchParams` 读 `job` 参数 → 自动选中该任务（复用现有选中态逻辑）。

### 7.6 阶段三验收

`npm run build` 通过；手工：模型库搜索/过滤/排序/翻页正确；重命名、编辑标签备注、状态切换、上下线即时生效并有 Toast；删除被引用模型看到 409 中文提示；`/training?job=x` 与 `/models?focus=y` 双向跳转正常。

## 8. 阶段四：前端推理结果管理 UI（`pages/Serving.tsx`）

### 8.1 模型选择器

- 改为 `fetchModels({ deployed: 1, limit: 500 })`（返回结构已变，取 `.models`）。
- 已上线模型为空时：选择器显示「暂无已上线模型」，旁边渲染「显示全部模型」checkbox（勾选后改发无 `deployed` 参数的请求）。

### 8.2 任务列表增强

- 工具栏：名称搜索（防抖）、状态下拉（全部/排队中/进行中/已完成/失败/已取消——映射到后端 status 值）、分页条（limit 20）。
- `fetchPredictionJobs({...filters, limit, offset})`；`usePolling` 保留（存在非终态任务时刷新当前页）。

### 8.3 结果详情弹窗（新组件，可放在 `pages/Serving.tsx` 同文件或 `components/PredictionDetail.tsx`）

打开时机：点击任务行「详情」。内容两区：

1. **摘要面板**：`fetchPredictionSummary(id)` → 顶部统计卡（井数 wellCount / 深度点数 rowCount / 平均置信度 meanConfidence 保留 4 位）；`classCounts` 用 recharts `BarChart` 画类别分布；`summary.perWell` 存在时追加每井表格（井名/点数/平均置信度/类别数），不存在则不渲染该区。summary 请求 404 时显示「该任务暂无结果摘要」。
2. **事件日志终端**：`const es = new EventSource(`/api/prediction/jobs/${id}/events`)`，`es.addEventListener('ml-event', ...)` 逐行追加 `[{createdAt}] {message ?? stage}` 到只读滚动区（等宽字体、深色底，样式参考 Training.tsx 的事件流终端）；弹窗关闭时 `es.close()`（在 `useEffect` cleanup 中）。已完成任务服务端会回放全部历史事件（`streamEvents` 的初始 `send()`，`ml.ts:319`），无需额外接口。

### 8.4 删除与批量删除

- 行内「删除」按钮仅对终态任务显示 → `ConfirmDialog danger`（描述：「将删除任务记录与磁盘上的结果文件」）→ `deletePredictionJob` → Toast → 刷新列表。
- 复选框仅终态任务可选；列表头部「批量删除 (n)」按钮（n>0 时可用）→ ConfirmDialog → `batchDeletePredictionJobs(ids)` → 对 `results` 逐项：成功计数一条 `toast.success('已删除 x 条')`，失败项各一条 `toast.error(`${name}: ${error}`)` → 清空选择并刷新。
- 取消、CSV/工作簿下载保持现状。

### 8.5 阶段四验收

`npm run build` 通过；手工：默认只见已上线模型；推理任务详情弹窗能看到日志回放与摘要图表；单个删除后 workspace 目录消失；批量删除含活动任务时该单项报错其余成功。

## 9. 阶段五：RBAC 矩阵补充与文档

1. `server/rbacMatrix.selftest.ts` 追加断言（复用其 alice/bob 插库数据）：
   - alice `PATCH /api/models/model-bob` → 404
   - alice `DELETE /api/models/model-bob` → 404
   - alice `DELETE /api/prediction/jobs/pred-bob` → 404
   - alice `POST /api/prediction/jobs/batch-delete {ids:['pred-bob']}` → 200 且该项 `ok:false`
2. 新建 `docs/model-prediction-crud.md`：端点清单（方法/路径/query/body/响应/错误码表）、删除守卫顺序图、前端交互说明、与 retention 清理的关系；格式对齐 `docs/security-performance-optimization-plan.md`。

## 10. 测试矩阵

| 类型 | 命令 | 覆盖 |
|---|---|---|
| 模型 CRUD | `npm run test:model-crud` | §5.6 全部 9 组断言 |
| 推理 CRUD | `npm run test:prediction-crud` | §6.9 全部 8 组断言 |
| 授权矩阵 | `npm run test:rbac` | 既有 + §9 新增跨用户 404 |
| 回归 | §11 全量 | 既有 26 项不得退化 |

## 11. 回归与完成标准

每阶段提交前运行：

```powershell
npm run build
npm run typecheck:server
npm run test:ml-core
npm run test:ml-control
npm run test:ml-scope
npm run test:ml-features
npm run test:ml-flow
npm run test:ml-paths
npm run test:ml-window
npm run test:ml-aggregate
npm run test:ml-expand
npm run test:ml-repair
npm run test:ml-spike
npm run test:ml-fold-resume
npm run test:ml-amp
npm run test:auth
npm run test:auth-load
npm run test:upload
npm run test:authz
npm run test:rbac
npm run test:zip
npm run test:res
npm run test:snap
npm run test:preflight
npm run test:retention
npm run test:model-crud
npm run test:prediction-crud
```

完成标准：上述全部通过；`npm run build` 产物无新增告警；两阶段手工验收（§7.6 / §8.5）通过。

## 12. 提交拆分

1. `feat(ml): 模型 CRUD 服务端——PATCH/保护式 DELETE/列表过滤（+test:model-crud）`
2. `feat(ml): 推理结果删除/批量删除/摘要接口/队列容量覆盖（+test:prediction-crud）`
3. `feat(web): 共享 ConfirmDialog/Toast/Pagination + 模型库管理 UI`
4. `feat(web): 推理结果详情/日志/批量删除 UI + Training 双向联动`
5. `test(rbac)+docs: 授权矩阵补充与 model-prediction-crud 文档`

## 13. 常见陷阱（GLM 执行注意事项）

1. **先 `git status --short`**；不得回滚/覆盖任何未提交修改，不得提交 `ml/src/train/losses_原来的.py`。
2. DB 是 `node:sqlite` `DatabaseSync`：同步 API，`db.prepare(sql).get/.all/.run`、`db.exec`；事务用 `ml.ts` 内的 `begin()/commit()/rollback()`，不要在路由间留未提交事务。
3. **无权 = 不存在**：所有越权访问一律 404 中文「不存在」文案，禁止返回 403 泄露资源存在性（创建任务时的 403 除外，沿用现状）。
4. SQL 一律参数化；`sort` 列名走白名单映射，禁止字符串拼接用户输入。
5. 任何 `fs.rmSync` 前必须做「目标路径位于 `TRAINING_ROOT` / `PREDICTION_ROOT` 之下」的归属校验（`path.resolve` + `startsWith(root + path.sep)`），Windows 下不要硬编码 `/`。
6. 删除顺序：先磁盘后 DB（模型）；事务删行→提交→再删 workspace（推理任务，对齐 `server/index.ts:371-390`）。
7. 不得改动 `/api/internal/ml/*` worker 内部接口契约与 `complete` 处理器行为（`model_versions` 新列有 DEFAULT，注册 INSERT 无需改）。
8. `fetchModels` / `fetchPredictionJobs` 签名变更后，grep 全部调用点（`pages/Serving.tsx`、`pages/ModelRegistry.tsx`，以及任何其他页面）逐一更新。
9. 新增自测一律用隔离 `DATA_DIR`（`mkdtemp`），端口避开 30991（rbac 用）——本计划指定 30992 / 30993。
10. 响应 JSON 的 `code` 字段是新增约定：只在 4xx/409 响应里与 `error` 并列返回；既有端点不补。
11. 前端只做展示层权限（无角色概念，保持现状）；所有授权判断都在服务端。
12. 每阶段先写失败自测再实现；实现后该阶段测试 + §11 全量回归全绿才可提交。
