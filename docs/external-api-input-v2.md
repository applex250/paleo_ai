# 对外推理 API 数据输入说明 2.0

> 版本：2.0  
> 适用接口：`POST /api/v1/predict`  
> 相关实现：`server/apiGateway.ts`  
> Content-Type：`application/json`

## 1. 重要变更

2.0 版本不再只接收“深度 + 数值曲线”。当前模型还依赖地质分类特征，因此每个深度点必须同时提供：

- `深度`：数值；
- `段`：非空文本；
- `岩性`：非空文本；
- 目标模型要求的所有数值曲线，例如 `GR`、`RXO`、`RT`、`TNPL`。

服务端会保留 `段`、`岩性`，将连续相同值压缩为区间写入内部工作簿，GPU Worker 再恢复为逐点特征。缺少段或岩性时返回 `400`，不会再自动补成「未知」。

## 2. 调用前先获取模型输入合同

调用：

```http
GET /api/v1/models
```

请求需要 API Key：

```bash
curl -H "X-API-Key: ak_你的密钥" \\
  "https://your-domain.example/api/v1/models"
```

返回示例：

```json
{
  "total": 1,
  "models": [
    {
      "id": "model-version-id",
      "name": "沙一组微相识别",
      "version": "v20260821103000",
      "algorithm": "tcn_bilstm_markov",
      "inputSchema": {
        "formationGroup": "沙一组",
        "curves": ["GR", "RT"],
        "categoricalFields": ["段", "岩性"],
        "window": 128,
        "labels": ["河道砂", "泥岩"]
      }
    }
  ]
}
```

调用方必须根据目标模型动态读取 `inputSchema.curves`，不要假定所有模型使用相同的曲线。

## 3. 鉴权

推荐使用以下请求头之一：

```http
X-API-Key: ak_你的密钥
```

或：

```http
Authorization: Bearer ak_你的密钥
```

API Key 在平台的「推理服务」页面创建。API Key 被吊销后不能继续调用。

## 4. 请求体格式

### 4.1 完整结构

```json
{
  "modelVersionId": "model-version-id",
  "waitTimeoutSeconds": 30,
  "wells": [
    {
      "wellName": "W-101",
      "rows": [
        {
          "深度": 2310.000,
          "段": "沙一段",
          "岩性": "细砂岩",
          "GR": 85.2,
          "RT": 12.3
        },
        {
          "深度": 2310.125,
          "段": "沙一段",
          "岩性": "细砂岩",
          "GR": 86.1,
          "RT": 12.5
        }
      ]
    }
  ]
}
```

### 4.2 顶层字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `modelVersionId` | string | 否 | 模型版本 ID。缺省、空字符串或 `latest` 使用最新已上线模型。生产环境建议固定具体版本 ID。 |
| `waitTimeoutSeconds` | number | 否 | 当前 HTTP 请求等待时长，默认 30 秒，服务端限制在 1–120 秒。超时返回 `202`，任务不会被取消。 |
| `wells` | array | 是 | 井数组。每个元素必须代表一口独立井。 |

### 4.3 单井字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `wellName` | string | 否 | 结果中的井名，最长 64 字符。缺省时使用 `well-1`、`well-2` 等名称。 |
| `rows` | array | 是 | 该井的深度点数组。不能为空。 |

### 4.4 单个深度点字段

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `深度` | number | 是 | 深度值。也接受 `depth` 或 `DEPTH`。必须是有限数值。 |
| `段` | string | 是 | 地层段名称。也接受 `segment` 或 `member`。必须是非空文本，最长 128 字符。 |
| `岩性` | string | 是 | 岩性名称。也接受 `lithology` 或 `lith`。必须是非空文本，最长 128 字符。 |
| 模型曲线 | number | 是 | `inputSchema.curves` 中的每条曲线都必须存在，且值必须是有限数值。 |

例如模型要求：

```json
"curves": ["GR", "RXO", "RT", "TNPL"]
```

则每行必须包含：

```json
{
  "深度": 2310.000,
  "段": "沙一段",
  "岩性": "细砂岩",
  "GR": 85.2,
  "RXO": 10.4,
  "RT": 12.3,
  "TNPL": 0.31
}
```

## 5. 数据输入规则

### 5.1 段和岩性不能省略

以下数据都会被拒绝：

```json
{
  "深度": 2310.0,
  "GR": 85.2,
  "RT": 12.3
}
```

```json
{
  "深度": 2310.0,
  "段": "沙一段",
  "GR": 85.2,
  "RT": 12.3
}
```

错误响应示例：

