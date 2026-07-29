# 单井训练 Worker

本目录由原 `海油new` 项目的算法代码迁入，作为平台内置的单井沉积微相训练能力。

- `src/`：预处理、特征工程、模型、损失函数与训练基础代码。
- `platform_pipeline.py`：平台任务使用的结构化训练/推理入口，不读取 `src/config.py`。
- `worker.py`：从 Express 内部接口领取任务、发送心跳并回传结果。

开发环境：

```powershell
python -m pip install -r ml/requirements.txt
$env:ML_PLATFORM_URL='http://127.0.0.1:2999'
$env:ML_INTERNAL_TOKEN='dev-ml-token'
python ml/worker.py
```

`requirements.lock.txt` 记录本项目实际通过 GPU 烟雾测试的固定版本，`.python-version` 固定生产基线为 Python 3.11。安装 PyTorch 时必须选择与目标服务器 CUDA/驱动匹配的官方 wheel，随后再按 lock 文件固定其余依赖。

生产环境必须设置独立的 `ML_INTERNAL_TOKEN`，并确保 Worker 与 Express 共享 `data01/ml/` 存储目录。每个 Worker 默认一次只领取一个任务。
