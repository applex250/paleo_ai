> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# AILabeling 安全与性能优化实施计划

## 1. 执行目标

本计划供 GLM-5.2 直接执行，目标是在不改变现有核心业务语义的前提下，完成以下工作：

1. 修复训练预处理路径穿越、默认弱口令、未认证大请求、跨用户越权等高风险问题。
2. 为 XLSX 上传、训练任务和 GPU 配置建立明确的资源边界，避免内存、显存、CPU、队列和磁盘耗尽。
3. 优化模型训练的数据加载、GPU 同步、混合精度、LOWOCV 重复计算和预测聚合热点。
4. 减少服务端重复解析 XLSX、训练快照重复占用和前端大包/轮询开销。
5. 补齐自动化测试、性能基准、部署配置和运维清理机制。

不得通过删除功能、降低校验强度或取消数据快照来换取性能。正式模型的可复现性、数据范围隔离和训练结果格式必须保持兼容。

## 2. 仓库与执行约束

- 工作目录：`F:\paleo_work\AILabeling-main`
- 前端：React、Vite、TypeScript。
- 服务端：Express、Node SQLite。
- ML Worker：Python、PyTorch、pandas。
- Python 目标版本：3.11，依赖以 `ml/requirements.lock.txt` 为准。
- 不得回滚或覆盖用户现有未提交修改。开始前运行 `git status --short`，只提交本计划涉及的文件。
- 不修改已有数据文件，不清理 `data01/`，除非清理功能已实现且仅在隔离测试目录中验证。
- 每个阶段独立提交；出现失败时应能够单独回滚。
- 所有新增安全限制必须返回明确、稳定的错误码和中文错误信息。
- 先写失败测试，再实现修复。性能优化必须先记录基线，再比较结果。

## 3. 当前基线

开始开发前重新执行并记录结果：

```powershell
npm run build
npm run typecheck:server
npm run test:ml-core
npm run test:ml-control
npm run test:ml-scope
npm run test:ml-features
npm run test:ml-flow
npm audit --omit=dev --registry=https://registry.npmjs.org
```

已知基线：

- 主前端 JS 约 1.13 MB，gzip 约 343 KB。
- `data01/` 当前约 1.06 GB，训练任务快照占用显著。
- `xlsx@0.18.5` 有 Prototype Pollution 和 ReDoS 高危漏洞。
- 当前机器 Python 3.12.7 与项目声明的 3.11 不一致。

性能基准至少记录：训练预检耗时、单 epoch 耗时、完整 LOWOCV 耗时、samples/s、GPU 利用率、CPU 利用率、峰值显存、单任务新增磁盘空间、预测聚合耗时和前端构建产物大小。

## 4. 实施顺序总览

严格按以下顺序执行：

1. P0 路径与认证安全。
2. P0 用户授权隔离。
3. P1 上传、训练和 Worker 资源边界。
4. 训练数据管线与 GPU 热路径优化。
5. LOWOCV、预处理和预测算法优化。
6. XLSX 预检缓存与快照存储优化。
7. 前端拆包、轮询和大文件加载优化。
8. 数据保留、监控、部署文档与最终回归。

任何 P0 测试未通过时，不得进入性能优化阶段。

## 5. 阶段一：修复训练路径穿越

### 5.1 目标文件

- `ml/src/preprocess/xlsx_to_flat.py`
- `ml/platform_pipeline.py`
- 新增对应 Python 安全测试。

### 5.2 实现要求

1. XLSX 中的井号只能作为业务字段，禁止作为磁盘文件名。
2. `flatten_folder` 输出文件使用输入快照文件名、dataset ID 或内部生成的 UUID，例如 `dataset_25.csv`。
3. fold checkpoint 使用 `fold_index` 或 UUID，例如 `fold_01.pt`；井号只写入指标和 manifest。
4. 新增统一的安全路径函数：解析根目录和候选路径，确保候选路径等于根目录或位于根目录之下。
5. 拒绝绝对路径、盘符路径、UNC 路径、`..`、斜杠、反斜杠、NUL 和设备名等危险输入。
6. 所有任务输出目录都必须由可信 workspace 派生，不能从 XLSX 字段派生。

### 5.3 测试用例

构造井号为以下值的工作簿并确认任务安全失败或正常完成但不会逃逸目录：

