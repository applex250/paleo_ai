import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar } from 'recharts';
import { Activity, Layers, Database, ListChecks, ArrowUpRight, Clock3 } from 'lucide-react';
import { DepthRuler } from '../components/LogMotifs';
import {
  fetchDashboardOverview,
  formatBytes,
  formatRelativeTime,
  formatLoadedTime,
  type DashboardOverview,
} from '../services/dashboard';

const Dashboard: React.FC = () => {
  const [overview, setOverview] = useState<DashboardOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setOverview(await fetchDashboardOverview());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const metrics = overview
    ? [
        ['活跃任务', String(overview.activeJobs), `训练 ${overview.activeTraining} · 预测 ${overview.activePrediction}`, Activity],
        ['数据总量', formatBytes(overview.datasetBytes), `${overview.datasetFileCount} 个文件（单井 ${overview.datasetCountByType.danjing} · 地震 ${overview.datasetCountByType.dizhen} · 切片 ${overview.datasetCountByType.qiepian}）`, Database],
        ['任务总数', String(overview.totalJobs), `训练 ${overview.totalTraining} · 预测 ${overview.totalPrediction} · 近 7 日新增 ${overview.newJobsLast7Days}`, ListChecks],
        ['已上线模型', String(overview.deployedModels), `共 ${overview.totalModels} 个模型版本`, Layers],
      ]
    : null;

  return (
    <div className="space-y-6">
      {/* 页头带：墨黑底 + 图幅网格 + 深度标尺 */}
      <section className="relative overflow-hidden border border-oil-border bg-white oil-log-grid px-8 py-6 flex items-center">
        <DepthRuler className="absolute left-4 top-0 bottom-0" color="rgba(255,184,0,.45)" />
        <div className="absolute top-0 left-0 h-full w-1 bg-[#0066CC]" />
        <div className="relative text-oil-ink pl-6">
          <p className="text-[11px] tracking-[.22em] text-oil-red mb-1.5">FIELD OPERATIONS</p>
          <h1 className="text-2xl font-bold">油气智能作业总览</h1>
          <p className="mt-1.5 text-slate-500 text-xs">统一掌控数据资产、专业标注、模型训练与在线服务。</p>
        </div>
        <div className="relative ml-auto text-right text-xs text-slate-500">
          <span className="inline-flex items-center gap-2 border border-oil-border bg-white/80 px-3 py-1.5"><span className="w-1.5 h-1.5 rounded-full bg-[#33CCCC]" />实时运行中</span>
          <p className="mt-2 oil-num">更新时间：{overview ? formatLoadedTime(overview.loadedAt) : '—'}</p>
        </div>
      </section>

      {error && (
        <section className="oil-surface px-6 py-4 flex items-center justify-between">
          <p className="text-sm text-oil-red">数据加载失败：{error}</p>
          <button onClick={load} className="text-sm text-oil-red font-medium border border-oil-red px-3 py-1.5">重试</button>
        </section>
      )}

      {/* 指标卡 */}
      <section>
        <div className="grid grid-cols-4 gap-5">
          {metrics?.map(([title, value, sub, Icon]) => { const MetricIcon = Icon as React.ComponentType<{ size?: number }>; return (
            <article key={title as string} className="oil-surface px-5 py-4 border-t-2 border-t-oil-border">
              <div className="flex justify-between items-start">
                <div>
                  <p className="text-xs text-stone-500 font-medium">{title as string}</p>
                  <p className="text-2xl font-bold text-oil-ink mt-2 oil-num">{loading && !overview ? '—' : (value as string)}</p>
                  <p className="text-[11px] text-stone-400 mt-1.5">{loading && !overview ? '加载中…' : (sub as string)}</p>
                </div>
                <div className="text-stone-400 bg-[#f5f3f0] p-2 h-fit"><MetricIcon size={18} /></div>
              </div>
            </article>
          ); })}
          {!metrics && (
            <>
              {[Activity, Database, ListChecks, Layers].map((Icon, i) => (
                <article key={i} className="oil-surface px-5 py-4 border-t-2 border-t-oil-border">
                  <div className="flex justify-between items-start">
                    <div>
                      <p className="text-xs text-stone-500 font-medium">…</p>
                      <p className="text-2xl font-bold text-oil-ink mt-2 oil-num">—</p>
                      <p className="text-[11px] text-stone-400 mt-1.5">加载中…</p>
                    </div>
                    <div className="text-stone-400 bg-[#f5f3f0] p-2 h-fit"><Icon size={18} /></div>
                  </div>
                </article>
              ))}
            </>
          )}
        </div>
      </section>

      <section className="grid grid-cols-3 gap-6">
        <article className="oil-surface col-span-2 p-7">
          <div className="flex justify-between items-start mb-6">
            <div><h2 className="oil-section-title">近 7 日任务提交趋势</h2><p className="text-xs text-stone-400 mt-2">训练 / 预测任务按提交日期统计</p></div>
          </div>
          <div className="h-72">
            {overview ? (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={overview.trend7d}>
                  <defs>
                    <linearGradient id="oilTraining" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#FF6600" stopOpacity={.25} />
                      <stop offset="100%" stopColor="#FF6600" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="oilPrediction" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#0066CC" stopOpacity={.25} />
                      <stop offset="100%" stopColor="#0066CC" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#CCCCCC" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#78716c', fontSize: 12 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#78716c', fontSize: 12 }} allowDecimals={false} />
                  <Tooltip contentStyle={{ borderRadius: 8, border: '1px solid #CCCCCC', boxShadow: '0 8px 20px rgba(0,51,153,.12)' }} />
                  <Area type="monotone" dataKey="training" stroke="#FF6600" strokeWidth={3} fill="url(#oilTraining)" name="训练任务" />
                  <Area type="monotone" dataKey="prediction" stroke="#0066CC" strokeWidth={3} fill="url(#oilPrediction)" name="预测任务" />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <p className="text-sm text-stone-400">加载中…</p>
            )}
          </div>
        </article>
        <article className="oil-surface p-7">
          <div className="flex justify-between items-start mb-6">
            <div><h2 className="oil-section-title">任务状态分布</h2><p className="text-xs text-stone-400 mt-2">训练与预测任务当前状态</p></div>
          </div>
          <div className="h-72">
            {overview ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={overview.statusDist}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#CCCCCC" />
                  <XAxis dataKey="label" axisLine={false} tickLine={false} tick={{ fill: '#78716c', fontSize: 11 }} />
                  <YAxis axisLine={false} tickLine={false} tick={{ fill: '#78716c', fontSize: 11 }} allowDecimals={false} />
                  <Tooltip cursor={{ fill: '#EAF3FF' }} contentStyle={{ borderRadius: 8, border: '1px solid #CCCCCC' }} />
                  <Bar dataKey="count" name="任务数" fill="#0066CC" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <p className="text-sm text-stone-400">加载中…</p>
            )}
          </div>
        </article>
      </section>

      <section className="oil-surface p-7">
        <div className="flex justify-between items-center mb-5">
          <div><h2 className="oil-section-title">近期作业动态</h2><p className="text-xs text-stone-400 mt-2">最新提交的训练与预测任务</p></div>
          <Link to="/training" className="text-sm text-oil-red font-medium flex items-center gap-1">查看全部 <ArrowUpRight size={16} /></Link>
        </div>
        {overview ? (
          <div className="grid grid-cols-3 divide-x divide-oil-border">
            {overview.recent.length === 0 && (
              <p className="text-sm text-stone-400 px-5 first:pl-0">暂无任务记录</p>
            )}
            {overview.recent.map((r) => (
              <div key={`${r.kind}-${r.id}`} className="px-5 first:pl-0">
                <p className="text-sm font-bold text-oil-ink truncate">{r.name}</p>
                <p className="text-xs text-stone-500 mt-2 flex gap-1 items-center">
                  <Clock3 size={13} />
                  <span className="whitespace-nowrap">{r.kind === 'training' ? '训练' : '预测'} · {formatRelativeTime(r.createdAt)} · {r.statusLabel}{r.kind === 'training' ? ` · 进度 ${r.progress}%` : ''}</span>
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-sm text-stone-400">加载中…</p>
        )}
      </section>
    </div>
  );
};

export default Dashboard;
