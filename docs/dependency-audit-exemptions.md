> **状态：有效（2026-09 复核）**
> 本文描述的豁免理由与缓解措施仍然适用；如依赖版本或缓解手段变更，请同步更新。

# 依赖审计豁免说明（plan §8.2）

> 配套 CI 中的 `npm audit --omit=dev --registry=https://registry.npmjs.org`。
> 截至 2026-08：升级后剩余 3 个 high 漏洞，均「无自动修复」或「不适用于本项目」，逐项登记豁免与缓解、到期复评。

## 1. `xlsx@0.18.5`（SheetJS）—— 高危，无上游修复

- GHSA-4r6h-8v6p-xvw6（Prototype Pollution）
- GHSA-5pgg-2g8v-p4x9（ReDoS）
- **无 `npm audit fix` 可用**（SheetJS 官方修复仅在闭源 CDN 发布，npm 仓库版本停留于 0.18.5）。

**豁免理由 + 缓解（阶段四 §8.1，commit `9c4f820`）：**
- SheetJS 仅处理「用户上传的不可信 xlsx/xls 字节」，且全部在 `server/convert.ts` 的 **Worker Thread** 内解析，主线程不直接接触。
- Worker 具备 **30s 超时** + **resourceLimits（maxOld 1024MB / maxYoung 256MB）** 内存边界，异常自动降级。
- 解析前经 `server/zipPreflight.ts` 做 **zip-bomb 预检**（条目数、压缩/解压体积、压缩比、ZIP64），超限在 SheetJS 之前拒绝。
- `convertCore.assertSheetBounds` 限制工作表数（≤64）与单表单元格数（≤2,000,000）。
- 上传体积上限 `MAX_UPLOAD_MB=50`、并发上传上限 `MAX_CONCURRENT_UPLOADS=4`（阶段二）。

**到期/复评：** SheetJS 发布修复版本后立即升级；或评估替换为维护中的 XLSX 解析库（如 `exceljs` / 官方 CDN 版）。复评节点：每次依赖升级或每季度。

## 2. `react-router@7.18.2`（react-router-dom）—— 高危，本项目不适用

- GHSA-qwww-vcr4-c8h2（RSC Mode CSRF Bypass Allows Action Execution Before 400 Response）。
- 影响范围：react-router **7.12.0–8.2.0**，需 **RSC 模式 + server actions** 才能触发。

**豁免理由（不适用）：**
- 本前端为纯客户端 **Vite SPA**，使用 **HashRouter**（`App.tsx`），**无 SSR / RSC / data actions / loaders / `createBrowserRouter` 的 action 链**。
- 该公告的 CSRF 路径依赖 RSC 模式下的 server action 执行，本项目不存在该攻击面。

**为何不降到 7.11.0：** 7.11.0 落在更早两个公告范围内（CVE-2025-68470 open-redirect via backslash、GHSA-337j-9hxr-rhxg SSR hydration 注入，影响 6.0.0–7.17.0），且这两个对客户端 HashRouter SPA **确实相关**（open-redirect 命中客户端路由）。7.18.2 已修复这两个、且仅剩「不适用」的 RSC 公告，故为当前最优选择。

**到期/复评：** 若本项目引入 SSR/RSC 或 data-router action 链，必须立即重新评估并升级到 >8.2.0 的修复版本。

## 3. `body-parser` —— 已修复

- 原 GHSA-v422-hmwv-36x6（DoS）已通过 `npm audit fix` 解决：express 4.22.2 → body-parser **1.20.6**（≥ 修复线）。无需豁免。

## 升级记录
- `react-router-dom`: `^6.20.0` → `^7.18.2`（commit 本提交）。回归：`npm run build`（tsc + vite）通过，HashRouter/Routes/Route/Navigate/useNavigate/Outlet/useLocation/Link/NavLink 用法在 v7 兼容，无需改码。建议上线前补一次浏览器端 HashRouter UX 手测。
