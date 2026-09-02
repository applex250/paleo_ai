# 对外推理 API：数据输入方式

本文档说明平台对外推理接口 `/api/v1/predict` 的数据输入格式、模型输入要求、限制、调用示例以及结果获取方式。

> 适用实现：`server/apiGateway.ts` 的 `/api/v1` 路由。
> 接口不是文件上传接口，而是接收 JSON。调用方需要先将 CSV、Excel 或数据库中的测井数据转换为 JSON 行数组。

## 1. 调用流程

一次完整调用通常分为三步：

1. 在平台「推理服务」页面创建 API 密钥；
2. 调用 `GET /api/v1/models` 获取可调用模型及其 `inputSchema`；
3. 按目标模型要求组装 `POST /api/v1/predict` 请求。

模型必须处于「已上线」状态。`inputSchema` 是数据输入的权威依据，尤其要关注：

- `inputSchema.curves`：必须提交的测井曲线列；
- `inputSchema.categoricalFields`：必须逐点提交的分类特征，当前为 `段`、`岩性`；
- `inputSchema.window`：每口井所需的最小连续深度点数；
- `inputSchema.formationGroup`：模型训练地层组。若有值，调用方只能提交该目标层段的数据。

## 2. 鉴权

推荐使用 API 密钥请求头：

```http
X-API-Key: ak_你的密钥
```

也可以使用 Bearer 形式：

```http
Authorization: Bearer ak_你的密钥
```

请求示例：

```bash
curl -X POST "https://your-domain.example/api/v1/predict" \\
  -H "X-API-Key: ak_你的密钥" \\
  -H "Content-Type: application/json" \\
  -d @request.json
```

浏览器已登录会话也可以用于平台内的快速测试，但不建议外部系统依赖浏览器 Cookie。

## 3. 数据输入方式

### 3.1 请求体整体结构

`POST /api/v1/predict` 接收 `application/json`：