- `../../outside`
- `..\\..\\outside`
- `C:\\temp\\owned`
- `\\\\server\\share\\owned`
- `/tmp/owned`
- `CON`、`NUL`
- 超长井号和包含控制字符的井号。

测试必须确认任务根目录外没有新增或覆盖文件，并确认合法中文、空格、连字符井号仍能训练。

## 6. 阶段二：认证、请求顺序与防暴力破解

### 6.1 目标文件

- `server/auth.ts`
- `server/index.ts`
- `pages/Login.tsx`
- `server/db.ts`
- 新增认证和请求限制测试。

### 6.2 默认账户治理

1. `NODE_ENV=production` 时，如果未显式配置管理员初始化信息，服务必须拒绝启动并输出明确错误。
2. 生产环境禁止 `changeme123`、`12345` 和现有默认账户集合。
3. 默认开发账户只能在显式 `ALLOW_DEV_SEED_USERS=true` 时创建。
4. 登录页删除默认用户名和密码展示。
5. 提供一次性管理员初始化流程，并在日志中只输出用户名，不输出密码。

### 6.3 密码校验与限流

1. 将 `scryptSync` 改为异步 `scrypt`，避免阻塞事件循环。
2. 增加登录限流：同时按 IP 和规范化用户名计数。
3. 建议默认值：每 IP 每分钟 20 次、每用户名每 15 分钟 10 次，连续失败后指数退避。
4. 成功登录后清除对应失败计数；错误响应不得暴露用户名是否存在。
5. 增加登录成功、失败、限流事件的结构化日志，但不记录密码、Cookie 或完整 session token。

### 6.4 大请求认证顺序

1. `/api/datasets` 必须先执行 `requireAuth`，再执行 raw body parser。
2. 仅上传路由挂载 raw parser，不应让 GET、DELETE 和下载请求经过 200 MB parser。
3. 上传优先改为流式临时文件；若本阶段暂保留内存 Buffer，至少降低默认上限并增加全局并发上传限制。
4. 未认证大请求应在读取主体前返回 401。

### 6.5 验收

- 50 个并发错误登录请求不能显著阻塞 `/api/auth/me`。
- 未认证 200 MB 请求不能造成进程 RSS 随请求体增长。
- 生产配置使用默认账户或默认种子时启动失败。
- Cookie 保持 `HttpOnly`、`SameSite`，生产环境保持 `Secure`。

## 7. 阶段三：用户与项目授权隔离

### 7.1 授权模型

采用明确的 RBAC：

- `admin`：管理全部用户、项目和资源。
- `member`：仅访问所属项目。
- 资源创建者可以操作本人资源；项目管理员可以操作项目内资源。
- Worker 内部接口不使用浏览器用户权限，但任务创建者和项目归属必须保持不变。

### 7.2 数据库改造

在迁移中增加必要字段和索引：

- `users.role`
- `projects`
- `project_members`
- `danjing_dataset.created_by`
- 地震、切片等文件元数据也必须具备所有者或项目归属。
- 为 `created_by`、`project_id`、状态和创建时间建立组合索引。

历史数据迁移必须采用显式管理员或现有项目归属，禁止继续随机分配项目。

### 7.3 路由改造

逐一修复以下范围：

- 数据集列表、下载、删除、锁定、保存、完成。
- 训练 eligible、formation groups、preflight、创建、列表、详情、事件、取消、重试。
- 模型列表、详情、下载。
- 推理创建、列表、详情、事件、结果下载、取消。

所有资源查询都应在 SQL 层加入授权条件，不能先查询全部再在 JavaScript 中过滤。对无权限资源统一返回 404，减少资源 ID 枚举。

### 7.4 授权矩阵测试

至少创建 admin、项目 A 用户、项目 B 用户和资源创建者四种身份，覆盖读取、创建、修改、删除、取消、重试和下载。确认项目 B 用户不能推断项目 A 资源是否存在。

## 8. 阶段四：依赖和 XLSX 资源安全

### 8.1 SheetJS 处理

1. 评估替换为维护中的 XLSX 解析库；不能仅执行 `npm audit fix` 后宣称解决。
2. 若短期无法完全替换，将 XLSX 解析放入受限 Worker Thread/子进程，并设置超时和内存上限。
3. 解析前检查 ZIP 结构，限制压缩文件大小、解压后总大小和压缩比，阻止 zip bomb。
4. 限制 Sheet 数、单 Sheet 行列数、总单元格数、共享字符串数量和公式长度。
5. 前端不得直接解析未经限制的大型 XLSX；优先消费服务端生成的安全摘要。

