# 单井数据 增删改查（CRUD）流程说明

> 对应实现：后端 `server/index.ts` + `server/db.ts`，前端 `pages/DataManager.tsx`。
> 运行时：Node 内置 `node:sqlite`，数据库 `data01/metadata.db`，数据文件 `data01/danjing/`。后端默认端口 **:2999**。
> 完整架构见 [docs/architecture.md](docs/architecture.md)。

---

## 一、数据模型与"id ↔ 文件"的对应关系

单井元数据在 `danjing_dataset` 表（实际表结构以 `server/db.ts` 为准，含后期迁移加入的 `project` / `created_by` / `data_usage` / `source_job_id` 等列）：

```sql
CREATE TABLE IF NOT EXISTS danjing_dataset (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,  -- 主键，自增
  name        TEXT NOT NULL,        -- 数据集名称（给人看的友好名）
  format      TEXT,                 -- 格式：单井统一为 'xlsx'
  size_bytes  INTEGER,              -- 文件大小（字节）
  created_at  TEXT NOT NULL,        -- 创建日期 YYYY-MM-DD
  status      TEXT NOT NULL DEFAULT '原始',
  stored_file TEXT NOT NULL         -- 磁盘上的真实文件名，固定为 '<id>.xlsx'
);
```

**核心约定：文件名 = `<id>.xlsx`**

```
数据库一行               磁盘文件
┌─────────────────┐     data01/danjing/
│ id = 5          │ ──────────────────► 5.xlsx
│ name = 惠州…A组 │     （真实 xlsx 内容）
│ stored_file=5.xlsx│
└─────────────────┘
```

- **id 是唯一锚点**：所有"找到某一条"都靠 `WHERE id = ?`。
- 友好名只在库里（`name`），磁盘文件用纯 id 命名，靠 `stored_file`（= `<id>.xlsx`）关联。
- 列表接口会把 `id` 一起返回给前端，前端后续的导出/删除都用这个 `id` 去定位。

---

## 二、怎么"找到数据库里对应的一条"

**统一答案：按主键 `id` 查。** 流程是：

```
前端列表（GET /api/datasets?key=danjing）
   └─ 返回所有行，每行带 id
        └─ 用户在某行点【导出】或【删除】
             └─ 前端拿这一行的 id，发起请求
                  └─ 后端用 WHERE id = ? 定位到这一条记录
                       └─ 从该行读 stored_file，找到磁盘上 <id>.xlsx
```

定位用的 SQL：

```sql
SELECT stored_file AS f FROM danjing_dataset WHERE id = ?;
```

> 因为文件名就是 `<id>.xlsx`，**找到了 id 就等于找到了文件**，不需要额外的"文件名映射"。

### 补充：前端点击「删除」时，id 是怎么传过来的

id **不是从 DOM 里读的**（没有 `data-id` 之类属性），而是靠 React 状态一路携带。完整链路（`pages/DataManager.tsx`）：

```
① 后端列表把每条的 id 返回出来
   GET /api/datasets?key=danjing
     → files: [{ id: 5, name: '…', stored_file: '5.xlsx', … }, …]

② 存进 React 状态
   const [files, setFiles] = useState<DatasetFile[]>([]);
   fetchFiles() → setFiles(data.files);        // 每个元素都带 id

③ 渲染表格时，.map 的回调把"自己那行的对象 d"闭包住
   {files.map((d) => (
     <tr key={d.id}>
       …
       <button onClick={() => setDeleteTarget(d)}> 删除 </button>
                       //          ↑ 把整行对象 d（含 d.id）存进 deleteTarget
     </tr>
   ))}

④ 点「删除」→ 弹确认框（此时 deleteTarget 已是这一行的 d）
   点「确认删除」→ handleDelete()
   const d = deleteTarget;                          // 取出这一行
   const url = `/api/datasets/danjing?id=${d.id}`;  // 用 d.id 拼请求
   await apiFetch(url, { method: 'DELETE' });       // 后端按 WHERE id=? 删除
```

关键点：

- **id 在 `.map((d) => …)` 里随每行的 `d` 一起被"记住"（闭包）**，所以每个删除按钮天生知道自己那一行的 id，不用查 DOM、不用查表。
- 中转一下 `deleteTarget` 状态，是为了让**独立渲染的确认弹窗**也能拿到这条记录（弹窗在循环外，不能直接访问循环里的 `d`）。
- 最终 `d.id` 拼进 `DELETE /api/datasets/danjing?id=<id>`，后端据此 `WHERE id = ?` 精确命中一条。
- 「导出」按钮同理：`onClick={() => handleExportRow(d)}`，`d.id` 拼进下载请求 `?id=<id>`。