```json
{
  "code": "INVALID_INPUT",
  "error": "井 W-101 第 1 行：岩性缺失或为空",
  "errorCount": 1
}
```

不能使用以下值代替真实特征：

```json
"段": ""
"段": null
"段": "未知"
```

其中空字符串和 `null` 会被拒绝；字符串「未知」在语法上是文本，但它表示调用方确实没有提供有效地质信息，通常会导致模型使用训练词表的未知类别，不能视为有效的地质补全方案。

### 5.2 数值曲线不能省略或使用非法值

不能传入：

- 空字符串；
- `null`；
- `NaN`；
- `Infinity`；
- 带单位字符串，例如 `"85.2 gAPI"`；
- 千分位字符串，例如 `"1,230.5"`。

曲线字段名称必须与 `inputSchema.curves` 一致。比如模型要求 `RXO` 时，不要发送 `Rxo`、`浅侧向` 或其他别名。

### 5.3 深度顺序和连续窗口

服务端会对每口井按深度排序，然后检查最长严格递增连续段：

```text
最长严格递增连续段长度 >= inputSchema.window
```

例如：

```text
inputSchema.window = 128
```

则每口井至少要有一段 128 个连续递增深度点。

推荐调用方在发送前完成：

- 按深度升序排序；
- 删除重复深度；
- 确认深度单位与训练数据一致；
- 按真实深度断点拆分井段；
- 不跨越不连续采样区间拼接数据。

虽然服务端会排序，但不能依赖排序来修复重复深度、断点或错误的采样数据。

### 5.4 地层组范围

如果模型返回：

```json
"formationGroup": "沙一组"
```

则 `rows` 只能包含「沙一组」范围内的数据。API 不接收地层解释表，也不会根据额外字段自动筛选地层组；调用方必须提前完成筛选。

服务端内部会将模型的 `formationGroup` 写入「组」特征，将请求行中的 `段` 写入「段」特征，将请求行中的 `岩性` 写入「岩性」特征。

## 6. 多井请求

多口井必须使用多个 `wells[]` 元素：

```json
{
  "modelVersionId": "model-version-id",
  "wells": [
    {
      "wellName": "W-101",
      "rows": [
        { "深度": 2310.000, "段": "沙一段", "岩性": "细砂岩", "GR": 85.2, "RT": 12.3 },
        { "深度": 2310.125, "段": "沙一段", "岩性": "细砂岩", "GR": 86.1, "RT": 12.5 }
      ]
    },
    {
      "wellName": "W-102",
      "rows": [
        { "深度": 1980.000, "段": "东营段", "岩性": "粉砂岩", "GR": 72.4, "RT": 8.2 },
        { "深度": 1980.125, "段": "东营段", "岩性": "粉砂岩", "GR": 73.0, "RT": 8.4 }
      ]
    }
  ]
}
```

不要把多口井混在一个 `rows` 中，也不要依靠每一行额外携带井号来代替 `wells[].wellName` 的分组结构。

## 7. CSV / Excel 转换

对外接口只接收 JSON，不直接接收：

- CSV 文件上传；
- Excel 文件上传；
- `multipart/form-data`；
- 本地文件路径；
- 数据库连接字符串。

调用方需要先读取文件并转换为 JSON 行。CSV 至少应包含：

```text
深度,段,岩性,GR,RT
```

Python 示例：

```python
import csv
import json
import urllib.request

BASE = "https://your-domain.example/api/v1"
API_KEY = "ak_你的密钥"
MODEL_ID = "model-version-id"
CURVES = ["GR", "RT"]


def load_csv(path: str) -> list[dict]:
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for raw in csv.DictReader(f):
            row = {
                "深度": float(raw["深度"]),
                "段": raw["段"].strip(),
                "岩性": raw["岩性"].strip(),
            }
            for curve in CURVES:
                row[curve] = float(raw[curve])
            rows.append(row)
    return sorted(rows, key=lambda row: row["深度"])


payload = {
    "modelVersionId": MODEL_ID,
    "waitTimeoutSeconds": 30,
    "wells": [{
        "wellName": "W-101",
        "rows": load_csv("W-101.csv"),
    }],
}

request = urllib.request.Request(
    f"{BASE}/predict",
    data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
    headers={
        "X-API-Key": API_KEY,
        "Content-Type": "application/json",
    },
    method="POST",
)

with urllib.request.urlopen(request) as response:
    result = json.load(response)
print(result)
```

如果 Excel 中有多口井，应按井号拆分成多个 `wells[]`，每口井单独排序和校验。

## 8. curl 调用示例

