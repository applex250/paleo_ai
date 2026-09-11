> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# 阶段二实施说明：认证、请求顺序与防暴力破解（plan §6）

## 漏洞 / 缺陷定位（§18.1 先读后改）

### `server/auth.ts`
1. **同步 scrypt 阻塞事件循环**（L28-43 `hashPassword`/`verifyPassword` 用 `scryptSync`，KEY_LEN=64 约 50–100ms/次）。
   登录高频时逐一阻塞 → §6.5「50 并发错误登录不阻塞 /me」无法满足。
2. **默认弱口令预置无条件创建**（L137-171）：`DEFAULT_SEED = admin:changeme123,user1~5:12345`，每次启动 `seedUsers()` 直接建。
   → §6.2.1–6.2.3 要求生产拒绝弱口令、开发仅 `ALLOW_DEV_SEED_USERS=true` 时建。
3. **无登录限流**（缺）→ §6.3.2–6.3.4。
4. 已有良好点：登录失败对「用户不存在 / 密码错」返回同一 401 文案（L185-186，不泄露用户名存在性）；
   Cookie 已 `HttpOnly; SameSite=Lax` 且生产 `Secure`（L107-120，满足 §6.5 末条）。

### `server/index.ts`
5. **200MB raw parser 挂在所有 `/api/datasets/*` 且在 `requireAuth` 之前**（L25-27）：
   未认证 POST 的 body 在 401 前被完整缓冲进内存 → RSS 随请求体增长（§6.5）；
   GET / DELETE / 下载也无效经过 200MB parser（§6.4.2）。

### `pages/Login.tsx`
6. L63 `默认账户：admin / changeme123（可通过 SEED_USER 配置）`、L55 `placeholder="admin"` → §6.2.4 删除默认凭据展示。

## 实现方案

### A. 认证（提交 `fix(auth)`）
- `hashPassword`/`verifyPassword` 改为 **async**（`node:crypto` 的 `scrypt` 回调包 Promise）。
- **`bootstrapAuth()`（替代 `seedUsers`，async，显式调用）**：
  - 生产（`NODE_ENV=production`）：无显式管理员配置（`SEED_USER` 或 `ADMIN_USERNAME`/`ADMIN_PASSWORD`）→ **抛错拒绝启动**；显式 seed 含弱口令（`changeme123`/`12345`/`123456`/`password`/`admin`/空）→ 抛错。
  - 开发：`DEFAULT_SEED` 仅在 `ALLOW_DEV_SEED_USERS=true` 时建；显式 `SEED_USER` 始终受理（供测试/定制）。
  - 创建日志只输出用户名，不输出密码（§6.2.5）。
  - 由 `index.ts` 在 `app.listen` 前 `await bootstrapAuth()`（ESM 顶层 await）。
- **`LoginThrottle`**（可注入时钟，便于测试）：
  - 每 IP 60s 内 20 次、每用户名 15min 内 10 次；超限 → 429 + `Retry-After`。
  - 连续失败指数退避（超阈值后等待 `min(300, base·2^(n-threshold))` 秒）。
  - 成功清零；按规范化用户名（lower-trim）计数。
- 登录路由：先限流检查 → 查库 → `verifyPassword`（用户不存在时对固定 dummy 哈希跑一次 scrypt 以均衡耗时，避免时序泄露）→ 失败 `recordFailure`、成功 `recordSuccess`；结构化日志（类型/用户名/IP/重试秒，**不含**密码/Cookie/token）。

### B. 上传顺序与并发（提交 `fix(api)`）
- 删除 `app.use('/api/datasets', express.raw(...))`；保留 `app.use('/api/datasets', requireAuth)`（鉴权优先）。
- raw parser 仅挂到 **POST 上传路由**：`app.post('/api/datasets/:key', uploadLimiter, express.raw({type:'*/*', limit}), handler)`。
  - `uploadLimiter`（`makeUploadLimiter(max)`，导出可单测）：全局并发上传上限（默认 `MAX_CONCURRENT_UPLOADS=4`），超限 429 + 中文错误，`finish`/`close` 释放。
  - 体积上限默认 `MAX_UPLOAD_MB=50`（由 200mb 下调，仍 ≥ §15.3 的 35MB 用例）。
- 顺序：`requireAuth`（全局）→ `uploadLimiter` → `express.raw` → handler。未认证请求在读取主体前 401。

## 测试（TDD，随实现同提交，全绿）

- `server/auth.selftest.ts`（新，`test:auth`）：
  - async `hashPassword`/`verifyPassword` 往返；`bootstrapAuth`：生产无管理员→抛错、生产弱口令→抛错、开发无 `ALLOW_DEV_SEED_USERS`→不建 user1-5、显式 `SEED_USER`→建；登录「用户不存在」与「密码错」同状态同文案；限流：注入时钟下超 IP/用户阈值→429+Retry-After、成功清零、指数退避。
- `server/upload.selftest.ts`（新，`test:upload`）：spawn `index.ts`（隔离 DATA_DIR + SEED_USER + 低 MAX_UPLOAD_MB/MAX_CONCURRENT_UPLOADS）：
  - 未认证 GET `/api/datasets` → 401；未认证 POST 小 body → 401 且 DATA_DIR 无落盘（鉴权先于 body）；超 `MAX_UPLOAD_MB` → 413。
  - `makeUploadLimiter` 单元：超并发→429、finish 释放。

## 不变性（plan §1/§18）
- 登录态覆盖全站语义不变；Cookie 策略不变（HttpOnly/SameSite/Secure）。
- `mlFlow.selftest` 用显式 `SEED_USER: admin:changeme123:管理员`（dev 模式）→ 仍可登录，不受默认账户治理影响。
- 仅提交本计划相关文件（auth.ts/index.ts/Login.tsx/两个新 selftest/本说明/package.json 脚本）。
