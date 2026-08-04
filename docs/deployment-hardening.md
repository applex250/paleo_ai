# 部署加固指南（plan §14.5 / §14.6）

> 原则（§14.6）：**应用自身维持安全边界**（认证、限流、内部接口保护、资源边界都在代码内），
> Nginx 仅作纵深防御与 TLS/卸载。本文档列出应用已内置的边界 + 推荐 Nginx 配置。

## 1. 应用层已内置的边界（代码内，不依赖 Nginx）

| 维度 | 实现 | 配置项 |
| --- | --- | --- |
| 认证 / 默认账户 | `bootstrapAuth`：生产无显式管理员拒绝启动；禁用弱口令；开发默认账户仅 `ALLOW_DEV_SEED_USERS=true` | `NODE_ENV`、`SEED_USER`、`ADMIN_USERNAME/ADMIN_PASSWORD`、`ALLOW_DEV_SEED_USERS` |
| 登录限流 | 每 IP 20/min、每用户名 10/15min、连续失败指数退避；不泄露用户名 | 代码内（`server/auth.ts` `LoginThrottle`） |
| 上传边界 | 鉴权先于 body；体积上限；全局并发上传上限 | `MAX_UPLOAD_MB`（默认 50）、`MAX_CONCURRENT_UPLOADS`（默认 4） |
| RBAC | admin / member；跨用户/跨项目 SQL 层授权；无权→404 | `users.role`、`project_members` |
| XLSX 解析 | Worker 线程隔离 + 超时 + 内存上限 + zip-bomb 预检 + 工作表上限 | `server/zipPreflight.ts`、convert worker `resourceLimits` |
| 训练资源 | 模型相关窗口/batch 上限；显存预估超配额入队前拒绝；队列上限 | `ML_MAX_VRAM_GB`（默认 24）、`ML_QUEUE_PER_USER`（4）、`ML_QUEUE_GLOBAL`（16）、`ML_EARLY_STOP_PATIENCE` |
| Worker 内部接口 | 生产禁用默认 `ML_INTERNAL_TOKEN`（返回 503） | `ML_INTERNAL_TOKEN`（生产必填） |
| 安全响应头 | `X-Content-Type-Options`、`X-Frame-Options:DENY`、`Referrer-Policy`、`COOP`、API `Cache-Control: no-store` | 代码内（`server/index.ts`） |
| 模型加载 | 正式服务路径 `torch.load(..., weights_only=True)`（不走 pickle 任意反序列化） | `ml/platform_pipeline.py` |
| 运维指标 | `GET /api/ops/metrics`（仅管理员）：磁盘、队列、事件循环延迟 | 代码内 |

## 2. 推荐 Nginx 配置（生产，纵深防御）

```nginx
# 上游：Express 服务（默认 127.0.0.1:2999）
upstream ailabeling_api { server 127.0.0.1:2999; keepalive 16; }

server {
    listen 443 ssl http2;
    server_name ailabeling.example.com;

    # TLS（强制 HTTPS；HSTS）
    ssl_certificate     /etc/ssl/ailabeling.crt;
    ssl_certificate_key /etc/ssl/ailabeling.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=63072000" always;

    # 体积/超时边界（与 MAX_UPLOAD_MB=50 对齐；留余量给 multipart/编码）
    client_max_body_size 60m;
    client_body_timeout 120s;
    proxy_read_timeout 600s;          # 训练 SSE/长任务
    proxy_send_timeout 120s;

    # 限流：登录与通用 API
    limit_req_zone $binary_remote_addr zone=login:10m rate=20r/m;
    limit_req_zone $binary_remote_addr zone=api:10m rate=120r/m;

    # 静态前端产物（vite build → dist/）
    root /opt/ailabeling/dist;
    index index.html;
    location / { try_files $uri /index.html; }

    # 通用 API
    location /api/ {
        limit_req zone=api burst=60 nodelay;
        proxy_pass http://ailabeling_api;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;            # SSE 实时推送
    }

    # 登录：更严格限流
    location = /api/auth/login {
        limit_req zone=login burst=10 nodelay;
        proxy_pass http://ailabeling_api;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }

    # ★ 内部 Worker 接口隔离：仅允许 Worker 主机访问，公网/办公网一律 403
    location /api/internal/ml/ {
        allow 10.0.0.0/8;               # Worker 主机网段
        deny  all;
        proxy_pass http://ailabeling_api;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}

# 80 → 443 跳转
server { listen 80; server_name ailabeling.example.com; return 301 https://$host$request_uri; }
```

## 3. 关键说明
- **应用边界不放松**：即便 Nginx 已限流/隔离，应用内的 `requireAuth`、`LoginThrottle`、RBAC、
  `ML_INTERNAL_TOKEN` 生产校验、资源边界仍全部生效（§14.6）。
- **X-Forwarded-For**：应用 `clientIp` 读取 `X-Forwarded-For` 首段做限流；Nginx 必须设置该头，
  且应在可信代理链下（避免客户端伪造）。
- **`/api/internal/ml`**：Worker 用 `ML_INTERNAL_TOKEN`；Nginx 层网络隔离使其不对公网暴露，
  与应用层「生产禁用默认令牌」叠加。
- **上传体积**：Nginx `client_max_body_size` 与应用 `MAX_UPLOAD_MB` 取严（两者任一超限即拒绝）。
- **SSE**：训练事件流 `proxy_buffering off` 保证实时；应用侧 SSE 已是事件驱动（非每连接每秒查库）。
- **§9.3.3 mTLS**：跨主机（Server ↔ Worker）连接的 TLS/mTLS 在 Nginx/反代层终止（上例 HTTPS
  upstream），应用进程本身监听 HTTP（`127.0.0.1:2999`，不对外暴露）。生产部署应配置 Nginx
  upstream 为 `proxy_ssl_verify on` + 客户端证书（mTLS），或 Worker 与 Server 同主机走 loopback。
  应用层以 `ML_INTERNAL_TOKEN(S)` 多令牌 + 租约耦合 + `/api/internal/ml` 网络隔离 保证（§9.3）。
