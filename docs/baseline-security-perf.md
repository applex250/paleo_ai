> **状态：历史基线快照（2026-09 复核）**
> 记录的是执行优化**之前**的性能与安全现状，用于前后对照，**不代表当前状态**。当前内置边界见 `deployment-hardening.md`。

# 安全与性能优化 —— 起始基线（§3）

> 记录时间：执行 `security-performance-optimization-plan.md` 之前的现状。
> 机器：Python 3.12.7（项目目标 3.11，已知偏差，见 plan §3）；torch 可用 CUDA。
> 分支：`security-perf-optimization`（自 `main` 切出，用户未提交的 UI 改动保持不动、未纳入提交）。

## 1. 测试 / 类型 / 构建（CI 入口，§16）

| 命令 | 结果 |
| --- | --- |
| `npm run build` | ✅ 通过（tsc + vite build，2214 modules，5.43s） |
| `npm run typecheck:server` | ✅ 通过（exit 0） |
| `npm run test:ml-core` | ✅ `mlCore.selftest: PASS` |
| `npm run test:ml-control` | ✅ `mlControl.selftest: PASS` |
| `npm run test:ml-scope` | ✅ `scope_selftest: PASS` |
| `npm run test:ml-features` | ✅ `lith_segments_selftest: PASS` |
| `npm run test:ml-flow` | ✅ `mlFlow.selftest: PASS` |

## 2. 前端构建产物（§3 / §13）

```
dist/index.html                  0.94 kB │ gzip:   0.72 kB
dist/assets/index-*.css         39.60 kB │ gzip:   8.01 kB
dist/assets/index-*.js        1130.44 kB │ gzip: 342.87 kB   ← 入口包（单一 chunk，未拆包）
```

- 入口 JS：**1,130.44 kB（gzip 342.87 kB）**，与 plan §3“约 1.13 MB / gzip 约 343 KB”一致。
- 仅 1 个 JS chunk（无路由级 code-splitting）——§9“入口 JS gzip 目标下降至少 30%”的对照基线 = **342.87 kB**，目标 ≤ **~240 kB**。

## 3. 生产依赖审计（`npm audit --omit=dev`）

共 4 个漏洞（1 low / 2 moderate / 1 high），均对应 plan 后续阶段：

| 包 | 严重度 | 问题 | 计划阶段 |
| --- | --- | --- | --- |
| `xlsx@0.18.5` | **high** | Prototype Pollution（GHSA-4r6h-8v6p-xvw6）+ ReDoS（GHSA-5pgg-2g8v-p4x9），**无自动修复** | §8 / 阶段四：隔离或替换 SheetJS |
| `react-router` / `react-router-dom` | moderate | Open redirect via backslash（CVE-2025-68470 bypass）+ SSR hydration 任意构造器注入 | §8.2 / 阶段四：升级 react-router-dom 并回归 HashRouter |
| `body-parser <1.20.6` | low | 非法 limit 值静默关闭体积限制导致 DoS | §8.2 / 阶段四：升级 Express/body-parser 链 |

## 4. 数据 / 运行时现状（plan §3 已述，此处确认）

- `data01/` ~1.06 GB，训练任务快照占用显著 → 阶段八内容寻址快照去重的基线。
- Python 3.12.7 vs 目标 3.11：已知环境偏差，`ml/requirements.lock.txt` 为准；本机 3.12.7 用于回归。

## 5. 性能基准待记录项（plan §3）

后续性能阶段（六/七/八）实现前后需补充记录：训练预检耗时、单 epoch 耗时、完整 LOWOCV 耗时、samples/s、GPU/CPU 利用率、峰值显存、单任务新增磁盘、预测聚合耗时、前端构建产物大小（已在上方记录入口基线）。
