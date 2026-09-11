> **状态：已实施完成（2026-09 复核）**
> 实现见 `server/ml.ts` 的 `modelRouter` / `predictionRouter` 与 `server/mlCore.ts`。

# 模型与推理结果全生命周期管理（CRUD）

> 本文档对应 `docs/model-prediction-crud-plan.md` 的实施结果，描述新增端点、删除守卫顺序、前端交互，以及与既有保留策略（retention）清理的关系。

## 1. 设计原则

- **保护式删除**：已上线模型、被推理结果引用的模型禁止删除（409 + 错误码）；删除模型时清理磁盘 artifact 目录；删除推理任务时清理 workspace。**不做级联、不做软删除。**
- **无权 = 不存在**：所有越权访问一律返回 404 中文「不存在」文案，不返回 403，避免泄露资源存在性（创建任务时的 403 除外，沿用现状）。
- **可见性权限保持现状**：创建者本人 + admin。`model_versions` 不加 project 列，authz 模式不变。
- **SQL 全参数化**；`sort` 列名走白名单映射，禁止拼接用户输入。
- **稳定错误码**：4xx/409 响应在 `error`（中文信息）旁并列返回 `code`（机器可读）；既有端点不补。

## 2. 端点清单

### 2.1 模型（`/api/models`，需登录）

| 方法 | 路径 | 说明 | query / body | 响应 | 错误码 |
|---|---|---|---|---|---|
| GET | `/api/models` | 列表（分页 + 过滤 + 排序） | `q`, `status`, `deployed=0\|1`, `tag`, `sort=created_at\|name`, `order=asc\|desc`, `limit`, `offset` | `{ models, total, limit, offset }` | — |
| GET | `/api/models/:id` | 详情 | — | `{ model }` | 404 模型不存在 |
| GET | `/api/models/:id/download?file=` | 下载白名单 4 文件 | `file=manifest.json\|metrics.json\|fold_metrics.csv\|model.pt` | 文件流 | 400/404 |
| PATCH | `/api/models/:id` | 重命名/备注/状态/上线开关/标签 | `{ name?, status?, deployed?, tags?, notes? }` | `{ ok, model }` | 见下 |
| DELETE | `/api/models/:id` | 保护式删除 | — | `{ ok: true }` | 见下 |

PATCH 字段校验错误码：

| 字段 | 规则 | 非法错误码 |
|---|---|---|
| `name` | trim 后 1–80 字符 | `INVALID_NAME` |
| `status` | 枚举 `开发中 / 已验证 / 已废弃` | `INVALID_STATUS` |
| `deployed` | 严格 boolean | `INVALID_DEPLOYED` |
| `tags` | 数组 ≤10，每项 trim 后 1–20 字符；存储前去重 | `INVALID_TAGS` |
| `notes` | ≤500 字符 | `INVALID_NOTES` |
| 全空 | 至少一个字段 | `EMPTY_PATCH` |

DELETE 守卫错误码：`MODEL_DEPLOYED`（已上线）、`MODEL_REFERENCED`（被推理引用，含 `references` 计数）。

### 2.2 推理结果（`/api/prediction`，需登录）

| 方法 | 路径 | 说明 | query / body | 响应 | 错误码 |
|---|---|---|---|---|---|
| POST | `/api/prediction/jobs` | 创建（含队列容量检查） | `{ name?, modelVersionId, datasetIds }` | `201 { ok, id }` | 400/403/429 |
| GET | `/api/prediction/jobs` | 列表（分页 + 过滤） | `q`, `status`, `modelVersionId`, `limit`, `offset` | `{ jobs, total, limit, offset }` | — |
| GET | `/api/prediction/jobs/:id` | 详情 | — | `{ job, datasets }` | 404 |
| GET | `/api/prediction/jobs/:id/events` | SSE 事件流 | `after=` | `text/event-stream` | 404 |
| GET | `/api/prediction/jobs/:id/download?file=` | 下载 CSV / 工作簿 | `file=csv\|<basename>` | 文件流 | 404 |
| GET | `/api/prediction/jobs/:id/summary` | 结果摘要 | — | `{ summary }` | 404 任务不存在 / 404 结果摘要不存在 |
| POST | `/api/prediction/jobs/:id/cancel` | 取消 | — | `{ ok }` | 404/409 |
| DELETE | `/api/prediction/jobs/:id` | 删除（终态才可删） | — | `{ ok: true }` | 404 / 409 `JOB_ACTIVE` |
| POST | `/api/prediction/jobs/batch-delete` | 批量删除 | `{ ids: string[1..100] }` | `200 { ok, results: [{id,ok,code?,error?}] }` | 400（ids 非法） |

> 批量删除始终返回 200，逐项独立成败；活动任务单项返回 `code:'JOB_ACTIVE'`，他人/不存在任务单项返回中文 `error`。

## 3. 删除守卫顺序

### 3.1 模型 DELETE（先磁盘后 DB）