```json
{
  "modelVersionId": "模型版本 ID",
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

字段说明：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `modelVersionId` | string | 否 | 目标模型版本 ID。省略、空字符串或传 `latest` 时，使用最新的已上线模型。建议生产调用固定具体模型版本 ID。 |
| `waitTimeoutSeconds` | number | 否 | 本次 HTTP 请求最多等待多少秒，默认 30，服务端限制为 1–120。超时不代表推理失败，详见轮询章节。 |
| `wells` | array | 是 | 要推理的井数组。每个元素代表一口井。 |
| `wells[].wellName` | string | 否 | 井名，用于结果区分，最长 64 个字符。省略时服务端使用 `well-1`、`well-2` 等名称。 |
| `wells[].rows` | array | 是 | 该井的测井深度点数组，每一行是一个 JSON 对象。 |
| `wells[].rows[].深度` | number | 是 | 深度值。也接受字段名 `depth` 或 `DEPTH`。 |
| `wells[].rows[].段` | string | 是 | 地层段名称。也接受 `segment` 或 `member`；必须为非空文本，最长 128 字符。 |
| `wells[].rows[].岩性` | string | 是 | 岩性名称。也接受 `lithology` 或 `lith`；必须为非空文本，最长 128 字符。 |
| `wells[].rows[].曲线列` | number | 是 | 模型 `inputSchema.curves` 中列出的每一条曲线，字段名必须与模型要求一致。 |

### 3.2 单行数据格式

每一个深度点是一个对象，键名为深度和曲线名。例如模型要求 `GR`、`RT` 两条曲线时，仍需同时提供模型的分类特征：

```json
{
  "深度": 2310.125,
  "段": "沙一段",
  "岩性": "细砂岩",
  "GR": 86.1,
  "RT": 12.5
}
```

也可以使用英文深度列名：

```json
{
  "depth": 2310.125,
  "GR": 86.1,
  "RT": 12.5
}
```

曲线名不应自行改写。例如模型要求 `RXO`，不能用 `Rxo`、`浅侧向` 或其他别名替代，除非模型的 `inputSchema.curves` 明确列出该名称。

`段`、`岩性`是模型的分类输入，不是可选备注。服务端会将它们按深度压缩为区间写入合成工作簿，再由 Worker 还原为逐点特征；缺失、空值或非文本值会直接返回 `400 INVALID_INPUT`，不会再静默填充为「未知」。

输入值应为有限数值，不要传入：

- 空字符串；
- `null`；
- `NaN`、`Infinity`；
- 带单位的字符串，例如 `"85.2 gAPI"`；
- 千分位字符串，例如 `"1,230.5"`。

### 3.3 多口井输入

一次请求可以提交多口井。每口井必须独立放在 `wells` 的一个元素中，不能把不同井的数据混在同一个 `rows` 数组内：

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

多个井共享同一个 `modelVersionId`，每口井会作为独立的单井推理输入处理。

## 4. 深度和地层范围要求

### 4.1 连续深度点

每口井必须至少包含一段连续递增的深度数据，连续点数不得小于模型的 `inputSchema.window`：

```text
最长严格递增连续段长度 >= inputSchema.window
```

例如模型窗口为 `128`，至少需要一段包含 128 个严格递增深度点的数据。

服务端会对输入深度排序后检查连续段。因此即使请求中的行顺序不是深度升序，也不应依赖该容错行为；生产数据应预先按深度升序排列。

推荐要求：

- 深度按升序排列；
- 深度单位与训练数据一致；
- 同一井同一段内不要出现重复深度；
- 不要把不同深度采样段之间的断点伪装成连续序列；
- 不要跨越目标地层组提交无关数据。

重复深度、缺失深度或采样断点会中断连续段，可能导致请求因窗口不足而返回 `400`。

### 4.2 训练地层组模型

如果模型的：

```json
{
  "inputSchema": {
    "formationGroup": "沙一组"
  }
}
```

则调用方应只提交「沙一组」范围内的深度行。平台会把本次提交的数据视为该目标组的井段，并使用该模型的训练特征处理输入。

不要在同一个 `rows` 中混入目标组之外的深度数据。API 调用方需要根据自己的地层解释结果完成目标层段筛选；API 不接收地层解释表，也不会根据请求中的额外地层字段自动筛选。

如果 `formationGroup` 为空，表示历史全井模型，调用方可以提交模型支持的完整连续井段。

## 5. 输入边界

当前服务端限制如下：

| 项目 | 限制 |
|---|---:|
| 请求体大小 | 10 MB |
| 单次井数 | 默认最多 50 口；实际值由服务端 `ML_MAX_INPUT_DATASETS` 配置决定 |
| 单井行数 | 最多 100,000 行 |
| 单次总行数 | 最多 200,000 行 |
| 井名长度 | 最多 64 个字符 |
| 等待时长 | 1–120 秒，默认 30 秒 |

超过限制会返回 `400` 或 `429`，具体取决于触发的是输入校验还是 GPU 队列容量限制。

## 6. CSV / Excel 数据如何转换

对外 API 不直接接收 CSV 文件、Excel 文件、文件路径或 `multipart/form-data`。调用方需要先读取文件，再转换为 JSON：

```python
import csv
import json


def read_curve_csv(path: str, curves: list[str]) -> list[dict[str, float]]:
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for raw in csv.DictReader(f):
            row = {
                "深度": float(raw["深度"]),
                "段": raw["段"].strip(),
                "岩性": raw["岩性"].strip(),
            }
            for curve in curves:
                row[curve] = float(raw[curve])
            rows.append(row)
    rows.sort(key=lambda item: item["深度"])
    return rows

payload = {
    "modelVersionId": "模型版本 ID",
    "waitTimeoutSeconds": 30,
    "wells": [{
        "wellName": "W-101",
        "rows": read_curve_csv("W-101.csv", ["GR", "RT"]),
    }],
}

# CSV 至少包含：深度、段、岩性，以及目标模型 inputSchema.curves 中列出的曲线。
with open("request.json", "w", encoding="utf-8") as f:
    json.dump(payload, f, ensure_ascii=False)
```

如果 Excel 中有多口井，应先按井号拆分为多个 `wells[]` 元素，并为每口井单独排序深度。示例中的 CSV 列名只是示例，实际必须以目标模型的 `inputSchema.curves` 为准。

## 7. 请求示例

### 7.1 curl

```bash
curl -X POST "https://your-domain.example/api/v1/predict" \\
  -H "X-API-Key: ak_你的密钥" \\
  -H "Content-Type: application/json" \\
  -d '{
    "modelVersionId": "3f2a-model-version-id",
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