建议初始限制由真实数据基线确定，不可直接照抄固定值。限制值必须配置化并写入部署文档。

### 8.2 其他依赖

- 升级 `react-router-dom` 到无已知相关漏洞的兼容版本并回归 HashRouter 行为。
- 升级 Express/body-parser 依赖链。
- 在 CI 中加入生产依赖审计，并为无法自动修复的依赖建立显式豁免说明和到期时间。

## 9. 阶段五：训练任务和 GPU 资源边界

### 9.1 模型相关配置校验

在 `server/mlCore.ts` 和 `ml/platform_pipeline.py` 同时执行防御性校验：

1. 为 Transformer、attention、Markov 模型设置更严格的窗口和 batch 上限。
2. 根据 `batch × window² × dtype bytes × attention buffers` 估算注意力显存。
3. 根据模型参数、优化器状态、激活和安全系数估算总显存。
4. 超过 Worker 显存配额时在创建任务前拒绝，而不是等待 CUDA OOM。
5. 为 CPU 训练设置单独的窗口、batch、Epoch 和运行时限制。

### 9.2 队列和配额

- 每用户最大排队任务数。
- 每用户最大同时运行任务数。
- 每项目最大排队和运行任务数。
- 全局队列长度上限。
- 单任务最大输入文件数、总输入字节、总行数、Epoch 和墙钟时间。
- 创建任务时预留磁盘预算；空间不足立即拒绝。

### 9.3 Worker 安全

1. 生产环境禁止默认 `ML_INTERNAL_TOKEN`。
2. 支持每 Worker 独立凭据，不再让所有 Worker 共用一个永久令牌。
3. 跨主机连接使用 TLS，优先 mTLS；令牌支持轮换。
4. 租约操作校验 Worker 身份、任务状态、租约有效期和合法状态转换。
5. 任务取消后禁止 Worker 将任务重新标记为 completed。
6. traceback 只对管理员开放，普通用户仅看到脱敏错误摘要。

## 10. 阶段六：训练数据加载与 GPU 优化

### 10.1 Dataset 重构

目标文件：

- `ml/src/datasets/window_dataset.py`
- `ml/platform_pipeline.py` 中的 `PointWindowDataset`

要求：

1. 在 Dataset 初始化阶段将需要的 DataFrame 列转换为连续的 NumPy 数组或 CPU Tensor。
2. `__getitem__` 不再执行 pandas `.iloc`、列选择和重复 dtype 转换。
3. 保存每个 sequence 的数组和窗口起点索引，确保窗口不跨井、不跨地层范围和深度断点。
4. 避免预生成所有窗口副本，优先使用视图或切片，控制内存占用。
5. 为新旧 Dataset 编写逐元素一致性测试。

### 10.2 DataLoader

新增配置项并提供保守默认值：

- `num_workers`
- `pin_memory`
- `persistent_workers`
- `prefetch_factor`

CUDA 模式使用 pinned memory 和 `non_blocking=True`；Windows 下必须验证多进程 DataLoader 可正常启动。`num_workers=0` 保留为兼容回退。

### 10.3 AMP 与损失统计

1. CUDA 训练支持 BF16 或 FP16 autocast；FP16 使用 GradScaler。
2. 验证阶段使用 `torch.inference_mode()` 和 autocast。
3. 每个 batch 的 loss 和分量在设备上累计，epoch 结束后只同步一次。
4. 不允许通过减少指标或跳过验证来加速。
5. 增加有限值检测、梯度溢出日志和必要的梯度裁剪。

### 10.4 复现与吞吐模式

新增配置：

- `reproducibilityMode: strict | fast`

`strict` 保持确定性算法；`fast` 允许 cuDNN benchmark、AMP 和高吞吐设置。manifest 必须记录实际模式、dtype、DataLoader 参数和确定性配置。

### 10.5 验收指标

使用相同数据、seed 和模型比较：