---

## 三、API 速查

| 操作 | 方法 & 路径 | 关键参数 | 作用 |
|------|-------------|----------|------|
| 查（列表） | `GET /api/datasets?key=danjing` | `key`、`usage`（`training`\|`inference`\|`prediction_result`） | 返回授权范围内的记录（含 id） |
| 查（摘要） | `GET /api/datasets/danjing/:id/summary` | id | 服务端解析：井号、曲线列、深度范围、行数（浏览器预览无需下载整表） |
| 查（单条→文件） | `GET /api/datasets/danjing/file?id=<id>` | id | 按 id 找 stored_file，流式返回真实 xlsx |
| 增（导入） | `POST /api/datasets/danjing?filename=&project=&usage=` | body = 文件字节 | 校验→转换→入库→改名 |
| 删 | `DELETE /api/datasets/danjing?id=<id>` | id | 删记录 + 删文件 |
| 改 | 见第六节 | — | 通过标注状态机改状态，无独立 PATCH |

> **地震（dizhen）/ 切片（qiepian）**：现也登记到 `file_dataset` 元数据表（早期版本是纯扫文件夹），增/查/删按 `?name=<文件名>` 操作，同样受项目级 RBAC 约束。

---

## 四、增（Create / 导入）

**触发**：页面点【数据导入】选本地 `.xls` / `.xlsx` → 前端 `POST` 文件字节。

**格式约束**：单井**仅接受 `.xls` / `.xlsx`**（不再支持 `.xml`）。工作簿结构需符合约定（测井曲线 / 岩性道 / 地层单位道 / 文本道等 sheet），校验失败返回 400 与具体原因；结构常量在 `shared/wellWorkbookSchema.ts`（前后端共用）。

**后端流程**（`importDanjing`，包在一个事务里）：

```
1. 收到字节 buf，filename=原名；校验 project 非空且当前用户有权限（否则 400/403）
2. 扩展名校验：非 .xls/.xlsx → 400
3. 格式转换：.xlsx → 原样；.xls → worker 线程转 xlsx（失败三道降级到主线程）
4. enqueue 串行化后，BEGIN 事务
   4a. INSERT INTO danjing_dataset(... , stored_file) VALUES (..., '')   -- 先插一条，stored_file 暂空
   4b. id = 上一步的 lastInsertRowid              -- 数据库分配的自增 id
   4c. storedFile = `<id>.xlsx`
   4d. 写文件：data01/danjing/<id>.xlsx <= buf
   4e. UPDATE danjing_dataset SET stored_file = '<id>.xlsx' WHERE id = ?
5. COMMIT（任一步失败 → ROLLBACK，不留孤儿记录）
```

**要点**：
- 先插库拿 id，再用 id 给文件命名、回写 `stored_file` —— 这就是"id ↔ 文件名"的建立过程。
- 事务保证"库里有记录"和"磁盘有文件"一致：写文件失败则整笔回滚。
- 转换在 worker 线程做，避免大工作簿解析阻塞 Express 主线程。

---

## 五、查（Read）

### 5.1 列表（`listDanjingScoped`）

```sql
SELECT id, name, format, size_bytes AS sizeBytes,
       created_at AS createdAt, status, stored_file AS storedFile, …
FROM danjing_dataset
WHERE <data_usage 过滤> AND <项目/创建者授权过滤>
ORDER BY id DESC;
```

直接查库，**不扫文件夹、不解析 xlsx**，所以即使有几十 MB 的大文件也是毫秒级。

**授权过滤**：`admin` 见全部；`member` 仅见「所属项目（`project_members`）」+「本人创建（`created_by`）」的记录，由 `server/authz.ts` 生成 SQL 片段。

### 5.2 找单条 + 下载文件（导出）

前端用某行的 `id` 请求 `GET /api/datasets/danjing/file?id=<id>`，后端：

```sql
SELECT stored_file AS f FROM danjing_dataset WHERE id = ?;   -- 按 id 定位（scoped 版本会校验权限）
```

→ 读 `data01/danjing/<stored_file>` → `res.download` 流式返回 → 前端用友好名 `<name>.xlsx` 保存到本地。

---

## 六、改（Update）—— 当前状态

**没有对外的通用 PATCH 接口**（不能改名/改用途）。现在的写库路径有：

