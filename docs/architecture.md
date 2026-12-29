# 架构说明

> 本文描述 AILabeling-main 的**当前**架构：前端、独立后端、数据层、关键机制与部署方式。
> 面向「数据与样本管理 → 标注 → 训练 → 模型管理 → 推理 → 监控」的完整闭环，业务背景为惠州凹陷惠西南区块。
> 需快速上手请看 [README.md](../README.md) 与 [说明.md](../说明.md)。

---

## 一、概述

| 项 | 值 |
|---|---|
| 形态 | 前后端彻底分离，前端纯静态，后端独立 Express 服务 |
| 前端 | React 18 + TypeScript（strict）+ Vite 5 + Tailwind 3（本地构建链） |
| 后端 | Express 4 + Node 内置 `node:sqlite` + `worker_threads`，**tsx 直跑**（dev/生产代码一致） |
| 算法 | Python 3.11 + PyTorch，独立 Worker 进程，HTTP 租约领取任务 |
| 端口 | 前端 `:5173`，后端 `:2999`（`PORT` 可改） |
| 依赖 | 无 MySQL / Redis / MQ；数据转换用 SheetJS |

**零额外重型依赖**是刻意选择：SQLite 单写者模型 + 内存串行队列已足够支撑 300–400 人并发的内部使用。

---

## 二、整体架构

### 开发期

```
浏览器 :5173 ──▶ Vite Dev Server ──proxy /api──▶ Express :2999
                                                     │
                                                     ├─▶ node:sqlite (data01/metadata.db, WAL)
                                                     ├─▶ 文件存储 data01/{danjing,dizhen,qiepian}
                                                     ├─▶ worker_threads（xlsx 转换/区间回写/地震立方体）
                                                     │
                                                     └─▶ /api/internal/ml ◀── Python ML Worker（租约+心跳）
                                                                                    └─▶ 共享 data01/ml/
```

- `npm run dev:all` 用 concurrently 起前端 + 后端；`npm run dev:full` 再加 ML Worker。
- 前端 `/api/*` 经 Vite `server.proxy` 转发，前端代码用同源相对路径，零配置、无跨域。

### 生产期

```
浏览器 ──▶ Nginx ──┬─ 托管 dist/ 静态资源
                   └─ 反代 /api + 限流 ──▶ Express :2999（PM2）
                                              │
                                              └─▶ SQLite + 文件 + worker
Python Worker（systemd，每 GPU 一个）──▶ 127.0.0.1:2999/api/internal/ml
```

- `npm run build` 产出 `dist/`（纯静态）；`npm start`（`tsx server/index.ts`）跑后端。
- 应急/单机：`SERVE_STATIC=true npm start`，Express 自托管 `dist/`，单端口访问。
- Nginx 配置见 [deploy.md](deploy.md) 与 [deployment-hardening.md](deployment-hardening.md)。

---

## 三、前端架构

### 3.1 模块

| 路径 | 职责 |
|---|---|
| `index.html` / `index.tsx` | 入口；`createRoot` 挂载 `<App/>` |
| `App.tsx` | 路由总成（**HashRouter**），鉴权守卫 + 页面级 `lazy()` |
| `types.ts` | 共享类型（`Dataset` / `AuthUser` / `TrainingJob` …） |
| `pages/` | 14 个页面 |
| `components/` | `Layout` / `Sidebar` / `ui`（OilUI 设计系统、Modal、Toast） |
| `services/` | API 封装；`http.ts` 统一 `apiFetch` + 全局 401 拦截跳登录 |
| `welllog/` | 单井井剖面可视化（自包含，纯 React + SVG，无图表库） |
| `seismic/` | 地震相：three.js 三维体视图 + 2D 剖面渲染 |
| `shared/` | 前后端共用 schema（单井工作簿结构、地震 facets） |

### 3.2 路由（HashRouter，`/#/xxx`）

| path | 页面 | 说明 |
|---|---|---|
| `/` | Home | 首页 |
| `overview` | Dashboard | 平台总览 |
| `data` | DataManager | 三类数据管理（真实后端） |
| `annotation` | Annotation | 单井编辑 + 地震相标注 |
| `training` | Training | 训练任务 |
| `evaluation` | Evaluation | 模型评估 |
| `models` | ModelRegistry | 模型注册与版本 |
| `serving` | Serving | 推理服务 |
| `monitoring` | Monitoring | 监控与日志 |
| `api-docs` | ApiDocs | 对外 API 文档 |
| `prediction-results` | PredictionResults | 推理结果 |
| `settings` | Settings | 系统管理（仅 admin） |
| `/login` `/register` | Login / Register | 公开路由 |

