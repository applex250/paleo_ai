
import React from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer
} from 'recharts';
import { Activity, AlertTriangle, CheckCircle } from 'lucide-react';
import { PageHeader, SurfaceCard } from '../components/ui/OilUI';

const timeSeriesData = Array.from({ length: 20 }, (_, i) => ({
  time: `${10 + Math.floor(i / 2)}:${(i % 2) * 30 || '00'}`,
  qps: Math.floor(Math.random() * 50) + 100,
  latency: Math.floor(Math.random() * 20) + 10,
  errors: Math.random() > 0.8 ? Math.floor(Math.random() * 5) : 0
}));

const Monitoring: React.FC = () => {
  return (
    <div className="space-y-6">
      <PageHeader
        title="监控与日志"
        subtitle="系统健康状态、服务指标实时监控与报警日志。"
      />

      {/* Status Banner */}
      <div className="oil-surface border-l-4 border-l-oil-gold p-4 flex items-center justify-between">
         <div className="flex items-center gap-4">
            <div className="p-2 bg-oil-gold-soft text-oil-ink">
               <CheckCircle size={22} />
            </div>
            <div>
               <h3 className="font-bold text-oil-ink">系统运行正常</h3>
               <p className="text-sm text-stone-500">所有节点响应正常，无积压报警。</p>
            </div>
         </div>
         <div className="text-right">
             <p className="text-xs text-stone-400 font-medium">API 可用性（示例）</p>
             <p className="text-xl font-bold text-oil-ink oil-num">99.99%</p>
         </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
         {/* QPS Chart */}
         <SurfaceCard>
            <h3 className="font-bold text-slate-700 mb-4 flex items-center gap-2">
               <Activity size={18} className="text-oil-red" /> QPS (每秒请求数)
            </h3>
            <div className="h-64">
               <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={timeSeriesData}>
                     <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc" />
                     <XAxis dataKey="time" tick={{fontSize: 12, fill: '#78716c'}} />
                     <YAxis tick={{fontSize: 12, fill: '#78716c'}} />
                     <Tooltip contentStyle={{borderRadius: 0, border: '1px solid #e7e2dc'}} />
                     <Line type="monotone" dataKey="qps" stroke="#f40404" strokeWidth={2} dot={false} />
                  </LineChart>
               </ResponsiveContainer>
            </div>
         </SurfaceCard>

         {/* Latency Chart */}
         <SurfaceCard>
            <h3 className="font-bold text-slate-700 mb-4 flex items-center gap-2">
               <Activity size={18} className="text-oil-gold" /> 平均延迟 (ms)
            </h3>
             <div className="h-64">
               <ResponsiveContainer width="100%" height="100%">
                  <LineChart data={timeSeriesData}>
                     <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e7e2dc" />
                     <XAxis dataKey="time" tick={{fontSize: 12, fill: '#78716c'}} />
                     <YAxis tick={{fontSize: 12, fill: '#78716c'}} />
                     <Tooltip contentStyle={{borderRadius: 0, border: '1px solid #e7e2dc'}} />
                     <Line type="monotone" dataKey="latency" stroke="#ffb800" strokeWidth={2} dot={false} />
                  </LineChart>
               </ResponsiveContainer>
            </div>
         </SurfaceCard>
      </div>

      {/* Logs */}
      <div className="oil-terminal overflow-hidden">
         <div className="px-6 py-4 border-b border-[#35332f] flex justify-between items-center">
            <h3 className="font-bold text-white">系统日志流</h3>
            <span className="flex items-center gap-2 text-xs text-oil-gold">
               <span className="w-2 h-2 bg-oil-gold rounded-full animate-pulse"></span> 实时接收中
            </span>
         </div>
         <div className="p-4 text-xs space-y-2 h-48 overflow-y-auto">
            <p><span className="term-time">[2023-10-27 10:45:01]</span> <span className="term-info">INFO</span> [Scheduler] Job #J-2941 assigned to Node-04</p>
            <p><span className="term-time">[2023-10-27 10:45:05]</span> <span className="term-info">INFO</span> [API] POST /v1/predict/lithology 200 OK - 12ms</p>
            {/* 修复了此处的 > 符号，改为 &gt; */}
            <p><span className="term-time">[2023-10-27 10:45:12]</span> <span className="text-yellow-400">WARN</span> [Resource] GPU utilization &gt; 90% on Node-01</p>
            <p><span className="term-time">[2023-10-27 10:45:18]</span> <span className="term-info">INFO</span> [API] POST /v1/predict/lithology 200 OK - 15ms</p>
            <p><span className="term-time">[2023-10-27 10:45:22]</span> <span className="term-info">INFO</span> [Auth] User 'Admin' logged in successfully</p>
         </div>
      </div>
    </div>
  );
};

export default Monitoring;