```bash
curl -X POST "https://your-domain.example/api/v1/predict" \\
  -H "X-API-Key: ak_你的密钥" \\
  -H "Content-Type: application/json" \\
  -d '{
    "modelVersionId": "model-version-id",
    "waitTimeoutSeconds": 30,
    "wells": [
      {
        "wellName": "W-101",
        "rows": [
          { "深度": 2310.000, "段": "沙一段", "岩性": "细砂岩", "GR": 85.2, "RT": 12.3 },
          { "深度": 2310.125, "段": "沙一段", "岩性": "细砂岩", "GR": 86.1, "RT": 12.5 }
        ]
      }
    ]
  }'
```

上例仅用于展示结构，实际请求必须提供不少于 `inputSchema.window` 的连续深度点。

## 9. 响应处理

### 9.1 任务在等待时间内完成：200

```json
{
  "jobId": "job-id",
  "status": "completed",
  "modelVersionId": "model-version-id",
  "model": {
    "id": "model-version-id",
    "name": "沙一组微相识别",
    "version": "v20260821103000",
    "algorithm": "tcn_bilstm_markov"
  },
  "summary": {
    "wellCount": 1,
    "rowCount": 4800,
    "meanConfidence": 0.8741,
    "formationGroup": "沙一组"
  },
  "predictions": [
    {
      "wellName": "W-101",
      "depth": 2310.0,
      "label": "河道砂",
      "confidence": 0.9312
    }
  ]
}
```

### 9.2 任务未完成：202

`202` 表示任务已创建但尚未完成，不表示输入错误：

```json
{
  "jobId": "job-id",
  "status": "queued",
  "progress": 0,
  "pollAfterMs": 2000,
  "pollUrl": "/api/v1/predictions/job-id",
  "message": "推理仍在进行，请稍后轮询 pollUrl 获取结果"
}
```

轮询：

```bash
curl -H "X-API-Key: ak_你的密钥" \\
  "https://your-domain.example/api/v1/predictions/job-id"
```

轮询到 `status=completed` 后读取 `predictions`。终态包括：

```text
completed / failed / canceled
```

收到 `202` 后不要重复提交相同请求；使用返回的 `jobId` 或 `pollUrl` 查询即可。

## 10. 限制与错误码

当前服务端限制：

| 项目 | 限制 |
|---|---:|
| JSON 请求体 | 最大 10 MB |
| 单次井数 | 默认最大 50 口，实际上限由 `ML_MAX_INPUT_DATASETS` 决定 |
| 单井行数 | 最大 100,000 行 |
| 单次总行数 | 最大 200,000 行 |
| 井名 | 最大 64 字符 |
| 段 / 岩性 | 各最大 128 字符 |
| 等待时间 | 1–120 秒，默认 30 秒 |

常见响应：

| HTTP | code | 说明 |
|---:|---|---|
| 200 | — | 任务在等待时间内完成并返回预测结果。 |
| 202 | — | 任务已受理但仍在队列或执行，按 `pollUrl` 轮询。 |
| 400 | `INVALID_INPUT` | 缺少段、岩性、深度、曲线，或数值/窗口不合法。 |
| 401 | `UNAUTHENTICATED` / `INVALID_API_KEY` | 缺少认证信息或 API Key 无效。 |
| 403 | `REVOKED_API_KEY` | API Key 已吊销。 |
| 403 | `MODEL_FORBIDDEN` | 普通成员不能调用其他用户创建的模型。 |
| 404 | `MODEL_NOT_FOUND` | 模型不存在、未上线，或没有可用的已上线模型。 |
| 404 | `JOB_NOT_FOUND` | 推理任务不存在或当前账号无权查看。 |
| 429 | `QUEUE_FULL` | GPU 队列已满，稍后重试。 |
| 500 | `INTERNAL` | 服务内部错误，请联系管理员并提供时间与任务 ID。 |

## 11. 调用前检查清单

- [ ] 已通过 `GET /api/v1/models` 获取具体模型的 `inputSchema`；
- [ ] `modelVersionId` 指向已上线模型，生产环境未盲目使用 `latest`；
- [ ] 每个 `wells[]` 只包含一口井；
- [ ] 每行包含深度、段、岩性；
- [ ] 每行包含 `inputSchema.curves` 中列出的所有数值曲线；
- [ ] 段和岩性均为非空文本；
- [ ] 曲线值均为有限数值；
- [ ] 每口井存在不少于 `inputSchema.window` 个连续递增深度点；
- [ ] 训练地层组模型只提交目标地层组数据；
- [ ] 正确处理 `200`、`202`、`400`、`429`；
- [ ] 收到 `202` 后使用 `pollUrl` 轮询，而不是重复提交。