**性能约定**：路由级 `lazy()` + `manualChunks` 拆分 `react-vendor` / `recharts` / `xlsx` / `three-vendor`，首屏不加载与当前页无关的重依赖。

---

## 四、后端架构（`server/`）

### 4.1 模块

| 文件 | 职责 |
|---|---|
| `index.ts` | Express 装配；安全响应头；上传边界；`/api/datasets` 路由；运维接口；三个定时巡检；优雅关闭 |
| `db.ts` | 打开 SQLite；WAL/PRAGMA 调优；建表与幂等迁移；CRUD（含 `*Scoped` 授权版本） |
| `auth.ts` | scrypt 密码 + httpOnly session cookie；登录/注册限流；启动期 `bootstrapAuth` |
| `authz.ts` | 角色判定 + 项目访问范围 + SQL 过滤片段 |
| `accountAdmin.ts` | 管理员：用户、邀请码、项目与成员 |
| `annotation.ts` | 编辑锁 + 四级状态机 + 区间增量保存 + 微相规则 + 相颜色 |
| `seismic.ts` `segyCore.ts` `seismicAttr.ts` `seismicCube.ts` `seismicKmeans.ts` | SEG-Y 解析、剖面/切片、属性计算、无监督分类、标注 CRUD |
| `ml.ts` `mlCore.ts` | 训练/模型/推理任务、预检、快照、租约、事件流 |
| `apiGateway.ts` | 对外 `/api/v1` 推理 API + API 密钥管理 + 用量日志 |
| `convert.ts` `convert.worker.ts` `convertCore.ts` | xls→xlsx 转换（worker + 降级）、工作簿校验 |
| `intervalSave.ts` `intervalSave.worker.ts` | 区间增量写回 xlsx（worker 内） |
| `queue.ts` | 内存串行写入队列（SQLite 单写者） |
| `uploadLimiter.ts` `zipPreflight.ts` | 并发上传限流、zip-bomb 预检 |
| `util.ts` `types.ts` | 工具函数、目录配置与类型 |

### 4.2 API 总览

| 族 | 主要端点 |
|---|---|
| 数据集 `/api/datasets` | `GET /?key=`、`GET /:key/file`、`POST /:key`、`DELETE /:key`、`GET /danjing/:id/summary` |
| 认证 `/api/auth` | `login` `logout` `me` `register` `change-password` |
| 管理 `/api/admin` | `users` `invites` `projects` `projects/:id/members`（`requireAdmin`） |
| 标注 `/api/annotation` | `:id/lock` `:id/save` `:id/finish` `:id/heartbeat` `:id/exit` `:id/intervals`、`micro-phase-rules`、`facies-colors` |
| 地震 `/api/seismic` | `overview` `cubes` `info` `section.bin` `timeslice.bin` `path_section.bin` `kmeans.bin` `annotations` `anno-status` |
| 训练 `/api/training` | `options` `settings` `eligible` `formation-groups` `coordinates` `preflight` `jobs` `jobs/:id/cancel` `jobs/:id/retry` |
| 模型 `/api/models` | `GET /` `GET/:id` `PATCH/:id` `DELETE/:id` `GET/:id/download` |
| 推理 `/api/prediction` | `jobs` `jobs/:id/*` `jobs/:id/download` `results` `jobs/batch-delete` |
| 内部 `/api/internal/ml` | `lease`、`jobs/:id/heartbeat`、`/event`、`/complete`、`/fail`、`/cancelled`（独立令牌，不经公网） |
| 对外 `/api/v1` | `GET /models`、`POST /predict`（API Key 或会话双通道） |
| 运维 `/api/ops` | `metrics` `monitoring` `retention/cleanup` `snapshots/cleanup` `snapshots/migrate` |

### 4.3 单井导入流程（最复杂路径）

```
POST /api/datasets/danjing?filename=x.xls&project=…&usage=training｜inference
  │  body = 文件原始字节
  ├─ requireAuth → uploadLimiter（并发上限）→ express.raw（体积上限）
  ├─ 项目权限校验（canAccessProject，失败 403）
  ├─ 扩展名校验：仅 .xls / .xlsx（其余 400）
  ├─ runConvert → worker 线程转换 + 工作簿结构校验
  │     └─ worker 失败（spawn 错 / 运行错 / 超时）→ 三道降级到主线程同步转换
  └─ enqueue(() => importDanjing(...))   ← 写入串行队列
        └─ 事务：INSERT → lastInsertRowid → 写 <id>.xlsx → UPDATE stored_file
```

