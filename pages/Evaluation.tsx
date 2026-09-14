import React, { useEffect, useMemo, useState } from 'react';
import {
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
} from 'recharts';
import { BarChart3, Loader2 } from 'lucide-react';
import { PageHeader, SurfaceCard } from '../components/ui/OilUI';
import { fetchModel, fetchModels, type RegisteredModel } from '../services/ml';
import { useProjects } from '../components/ProjectContext';

const Evaluation: React.FC = () => {
  const [models, setModels] = useState<RegisteredModel[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [model, setModel] = useState<RegisteredModel | null>(null);
  const [loading, setLoading] = useState(true);

  const { selectedProject } = useProjects();

  useEffect(() => {
    fetchModels({ project: selectedProject ?? undefined })
      .then((res) => {
        setModels(res.models);
        setSelectedId(res.models[0]?.id ?? '');
      })
      .finally(() => setLoading(false));
  }, [selectedProject]);

  useEffect(() => {
    if (!selectedId) {
      setModel(null);
      return;
    }
    setLoading(true);
    fetchModel(selectedId).then(setModel).finally(() => setLoading(false));
  }, [selectedId]);

  const folds = useMemo(() => {
    const value = model?.metrics?.folds;
    return Array.isArray(value) ? value : [];
  }, [model]);
  const labels = useMemo(() => {
    const names = model?.manifest?.labelNames ?? {};
    return Object.keys(names)
      .map(Number)
      .sort((a, b) => a - b)
      .map((id) => String(names[String(id)] ?? id));
  }, [model]);
  const confusion = useMemo(() => {
    const size = labels.length;
    const matrix = Array.from({ length: size }, () => Array(size).fill(0));
    for (const fold of folds) {
      const current = Array.isArray(fold.confusionMatrix) ? fold.confusionMatrix : [];
      for (let row = 0; row < size; row++) {
        for (let col = 0; col < size; col++) matrix[row][col] += Number(current[row]?.[col] ?? 0);
      }
    }
    return matrix;
  }, [folds, labels.length]);
  const maxCell = Math.max(1, ...confusion.flat());
  const classMetrics = useMemo(() => labels.map((label, index) => {
    const truePositive = Number(confusion[index]?.[index] ?? 0);
    const support = (confusion[index] ?? []).reduce((sum, value) => sum + Number(value), 0);
    const predicted = confusion.reduce((sum, row) => sum + Number(row[index] ?? 0), 0);
    const precision = predicted > 0 ? truePositive / predicted : 0;
    const recall = support > 0 ? truePositive / support : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const union = support + predicted - truePositive;
    const iou = union > 0 ? truePositive / union : 0;
    return { label, precision, recall, f1, iou, support };
  }), [confusion, labels]);
  const average = (key: string) =>
    folds.length ? folds.reduce((sum: number, fold: any) => sum + Number(fold[key] ?? 0), 0) / folds.length : 0;
  const standardDeviation = (key: string) => {
    if (!folds.length) return 0;
    const mean = average(key);
    return Math.sqrt(
      folds.reduce((sum: number, fold: any) => sum + (Number(fold[key] ?? 0) - mean) ** 2, 0)
        / folds.length,
    );
  };
  const summaryMetrics = [
    ['Accuracy', 'accuracy', 'meanAccuracy', 'stdAccuracy'],
    ['Macro Precision', 'macroPrecision', 'meanMacroPrecision', 'stdMacroPrecision'],
    ['Macro Recall', 'macroRecall', 'meanMacroRecall', 'stdMacroRecall'],
    ['Macro F1', 'macroF1', 'meanMacroF1', 'stdMacroF1'],
    ['Weighted F1', 'weightedF1', 'meanWeightedF1', 'stdWeightedF1'],
    ['Macro IoU', 'macroIoU', 'meanMacroIoU', 'stdMacroIoU'],
  ].map(([label, foldKey, meanKey, stdKey]) => ({
    label,
    mean: Number(model?.metrics?.[meanKey] ?? average(foldKey)),
    std: Number(model?.metrics?.[stdKey] ?? standardDeviation(foldKey)),
  }));
  const radar = [
    { subject: 'Accuracy', value: Number(model?.metrics?.meanAccuracy ?? average('accuracy')) },
    { subject: 'Precision', value: average('macroPrecision') },
    { subject: 'Recall', value: average('macroRecall') },
    { subject: 'F1', value: Number(model?.metrics?.meanMacroF1 ?? average('macroF1')) },
    { subject: 'IoU', value: Number(model?.metrics?.meanMacroIoU ?? average('macroIoU')) },
  ];
  const formationGroup = String(
    model?.manifest?.trainingScope?.name
      ?? model?.manifest?.config?.formation_group
      ?? model?.manifest?.config?.formationGroup
      ?? '历史全井',
  );
  const trainingMode = String(
    model?.metrics?.evaluationMode
      ?? model?.manifest?.config?.training_mode
      ?? model?.manifest?.config?.trainingMode
      ?? 'cross_validation',
  );
  const manualSplit = trainingMode === 'manual_split';
  const validationWells = Array.isArray(model?.manifest?.dataSummary?.validationWells)
    ? model?.manifest?.dataSummary?.validationWells.map(String)
    : [];

  return (
    <div className="space-y-6">
      <PageHeader
        title="单井模型评估"
        subtitle={manualSplit ? '指标由平台统一计算；使用创建任务时点选的验证井评估。' : '指标由平台统一计算；每一折严格以一口井作为验证集。'}
        actions={
          <select
            className="bg-white border border-oil-border rounded-sm px-4 py-2 text-sm min-w-72"
            value={selectedId}
            onChange={(e) => setSelectedId(e.target.value)}
            disabled={models.length === 0}
            aria-label="选择模型版本"
          >
            {models.length === 0 ? (
              <option value="">暂无可用模型版本</option>
            ) : models.map((item) => <option value={item.id} key={item.id}>{item.name} · {item.version}</option>)}
          </select>
        }
      />

      {loading ? (
        <div className="h-72 flex items-center justify-center text-slate-400"><Loader2 className="animate-spin mr-2" />加载评估报告…</div>
      ) : !model ? (
        <SurfaceCard><div className="py-20 text-center text-slate-400"><BarChart3 className="mx-auto mb-3" />尚无已注册的单井模型。</div></SurfaceCard>
      ) : (
        <>
          <div className="border-l-4 border-oil-red bg-white px-5 py-3 text-sm text-slate-700">
            评估范围：<strong>{formationGroup}</strong>；{manualSplit
              ? <>按手动划分的验证集评估{validationWells.length ? `（${validationWells.join('、')}）` : ''}。</>
              : '每折仅使用该范围内的数据进行留一井验证。'}
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-oil-border border border-oil-border">
            {[
              ['平均准确率', Number(model.metrics.meanAccuracy ?? 0), ''],
              ['标准差', Number(model.metrics.stdAccuracy ?? 0), ''],
              ['Macro F1', Number(model.metrics.meanMacroF1 ?? 0), ''],
              ['Macro IoU', Number(model.metrics.meanMacroIoU ?? 0), ''],
            ].map(([label, value]) => (
              <div key={String(label)} className="bg-white px-5 py-4">
                <p className="text-[10px] tracking-[0.18em] uppercase text-slate-400">{label}</p>
                <p className="font-mono text-2xl text-slate-800 mt-2">{Number(value).toFixed(4)}</p>
              </div>
            ))}
          </div>

          <SurfaceCard
            title={manualSplit ? '手动验证集指标' : 'LOWOCV 均值 / 标准差'}
            description={manualSplit ? '按创建任务时点选的验证井汇总统计。' : '按留一井验证折统计，标准差采用总体标准差口径。'}
          >
            <div className="overflow-auto">
              <table className="w-full min-w-[560px] text-sm">
                <thead>
                  <tr className="border-b border-oil-border text-left text-xs text-slate-400">
                    <th className="py-2">指标</th>
                    <th>均值</th>
                    <th>标准差</th>
                  </tr>
                </thead>
                <tbody>
                  {summaryMetrics.map((item) => (
                    <tr key={item.label} className="border-b border-slate-100 last:border-b-0">
                      <td className="py-2.5 font-medium text-slate-700">{item.label}</td>
                      <td className="font-mono">{item.mean.toFixed(4)}</td>
                      <td className="font-mono">{item.std.toFixed(4)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </SurfaceCard>

          <div className="grid grid-cols-1 xl:grid-cols-[0.75fr_1.25fr] gap-6">
            <SurfaceCard title="综合指标" description={manualSplit ? '点选验证集的汇总指标。' : '各验证井指标的宏平均。'}>
              <div className="h-80">
                <ResponsiveContainer width="100%" height="100%">
                  <RadarChart data={radar} outerRadius="72%">
                    <PolarGrid stroke="#d6d3d1" />
                    <PolarAngleAxis dataKey="subject" tick={{ fill: '#57534e', fontSize: 11 }} />
                    <PolarRadiusAxis domain={[0, 1]} tickCount={5} tick={{ fontSize: 9 }} />
                    <Radar dataKey="value" stroke="#0066CC" fill="#0066CC" fillOpacity={0.18} />
                    <Tooltip formatter={(value: number) => value.toFixed(4)} />
                  </RadarChart>
                </ResponsiveContainer>
              </div>
            </SurfaceCard>

            <SurfaceCard title={manualSplit ? '验证集评估结果' : '逐井验证结果'} description={`${manualSplit ? '共 1 个点选验证集' : `共 ${folds.length} 折`}；模型 ${model.modelName}。`}>
              <div className="overflow-auto max-h-80">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-white"><tr className="border-b border-oil-border text-left text-xs text-slate-400"><th className="py-2">Fold / 验证井</th><th>Accuracy</th><th>Macro F1</th><th>Macro IoU</th><th>Best Epoch</th></tr></thead>
                  <tbody>{folds.map((fold: any) => (
                    <tr key={fold.foldIndex} className="border-b border-slate-100">
                      <td className="py-2.5 font-medium">{fold.foldIndex}. {fold.wellName}</td>
                      <td className="font-mono">{Number(fold.accuracy).toFixed(4)}</td>
                      <td className="font-mono">{Number(fold.macroF1).toFixed(4)}</td>
                      <td className="font-mono">{Number(fold.macroIoU).toFixed(4)}</td>
                      <td className="font-mono">{fold.bestEpoch}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </SurfaceCard>
          </div>

          <SurfaceCard title="聚合混淆矩阵" description={manualSplit ? '将点选验证集结果按标签名称聚合；行是真值，列是预测。' : '将全部留一井验证结果按标签名称聚合；行是真值，列是预测。'}>
            {labels.length === 0 ? <p className="text-sm text-slate-400">模型包未包含标签名称。</p> : (
              <div className="overflow-auto pb-2">
                <div
                  className="inline-grid gap-px bg-white"
                  style={{ gridTemplateColumns: `160px repeat(${labels.length}, 72px)` }}
                >
                  <div />
                  {labels.map((label) => <div key={`h-${label}`} className="h-20 flex items-end justify-center pb-2 text-[10px] text-slate-500 [writing-mode:vertical-rl]">{label}</div>)}
                  {confusion.map((row, rowIndex) => (
                    <React.Fragment key={labels[rowIndex]}>
                      <div className="h-14 flex items-center justify-end pr-3 text-xs font-medium text-slate-600 border-r border-oil-border">{labels[rowIndex]}</div>
                      {row.map((value, colIndex) => {
                        const diagonal = rowIndex === colIndex;
                        const alpha = Math.max(0.05, value / maxCell);
                        return (
                          <div
                            key={`${rowIndex}-${colIndex}`}
                            className="h-14 flex items-center justify-center font-mono text-xs border border-white"
                            style={{ backgroundColor: diagonal ? `rgba(201,0,0,${alpha})` : `rgba(87,83,78,${alpha * 0.42})`, color: alpha > 0.55 ? 'white' : '#292524' }}
                          >{value}</div>
                        );
                      })}
                    </React.Fragment>
                  ))}
                </div>
              </div>
            )}
          </SurfaceCard>

          <SurfaceCard title="逐类指标" description={manualSplit ? '基于点选验证集的聚合混淆矩阵计算。' : '基于全部留一井验证结果的聚合混淆矩阵计算。'}>
            {classMetrics.length === 0 ? <p className="text-sm text-slate-400">模型包未包含标签名称。</p> : (
              <div className="overflow-auto">
                <table className="w-full min-w-[680px] text-sm">
                  <thead>
                    <tr className="border-b border-oil-border text-left text-xs text-slate-400">
                      <th className="py-2">微相类别</th>
                      <th>Precision</th>
                      <th>Recall</th>
                      <th>F1</th>
                      <th>IoU</th>
                      <th>Support</th>
                    </tr>
                  </thead>
                  <tbody>
                    {classMetrics.map((item) => (
                      <tr key={item.label} className="border-b border-slate-100 last:border-b-0">
                        <td className="py-2.5 font-medium text-slate-700">{item.label}</td>
                        <td className="font-mono">{item.precision.toFixed(4)}</td>
                        <td className="font-mono">{item.recall.toFixed(4)}</td>
                        <td className="font-mono">{item.f1.toFixed(4)}</td>
                        <td className="font-mono">{item.iou.toFixed(4)}</td>
                        <td className="font-mono">{item.support}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SurfaceCard>
        </>
      )}
    </div>
  );
};

export default Evaluation;