- 导入时的 `INSERT`（第四节）；
- 导入时回写 `stored_file` 的内部 `UPDATE`；
- **标注状态机**：通过 `/api/annotation/:id/{lock,save,finish,exit}` 驱动 `status` 在四级间流转：

| 值 | 含义 |
|---|---|
| 0 | 原始 |
| 1 | 未完成 |
| 2 | 工作中（持锁） |
| 3 | 已完成 |

铁律：`1↔2` 由编辑锁驱动（持锁=2，失锁=1）；`0` 不可逆；`3` 由 `finish` 产生。锁 TTL 10 分钟，前端心跳续期，后端每 60s 巡检回收过期锁。

- **区间数据修改**：`POST /api/annotation/:id/intervals` 提交 JSON 增量（岩性 / 微相区间的增删改），由持锁队列内的 worker 读写 `<id>.xlsx`，幂等。

**如果以后要支持改名/改用途**，按同样的"id 定位"模式加接口即可：

```
PATCH /api/datasets/danjing?id=<id>   body: { name?, dataUsage? }
```

---

## 七、删（Delete）

**触发**：页面某行点【删除】→ 弹确认框 → 点【确认删除】→ 前端 `DELETE /api/datasets/danjing?id=<id>`。

**后端流程**：

```
1. 校验 id（必须是 /^\d+$/）
2. SELECT stored_file FROM danjing_dataset WHERE id = ?   -- 先查出磁盘文件名（scoped，无权→404）
3. DELETE FROM danjing_dataset WHERE id = ?               -- 先删库记录（避免孤儿记录）
4. unlink data01/danjing/<stored_file>                    -- 再删文件（文件已不在则忽略）
```

**要点**：
- **先删记录再删文件**：万一删文件失败，也只会留下一个"不在列表里"的孤儿文件，而不会出现"列表里有、但文件已丢"的脏记录。
- 按 id 删除，精准命中一条，不会误删其它。
- 单井用自增 id，删除后 id 会有空缺（如 7、8、11），这是 `AUTOINCREMENT` 的正常行为。
- 推理结果类记录（`data_usage='prediction_result'`）会随对应推理任务一起清理，见 `server/index.ts` 的保留策略接口。

---

## 八、关键设计点小结

1. **id 是唯一锚点**：增/查/删全靠 `WHERE id = ?`；前端从列表拿到 id 后处处携带。
2. **文件名 = `<id>.xlsx`**：找到 id 即找到文件，无需额外映射表。
3. **友好名只在库**：磁盘文件用纯 id 命名，界面显示用库里的 `name`。
4. **事务保一致性**：导入时插库 + 写文件绑在一个事务里。
5. **列表只查库**：不扫文件夹、不解析大文件 → 列表毫秒级。
6. **路径安全**：所有按文件名的操作都用 `path.basename` 拦截 `../`、`..\`；单井的文件名来自数据库本身（不可被前端控制），更安全。
7. **删除顺序**：先删库记录、再删文件，避免脏记录。
8. **授权下沉到 SQL**：`*Scoped` 系列函数把项目/创建者过滤拼进 SQL，无权记录直接查不到（返回 404 而非 403，不泄露存在性）。

---

## 附：相关代码位置

| 职责 | 位置 |
|------|------|
| 建表 / 迁移 / WAL 调优 | `server/db.ts` → 建表 + PRAGMA + `migrate*` 系列（幂等） |
| 增（导入） | `server/index.ts` POST 路由 + `server/db.ts` `importDanjing`（经 `server/queue.ts` 串行队列 + `server/convert.ts` worker 转换） |
| 查（列表） | `server/index.ts` GET `/api/datasets` + `server/db.ts` `listDanjingScoped` |
| 查（摘要） | `server/index.ts` GET `/api/datasets/danjing/:id/summary` |
| 查（下载单条） | `server/index.ts` GET `/api/datasets/:key/file` + `server/db.ts` `getDanjingFileScoped` |
| 删 | `server/index.ts` DELETE 路由 + `server/db.ts` `deleteDanjingScoped`（经串行队列） |
| 标注状态机 / 区间写回 | `server/annotation.ts`、`server/intervalSave.ts` |
| 授权 | `server/authz.ts` → `resolveProjectScope` / `projectScopeClause` |
| 前端按钮/弹窗 | `pages/DataManager.tsx` → `handleExportRow` / `handleDelete` / 删除确认弹窗 |
| 类型定义 | `types.ts` → `DatasetFile`（含可选 `id`）；后端 `server/types.ts` |
