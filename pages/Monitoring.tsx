
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import {
  Activity, AlertTriangle, CheckCircle, Clock, Database, Gauge, RefreshCw, Server, Terminal,
} from 'lucide-react';
import { PageHeader, SecondaryButton, StatusBadge, SurfaceCard } from '../components/ui/OilUI';
import {
  fetchMonitoringOverview, formatDuration, formatUptime, type MonitoringOverview,
} from '../services/ops';
import { formatBytes } from '../services/dashboard';

/** 监控与日志页：真实数据 + 手动刷新。
 *  刷新策略（需求约定）：进入页面加载一次，之后仅在点击「刷新」时重新加载；
 *  不做轮询 / SSE / 定时器，页面顶部展示数据截止时间。 */
const Monitoring: React.FC = () => {
  const [overview, setOverview] = useState<MonitoringOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastRefreshedAt, setLastRefreshedAt] = useState<Date | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setOverview(await fetchMonitoringOverview());
      setLastRefreshedAt(new Date());
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载监控数据失败');
    } finally {
      setLoading(false);
    }
  }, []);

  // 仅进入页面时加载一次；后续由用户手动点击「刷新」
  useEffect(() => {
    load();
  }, [load]);

  const api = overview?.api;
  // 连续 24 小时统一横轴（本地时区，整点对齐）：后端只返回有数据的桶，
  // 这里补齐无数据时段为 0，保证调用量/失败量落在对应横轴位置、时间轴完整。
  const chartData = useMemo(() => {
    const byHour = new Map<number, { calls: number; errors: number; avgLatencyMs: number }>();
    for (const h of api?.hourly ?? []) {
      const key = new Date(h.hourStart).setMinutes(0, 0, 0);
      byHour.set(key, { calls: h.calls, errors: h.errors, avgLatencyMs: h.avgLatencyMs });
    }
    const nowHour = new Date();
    nowHour.setMinutes(0, 0, 0);
    const points: Array<{ label: string; fullLabel: string; calls: number; errors: number; avgLatencyMs: number }> = [];
    for (let i = 23; i >= 0; i--) {
      const d = new Date(nowHour.getTime() - i * 3_600_000);
      const hh = String(d.getHours()).padStart(2, '0');
      const bucket = byHour.get(d.getTime());
      points.push({
        label: `${hh}:00`,
        fullLabel: `${d.getMonth() + 1}/${d.getDate()} ${hh}:00`,
        calls: bucket?.calls ?? 0,
        errors: bucket?.errors ?? 0,
        avgLatencyMs: bucket?.avgLatencyMs ?? 0,
      });
    }
    return points;
  }, [overview]);
  const totals = api?.totals24h;
  const hasApiUsage = (totals?.calls ?? 0) > 0;

  // 日志流：任务事件 + API 调用记录按时间倒序合并
  const logFeed = overview
    ? [
        ...overview.events.map((e) => ({
          at: e.createdAt,
          tag: e.kind === 'training' ? 'TRAIN' : 'PRED',
          text: `[${e.jobName}] ${e.message ?? e.stage ?? ''}`,
          level: 'info' as const,
        })),
        ...(api?.recent ?? []).map((r) => ({
          at: r.createdAt,
          tag: 'API',
          text: `${r.method} ${r.path} → ${r.statusCode}（${r.durationMs}ms${r.modelName ? `，模型 ${r.modelName}` : ''}${r.error ? `，${r.error}` : ''}）`,
          level: (r.statusCode >= 400 ? 'warn' : 'info') as 'warn' | 'info',
        })),
      ]
        .sort((a, b) => (a.at < b.at ? 1 : -1))
        .slice(0, 80)
    : [];

  const healthOk = overview ? overview.system.eventLoopLagMs < 200 : true;

  return (
    <div className="space-y-6">
      <PageHeader
        title="监控与日志"
        subtitle="系统健康、任务队列与对外 API 使用情况；数据在进入页面与手动刷新时更新，不实时推送。"
        actions={
          <div className="flex items-center gap-3">
            {lastRefreshedAt && (
              <span className="text-xs text-slate-400 flex items-center gap-1">
                <Clock size={13} />最后刷新 {lastRefreshedAt.toLocaleTimeString()}
              </span>
            )}
            <SecondaryButton icon={RefreshCw} onClick={load} disabled={loading}>
              {loading ? '刷新中…' : '刷新'}
            </SecondaryButton>
          </div>
        }
      />

      {error && (
        <div className="border-l-4 border-red-600 bg-red-50 px-4 py-3 text-sm text-red-700 flex items-center gap-2">
          <AlertTriangle size={16} />{error}
        </div>
      )}

      {/* 状态横幅：按真实指标推导 */}
      <div className="oil-surface border-l-4 border-l-oil-gold p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className={`p-2 ${healthOk ? 'bg-oil-gold-soft text-oil-ink' : 'bg-red-100 text-red-700'}`}>
            {healthOk ? <CheckCircle size={22} /> : <AlertTriangle size={22} />}
          </div>
          <div>
            <h3 className="font-bold text-oil-ink">{healthOk ? '系统运行正常' : '系统繁忙'}</h3>
            <p className="text-sm text-stone-500 oil-num">
              事件循环延迟 {overview ? `${overview.system.eventLoopLagMs.toFixed(1)} ms` : '—'}
              {' · '}运行时长 {overview ? formatUptime(overview.system.uptimeSeconds) : '—'}
              {' · '}上传并发 {overview?.system.uploadConcurrency ?? '—'}
            </p>
          </div>
        </div>
        <div className="text-right">
          <p className="text-xs text-stone-400 font-medium">对外 API 近 24h</p>
          <p className="text-xl font-bold text-oil-ink oil-num">
            {totals ? `${totals.calls} 次调用` : '—'}
            {totals && totals.errors > 0 ? <span className="text-sm text-red-600 ml-2">错误率 {(totals.errorRate * 100).toFixed(1)}%</span> : null}
          </p>
        </div>
      </div>

      {/* 指标卡 */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { icon: Server, label: '训练队列', value: overview ? `${overview.queues.training.active} 进行 · ${overview.queues.training.queued} 排队` : '—', sub: overview ? `24h 新增 ${overview.jobs.training.created24h}` : '' },
          { icon: Activity, label: '推理队列', value: overview ? `${overview.queues.prediction.active} 进行 · ${overview.queues.prediction.queued} 排队` : '—', sub: overview ? `24h 新增 ${overview.jobs.prediction.created24h}` : '' },
          { icon: Gauge, label: '任务平均耗时', value: overview ? `训练 ${formatDuration(overview.jobs.training.avgDurationMs)}` : '—', sub: overview ? `推理 ${formatDuration(overview.jobs.prediction.avgDurationMs)}` : '' },
          { icon: Database, label: '磁盘占用', value: overview ? formatBytes(overview.system.diskBytes.data) : '—', sub: overview ? `快照 ${formatBytes(overview.system.diskBytes.mlSnapshots)} · 预检缓存 ${formatBytes(overview.system.diskBytes.preflightCache)}` : '' },
        ].map((card) => (
          <div key={card.label} className="oil-surface p-4">
            <div className="flex items-center gap-2 text-slate-500 text-xs font-medium">
              <card.icon size={14} className="text-oil-red" />{card.label}
            </div>
            <p className="oil-num font-bold text-slate-800 mt-2 text-sm">{card.value}</p>
            {card.sub && <p className="oil-num text-[11px] text-slate-400 mt-1">{card.sub}</p>}
          </div>
        ))}
      </div>

      {/* API 使用图表（连续 24 小时横轴，样式对齐「作业总览」任务提交趋势曲线） */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <SurfaceCard>
          <div className="flex justify-between items-start mb-6">
            <div>
              <h2 className="oil-section-title">对外 API 调用量（近 24 小时）</h2>
              <p className="text-xs text-stone-400 mt-2">调用量 / 失败量按小时统计（本地时间）</p>
            </div>
          </div>
          <div className="h-64">
            {!hasApiUsage ? (
              <div className="h-full flex flex-col items-center justify-center text-slate-400 text-sm">
                <Terminal size={28} className="mb-3" />
                暂无 API 调用记录；外部系统调用 /api/v1 后此处出现用量曲线。
              </div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData}>
                  <defs>
                    <linearGradient id="apiCallsGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#f40404" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="#f40404" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="apiErrorsGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#ffb800" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="#ffb800" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={28} tick={{ fill: '#78716c', fontSize: 12 }} />
                  <YAxis axisLine={false} tickLine={false} allowDecimals={false} tick={{ fill: '#78716c', fontSize: 12 }} />
                  <Tooltip
                    labelFormatter={(label, payload) => {
                      const point = payload?.[0]?.payload as { fullLabel?: string } | undefined;
                      return point?.fullLabel ?? String(label);
                    }}
                    contentStyle={{ borderRadius: 0, border: '1px solid #e7e2dc', boxShadow: '0 8px 20px rgba(0,0,0,.1)' }}
                  />
                  <Area type="monotone" dataKey="calls" stroke="#f40404" strokeWidth={3} fill="url(#apiCallsGrad)" name="调用量" />
                  <Area type="monotone" dataKey="errors" stroke="#ffb800" strokeWidth={3} fill="url(#apiErrorsGrad)" name="失败量" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </SurfaceCard>
        <SurfaceCard>
          <div className="flex justify-between items-start mb-6">
            <div>
              <h2 className="oil-section-title">对外 API 平均延迟（ms）</h2>
              <p className="text-xs text-stone-400 mt-2">每小时请求平均耗时（本地时间）</p>
            </div>
          </div>
          <div className="h-64">
            {!hasApiUsage ? (
              <div className="h-full flex flex-col items-center justify-center text-slate-400 text-sm">暂无数据</div>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData}>
                  <defs>
                    <linearGradient id="apiLatencyGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#ffb800" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="#ffb800" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={28} tick={{ fill: '#78716c', fontSize: 12 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#78716c', fontSize: 12 }} />
                  <Tooltip
                    labelFormatter={(label, payload) => {
                      const point = payload?.[0]?.payload as { fullLabel?: string } | undefined;
                      return point?.fullLabel ?? String(label);
                    }}
                    contentStyle={{ borderRadius: 0, border: '1px solid #e7e2dc', boxShadow: '0 8px 20px rgba(0,0,0,.1)' }}
                  />
                  <Area type="monotone" dataKey="avgLatencyMs" stroke="#ffb800" strokeWidth={3} fill="url(#apiLatencyGrad)" name="平均延迟 (ms)" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </SurfaceCard>
      </div>

      {/* API 使用情况明细 */}
      <SurfaceCard
        title="API 使用情况"
        description="按模型 / 密钥聚合的调用统计与最近调用明细；密钥明细仅管理员可见。"
        padded={false}
      >
        <div className="grid grid-cols-1 lg:grid-cols-2 divide-y lg:divide-y-0 lg:divide-x divide-oil-border">
          <div className="p-6">
            <h3 className="text-sm font-bold text-slate-700 mb-3">按模型（累计）</h3>
            <div className="overflow-x-auto border border-oil-border">
              <table className="w-full text-xs">
                <thead><tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50"><th className="px-3 py-2 font-medium">模型</th><th className="px-3 py-2 font-medium">版本 ID</th><th className="px-3 py-2 font-medium text-right">调用次数</th></tr></thead>
                <tbody>
                  {(api?.perModel ?? []).length === 0 ? (
                    <tr><td colSpan={3} className="px-3 py-5 text-center text-slate-400">暂无调用</td></tr>
                  ) : api!.perModel.map((m) => (
                    <tr key={m.modelVersionId} className="border-b border-slate-100 last:border-b-0">
                      <td className="px-3 py-2 font-medium">{m.name ?? '（已删除模型）'}</td>
                      <td className="px-3 py-2 font-mono">{m.modelVersionId.slice(0, 13)}…</td>
                      <td className="px-3 py-2 oil-num text-right">{m.calls}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div className="p-6">
            <h3 className="text-sm font-bold text-slate-700 mb-3">
              按密钥（累计）{api && !api.admin && <span className="ml-2 text-xs font-normal text-slate-400">密钥明细仅管理员可见</span>}
            </h3>
            <div className="overflow-x-auto border border-oil-border">
              <table className="w-full text-xs">
                <thead><tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50"><th className="px-3 py-2 font-medium">密钥</th><th className="px-3 py-2 font-medium">最近使用</th><th className="px-3 py-2 font-medium text-right">调用次数</th></tr></thead>
                <tbody>
                  {(api?.perKey ?? []).length === 0 ? (
                    <tr><td colSpan={3} className="px-3 py-5 text-center text-slate-400">{api && !api.admin ? '需要管理员权限' : '暂无调用'}</td></tr>
                  ) : api!.perKey.map((k) => (
                    <tr key={k.id} className="border-b border-slate-100 last:border-b-0">
                      <td className="px-3 py-2 font-medium whitespace-nowrap">
                        {k.name}
                        {k.revokedAt ? <StatusBadge tone="danger" className="ml-2">已吊销</StatusBadge> : null}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : '—'}</td>
                      <td className="px-3 py-2 oil-num text-right">{k.calls}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div className="p-6 border-t border-oil-border">
          <h3 className="text-sm font-bold text-slate-700 mb-3">最近 API 调用（最新 50 条）</h3>
          <div className="overflow-x-auto border border-oil-border">
            <table className="w-full text-xs">
              <thead><tr className="text-left text-slate-400 border-b border-oil-border bg-stone-50">
                <th className="px-3 py-2 font-medium">时间</th>
                <th className="px-3 py-2 font-medium">调用方</th>
                <th className="px-3 py-2 font-medium">请求</th>
                <th className="px-3 py-2 font-medium">状态</th>
                <th className="px-3 py-2 font-medium text-right">耗时</th>
                <th className="px-3 py-2 font-medium">模型</th>
              </tr></thead>
              <tbody>
                {(api?.recent ?? []).length === 0 ? (
                  <tr><td colSpan={6} className="px-3 py-5 text-center text-slate-400">暂无调用记录</td></tr>
                ) : api!.recent.map((r) => (
                  <tr key={r.id} className="border-b border-slate-100 last:border-b-0">
                    <td className="px-3 py-2 whitespace-nowrap">{new Date(r.createdAt).toLocaleString()}</td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.keyName ?? (r.authType === 'session' ? '页面测试（会话）' : r.authType === 'none' ? '未认证' : 'API 密钥')}</td>
                    <td className="px-3 py-2 font-mono whitespace-nowrap">{r.method} {r.path}</td>
                    <td className="px-3 py-2 whitespace-nowrap">
                      <span className={r.statusCode >= 400 ? 'text-red-600 font-medium' : 'text-emerald-700'}>{r.statusCode}</span>
                    </td>
                    <td className="px-3 py-2 oil-num text-right whitespace-nowrap">{r.durationMs} ms</td>
                    <td className="px-3 py-2 whitespace-nowrap">{r.modelName ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </SurfaceCard>

      {/* 系统日志流：任务事件 + API 调用合并回放 */}
      <div className="oil-terminal overflow-hidden">
        <div className="px-6 py-4 border-b border-[#35332f] flex justify-between items-center">
          <h3 className="font-bold text-white">系统日志流</h3>
          <span className="text-xs text-stone-500">
            数据截至 {overview ? new Date(overview.generatedAt).toLocaleTimeString() : '—'}，点击右上角「刷新」获取最新
          </span>
        </div>
        <div className="p-4 text-xs space-y-2 h-64 overflow-y-auto">
          {logFeed.length === 0 ? (
            <p className="text-stone-600">{loading ? '加载中…' : '暂无日志记录'}</p>
          ) : logFeed.map((item, i) => (
            <p key={`${item.at}-${i}`}>
              <span className="term-time">[{new Date(item.at).toLocaleString()}]</span>{' '}
              <span className={item.level === 'warn' ? 'text-yellow-400' : 'term-info'}>[{item.tag}]</span>{' '}
              {item.text}
            </p>
          ))}
        </div>
      </div>
    </div>
  );
};

export default Monitoring;
