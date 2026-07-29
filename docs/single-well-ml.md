# 单井深度学习训练接入

## 架构

浏览器只访问 Express。Express/SQLite 保存训练、模型和推理任务的唯一状态；Python Worker 使用内部令牌轮询领取一个 GPU 任务，并通过心跳续租。

```text
已完成标注井
  → 选择所有训练井共有的地层组
  → POST /api/training/preflight
  → 不可变 XLSX 快照 + SHA-256
  → C0 展平 / C1 去噪 / C2 合并 / C3 标签映射
  → LOWOCV
  → 最佳 Epoch 中位数
  → 全量井重训
  → model.pt + manifest.json + metrics.json
  → 模型注册 / 单井批量推理
```

正式模型包不使用 pickle。词表、标准化参数、特征、标签名称、训练配置、数据哈希、环境版本和评估指标均写入 `manifest.json`。预检生成的确定性 `labelMap` 会在任务提交时与数据快照一起固化，重试和 C3 处理均复用同一映射。

## 地层组训练范围

- 新建训练任务必须先选择至少两口已完成标注井，再单选一个所有井共有的地层组。
- 地层组来自「地层单位道」中 `道名=组` 的 `层号`；平台通过 `POST /api/training/formation-groups` 返回覆盖井数和各井顶底深。
- C0 展开区间后立即过滤目标组，后续去噪、标签映射、LOWOCV 和全量重训都不读取组外深度点。
- 重复出现的同名组以及不连续标注段分别切窗，窗口不会跨井、跨地层区间或跨深度断点。
- 模型清单通过 `trainingScope` 固化地层组；批量推理自动截取目标井的同一组，缺组或组内有效点不足会在创建任务时失败。
- 历史无 `trainingScope` 的模型仍按全井推理；历史全井训练任务不能直接重试。

## 开发运行

```powershell
python -m pip install -r ml/requirements.txt
npm run dev:full
```

默认内部令牌为 `dev-ml-token`，仅供本机开发。生产环境必须为 Express 与 Worker 设置相同的强随机 `ML_INTERNAL_TOKEN`。

常用环境变量：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DATA_DIR` | `<repo>/data01` | SQLite、单井文件和 `ml/` 任务产物根目录 |
| `HOST` | 开发 `0.0.0.0`；生产 `127.0.0.1` | Express 监听地址；生产默认阻止绕过 Nginx 直连内部接口 |
| `ML_INTERNAL_TOKEN` | `dev-ml-token` | Worker 内部接口令牌；生产禁止使用默认值 |
| `ML_PLATFORM_URL` | `http://127.0.0.1:2999` | Worker 访问 Express 的地址 |
| `ML_WORKER_ID` | `worker-<pid>` | Worker 唯一标识 |
| `ML_POLL_SECONDS` | `3` | 空闲任务轮询周期 |
| `ML_HEARTBEAT_SECONDS` | `10` | 运行中任务的租约续期与取消检查周期；测试可调小 |
| `ML_CUDA_MEMORY_FRACTION` | `0.9` | 单个 Worker 可使用的 CUDA 显存比例，范围 `(0, 1]` |

## 生产部署

- Express 继续由 PM2 管理，Nginx 只代理浏览器可访问的 `/api`；不要把 `/api/internal/ml` 暴露到外网。
- Python Worker 推荐使用 Python 3.11 虚拟环境和 systemd，按 GPU 数量启动 Worker；每个 Worker 同时只执行一个任务。
- `data01/ml/` 必须位于 Express 与 Worker 共享的本地盘或共享存储，并纳入备份。
- Worker 进程应设置 `PYTHONPATH=<repo>/ml`、`ML_PLATFORM_URL` 和 `ML_INTERNAL_TOKEN`。
- 每个 GPU Worker 应通过 `CUDA_VISIBLE_DEVICES` 绑定一张卡，并使用 `ML_CUDA_MEMORY_FRACTION` 预留系统和图形进程所需显存；实际设备、总显存和配额会写入模型 manifest。
- GPU 主机安装与驱动匹配的 PyTorch CUDA wheel。任务模型包会记录实际 Python、PyTorch 和设备版本。

示例 systemd 命令部分：

```ini
WorkingDirectory=/opt/ai-labeling
Environment=PYTHONPATH=/opt/ai-labeling/ml
Environment=ML_PLATFORM_URL=http://127.0.0.1:2999
Environment=ML_INTERNAL_TOKEN=<strong-random-token>
Environment=ML_HEARTBEAT_SECONDS=10
Environment=ML_CUDA_MEMORY_FRACTION=0.9
ExecStart=/opt/ai-labeling/.venv/bin/python ml/worker.py
Restart=always
```

## 验证

```powershell
npm run test:ml-core  # 数据预检负向用例
npm run test:ml-scope  # 地层组过滤与不跨组切窗
npm run test:ml-control  # 快照、租约、取消、重试、恢复和幂等注册
npm run test:ml-flow  # 三口 FAKE 井完整训练、注册和推理
npm run build
npm run typecheck:server
```

`test:ml-flow` 使用临时 `DATA_DIR`，不会修改业务 `data01/`。

正式 GPU 主机验收必须强制 CUDA，不允许静默回退 CPU：

```bash
ML_FLOW_REQUIRE_CUDA=1 npm run test:ml-flow
```

该验收同时覆盖运行中取消、80% 测试显存配额、CUDA 峰值、Worker 日志、模型四类产物下载、预测 CSV/工作簿下载以及模型重载后一致性。
