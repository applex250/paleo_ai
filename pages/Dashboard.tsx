import React from 'react';
import { AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar } from 'recharts';
import { Activity, Layers, Cpu, Database, ArrowUpRight, Clock3 } from 'lucide-react';

const data = [
  { name: '周一', tasks: 40, gpu: 24 }, { name: '周二', tasks: 30, gpu: 43 }, { name: '周三', tasks: 20, gpu: 78 },
  { name: '周四', tasks: 27, gpu: 67 }, { name: '周五', tasks: 18, gpu: 48 }, { name: '周六', tasks: 23, gpu: 53 }, { name: '周日', tasks: 34, gpu: 64 },
];

const metrics = [
  ['活跃任务', '12', '较昨日 +2', Activity], ['数据总量', '45 TB', '128 个数据集', Database],
  ['GPU 利用率', '87%', '14 / 16 节点在线', Cpu], ['已上线模型', '8', '日均推理 120 万次', Layers],
];

const Dashboard: React.FC = () => (
  <div className="space-y-8">
    <section className="relative overflow-hidden min-h-[250px] flex items-end p-9 bg-[#282828] bg-cover bg-center" style={{ backgroundImage: "linear-gradient(90deg, rgba(23,23,23,.93) 8%, rgba(23,23,23,.56) 62%, rgba(23,23,23,.25)), url('/oil-assets/hero-platform.jpg')" }}>
      <div className="absolute top-0 left-0 h-full w-1.5 bg-[#ffb800]" />
      <div className="relative text-white"><p className="text-xs tracking-[.22em] text-[#ffb800] mb-3">OPERATION OVERVIEW</p><h1 className="text-4xl font-bold">油气智能作业总览</h1><p className="mt-3 text-stone-200 text-sm">统一掌控数据资产、智能标注、模型训练与在线服务。</p></div>
      <div className="relative ml-auto self-start text-right text-xs text-stone-300"><span className="inline-flex items-center gap-2 bg-black/35 px-3 py-2 border border-white/20"><span className="w-2 h-2 rounded-full bg-[#ffb800] animate-pulse" />实时运行中</span><p className="mt-3">更新时间：刚刚</p></div>
    </section>

    <section className="grid grid-cols-4 gap-5">
      {metrics.map(([title, value, sub, Icon]) => { const MetricIcon = Icon as React.ComponentType<{ size?: number }>; return <article key={title as string} className="oil-surface p-6 relative overflow-hidden group"><div className="absolute top-0 left-0 w-full h-1 bg-[#f40404] group-hover:bg-[#ffb800]" /><div className="flex justify-between"><div><p className="text-sm text-stone-500 font-medium">{title as string}</p><p className="text-3xl font-bold text-[#282828] mt-3">{value as string}</p><p className="text-xs text-stone-400 mt-2">{sub as string}</p></div><div className="text-[#f40404] bg-red-50 p-3 h-fit"><MetricIcon size={22} /></div></div></article>; })}
    </section>

    <section className="grid grid-cols-3 gap-6">
      <article className="oil-surface col-span-2 p-7"><div className="flex justify-between items-start mb-6"><div><h2 className="oil-section-title">集群资源使用趋势</h2><p className="text-xs text-stone-400 mt-2">近 7 日 GPU 计算资源负载</p></div><span className="text-xs px-2 py-1 bg-[#fff0f0] text-[#f40404]">GPU Utilization</span></div><div className="h-72"><ResponsiveContainer width="100%" height="100%"><AreaChart data={data}><defs><linearGradient id="oilGpu" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#f40404" stopOpacity={.25}/><stop offset="100%" stopColor="#f40404" stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc"/><XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill:'#78716c', fontSize:12 }}/><YAxis axisLine={false} tickLine={false} tick={{ fill:'#78716c', fontSize:12 }}/><Tooltip contentStyle={{ borderRadius:0, border:'1px solid #e7e2dc', boxShadow:'0 8px 20px rgba(0,0,0,.1)' }}/><Area type="monotone" dataKey="gpu" stroke="#f40404" strokeWidth={3} fill="url(#oilGpu)" name="GPU 使用率" /></AreaChart></ResponsiveContainer></div></article>
      <article className="oil-surface p-7"><div className="flex justify-between items-start mb-6"><div><h2 className="oil-section-title">任务分布</h2><p className="text-xs text-stone-400 mt-2">近 7 日提交任务</p></div></div><div className="h-72"><ResponsiveContainer width="100%" height="100%"><BarChart data={data}><CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc"/><XAxis dataKey="name" axisLine={false} tickLine={false} tick={{ fill:'#78716c', fontSize:11 }}/><Tooltip cursor={{ fill:'#fff6dd' }} contentStyle={{ borderRadius:0, border:'1px solid #e7e2dc' }}/><Bar dataKey="tasks" name="训练任务" fill="#ffb800" radius={[0,0,0,0]} /></BarChart></ResponsiveContainer></div></article>
    </section>

    <section className="oil-surface p-7"><div className="flex justify-between items-center mb-5"><div><h2 className="oil-section-title">近期作业动态</h2><p className="text-xs text-stone-400 mt-2">关键任务与平台事件</p></div><button className="text-sm text-[#f40404] font-medium flex items-center gap-1">查看全部 <ArrowUpRight size={16}/></button></div><div className="grid grid-cols-3 divide-x divide-[#e7e2dc]"><div className="px-5 first:pl-0"><p className="text-sm font-bold text-[#282828]">惠西南单井相标注任务</p><p className="text-xs text-stone-500 mt-2 flex gap-1"><Clock3 size={13}/> 10 分钟前 · 进度 68%</p></div><div className="px-5"><p className="text-sm font-bold text-[#282828]">地震相识别模型 v2.3</p><p className="text-xs text-stone-500 mt-2 flex gap-1"><Clock3 size={13}/> 32 分钟前 · 训练完成</p></div><div className="px-5"><p className="text-sm font-bold text-[#282828]">在线推理服务节点</p><p className="text-xs text-stone-500 mt-2 flex gap-1"><Clock3 size={13}/> 1 小时前 · 健康检查正常</p></div></div></section>
  </div>
);

export default Dashboard;