SEG-Y（地震）走**独立流式上传**：体数据可达数 GB，不用内存缓冲，边收边写临时文件后改名，超限即中断（`SEGY_MAX_MB`，默认 2048）。

---

## 五、数据层

### 5.1 三类数据的存储方式

| 类型 | key | 元数据 | 文件 | 转换 |
|---|---|---|---|---|
| 单井数据 | `danjing` | `danjing_dataset` 表 | `data01/danjing/<id>.xlsx` | `.xls`→`.xlsx`（worker） |
| 地震数据 | `dizhen` | `file_dataset` 表 | `data01/dizhen/` 原格式（.sgy/.segy） | 不转 |
| 地震数据标注结果 | `qiepian` | `file_dataset` 表 | `data01/qiepian/` 原格式 | 不转 |

> 早期版本地震/切片靠"扫文件夹"，现已统一登记到 `file_dataset` 表并纳入 RBAC。

### 5.2 数据库（`data01/metadata.db`，22 张表）

| 分类 | 表 |
|---|---|
| 数据 | `danjing_dataset`、`file_dataset`、`seismic_cubes`、`seismic_annotations` |
| 账号与权限 | `users`、`sessions`、`projects`、`project_members`、`invite_codes` |
| 标注 | `annotation_subphase_rule_groups`、`annotation_subphase_rule_microphases`、`facies_color_registry` |
| 训练与推理 | `training_jobs`、`training_job_datasets`、`training_metrics`、`training_settings`、`model_versions`、`prediction_jobs`、`prediction_job_datasets`、`ml_job_events` |
| 对外 API | `api_keys`、`api_usage_log` |

**核心约定：单井文件名 = `<id>.xlsx`**。id 是唯一锚点，找到 id 即找到文件，无需映射表。详见 [zsgc.md](../zsgc.md)。

### 5.3 存储目录

```
data01/
├── metadata.db  (+ -wal / -shm，勿手动删)
├── danjing/<id>.xlsx        单井
├── dizhen/                  地震（SEG-Y 原格式）
├── qiepian/                 切片
├── ml/{jobs,predictions,snapshots,preflight-cache,formation-cache}
└── seismic-cache/
```

---

## 六、关键机制

### 6.1 SQLite 调优与写入串行化

```sql
PRAGMA journal_mode = WAL;     -- 读写不互锁
PRAGMA synchronous  = NORMAL;  -- WAL 下安全且快
PRAGMA cache_size   = -64000;  -- 64MB 页缓存
PRAGMA temp_store   = MEMORY;
```

SQLite 是单写者模型，并发写会撞 `SQLITE_BUSY`。所有写操作经 `enqueue(task)` 串行化，接口仍同步等结果（前端零改动）。队列已为"入队返回 taskId + 后台处理"的异步化留好入口。

### 6.2 CPU 密集任务进 worker 线程

xls→xlsx 转换、区间回写、地震立方体计算都挪到 `worker_threads`，避免阻塞 Express 主线程。

- 每次请求 new 一个 worker，跑完终止（无状态、无竞态）。
- 子线程加载 `.ts` 需 `execArgv: ['--import', 'tsx']`。
- **三道降级**：spawn 抛错 / worker 运行错 / 超时 → 退回主线程同步执行，保证导入永不中断。

### 6.3 认证与 RBAC

- 密码：异步 scrypt（`salt:hash`，不阻塞事件循环）；session：httpOnly cookie，7 天 TTL。
- **session 不载 role**，角色按请求查库（`authz.getUserRole`），角色变更即时生效。
- `admin` 可见全部；`member` 可见「所属项目（`project_members`）」+「本人创建（`created_by`）」。
- **无权一律返回 404**（不泄露资源存在性），仅 `/api/admin` 管理面返回 403。
- 生产 `bootstrapAuth` 拒绝弱口令与默认账户；开发需显式 `ALLOW_DEV_SEED_USERS=true`。

### 6.4 标注：编辑锁 + 四级状态机

