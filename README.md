# AI 中台服务平台（ai-ops-platform）

面向**油气勘探开发**的 AI 中台平台，把「数据 → 标注 → 训练 → 评估 → 模型管理 → 推理服务 → 监控」串成完整闭环。业务背景为**惠州凹陷惠西南区块**，处理三类地质数据：**单井测井**、**地震（SEG-Y）**、**岩心切片**。

> 这不是原型。前端、后端、Python 训练 Worker 都是真实实现，数据落 SQLite 与磁盘。

---

## 一、技术栈

| 层 | 选型 |
|---|---|
| 前端 | React 18 + TypeScript（strict）+ Vite 5 + Tailwind 3 + Recharts + three.js |
| 后端 | Express 4 + Node 内置 `node:sqlite`（`DatabaseSync`）+ `worker_threads`，tsx 直跑 |
| 算法 | Python 3.11 + PyTorch，独立 Worker 进程通过 HTTP 租约领取任务 |
| 数据库 | SQLite（`data01/metadata.db`，WAL 模式，22 张表） |

**零重型依赖**：不依赖 MySQL / Redis / 消息队列。文件转换用 SheetJS，仅此而已。

---

## 二、快速开始

```bash
npm install
npm run dev:all        # 前端 :5173 + 后端 :2999
```

打开 **http://localhost:5173/**，开发预置账号 `admin / changeme123`。

需要跑训练/推理时，改用（或另开终端）：

```bash
python -m pip install -r ml/requirements.txt
npm run dev:full       # 前端 + 后端 + ML Worker
```

> 详细启动、停止、排障、命令行验证见 **[说明.md](说明.md)**。

---

## 三、架构一览

```
浏览器 :5173
   │
   ├── Vite Dev Server（开发期 /api 代理到 :2999）
   │
Express :2999 ── 认证/RBAC ── 数据集 CRUD ── 标注锁 + 状态机
   │                       ├─ 地震 SEG-Y 解析/属性/标注
   │                       ├─ 训练 / 模型 / 推理任务
   │                       ├─ 对外推理 API（/api/v1，API Key）
   │                       └─ /api/internal/ml（仅本机 Worker）
   │
   ├── node:sqlite（data01/metadata.db，WAL）
   ├── 文件存储 data01/{danjing, dizhen, qiepian}
   ├── worker_threads（xlsx 转换、区间回写、地震立方体）
   │
Python ML Worker ── 租约 + 心跳 ── 共享 data01/ml/
```

**关键约定**：三类数据中只有单井走数据库（元数据 + `<id>.xlsx` 文件），地震/切片走 `file_dataset` 元数据表 + 原文件。详见 [zsgc.md](zsgc.md)。

---

## 四、目录结构

```
├── App.tsx                 # 路由总成（HashRouter，页面级 lazy 分包）
├── pages/                  # 14 个页面
├── components/             # Layout / Sidebar / ui 组件库
├── services/               # 前端 API 封装（http.ts 统一 401 拦截）
├── welllog/                # 单井井剖面可视化（纯 React + SVG 自渲染器）
├── seismic/                # 地震相：three.js 三维体 + 2D 剖面
├── shared/                 # 前后端共用 schema（单井工作簿结构）
│
├── server/                 # 后端（约 1.1 万行，50 个 TS 文件）
│   ├── index.ts            # 路由装配 + 安全响应头 + 优雅关闭
│   ├── db.ts               # SQLite 建表 / 迁移 / CRUD
│   ├── auth.ts authz.ts    # 认证（scrypt + session）与项目级 RBAC
│   ├── annotation.ts       # 编辑锁 + 四级状态机 + 区间增量保存
│   ├── seismic*.ts         # SEG-Y 解析、属性计算、K-means 分类
│   ├── ml.ts mlCore.ts     # 训练/模型/推理任务、快照、租约
│   ├── apiGateway.ts       # 对外 /api/v1 + API 密钥管理
│   └── queue.ts            # 写入串行队列（SQLite 单写者）
│
├── ml/                     # Python 算法侧
│   ├── worker.py           # 租约轮询 + 心跳 + 结果回传
│   ├── platform_pipeline.py# 平台训练 / 推理入口
│   └── src/                # 预处理 / 特征 / 模型 / 训练（约 5.4k 行）
│
├── data01/                 # 运行时数据（已 gitignore，勿提交）
└── docs/                   # 文档，入口见 docs/README.md
```

---

## 五、常用命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 前端开发服务器（:5173） |
| `npm run server` | 后端开发服务器（:2999，tsx watch） |
| `npm run dev:all` | 前端 + 后端 |
| `npm run dev:full` | 前端 + 后端 + ML Worker |
| `npm run build` | 类型检查 + 打包 → `dist/` |
| `npm start` | 生产启动后端 |
| `npm run typecheck:server` | 仅后端类型检查 |
| `npm run test:ml-flow` | 单井训练全链路自测（临时 DATA_DIR） |

完整自测脚本见 `package.json` 的 `test:*` 系列，覆盖 ML、认证、RBAC、上传、SEG-Y 等 20+ 项。

---

## 六、文档索引

全部文档入口见 **[docs/README.md](docs/README.md)**。常用几份：

| 文档 | 内容 |
|---|---|
| [说明.md](说明.md) | 本地启动、停止、排障、命令行验证 |
| [docs/architecture.md](docs/architecture.md) | 完整架构说明（模块、数据流、关键机制） |
| [zsgc.md](zsgc.md) | 单井数据 CRUD 与「id ↔ 文件」机制 |
| [docs/handoff.md](docs/handoff.md) | 井剖面可视化交接文档 |
| [docs/deploy.md](docs/deploy.md) | 生产部署（Nginx + PM2） |
| [docs/single-well-ml.md](docs/single-well-ml.md) | 单井训练 Worker 与 GPU 部署 |
| [docs/external-api-input.md](docs/external-api-input.md) | 对外推理 API 输入格式 |

---

## 七、注意事项

- **后端端口是 2999**（不是 3000）。Vite 已配置 `/api` 代理，前端代码用同源相对路径。
- **`data01/` 已 gitignore**：内含 SQLite（密码哈希、会话）、上传的数据文件和 SEG-Y 体数据，**切勿提交**。
- **`node:sqlite` 是 Node 实验性 API**，启动有 `ExperimentalWarning`，无害；需 Node 20+（推荐 24）。
- **生产必须设置** `ML_INTERNAL_TOKEN`（否则内部接口返回 503），且 `bootstrapAuth` 会拒绝弱口令与默认账户。
- 生产基线 Python 为 **3.11**（`ml/requirements.lock.txt` 为通过 GPU 烟雾测试的固定版本）。
