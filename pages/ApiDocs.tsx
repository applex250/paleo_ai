
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, BookOpen, Check, Copy, KeyRound, Server, ShieldCheck } from 'lucide-react';
import { PageHeader, SecondaryButton, StatusBadge, SurfaceCard } from '../components/ui/OilUI';
import { fetchModels, type RegisteredModel } from '../services/ml';

/** 代码块 + 复制按钮 */
const CodeBlock: React.FC<{ code: string; language?: string }> = ({ code, language }) => {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* 剪贴板不可用时手动选择 */
    }
  };
  return (
    <div className="relative border border-[#35332f] bg-[#1d1c1a]">
      <div className="flex items-center justify-between px-4 py-2 border-b border-[#35332f]">
        <span className="text-[10px] tracking-[.14em] text-stone-500 uppercase">{language ?? 'text'}</span>
        <button type="button" onClick={copy} className="flex items-center gap-1 text-xs text-stone-400 hover:text-oil-gold" aria-label="复制代码">
          {copied ? <Check size={13} className="text-emerald-400" /> : <Copy size={13} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <pre className="p-4 overflow-x-auto text-xs leading-5 text-stone-200 font-mono whitespace-pre">{code}</pre>
    </div>
  );
};

/** 参数表 */
const ParamTable: React.FC<{ rows: Array<[string, string, string, string]> }> = ({ rows }) => (
  <div className="overflow-x-auto border border-oil-border">
    <table className="w-full text-xs">
      <thead>
        <tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
          <th className="px-3 py-2 font-medium">参数</th>
          <th className="px-3 py-2 font-medium">类型</th>
          <th className="px-3 py-2 font-medium">必填</th>
          <th className="px-3 py-2 font-medium">说明</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, type, required, desc]) => (
          <tr key={name} className="border-b border-slate-100 last:border-b-0">
            <td className="px-3 py-2 font-mono whitespace-nowrap">{name}</td>
            <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{type}</td>
            <td className="px-3 py-2 whitespace-nowrap">{required}</td>
            <td className="px-3 py-2 text-slate-600">{desc}</td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/** 状态码总览表：一张表覆盖全部 HTTP 状态码（成功 + 错误） */
const StatusTable: React.FC = () => (
  <div className="overflow-x-auto border border-oil-border">
    <table className="w-full text-xs">
      <thead>
        <tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
          <th className="px-3 py-2 font-medium">状态码</th>
          <th className="px-3 py-2 font-medium">含义</th>
          <th className="px-3 py-2 font-medium">触发场景与处理建议</th>
        </tr>
      </thead>
      <tbody>
        {([
          ['200 OK', '成功', [
            'POST /predict：推理在 waitTimeoutSeconds 内完成，响应含 model / summary / predictions；',
            'GET /predictions/{jobId}：任务已达终态，completed 返回完整结果（failed / canceled 时附带 error）。',
          ]],
          ['202 Accepted', '已受理，处理中', [
            '任务已创建并进入推理队列，但未在等待期内完成；响应含 jobId / status / progress / pollUrl / pollAfterMs。',
            '这不是错误：任务会在服务端继续执行，请按 pollAfterMs 间隔轮询 pollUrl 直到 completed / failed / canceled，勿重复提交相同数据（避免占用队列配额）。',
          ]],
          ['400 INVALID_INPUT', '请求校验失败', 'wells / rows 数据不合法：缺少深度、段、岩性或模型要求的曲线列，分类字段为空、曲线非数值、连续递增深度点不足窗口、井数或行数超上限等；error 字段给出具体井名与行号'],
          ['401 UNAUTHENTICATED / INVALID_API_KEY', '未认证', '未携带 API 密钥或登录会话，或密钥格式无效；检查请求头 X-API-Key'],
          ['403 REVOKED_API_KEY / MODEL_FORBIDDEN', '无权访问', '密钥已被删除；或无权调用目标模型（非本人创建且非管理员）'],
          ['404 MODEL_NOT_FOUND / JOB_NOT_FOUND', '资源不存在', '模型不存在或未上线（modelVersionId 传 latest 且无任何已上线模型时同样 404）；或轮询的任务不存在 / 无权查看'],
          ['429 QUEUE_FULL', '队列已满', '推理队列达到容量上限（与平台训练 / 批量推理共享：每用户 4、全局 16 个活跃任务）；稍后重试，或等待已有任务结束'],
          ['500 INTERNAL', '服务端内部异常', '非调用方数据问题：请稍后重试；若持续出现请联系平台管理员（后端日志记录了具体原因）'],
        ] as Array<[string, string, string | string[]]>).map(([code, name, desc]) => {
          const isError = !code.startsWith('2');
          return (
            <tr key={code} className="border-b border-slate-100 last:border-b-0 align-top">
              <td className={`px-3 py-2 font-mono whitespace-nowrap font-medium ${isError ? 'text-red-700' : 'text-emerald-700'}`}>{code}</td>
              <td className="px-3 py-2 whitespace-nowrap">{name}</td>
              <td className="px-3 py-2 text-slate-600">
                {Array.isArray(desc) ? (
                  <ul className="list-disc pl-4 space-y-1">
                    {desc.map((d, i) => <li key={i}>{d}</li>)}
                  </ul>
                ) : desc}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  </div>
);

/** 接口文档页：指导外部调用方正确使用 /api/v1 对外推理服务。 */
const ApiDocs: React.FC = () => {
  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [loaded, setLoaded] = useState(false);
  const baseUrl = `${window.location.origin}/api/v1`;

  useEffect(() => {
    fetchModels({ deployed: 1, limit: 100 })
      .then((res) => setModels(res.models ?? []))
      .catch(() => setModels([]))
      .finally(() => setLoaded(true));
  }, []);

  const sampleModel = models[0];
  const sampleCurves = sampleModel && Array.isArray(sampleModel.manifest?.config?.num_feats)
    ? (sampleModel.manifest.config.num_feats as string[])
    : ['GR', 'RT'];

  return (
    <div className="space-y-6">
      <PageHeader
        title="接口文档"
        subtitle="对外推理 API 2.0 使用说明：深度、段、岩性与测井曲线输入合同、响应结构和错误码。"
      />

      {/* 概览 */}
      <SurfaceCard title="快速开始" description="三步完成一次推理调用：获取密钥 → 查模型 ID → 提交数据。">
        <div className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-px bg-oil-border border border-oil-border">
            {[
              ['Base URL', baseUrl],
              ['认证方式', 'X-API-Key: ak_…（或 Authorization: Bearer ak_…）'],
              ['可调用范围', '仅「已上线」模型；新模型上线后立即可调'],
            ].map(([label, value]) => (
              <div key={label} className="bg-white p-3">
                <p className="text-[10px] uppercase tracking-wider text-slate-400">{label}</p>
                <p className="font-mono text-xs font-medium mt-1 text-oil-ink break-all">{value}</p>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <span className="flex items-center gap-2 text-slate-600">
              <KeyRound size={15} className="text-oil-red" />
              密钥在 <Link to="/serving" className="text-oil-red underline underline-offset-2">推理服务 → 对外推理 API</Link> 页生成，可随时复制；删除后立即失效。
            </span>
            <span className="flex items-center gap-2 text-slate-600">
              <ShieldCheck size={15} className="text-oil-gold" />
              普通成员的密钥只能调用本人训练的模型；管理员密钥可调用全部已上线模型
            </span>
          </div>
        </div>
      </SurfaceCard>

      {/* 当前可调用模型 */}
      <SurfaceCard
        title="当前已上线模型"
        description="以下模型的 ID 可直接用于 predict 请求的 modelVersionId 字段。"
        headerExtra={<StatusBadge tone="success">{models.length} 个可调用</StatusBadge>}
      >
        <div className="overflow-x-auto border border-oil-border">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
                <th className="px-3 py-2 font-medium">模型版本 ID（modelVersionId）</th>
                <th className="px-3 py-2 font-medium">名称</th>
                <th className="px-3 py-2 font-medium">算法</th>
                <th className="px-3 py-2 font-medium">需要提交的输入字段</th>
                <th className="px-3 py-2 font-medium">推理范围</th>
                <th className="px-3 py-2 font-medium">窗口</th>
              </tr>
            </thead>
            <tbody>
              {!loaded ? (
                <tr><td colSpan={6} className="px-3 py-5 text-center text-slate-400">加载中…</td></tr>
              ) : models.length === 0 ? (
                <tr><td colSpan={6} className="px-3 py-5 text-center text-slate-400">暂无已上线模型；训练完成后在「模型注册与版本」页上线即可。</td></tr>
              ) : models.map((m) => (
                <tr key={m.id} className="border-b border-slate-100 last:border-b-0">
                  <td className="px-3 py-2 font-mono break-all">{m.id}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{m.name} · {m.version}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{m.modelName}</td>
                  <td className="px-3 py-2 font-mono whitespace-nowrap">深度、段、岩性、{Array.isArray(m.manifest?.config?.num_feats) ? (m.manifest.config.num_feats as string[]).join('、') : '—'}</td>
                  <td className="px-3 py-2 whitespace-nowrap">{m.manifest?.trainingScope?.name || '历史全井'}</td>
                  <td className="px-3 py-2 oil-num">{Number(m.manifest?.config?.window ?? 0) || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </SurfaceCard>

      {/* GET /models */}
      <SurfaceCard title="获取可调用模型列表" description="GET /models — 返回当前账号可调用的全部已上线模型及其输入要求。">
        <div className="space-y-3">
          <CodeBlock language="bash" code={`curl -H "X-API-Key: ak_你的密钥" ${baseUrl}/models`} />
          <CodeBlock language="json" code={`{
  "total": 1,
  "models": [
    {
      "id": "3f2a…（模型版本 ID，调用 predict 时使用）",
      "name": "沙一组微相识别",
      "version": "v20260821103000",
      "algorithm": "cnnlstm",
      "inputSchema": {
        "formationGroup": "沙一组",
        "curves": ["GR", "RT"],
        "categoricalFields": ["段", "岩性"],
        "window": 17,
        "labels": ["浊流砂岩", "分流河道", …]
      },
      "metrics": { "meanAccuracy": 0.912, "meanMacroF1": 0.884 },
      "createdAt": "2026-08-20T10:30:00.000Z"
    }
  ]
}`} />
        </div>
      </SurfaceCard>

      {/* POST /predict */}
      <SurfaceCard title="执行推理" description="POST /predict — 提交单井测井数据，同步等待结果；超时返回 202 与轮询地址。">
        <div className="space-y-4">
          <ParamTable
            rows={[
              ['modelVersionId', 'string', '否', '目标模型版本 ID；缺省或传 "latest" 表示最新上线的模型'],
              ['waitTimeoutSeconds', 'number', '否', '同步等待秒数，1–120，默认 30；超时未完成返回 202'],
              ['wells', 'array', '是', '单井数组，最多 50 口；每口一个工作簿'],
              ['wells[].wellName', 'string', '否', '井名（用于结果区分），缺省为 well-1、well-2…'],
              ['wells[].rows', 'array', '是', '深度点数组；每行必须包含深度、段、岩性，以及模型 inputSchema.curves 列出的全部数值曲线'],
              ['wells[].rows[].深度', 'number', '是', '支持 深度 / depth / DEPTH；必须为有限数值'],
              ['wells[].rows[].段', 'string', '是', '支持 段 / segment / member；非空文本，最长 128 字符，不能省略'],
              ['wells[].rows[].岩性', 'string', '是', '支持 岩性 / lithology / lith；非空文本，最长 128 字符，不能省略'],
              ['wells[].rows[].曲线列', 'number', '是', '字段名必须与目标模型 inputSchema.curves 完全一致，值必须为有限数值'],
              ['输入范围', '—', '—', '模型绑定地层组时，只提交 inputSchema.formationGroup 对应层段；服务端不会替调用方筛选'],
            ]}
          />
          <CodeBlock language="bash" code={`curl -X POST ${baseUrl}/predict \\
  -H "X-API-Key: ak_你的密钥" \\
  -H "Content-Type: application/json" \\
  -d '{
    "modelVersionId": "3f2a…（可省略，默认最新上线模型）",
    "waitTimeoutSeconds": 30,
    "wells": [
      {
        "wellName": "W-101",
        "rows": [
          { "深度": 2310.000, "段": "沙一段", "岩性": "细砂岩", "${sampleCurves[0]}": 85.2, "${sampleCurves[1] ?? 'RT'}": 12.3 },
          { "深度": 2310.125, "段": "沙一段", "岩性": "细砂岩", "${sampleCurves[0]}": 86.1, "${sampleCurves[1] ?? 'RT'}": 12.5 }
        ]
      }
    ]
  }'`} />
          <div className="border-l-4 border-oil-gold bg-amber-50 px-4 py-3 text-xs text-slate-600 space-y-1.5">
            <p className="font-semibold text-slate-700">API 2.0 输入要求</p>
            <p>每个深度点都必须包含 <code className="font-mono">深度</code>、<code className="font-mono">段</code>、<code className="font-mono">岩性</code> 和模型要求的全部数值曲线。段、岩性是模型输入特征，不是可选备注。</p>
            <p>缺少或留空段/岩性会返回 <code className="font-mono">400 INVALID_INPUT</code>；服务端不会静默补成「未知」，也不会丢弃这两个字段。</p>
          </div>
          <p className="text-xs text-slate-500">
            示例中仅展示 2 个深度点；实际调用请提交连续完整井段，且每口井的连续递增深度点数须不小于模型窗口（inputSchema.window）。
          </p>
          <div>
            <h4 className="text-sm font-bold text-slate-700 mb-2">200 响应（等待期内完成）</h4>
            <CodeBlock language="json" code={`{
  "jobId": "9c1d…",
  "status": "completed",
  "model": { "id": "3f2a…", "name": "沙一组微相识别", "version": "v…", "algorithm": "cnnlstm" },
  "summary": {
    "wellCount": 1, "rowCount": 4800, "meanConfidence": 0.8741,
    "formationGroup": "沙一组",
    "classCounts": { "浊流砂岩": 2100, "分流河道": 1700 },
    "perWell": [{ "wellName": "W-101", "rowCount": 4800, "meanConfidence": 0.8741 }]
  },
  "predictions": [
    { "wellName": "W-101", "depth": 2310.0, "label": "浊流砂岩", "confidence": 0.9312 },
    { "wellName": "W-101", "depth": 2310.125, "label": "浊流砂岩", "confidence": 0.9287 }
  ]
}`} />
          </div>
          <div>
            <h4 className="text-sm font-bold text-slate-700 mb-2">202 响应（超时未完成，转为轮询）</h4>
            <CodeBlock language="json" code={`{
  "jobId": "9c1d…",
  "status": "predicting",
  "progress": 45,
  "pollAfterMs": 2000,
  "pollUrl": "/api/v1/predictions/9c1d…",
  "message": "推理仍在进行，请稍后轮询 pollUrl 获取结果"
}`} />
            <p className="text-xs text-slate-500 mt-2">202 表示任务已受理、仍在推理队列 / 执行中——不是错误，轮询 pollUrl 即可获取最终结果。全部状态码说明见下方「状态码说明」。</p>
          </div>
        </div>
      </SurfaceCard>

      {/* 状态码总览 */}
      <SurfaceCard
        title="状态码说明"
        description="全部 HTTP 状态码（成功与错误）的触发场景与处理建议，一张表速查。"
      >
        <StatusTable />
      </SurfaceCard>

      {/* GET /predictions/:id */}
      <SurfaceCard title="查询推理结果" description="GET /predictions/{jobId} — 202 场景下轮询任务状态；完成后返回与 200 相同的结果结构。">
        <div className="space-y-3">
          <CodeBlock language="bash" code={`curl -H "X-API-Key: ak_你的密钥" ${baseUrl}/predictions/9c1d…`} />
          <CodeBlock language="json" code={`{
  "jobId": "9c1d…",
  "status": "predicting",     // queued / preprocessing / predicting / completed / failed / canceled
  "progress": 45,
  "latestMessage": "使用 cnnlstm 执行批量推理"
}

// status=completed 后返回与 POST /predict 的 200 相同结构（含 summary 与 predictions）
// status=failed 时附带 error 字段说明失败原因`} />
        </div>
      </SurfaceCard>

      {/* 调用示例 */}
      <SurfaceCard title="完整调用示例" description="以 Python 为例：读取 CSV 测井数据 → 调用推理 → 导出预测结果。">
        <div className="space-y-4">
          <CodeBlock language="python" code={`import csv, json, time, urllib.request

BASE = "${baseUrl}"                      # 平台地址 + /api/v1
KEY = "ak_你的密钥"                        # 推理服务页生成
MODEL_ID = None                            # None = 最新上线模型；也可填模型版本 ID
CURVES = ${JSON.stringify(sampleCurves)}        # 必须与目标模型 inputSchema.curves 一致

def load_wells(path):
    rows = []
    with open(path, newline="", encoding="utf-8-sig") as f:
        for r in csv.DictReader(f):
            row = {
                "深度": float(r["深度"]),
                "段": r["段"].strip(),
                "岩性": r["岩性"].strip(),
            }
            for curve in CURVES:
                row[curve] = float(r[curve])
            rows.append(row)
    return rows

def predict(well_name, rows):
    body = json.dumps({
        "modelVersionId": MODEL_ID or "latest",
        "waitTimeoutSeconds": 30,
        "wells": [{"wellName": well_name, "rows": rows}],
    }).encode()
    req = urllib.request.Request(
        f"{BASE}/predict", data=body,
        headers={"X-API-Key": KEY, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req) as resp:
        result = json.loads(resp.read())
    # 202：任务仍在进行，按 pollUrl 轮询
    while result.get("status") not in ("completed", "failed", "canceled"):
        time.sleep(result.get("pollAfterMs", 2000) / 1000)
        with urllib.request.urlopen(urllib.request.Request(
            f"{BASE}{result['pollUrl']}", headers={"X-API-Key": KEY},
        )) as resp:
            result = json.loads(resp.read())
    if result["status"] != "completed":
        raise RuntimeError(result.get("error", "推理失败"))
    return result

if __name__ == "__main__":
    result = predict("W-101", load_wells("input_curves.csv"))
    print("平均置信度:", result["summary"]["meanConfidence"])
    with open("predictions.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=["wellName", "depth", "label", "confidence"])
        w.writeheader()
        w.writerows(result["predictions"])`} />
          <CodeBlock language="javascript" code={`// Node.js 18+
const BASE = "${baseUrl}";
const res = await fetch(\`\${BASE}/predict\`, {
  method: "POST",
  headers: { "X-API-Key": "ak_你的密钥", "Content-Type": "application/json" },
  body: JSON.stringify({
    modelVersionId: "latest",
    wells: [{ wellName: "W-101", rows: [
      { 深度: 2310.0, 段: "沙一段", 岩性: "细砂岩", GR: 85.2, RT: 12.3 },
      { 深度: 2310.125, 段: "沙一段", 岩性: "细砂岩", GR: 86.1, RT: 12.5 },
      // …完整井段
    ]}],
  }),
});
const result = await res.json();
console.log(result.predictions?.slice(0, 5) ?? result);`} />
        </div>
      </SurfaceCard>

      {/* 注意事项 */}
      <SurfaceCard title="调用注意事项">
        <ul className="space-y-2.5 text-sm text-slate-600 list-disc pl-5">
          <li>数据要求：每口井的行须包含 <code className="font-mono text-xs">深度</code>（或 <code className="font-mono text-xs">depth</code>）、<code className="font-mono text-xs">段</code>、<code className="font-mono text-xs">岩性</code> 以及模型 <code className="font-mono text-xs">inputSchema.curves</code> 列出的全部曲线；段/岩性为非空文本，曲线值为数值。深度应按井段连续采样，连续递增深度点数不小于 <code className="font-mono text-xs">window</code>，否则返回 400。</li>
          <li>范围语义：模型绑定训练地层组（inputSchema.formationGroup）时，提交的数据将被视作该地层组井段处理——请只提交目标层段的深度行。</li>
          <li>超时语义：<code className="font-mono text-xs">waitTimeoutSeconds</code> 只控制本次 HTTP 请求的等待时长；超时后任务仍会在服务端继续执行，凭返回的 <code className="font-mono text-xs">jobId</code> 轮询即可，请勿重复提交相同数据。</li>
          <li>并发限制：对外推理与平台训练/批量推理共享 GPU 队列（每用户 4 个活跃任务、全局 16 个），队列满时返回 429。</li>
          <li>模型生命周期：仅在「模型注册与版本」页处于<b>已上线</b>状态的模型可被调用；模型下线或删除后调用将返回 404。新训练模型上线后立即可调，无需重启服务。</li>
          <li>调用留痕：每次调用（含失败请求）都会记录在「监控与日志」页的 API 使用情况中，用于用量审计。</li>
        </ul>
      </SurfaceCard>
    </div>
  );
};

export default ApiDocs;