| 状态 | 含义 |
|---|---|
| 0 | 原始 |
| 1 | 未完成 |
| 2 | 工作中（持锁） |
| 3 | 已完成 |

铁律：`1↔2` 由锁驱动（持锁=2，失锁=1）；`0` 不可逆；`3` 由 `finish` 产生。锁 TTL 10 分钟，前端心跳续期，后端每 60s 巡检回收过期锁。所有写操作（含巡检）走 `enqueue` 串行化，状态与锁在同一任务内变更。

### 6.5 ML 任务：租约 + 心跳

Python Worker 不直接连数据库：

```
POST /api/internal/ml/lease → 领任务
   每 HEARTBEAT 秒 POST /jobs/:id/heartbeat（携带 stage/progress，回传 cancelRequested）
   POST /jobs/:id/event      → 进度事件流（前端 SSE 展示）
   POST /jobs/:id/complete | fail | cancelled → 终态
```

后端每 30s 巡检租约，恢复僵死任务。`/api/internal/ml` 绝不可暴露到公网（Nginx 直接 404）。

### 6.6 上传与资源边界

| 项 | 默认 | 环境变量 |
|---|---|---|
| 通用上传体积上限 | 50 MB | `MAX_UPLOAD_MB` |
| 并发上传数 | 4 | `MAX_CONCURRENT_UPLOADS` |
| SEG-Y 体积上限 | 2048 MB | `SEGY_MAX_MB` |

**顺序不可调换**：`requireAuth` → `uploadLimiter` → `express.raw` → handler。未认证请求在读取主体前即返回 401，避免大请求体撑大进程内存。

### 6.7 优雅关闭

`SIGTERM`/`SIGINT` → 停 HTTP → `flush()` 等队列排空 → `closeDb()` → 退出。同时清理三个定时巡检。

> ⚠ Windows 信号支持有限，生产请部署在 **Linux + PM2**（`pm2 reload` 发 SIGINT）。

---

## 七、开发与部署

| 命令 | 作用 |
|---|---|
| `npm run dev` / `server` / `dev:all` / `dev:full` | 开发服务器组合 |
| `npm run build` | 前端 tsc 类型检查 + vite 打包 |
| `npm start` | 生产启动后端 |
| `npm run typecheck:server` | 仅后端类型检查 |
| `npm run test:*` | 20+ 项自测（ML / 认证 / RBAC / 上传 / SEG-Y 等） |

类型检查拆分：`tsconfig.json`（前端，`exclude: ["server"]`）与 `tsconfig.server.json`（后端）互不干扰。

生产部署要点见 [deploy.md](deploy.md)：Nginx 托管 `dist/` + 反代 `/api` + `limit_req` 限流；硬件 4 核 / 4GB / **SSD**；备份 SQLite 时连同 `.db-wal` 或先 `wal_checkpoint(TRUNCATE)`。

---

## 八、已知问题与演进方向

### 已知问题（不影响运行）

- **`node:sqlite` 为实验性 API**，启动有 `ExperimentalWarning`。
- **`xlsx@0.18.5` 有已知漏洞**（Prototype Pollution / ReDoS，无自动修复版本）。当前靠 worker 隔离 + zip-bomb 预检 + 体积/工作表上限缓解，详见 [dependency-audit-exemptions.md](dependency-audit-exemptions.md)。
- 后端为单进程，`data01/` 须与 Python Worker 共享存储，横向扩展需先解决共享盘。

### 演进方向（按需）

- **写入异步化**：队列已就绪，可改为入队返回 taskId + 任务状态查询接口。
- **持久化队列**：并发写入远超单写者上限（>200 TPS）时引入 BullMQ + Redis。
- **地震/切片入库**：当前仅元数据入库，可照单井模式扩展为完整 CRUD。
- **模型上传与统一评估**：设计提案见 [model-upload-unified-eval.md](model-upload-unified-eval.md)（**尚未实现**）。

---

## 附：相关文档

- [说明.md](../说明.md) — 本地启动、排障、命令行验证
- [zsgc.md](../zsgc.md) — 单井数据 CRUD 与 id↔文件机制
- [docs/README.md](README.md) — 文档索引
- [handoff.md](handoff.md) — 井剖面可视化交接
- [deploy.md](deploy.md) / [deployment-hardening.md](deployment-hardening.md) — 部署
- [single-well-ml.md](single-well-ml.md) — 单井训练与 GPU Worker
- [external-api-input.md](external-api-input.md) — 对外推理 API
