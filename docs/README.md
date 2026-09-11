# 文档索引

> 全部文档入口。**代码是唯一权威**：文档与代码冲突时以代码为准，并请顺手修正文档。
> 首次接手建议按「[README.md](../README.md) → [architecture.md](architecture.md) → [说明.md](../说明.md)」顺序阅读。

---

## 一、入口文档

| 文档 | 内容 |
|---|---|
| [../README.md](../README.md) | 项目介绍、技术栈、快速开始、目录结构 |
| [architecture.md](architecture.md) | **完整架构说明**：模块划分、API 总览、数据层、关键机制 |
| [../说明.md](../说明.md) | 本地启动、停止、排障、curl 验证 |
| [../zsgc.md](../zsgc.md) | 单井数据 CRUD 与「id ↔ 文件」机制 |

---

## 二、领域文档（现行有效）

| 文档 | 内容 |
|---|---|
| [handoff.md](handoff.md) | 单井井剖面可视化（`welllog/`）交接：模块结构、数据格式、待完善项 |
| [welllog-cursor-readout.md](welllog-cursor-readout.md) | 井剖面光标读出框的可见曲线集合与性能 |
| [single-well-ml.md](single-well-ml.md) | 单井训练 Worker：租约/心跳、环境变量、GPU 部署与验收 |
| [external-api-input.md](external-api-input.md) | 对外推理 API `/api/v1/predict` 的输入格式与示例 |
| [account-system.md](account-system.md) | 账号系统：邀请码注册、用户/角色/项目管理 |
| [deploy.md](deploy.md) | 生产部署：Nginx + PM2 + 限流 + 硬件建议 |
| [deployment-hardening.md](deployment-hardening.md) | 部署加固：应用层内置安全边界 + 推荐 Nginx 配置 |
| [dependency-audit-exemptions.md](dependency-audit-exemptions.md) | 依赖漏洞豁免说明（`xlsx` 等）与缓解措施 |

---

## 三、方案与阶段记录（已实施完成，仅作决策追溯）

> 这些文档记录**实施前**的方案与阶段结论，主体已合入 `main`。实现细节以代码为准。

| 文档 | 主题 |
|---|---|
| [security-performance-optimization-plan.md](security-performance-optimization-plan.md) | 安全与性能优化总体方案（阶段一至八） |
| [phase1-path-traversal-notes.md](phase1-path-traversal-notes.md) | 阶段一：路径穿越防护 |
| [phase2-auth-notes.md](phase2-auth-notes.md) | 阶段二：认证体系 |
| [phase3-rbac-notes.md](phase3-rbac-notes.md) | 阶段三：项目级 RBAC |
| [seismic-facies-plan.md](seismic-facies-plan.md) | 地震相可视化与标注 |
| [model-prediction-crud-plan.md](model-prediction-crud-plan.md) | 模型与预测结果 CRUD 方案 |
| [model-prediction-crud.md](model-prediction-crud.md) | 模型与预测结果 CRUD 实现记录 |
| [baseline-security-perf.md](baseline-security-perf.md) | 优化前的性能与安全基线快照（**非当前状态**） |

---

## 四、提案（尚未实现）

| 文档 | 主题 |
|---|---|
| [model-upload-unified-eval.md](model-upload-unified-eval.md) | 模型上传与统一评估：方案讨论与结论（**未实现**） |

---

## 五、Agent 协作配置

| 文档 | 用途 |
|---|---|
| [../AGENTS.md](../AGENTS.md) | 仓库级 agent 约定入口 |
| [agents/issue-tracker.md](agents/issue-tracker.md) | Issue 跟踪走 GitHub Issues，用 `gh` CLI |
| [agents/triage-labels.md](agents/triage-labels.md) | 五个标准 triage 标签映射 |
| [agents/domain.md](agents/domain.md) | 领域文档的发现与读取约定 |

---

## 六、文档维护约定

1. **改了架构就改 `architecture.md`**——它是架构事实的唯一入口。
2. **方案文档做完即标记状态**：在文首加 `> **状态：已实施完成（YYYY-MM 复核）**`，避免后人误当现行规范。
3. **删除而非保留矛盾文档**：与代码严重冲突且无追溯价值的文档直接删，别留着误导。
4. 端口、格式限制、环境变量这类"易变事实"，改动时全局搜一遍是否出现在文档里。