上例仅展示两行，实际必须提供至少 `inputSchema.window` 个连续递增深度点。

### 7.2 Node.js

```javascript
const response = await fetch("https://your-domain.example/api/v1/predict", {
  method: "POST",
  headers: {
    "X-API-Key": "ak_你的密钥",
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    modelVersionId: "3f2a-model-version-id",
    waitTimeoutSeconds: 30,
    wells: [{
      wellName: "W-101",
      rows: [
        { 深度: 2310.000, 段: "沙一段", 岩性: "细砂岩", GR: 85.2, RT: 12.3 },
        { 深度: 2310.125, 段: "沙一段", 岩性: "细砂岩", GR: 86.1, RT: 12.5 },
        // 继续提供完整连续井段
      ],
    }],
  }),
});

const result = await response.json();
```

## 8. 响应和异步轮询

### 8.1 任务在等待时间内完成：HTTP 200

```json
{
  "jobId": "9c1d-job-id",
  "status": "completed",
  "modelVersionId": "3f2a-model-version-id",
  "model": {
    "id": "3f2a-model-version-id",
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
      "label": "浊流砂岩",
      "confidence": 0.9312
    }
  ]
}
```

### 8.2 超过等待时间：HTTP 202

如果 GPU Worker 尚未完成，接口会先返回任务信息：

```json
{
  "jobId": "9c1d-job-id",
  "status": "predicting",
  "progress": 45,
  "latestMessage": "使用模型执行批量推理",
  "pollAfterMs": 2000,
  "pollUrl": "/api/v1/predictions/9c1d-job-id",
  "message": "推理仍在进行，请稍后轮询 pollUrl 获取结果"
}
```

随后请求：

```bash
curl -H "X-API-Key: ak_你的密钥" \\
  "https://your-domain.example/api/v1/predictions/9c1d-job-id"
```

轮询到 `status=completed` 后，响应会包含 `summary` 和 `predictions`。终态包括：

```text
completed / failed / canceled
```

超时只表示本次 HTTP 请求不再等待，服务端任务仍会继续执行。不要因为收到 `202` 就重复提交同一批数据。

## 9. 常见错误

| HTTP | code | 含义和处理方式 |
|---:|---|---|
| 400 | `INVALID_INPUT` | `wells`、`rows`、深度、曲线值、曲线列名或连续窗口不符合要求；根据 `error` 修改请求。 |
| 401 | `UNAUTHENTICATED` / `INVALID_API_KEY` | 缺少密钥或密钥无效。 |
| 403 | `REVOKED_API_KEY` | API 密钥已删除/吊销；重新创建密钥。 |
| 403 | `MODEL_FORBIDDEN` | 普通成员只能调用本人创建的已上线模型。 |
| 404 | `MODEL_NOT_FOUND` | 指定模型不存在、未上线，或当前没有已上线模型。 |
| 404 | `JOB_NOT_FOUND` | 轮询任务不存在或当前账号无权查看。 |
| 429 | `QUEUE_FULL` | GPU 队列已满；等待后重试，但不要在原任务已创建后重复提交。 |
| 500 | `INTERNAL` | 服务端内部错误；保留请求时间和 `jobId`（如有），联系管理员查看日志。 |

## 10. 实际调用前检查清单

- [ ] API 密钥有效，且未被吊销；
- [ ] 目标模型已上线；
- [ ] 已通过 `GET /api/v1/models` 确认模型版本、`inputSchema.curves` 和 `inputSchema.categoricalFields`；
- [ ] 每口井单独放在一个 `wells[]` 元素内；
- [ ] 每行包含深度、`段`、`岩性` 和全部必需曲线；
- [ ] `段`、`岩性` 均为非空文本；
- [ ] 所有曲线值均为有限数值；
- [ ] 深度单位与训练数据一致，并按升序排列；
- [ ] 每口井存在不少于 `inputSchema.window` 个连续递增点；
- [ ] 训练地层组模型只提交目标地层组数据；
- [ ] 已处理 `200`、`202`、`400`、`429` 等响应；
- [ ] 收到 `202` 后使用 `pollUrl` 轮询，不重复创建任务。