- 训练 samples/s 提升目标至少 25%。
- GPU 利用率明显提升，DataLoader 等待时间下降。
- 峰值显存不超过配置预算。
- `strict` 模式结果保持可复现。
- `fast` 模式指标差异必须在预先约定容差内，例如 Macro F1 绝对差不超过 0.01；若不满足需分析原因，不可直接放宽标准。

## 11. 阶段七：LOWOCV 与算法热点优化

### 11.1 LOWOCV

1. 预计算和缓存排序、基础数值列、文本规范化、岩性段边界等折无关结果。
2. 每折仍只能用训练井拟合词表和 scaler，严禁为了缓存造成验证井信息泄漏。
3. 加入 early stopping、patience 和最小改善阈值。
4. 单 GPU 保持折串行，避免争抢显存；多 GPU 时允许一张卡一个折并行。
5. 保存和恢复 fold 进度，使 Worker 重启后不必重跑已完成折。

### 11.2 预测聚合

将 `_predict_points` 的 Python 双循环替换为 `np.add.at`、Torch `scatter_add_` 或等价向量化实现。概率累计默认使用 float32；在测试中确认结果与旧实现误差满足容差，且每个深度点覆盖计数正确。

### 11.3 预处理

- `expand_intervals` 使用布尔索引或完全向量化的 searchsorted 结果赋值。
- `_repair` 预计算每个位置最近的前后有效索引，消除重复扫描。
- spike median/MAD 可评估 rolling、Numba 或 SciPy 实现，但必须保持算法结果一致。
- 对 `intervalValueAtDepth` 等逐行逐区间扫描使用排序指针或 searchsorted。

## 12. 阶段八：预检缓存与快照存储

### 12.1 预检缓存

缓存键至少包含：

- 数据文件 SHA-256。
- 标准化训练配置摘要。
- 预检代码/Schema 版本。

`formation-groups`、`preflight` 和任务创建应复用解析结果。文件修改、标注保存或 Schema 升级必须使缓存失效。缓存可以先采用 SQLite 元数据加磁盘 JSON，不应只存于进程内存。

### 12.2 快照优化

1. 使用内容寻址存储：`snapshots/<sha256>.xlsx`。
2. 任务表记录快照 hash 和引用，而不是每个任务复制一份相同文件。
3. 任务目录内可使用硬链接；跨文件系统或不支持硬链接时回退复制。
4. 写入临时文件后原子 rename，并在引用建立前验证 hash。
5. 删除任务时减少引用计数；只有引用为零且超过保留期时才能清理。
6. 历史任务迁移必须可重复执行，并保留回滚方案。

### 12.3 性能目标

- 相同数据与配置的第二次预检耗时下降至少 80%。
- 同一批数据重复创建任务时，新增磁盘占用接近模型与日志大小，而不是再次复制全部 XLSX。

## 13. 阶段九：前端性能

### 13.1 路由拆包

在 `App.tsx` 使用 `React.lazy` 和 `Suspense` 按路由加载页面，重点拆分 welllog、Training、Serving、Monitoring 和 Recharts/XLSX 相关代码。配置 Vite chunk 策略时避免生成一个新的超大 vendor 包。

验收：入口 JS gzip 目标下降至少 30%，首次访问非训练页面不加载训练图表和 XLSX 解析代码。

### 13.2 任务状态更新

1. Training 已使用 SSE 时，删除与 SSE 重复的高频轮询。
2. Serving 使用 SSE 或带退避的轮询。
3. 所有轮询增加 in-flight 防重、AbortController、页面不可见暂停和错误退避。
4. SSE 服务端采用事件唤醒或更低频批量查询，不能每个连接每秒独立查询 SQLite。

### 13.3 大型井数据

优先新增服务端解析摘要接口，按井返回显示所需列和区间，而不是浏览器下载并解析完整 XLSX。必要时支持按深度区间分页/分块。保留原始 XLSX 下载功能，但不要作为预览必经路径。

## 14. 阶段十：保留策略、数据库和运维

1. 训练任务、预测任务、事件和指标接口增加分页。
2. 建立保留策略：失败/取消任务输入与临时预处理、中间 fold checkpoint、已完成模型、事件和指标分别配置期限。
3. 清理任务先标记、后异步删除；必须防止删除活跃任务和仍被模型引用的工件。
4. 增加磁盘使用率、队列长度、事件循环延迟、SQLite 写等待、上传并发、GPU 利用率、显存和任务耗时指标。
5. 增加安全响应头；明确 Nginx 的 HTTPS、限流、超时、上传大小和 `/api/internal/ml` 隔离配置。
6. 应用自身仍需安全边界，不能把认证、限流和内部接口保护完全依赖 Nginx。