```
SELECT model WHERE id
 ├─ !row || !accessible → 404 模型不存在
 ├─ deployed == 1      → 409 MODEL_DEPLOYED
 ├─ COUNT(prediction_jobs WHERE model_version_id=id) > 0 → 409 MODEL_REFERENCED
 ├─ artifact_dir 不在 TRAINING_ROOT 下 → 500 中止
 ├─ fs.rmSync(artifact_dir) 失败 → 500 中止（DB 不动）
 ├─ 事务级联删来源训练任务（training_job_id，1:1）：training_metrics /
 │  training_job_datasets / ml_job_events / 子任务 retry_of 置空 / training_jobs / model_versions
 ├─ 提交后删任务 workspace（须在 TRAINING_ROOT 下）+ 回收孤儿 canonical 快照
 └─ 200 { ok: true, deletedTrainingJobId }
```

- **级联删除**：删除模型会同步删除其来源训练任务（训练队列记录）、训练指标、任务事件与任务工作区（模型仅在训练完成后注册，任务恒为终态，`ml:worker` 无需感知）。既有 retention（`server/index.ts` retentionCandidates）仍独立按保留期回收其余任务。

### 3.2 推理任务 DELETE（事务删行 → 提交 → 删 workspace → 回收孤儿快照）

```
predictionJobRow(id)
 ├─ !row || !accessible → 404 任务不存在
 ├─ 非终态（!TERMINAL） → 409 JOB_ACTIVE
 ├─ BEGIN → DELETE ml_job_events / prediction_job_datasets / prediction_jobs → COMMIT（异常 ROLLBACK 并抛错→500）
 ├─ workspace 在 PREDICTION_ROOT 下 → fs.rmSync（失败忽略，不回滚已提交的 DB 删除）
 └─ cleanOrphanSnapshots()（失败不影响结果） → { ok: true }
```

## 4. 队列容量覆盖推理任务（§6.7）

`assertQueueCapacity(createdBy, project?, datasetCount?, kind='training'|'prediction')`：

- `kind='prediction'`（推理创建路由）：每用户 / 全局活跃数 = `training_jobs` + `prediction_jobs` 活跃数（两者共用 GPU 队列）。
- 默认 `kind='training'`：仅统计 `training_jobs`，保证既有训练调用点与 `resourceLimits.selftest.ts` 行为不变。
- 每项目检查仅在传入 `project` 时执行（仅统计 `training_jobs`；`prediction_jobs` 无 project 列，预测路由不传 project）。
- 推理创建路由在 `snapshotDatasets` 之前调用，单独 `try/catch` 映射 429，不被外层兜底 `catch → 400` 吞掉。

> 设计权衡：§6.9#7 第二分句「活跃推理 → POST 训练 → 429」与 §6.7「默认 training 仅统计训练」存在冲突。本实现遵循 §6.7（向后兼容），即活跃推理**不**阻断默认训练门；已用断言固化。

## 5. 前端交互

- **模型库（`/models`）**：搜索（300ms 防抖）/ 状态 / 上线状态 / 排序工具栏 + 分页；行内重命名 / 编辑（标签·备注·状态）/ 上下线 / 删除（ConfirmDialog + Toast）；详情补 notes/tags 与「来源训练任务」跳转；URL `?focus=<id>` 自动打开详情。
- **训练（`/training`）**：完成且有 `modelVersionId` 的任务行追加「查看模型」→ `/models?focus=<id>`；URL `?job=<id>` 自动选中任务；裸 `setInterval` 改用 `usePolling`。
- **推理（`/serving`）**：模型选择器默认仅列已上线模型，无则可勾选「显示全部模型」；任务列表搜索 / 状态 / 分页；结果详情弹窗含摘要卡 + 类别分布 BarChart + 每井表（缺失 `perWell` 时优雅降级）+ 事件日志终端（EventSource 回放）；单条删除（仅终态）与终态复选框批量删除。
- 共享组件：`components/ui/ConfirmDialog.tsx`、`Toast.tsx`（`ToastProvider` 包裹路由）、`Pagination.tsx`。前端仅做展示层，所有授权判断在服务端。

## 6. 与 retention 清理的关系

- 本功能的 DELETE 是**用户主动、即时**的单资源删除（带守卫）。
- retention（`POST /api/ops/retention/cleanup`，仅管理员，默认 dryRun）是**按保留期批量回收**：清理候选会跳过仍被 `model_versions` 引用的训练任务；模型 DELETE 后该引用解除，训练任务即可进入 retention 回收范围。两者互补，不冲突。
- 推理任务 DELETE 与 retention 都会在删行后调用 `cleanOrphanSnapshots()` 回收无引用的 canonical 快照。

## 7. 测试

| 命令 | 覆盖 |
|---|---|
| `npm run test:model-crud` | PATCH/保护式 DELETE/列表过滤/跨用户 404/401（端口 30992） |
| `npm run test:prediction-crud` | 删除/三表清理/batch/summary/列表过滤/HTTP 429 + 队列容量 kind 函数级（端口 30993） |
| `npm run test:rbac` | 既有矩阵 + §9 模型/推理 CRUD 跨用户 404 与 batch-delete 单项失败 |

回归：`build` + `typecheck:server` + 全部自测通过。