## 15. 测试矩阵

### 15.1 安全测试

- 路径穿越与绝对路径写入。
- 默认账户生产启动失败。
- 登录暴力请求和事件循环延迟。
- 未认证大请求不读取主体。
- 跨用户、跨项目的读取和写入拒绝。
- XLSX zip bomb、超多 Sheet、超多行列、异常共享字符串和解析超时。
- 危险训练配置在入队前被拒绝。
- Worker 伪造身份、过期租约、取消后完成被拒绝。
- 不可信 pickle 和旧式 `torch.load` 不进入正式路径。

### 15.2 正确性测试

- 新旧 Dataset 样本完全一致。
- 新旧预测聚合结果在数值容差内一致。
- 窗口不跨井、不跨地层区间、不跨深度断点。
- LOWOCV 无训练/验证信息泄漏。
- strict 模式可复现。
- 快照 hash、引用计数和清理行为正确。

### 15.3 性能测试

- 1、10、50 个并发登录失败请求。
- 20 MB、35 MB 和上限附近 XLSX 上传与预检。
- 单折、完整 LOWOCV 和最终训练。
- 不同 window、batch、模型和 AMP dtype。
- 预测 10 万、100 万深度点聚合。
- 100 个 SSE 客户端和大规模任务历史列表。
- 重复创建相同数据任务后的磁盘增长。

## 16. CI 与完成标准

CI 至少包含：

```powershell
npm run build
npm run typecheck:server
npm run test:ml-core
npm run test:ml-control
npm run test:ml-scope
npm run test:ml-features
npm run test:ml-flow
npm audit --omit=dev --registry=https://registry.npmjs.org
```

补充新增的认证、授权、路径、资源边界、缓存和性能回归测试。性能测试允许独立 job 执行，但必须保存 JSON/CSV 基线结果。

项目完成必须同时满足：

1. 所有 P0 漏洞有自动化回归测试。
2. 所有用户资源操作具有 SQL 层授权条件。
3. 危险训练配置不能进入队列。
4. 正式模型加载路径不使用 pickle，不对不可信工件执行不安全反序列化。
5. 重复预检和快照磁盘占用达到目标。
6. 训练吞吐有可复现的前后对比，模型指标未出现不可接受回退。
7. 前端入口包明显缩小，轮询不再叠加。
8. 所有原有测试和新增测试通过，部署文档与实际配置一致。

## 17. 推荐提交拆分

建议按以下提交顺序，禁止把所有改动压成一个巨型提交：

1. `fix(ml): prevent well-name path traversal`
2. `fix(auth): remove production defaults and add login throttling`
3. `fix(api): authenticate uploads before body parsing`
4. `feat(authz): enforce project and resource ownership`
5. `fix(upload): bound and isolate workbook parsing`
6. `fix(ml): enforce model-aware resource limits`
7. `feat(ml): optimize datasets dataloaders and mixed precision`
8. `perf(ml): vectorize prediction and preprocessing hotspots`
9. `perf(ml): cache preflight and deduplicate snapshots`
10. `perf(web): split routes and replace overlapping polling`
11. `feat(ops): add retention pagination metrics and deployment hardening`

每个提交都应附带对应测试和简短的前后指标。若某阶段改动范围过大，可继续拆分，但不得把安全修复与大规模无关重构混在一起。

## 18. GLM-5.2 执行指令

执行时遵循以下工作方式：

1. 先阅读目标文件和现有测试，不凭假设重写架构。
2. 每阶段先提交实施说明和将新增的测试，再开始编码。
3. 遇到用户未提交改动时与其共存，不得使用 `git reset --hard`、`git checkout --` 或覆盖文件。
4. 不因性能目标降低训练数据校验、授权判断或模型评估完整性。
5. 每完成一个阶段立即运行对应测试；全部阶段结束后执行完整回归。
6. 报告所有未达到的性能目标、环境限制和无法修复的依赖风险，不得用“测试通过”代替风险关闭证明。
7. 最终输出改动文件、数据库迁移、配置项、测试结果、性能前后对比、剩余风险和部署步骤。

