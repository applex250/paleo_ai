import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Database,
  FlaskConical,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
} from 'lucide-react';
import {
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  cancelTrainingJob,
  createTrainingJob,
  fetchEligibleDatasets,
  fetchFormationGroups,
  fetchTrainingCoordinates,
  fetchTrainingJob,
  fetchTrainingJobs,
  fetchTrainingOptions,
  fetchTrainingSettings,
  preflightTraining,
  retryTrainingJob,
  type EligibleDataset,
  type FormationGroupOption,
  type MlConfig,
  type PreflightMode,
  type TrainingCoordinate,
  type TrainingEvent,
  type PreflightResult,
  type TrainingJob,
  type TrainingMetric,
} from '../services/ml';
import {
  PageHeader,
  PrimaryButton,
  SecondaryButton,
  StatusBadge,
  SurfaceCard,
  oilInputClass,
  type BadgeTone,
} from '../components/ui/OilUI';
import { Link, useSearchParams } from 'react-router-dom';
import { usePolling } from '../services/usePolling';
import { useProjects } from '../components/ProjectContext';

const terminalStatuses = new Set(['completed', 'failed', 'canceled']);

const statusLabels: Record<string, string> = {
  queued: '排队中',
  preprocessing: '预处理中',
  cross_validation: '交叉验证中',
  final_training: '全量重训中',
  registering: '注册中',
  completed: '已完成',
  failed: '失败',
  canceling: '取消中',
  canceled: '已取消',
};

const statusFromStage = (stage?: string): string | undefined => {
  if (!stage) return undefined;
  if (stage === 'starting') return 'preprocessing';
  return statusLabels[stage] ? stage : undefined;
};

const statusTone = (status: string): BadgeTone => {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'canceling' || status === 'canceled') return 'warning';
  if (status === 'queued') return 'neutral';
  return 'info';
};

const stageNames: Record<string, string> = {
  queued: '等待算力',
  starting: '启动环境',
  preprocessing: 'C0–C3 预处理',
  cross_validation: '交叉验证 / 验证集评估',
  final_training: '最终模型训练',
  registering: '模型打包注册',
  completed: '完成',
  failed: '失败',
  canceling: '安全取消中',
  canceled: '已取消',
};

const Field: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <label className="block">
    <span className="block text-xs font-medium text-slate-500 mb-1.5">{label}</span>
    {children}
  </label>
);

const inputClass = oilInputClass;

// 预检瀑布阶段的展示名（与服务端 PREFLIGHT_STAGE_LABEL 对应）。
const PREFLIGHT_STAGE_LABEL: Record<string, string> = {
  config: '配置与状态',
  files: '文件读取',
  structure: '轻量结构',
  curves: '曲线逐行校验',
  done: '完成',
};

const WELL_MAP_WIDTH = 960;
const WELL_MAP_HEIGHT = 560;
const WELL_MAP_PADDING = 52;
const WELL_MARKER_SPACING = 24;

interface WellMapPoint extends TrainingCoordinate {
  index: number;
  baseX: number;
  baseY: number;
  displayX: number;
  displayY: number;
}

interface WellMapLayout {
  points: WellMapPoint[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * 将真实坐标投影到固定 SVG 平面，并仅在图面上展开重叠标记。
 * leader line 的起点永远是真实坐标投影点，故展开不会改变数据含义；
 * 它只保证异常值拉大显示范围或井位接近时，每口井仍可见、可点选。
 */
const buildWellMapLayout = (coordinates: TrainingCoordinate[]): WellMapLayout | null => {
  if (coordinates.length === 0) return null;
  const minX = Math.min(...coordinates.map((point) => point.x));
  const maxX = Math.max(...coordinates.map((point) => point.x));
  const minY = Math.min(...coordinates.map((point) => point.y));
  const maxY = Math.max(...coordinates.map((point) => point.y));
  const xSpan = Math.max(maxX - minX, 1);
  const ySpan = Math.max(maxY - minY, 1);
  const innerWidth = WELL_MAP_WIDTH - WELL_MAP_PADDING * 2;
  const innerHeight = WELL_MAP_HEIGHT - WELL_MAP_PADDING * 2;
  const toBaseX = (x: number) => WELL_MAP_PADDING + ((x - minX) / xSpan) * innerWidth;
  const toBaseY = (y: number) => WELL_MAP_HEIGHT - WELL_MAP_PADDING - ((y - minY) / ySpan) * innerHeight;

  const offsets: Array<[number, number]> = [[0, 0]];
  for (let ring = 1; ring <= 12; ring++) {
    const count = Math.max(8, ring * 8);
    const radius = ring * (WELL_MARKER_SPACING * 0.78);
    for (let step = 0; step < count; step++) {
      const angle = (Math.PI * 2 * step) / count - Math.PI / 2;
      offsets.push([Math.cos(angle) * radius, Math.sin(angle) * radius]);
    }
  }

  const placed: WellMapPoint[] = [];
  for (const [index, point] of coordinates.entries()) {
    const baseX = toBaseX(point.x);
    const baseY = toBaseY(point.y);
    let displayX = baseX;
    let displayY = baseY;
    for (const [offsetX, offsetY] of offsets) {
      const candidateX = Math.max(WELL_MAP_PADDING, Math.min(WELL_MAP_WIDTH - WELL_MAP_PADDING, baseX + offsetX));
      const candidateY = Math.max(WELL_MAP_PADDING, Math.min(WELL_MAP_HEIGHT - WELL_MAP_PADDING, baseY + offsetY));
      const overlaps = placed.some((other) => (
        (other.displayX - candidateX) ** 2 + (other.displayY - candidateY) ** 2
        < WELL_MARKER_SPACING ** 2
      ));
      if (!overlaps) {
        displayX = candidateX;
        displayY = candidateY;
        break;
      }
    }
    placed.push({ ...point, index: index + 1, baseX, baseY, displayX, displayY });
  }
  return { points: placed, minX, maxX, minY, maxY };
};

const Training: React.FC = () => {
  const [options, setOptions] = useState<{ models: string[]; curves: string[]; defaults: MlConfig } | null>(null);
  const [settingsStatus, setSettingsStatus] = useState<'restored' | 'saved' | null>(null);
  const [settingsUpdatedAt, setSettingsUpdatedAt] = useState<string | null>(null);
  const [datasets, setDatasets] = useState<EligibleDataset[]>([]);
  const [jobs, setJobs] = useState<TrainingJob[]>([]);
  const [config, setConfig] = useState<MlConfig | null>(null);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [formationGroups, setFormationGroups] = useState<FormationGroupOption[]>([]);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [name, setName] = useState('');
  const [preflight, setPreflight] = useState<PreflightResult | null>(null);
  const [dataPreflightPassed, setDataPreflightPassed] = useState(false);
  // 预检模式：strict = 全量（默认）；fast = 跳过曲线逐行校验（由训练 Worker 兜底）。
  // 记住上次选择，切换后需重新预验（结果按模式不同）。
  const [preflightMode, setPreflightMode] = useState<PreflightMode>(() =>
    window.localStorage.getItem('training-preflight-mode') === 'fast' ? 'fast' : 'strict');
  const switchPreflightMode = (mode: PreflightMode) => {
    setPreflightMode(mode);
    window.localStorage.setItem('training-preflight-mode', mode);
    setPreflight(null);
    setDataPreflightPassed(false);
  };
  const [coordinates, setCoordinates] = useState<TrainingCoordinate[]>([]);
  const [coordinatesLoading, setCoordinatesLoading] = useState(false);
  const [modeLoading, setModeLoading] = useState<MlConfig['trainingMode'] | null>(null);
  const [modeNotice, setModeNotice] = useState('');
  const selectionVersion = useRef(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selectedJobId, setSelectedJobId] = useState('');
  const [selectedJob, setSelectedJob] = useState<TrainingJob | null>(null);
  const [metrics, setMetrics] = useState<TrainingMetric[]>([]);
  const [logs, setLogs] = useState<TrainingEvent[]>([]);

  // v3：项目维度统一由侧边栏「项目」面板选择——训练任务/可选数据集跟随全局选择
  const { selectedProject } = useProjects();
  const project = selectedProject ?? '';

  const loadJobs = useCallback(async () => {
    try {
      setJobs(await fetchTrainingJobs({ project: selectedProject ?? undefined }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '训练任务加载失败');
    }
  }, [selectedProject]);

  useEffect(() => {
    Promise.all([
      fetchTrainingOptions(),
      fetchTrainingSettings(),
      fetchEligibleDatasets(selectedProject ?? ''),
      fetchTrainingJobs({ project: selectedProject ?? undefined }),
    ])
      .then(([nextOptions, savedSettings, nextDatasets, nextJobs]) => {
        setOptions(nextOptions);
        setConfig(savedSettings.config ?? nextOptions.defaults);
        setSettingsStatus(savedSettings.config !== null ? 'restored' : null);
        setSettingsUpdatedAt(savedSettings.updatedAt);
        setDatasets(nextDatasets);
        setJobs(nextJobs);
      })
      .catch((e) => setError(e instanceof Error ? e.message : '训练模块加载失败'));
  }, [selectedProject]);

  // plan §7.5：裸 setInterval 改用 usePolling（in-flight 防重 + 不可见暂停 + 错误退避）。
  // §13.2.1：存在非终态任务且未选中任务时才轮询（选中时 SSE 已在推送）。
  const pollActive = jobs.some((job) => !terminalStatuses.has(job.status)) && !selectedJobId;
  usePolling(async () => {
    await loadJobs();
  }, 3_000, pollActive);

  // plan §7.5：URL ?job=x → 自动选中该任务（复用现有选中态逻辑）。
  const [searchParams] = useSearchParams();
  useEffect(() => {
    const jobParam = searchParams.get('job');
    if (jobParam) setSelectedJobId(jobParam);
  }, [searchParams]);

  const projectDatasets = useMemo(
    () => datasets.filter((dataset) => dataset.project === project),
    [datasets, project],
  );

  useEffect(() => {
    setSelectedIds((current) => current.filter((id) => projectDatasets.some((item) => item.id === id)));
    setPreflight(null);
    setDataPreflightPassed(false);
    setCoordinates([]);
    setCoordinatesLoading(false);
    setModeLoading(null);
    setBusy(false);
    setModeNotice('');
    selectionVersion.current += 1;
  }, [project, projectDatasets]);

  useEffect(() => {
    let canceled = false;
    setPreflight(null);
    setDataPreflightPassed(false);
    setCoordinates([]);
    setCoordinatesLoading(false);
    setModeLoading(null);
    setBusy(false);
    setModeNotice('');
    selectionVersion.current += 1;
    setFormationGroups([]);
    setError('');
    setConfig((current) => current ? {
      ...current,
      formationGroup: '',
      trainingMode: 'cross_validation',
      validationDatasetIds: [],
    } : current);
    if (!project || selectedIds.length < 2) return () => { canceled = true; };
    setGroupsLoading(true);
    // 250ms 防抖：连续勾选/取消多口井时合并为一次 formation-groups 请求
    //（服务端有内容缓存，但请求本身与下拉刷新仍可省）。
    const debounce = window.setTimeout(() => {
      fetchFormationGroups({ project, datasetIds: selectedIds })
        .then((groups) => {
          if (!canceled) setFormationGroups(groups);
        })
        .catch((e) => {
          if (!canceled) setError(e instanceof Error ? e.message : '地层组加载失败');
        })
        .finally(() => {
          if (!canceled) setGroupsLoading(false);
        });
    }, 250);
    return () => { canceled = true; window.clearTimeout(debounce); };
  }, [project, selectedIds]);

  const patchConfig = <K extends keyof MlConfig>(key: K, value: MlConfig[K]) => {
    setConfig((current) => (current ? { ...current, [key]: value } : current));
    setPreflight(null);
    if (key !== 'trainingMode' && key !== 'validationDatasetIds') setDataPreflightPassed(false);
  };

  const validateData = async (currentConfig: MlConfig): Promise<PreflightResult | null> => {
    if (selectedIds.length < 2 || !project || !currentConfig.formationGroup) {
      setError('请先选择至少两口井和一个训练地层组');
      return null;
    }
    const requestVersion = selectionVersion.current;
    setBusy(true);
    setError('');
    try {
      const result = await preflightTraining({
        project,
        datasetIds: selectedIds,
        config: currentConfig,
        dataOnly: true,
        preflightMode,
      });
      // 用户在预验请求期间切换了项目或勾选井时，不能把旧结果写回新选择。
      if (requestVersion !== selectionVersion.current) return null;
      setPreflight(result);
      setDataPreflightPassed(result.ok);
      return result;
    } catch (e) {
      if (requestVersion !== selectionVersion.current) return null;
      setDataPreflightPassed(false);
      setCoordinates([]);
      setError(e instanceof Error ? e.message : '数据预验失败');
      return null;
    } finally {
      if (requestVersion === selectionVersion.current) setBusy(false);
    }
  };

  const selectTrainingMode = async (mode: MlConfig['trainingMode']) => {
    if (!config || busy || coordinatesLoading || modeLoading) return;
    setModeLoading(mode);
    setModeNotice('正在执行数据预验…');
    // 首次点击直接执行数据预验，成功后切换模式；不再让用户面对“按钮点了没反应”的禁用状态。
    const preflightResult = dataPreflightPassed && preflight?.ok
      ? preflight
      : await validateData(config);
    if (!preflightResult?.ok) {
      setModeNotice('数据预验未通过，请查看下方预验结果并修正数据。');
      setModeLoading(null);
      return;
    }
    if (mode === 'cross_validation') {
      setConfig((current) => current ? {
        ...current,
        trainingMode: 'cross_validation',
        validationDatasetIds: [],
      } : current);
      setCoordinates([]);
      setPreflight(null);
      setModeNotice('已选择默认交叉验证：系统将依次留出每口井作为验证集。');
      setModeLoading(null);
      return;
    }

    const requestVersion = selectionVersion.current;
    setCoordinatesLoading(true);
    setModeNotice('数据预验通过，正在校验每口井的“坐标”Sheet…');
    setError('');
    try {
      const next = await fetchTrainingCoordinates({ project, datasetIds: selectedIds });
      if (requestVersion !== selectionVersion.current) return;
      setConfig((current) => current ? {
        ...current,
        trainingMode: 'manual_split',
        validationDatasetIds: current.trainingMode === 'manual_split'
          ? current.validationDatasetIds.filter((id) => next.some((point) => point.datasetId === id))
          : [],
      } : current);
      setCoordinates(next);
      setPreflight(null);
      setModeNotice(`坐标校验通过，已加载 ${next.length} 口井；请在图中点击井位选择验证集。`);
    } catch (e) {
      if (requestVersion !== selectionVersion.current) return;
      setCoordinates([]);
      setModeNotice('坐标校验未通过，请查看错误提示。');
      setError(e instanceof Error ? e.message : '读取坐标 Sheet 失败');
    } finally {
      if (requestVersion === selectionVersion.current) {
        setCoordinatesLoading(false);
        setModeLoading(null);
      }
    }
  };

  const patchDevice = (device: MlConfig['device']) => {
    setConfig((current) => current ? {
      ...current,
      device,
      ampDtype: device === 'cpu' ? '' : current.ampDtype,
    } : current);
    setPreflight(null);
    setDataPreflightPassed(false);
  };

  const runPreflight = async (dataOnly = true): Promise<PreflightResult | null> => {
    if (!config) return null;
    if (dataOnly) return validateData(config);
    setBusy(true);
    setError('');
    try {
        const result = await preflightTraining({ project, datasetIds: selectedIds, config, dataOnly: false, preflightMode });
      setPreflight(result);
      return result;
    } catch (e) {
      setError(e instanceof Error ? e.message : '训练划分校验失败');
      return null;
    } finally {
      setBusy(false);
    }
  };

  const submitJob = async () => {
    if (!config) return;
    // 数据预验只验证工作簿本身；创建任务前必须再按所选模式验证数据集划分，
    // 防止在点选验证井或修改参数后绕过训练/验证集约束。
    const checked = await runPreflight(false);
    if (!checked?.ok) return;
    setBusy(true);
    try {
      const created = await createTrainingJob({ name, project, datasetIds: selectedIds, config, preflightMode });
      setName('');
      setPreflight(null);
      setDataPreflightPassed(false);
      setCoordinates([]);
      setSelectedIds([]);
      setSelectedJobId(created.id);
      setSettingsStatus('saved');
      setSettingsUpdatedAt(new Date().toISOString());
      await loadJobs();
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建训练任务失败');
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!selectedJobId) {
      setSelectedJob(null);
      setMetrics([]);
      setLogs([]);
      return;
    }
    const id = selectedJobId;
    const controller = new AbortController();
    let disposed = false;
    let source: EventSource | null = null;
    let finalRefreshStarted = false;

    setSelectedJob(null);
    setMetrics([]);
    setLogs([]);

    const applyDetail = (detail: Awaited<ReturnType<typeof fetchTrainingJob>>): void => {
      setSelectedJob(detail.job);
      setMetrics(detail.metrics);
      setLogs(detail.events ?? []);
      setJobs((current) => current.map((job) => job.id === id ? { ...job, ...detail.job } : job));
    };

    const refreshFinalDetail = async (): Promise<void> => {
      if (finalRefreshStarted) return;
      finalRefreshStarted = true;
      try {
        const detail = await fetchTrainingJob(id, controller.signal);
        if (!disposed) applyDetail(detail);
      } catch (e) {
        if (!disposed && !(e instanceof DOMException && e.name === 'AbortError')) {
          setError(e instanceof Error ? e.message : '训练任务详情加载失败');
        }
      }
    };

    const start = async (): Promise<void> => {
      try {
        const detail = await fetchTrainingJob(id, controller.signal);
        if (disposed) return;
        applyDetail(detail);
        if (terminalStatuses.has(detail.job.status)) return;

        source = new EventSource(
          `/api/training/jobs/${encodeURIComponent(id)}/events?after=${detail.lastEventId ?? 0}`,
        );
        source.addEventListener('ml-event', (event) => {
          if (disposed) return;
          const data = JSON.parse((event as MessageEvent).data) as TrainingEvent;
          const nextStatus = statusFromStage(data.stage);
          const patchJob = (job: TrainingJob): TrainingJob => ({
            ...job,
            ...(data.stage ? { stage: data.stage } : {}),
            ...(typeof data.progress === 'number' ? { progress: data.progress } : {}),
            ...(data.message ? { latestMessage: data.message } : {}),
            ...(data.modelVersionId ? { modelVersionId: data.modelVersionId } : {}),
            ...(nextStatus ? { status: nextStatus, statusLabel: statusLabels[nextStatus] } : {}),
          });
          setLogs((current) => [...current.filter((item) => item.id !== data.id), data].slice(-160));
          setSelectedJob((current) => current?.id === id ? patchJob(current) : current);
          setJobs((current) => current.map((job) => job.id === id ? patchJob(job) : job));

          if (data.metric && typeof data.metric === 'object') {
            const metric = data.metric;
            const liveMetric: TrainingMetric = {
              id: -data.id,
              scope: String(metric.scope ?? 'metric'),
              ...(metric.foldIndex == null ? {} : { foldIndex: Number(metric.foldIndex) }),
              ...(metric.wellName == null ? {} : { wellName: String(metric.wellName) }),
              ...(metric.epoch == null ? {} : { epoch: Number(metric.epoch) }),
              createdAt: data.createdAt ?? new Date().toISOString(),
              metrics: metric,
            };
            setMetrics((current) => [...current.filter((item) => item.id !== liveMetric.id), liveMetric]);
          }

          if (nextStatus && terminalStatuses.has(nextStatus)) {
            source?.close();
            source = null;
            void refreshFinalDetail();
          }
        });
      } catch (e) {
        if (!disposed && !(e instanceof DOMException && e.name === 'AbortError')) {
          setError(e instanceof Error ? e.message : '训练任务详情加载失败');
        }
      }
    };

    void start();
    return () => {
      disposed = true;
      controller.abort();
      source?.close();
    };
  }, [selectedJobId]);

  const epochSeries = useMemo(
    () =>
      metrics
        .filter((metric) => metric.scope === 'epoch')
        .map((metric) => ({
          key: `F${metric.foldIndex}-E${metric.epoch}`,
          trainLoss: Number(metric.metrics.trainLoss),
          valLoss: Number(metric.metrics.valLoss),
        })),
    [metrics],
  );
  const foldMetrics = metrics.filter((metric) => metric.scope === 'fold');

  return (
    <div className="space-y-6">
      <PageHeader
        title="单井模型训练"
        subtitle="先完成数据预验，再按默认交叉验证或点选训练/验证井的方式训练生产候选模型。"
        actions={
          <SecondaryButton icon={RefreshCw} onClick={loadJobs}>刷新任务</SecondaryButton>
        }
      />

      {error && (
        <div className="border-l-4 border-red-600 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
      )}

      <SurfaceCard
        title="新建训练任务"
        description="只显示标注状态为“已完成”的单井。预检通过后，提交会复制并锁定本次训练快照；训练参数会按账号自动记住上次成功提交的设置。"
        headerExtra={
          <div className="flex items-center gap-3">
            {settingsStatus ? (
              <span className="text-xs text-emerald-700" title={settingsUpdatedAt ? `保存于 ${new Date(settingsUpdatedAt).toLocaleString()}` : undefined}>
                {settingsStatus === 'restored' ? '已恢复上次参数' : '本次参数已保存'}
              </span>
            ) : null}
            <span className="font-mono text-xs text-slate-400">预验 → 训练 / 验证 → FINAL FIT</span>
          </div>
        }
      >
        {!config || !options ? (
          <div className="flex items-center gap-2 py-8 text-sm text-slate-500"><Loader2 className="animate-spin" size={18} />加载训练配置…</div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-[1.15fr_0.85fr] gap-8">
            <div className="space-y-5">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <Field label="任务名称">
                  <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：项目A-单井微相基线" />
                </Field>
                {/* v3：项目由侧边栏「项目」面板统一选择，此处只读展示 */}
                <Field label="项目（在左侧「项目」面板切换）">
                  <div className={`flex h-11 items-center px-4 text-sm ${project ? 'text-slate-700' : 'text-amber-600'}`}>
                    {project || '请先在左下角选择具体项目'}
                  </div>
                </Field>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-medium text-slate-500">训练井（至少 2 口）</span>
                  <button
                    className="text-xs text-oil-red hover:underline"
                    onClick={() => setSelectedIds(selectedIds.length === projectDatasets.length ? [] : projectDatasets.map((x) => x.id))}
                  >
                    {selectedIds.length === projectDatasets.length ? '取消全选' : '选择全部已完成井'}
                  </button>
                </div>
                <div className="border border-oil-border max-h-52 overflow-y-auto divide-y divide-slate-100">
                  {projectDatasets.length === 0 ? (
                    <div className="p-5 text-sm text-slate-400">该项目暂无已完成标注井。</div>
                  ) : projectDatasets.map((dataset) => (
                    <label key={dataset.id} className="flex items-center gap-3 px-3 py-2.5 hover:bg-stone-50 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(dataset.id)}
                        onChange={() => setSelectedIds((current) => current.includes(dataset.id) ? current.filter((id) => id !== dataset.id) : [...current, dataset.id])}
                        className="accent-[#0066CC]"
                      />
                      <Database size={15} className="text-slate-400" />
                      <span className="text-sm text-slate-700 flex-1">{dataset.name}</span>
                      <span className="font-mono text-[11px] text-slate-400">#{dataset.id}</span>
                    </label>
                  ))}
                </div>
              </div>

              <Field label="训练地层组（单选）">
                <select
                  className={inputClass}
                  value={config.formationGroup}
                  disabled={selectedIds.length < 2 || groupsLoading}
                  onChange={(e) => patchConfig('formationGroup', e.target.value)}
                >
                  <option value="">
                    {groupsLoading ? '正在读取所选井地层组…' : selectedIds.length < 2 ? '请先选择至少两口井' : '请选择所有井共有的地层组'}
                  </option>
                  {formationGroups.map((group) => (
                    <option key={group.name} value={group.name} disabled={!group.available}>
                      {group.name}（{group.coveredWellCount}/{group.totalWellCount} 口井）{group.available ? '' : ' — 非共有组'}
                    </option>
                  ))}
                </select>
              </Field>

              <div>
                <span className="block text-xs font-medium text-slate-500 mb-1.5">训练方式</span>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy || coordinatesLoading || modeLoading !== null || selectedIds.length < 2 || !config.formationGroup}
                    onClick={() => { void selectTrainingMode('cross_validation'); }}
                    className={`px-3 py-2 text-sm border ${config.trainingMode === 'cross_validation' ? 'border-oil-red bg-red-50 text-oil-red' : 'border-oil-border text-slate-600'} disabled:opacity-50`}
                  >
                    {modeLoading === 'cross_validation' ? '正在数据预验…' : '1. 默认交叉验证'}
                  </button>
                  <button
                    type="button"
                    disabled={busy || coordinatesLoading || modeLoading !== null || selectedIds.length < 2 || !config.formationGroup}
                    onClick={() => { void selectTrainingMode('manual_split'); }}
                    className={`px-3 py-2 text-sm border ${config.trainingMode === 'manual_split' ? 'border-oil-red bg-red-50 text-oil-red' : 'border-oil-border text-slate-600'} disabled:opacity-50`}
                  >
                    {coordinatesLoading ? '正在校验坐标…' : modeLoading === 'manual_split' ? '正在数据预验…' : '2. 训练集验证集选取'}
                  </button>
                </div>
                <p className="text-xs text-slate-500 mt-1.5">首次选择训练方式会自动执行数据预验；切换到方式 2 时还会校验每口井的“坐标”Sheet。</p>
                {modeNotice && <p className={`text-xs mt-1.5 ${modeNotice.includes('未通过') ? 'text-amber-700' : 'text-emerald-700'}`}>{modeNotice}</p>}
              </div>

              {config.trainingMode === 'manual_split' && (() => {
                const layout = buildWellMapLayout(coordinates);
                if (!layout) {
                  return <div className="border border-dashed border-oil-border bg-stone-50 px-3 py-4 text-xs text-slate-500">尚未读取到可展示的井位坐标。</div>;
                }
                const validationIds = new Set(config.validationDatasetIds);
                const toggle = (datasetId: number) => {
                  const next = validationIds.has(datasetId)
                    ? config.validationDatasetIds.filter((id) => id !== datasetId)
                    : [...config.validationDatasetIds, datasetId];
                  patchConfig('validationDatasetIds', next);
                };
                return (
                  <div className="border border-oil-border bg-stone-50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                      <p className="text-xs font-medium text-slate-600">井位俯视图：点击圆点或下方井名设为验证集</p>
                      <span className="text-[11px] text-slate-500">红色=验证集 · 灰色=训练集 · 虚线表示重叠井位展开</span>
                    </div>
                    <svg viewBox={`0 0 ${WELL_MAP_WIDTH} ${WELL_MAP_HEIGHT}`} className="w-full h-72 bg-white border border-slate-200" role="img" aria-label="所选训练井井位俯视图">
                      <rect x={WELL_MAP_PADDING} y={WELL_MAP_PADDING} width={WELL_MAP_WIDTH - WELL_MAP_PADDING * 2} height={WELL_MAP_HEIGHT - WELL_MAP_PADDING * 2} fill="#F5F5F5" stroke="#CCCCCC" />
                      {layout.points.map((point) => {
                        const isValidation = validationIds.has(point.datasetId);
                        const moved = point.baseX !== point.displayX || point.baseY !== point.displayY;
                        return (
                          <g key={point.datasetId}>
                            {moved && <line x1={point.baseX} y1={point.baseY} x2={point.displayX} y2={point.displayY} stroke="#94a3b8" strokeDasharray="4 4" />}
                            <g
                              transform={`translate(${point.displayX} ${point.displayY})`}
                              role="button"
                              aria-label={`${point.wellName}，${isValidation ? '验证集' : '训练集'}；点击切换`}
                              tabIndex={0}
                              className="cursor-pointer"
                              onClick={() => toggle(point.datasetId)}
                              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(point.datasetId); } }}
                            >
                              <circle r="10" fill={isValidation ? '#0066CC' : '#94a3b8'} stroke={isValidation ? '#003399' : '#334155'} strokeWidth="2" />
                              <text textAnchor="middle" dy="3.5" fontSize="9" fontWeight="700" fill="white">{point.index}</text>
                            </g>
                          </g>
                        );
                      })}
                    </svg>
                    <p className={`text-xs mt-2 ${layout.points.length === selectedIds.length ? 'text-slate-600' : 'text-amber-700'}`}>显示范围：X {layout.minX.toFixed(2)}–{layout.maxX.toFixed(2)}，Y {layout.minY.toFixed(2)}–{layout.maxY.toFixed(2)}；已加载 {layout.points.length}/{selectedIds.length} 口所选井。</p>
                    {layout.points.length !== selectedIds.length && <p className="text-xs text-amber-700 mt-1">部分所选井未返回坐标，已阻止创建任务；请重新检查其“坐标”Sheet。</p>}
                    <div className="mt-2 max-h-36 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {layout.points.map((point) => {
                        const isValidation = validationIds.has(point.datasetId);
                        return (
                          <button
                            key={point.datasetId}
                            type="button"
                            onClick={() => toggle(point.datasetId)}
                            className={`text-left px-2 py-1.5 text-xs border ${isValidation ? 'border-oil-red bg-red-50 text-oil-red' : 'border-slate-200 bg-white text-slate-600'} hover:border-oil-red`}
                          >
                            <b className="font-mono mr-1">{point.index}.</b>{point.wellName} <span className="text-[10px] opacity-70">#{point.datasetId}</span>
                          </button>
                        );
                      })}
                    </div>
                    <p className="text-xs text-slate-600 mt-2">已选验证井：{config.validationDatasetIds.length} 口；未点选井自动作为训练集。</p>
                  </div>
                );
              })()}
            </div>

            <div className="border-l-0 xl:border-l border-oil-border xl:pl-8 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <Field label="模型架构">
                  <select className={inputClass} value={config.modelName} onChange={(e) => patchConfig('modelName', e.target.value)}>
                    {options.models.map((model) => <option key={model}>{model}</option>)}
                  </select>
                </Field>
                <Field label="计算设备">
                  <select className={inputClass} value={config.device} onChange={(e) => patchDevice(e.target.value as 'cuda' | 'cpu')}>
                    <option value="cuda">GPU / CUDA</option><option value="cpu">CPU</option>
                  </select>
                </Field>
                <Field label="Epoch 上限">
                  <input className={inputClass} type="number" value={config.epochs} onChange={(e) => patchConfig('epochs', Number(e.target.value))} />
                </Field>
                <Field label="Batch Size">
                  <input className={inputClass} type="number" value={config.batchSize} onChange={(e) => patchConfig('batchSize', Number(e.target.value))} />
                </Field>
                <Field label="窗口 / 点">
                  <input className={inputClass} type="number" value={config.window} onChange={(e) => patchConfig('window', Number(e.target.value))} />
                </Field>
                <Field label="步长 / 点">
                  <input className={inputClass} type="number" value={config.stride} onChange={(e) => patchConfig('stride', Number(e.target.value))} />
                </Field>
                <Field label="学习率">
                  <input className={inputClass} type="number" step="0.0001" value={config.lr} onChange={(e) => patchConfig('lr', Number(e.target.value))} />
                </Field>
                <Field label="随机种子">
                  <input className={inputClass} type="number" value={config.seed} onChange={(e) => patchConfig('seed', Number(e.target.value))} />
                </Field>
                <Field label="训练模式">
                  <select className={inputClass} value={config.reproducibilityMode} onChange={(e) => patchConfig('reproducibilityMode', e.target.value as 'strict' | 'fast')}>
                    <option value="strict">strict（确定性可复现）</option>
                    <option value="fast">fast（cuDNN benchmark）</option>
                  </select>
                </Field>
                <Field label="混合精度">
                  <select className={inputClass} value={config.ampDtype} onChange={(e) => patchConfig('ampDtype', e.target.value as '' | 'bf16' | 'fp16')} disabled={config.device === 'cpu'}>
                    <option value="">关闭</option>
                    <option value="bf16">BF16（推荐）</option>
                    <option value="fp16">FP16（+GradScaler）</option>
                  </select>
                </Field>
              </div>
              <Field label="数值特征曲线">
                <div className="flex flex-wrap gap-2">
                  {options.curves.map((curve) => {
                    const active = config.numFeats.includes(curve);
                    return (
                      <button
                        key={curve}
                        onClick={() => patchConfig('numFeats', active ? config.numFeats.filter((x) => x !== curve) : [...config.numFeats, curve])}
                        className={`px-2.5 py-1 text-xs font-mono border ${active ? 'border-oil-red bg-red-50 text-oil-red' : 'border-oil-border text-slate-500'}`}
                      >{curve}</button>
                    );
                  })}
                </div>
              </Field>
              <div className="flex items-center justify-end gap-3 pt-2">
                <label className="mr-auto flex items-center gap-2 text-xs text-slate-500" title="严格：提交前完成全部校验（含曲线逐行检查）。快速：只做轻量结构检查，曲线级问题在任务启动后由训练端校验并报错，提交更快。">
                  预检模式
                  <select
                    className="text-xs border border-oil-border px-2 py-1 bg-white"
                    value={preflightMode}
                    onChange={(e) => switchPreflightMode(e.target.value as PreflightMode)}
                  >
                    <option value="strict">严格（提交前全量校验）</option>
                    <option value="fast">快速（曲线校验交给训练端）</option>
                  </select>
                </label>
                <SecondaryButton onClick={() => { void runPreflight(); }} disabled={busy || selectedIds.length < 2 || !config.formationGroup} icon={FlaskConical}>数据预验</SecondaryButton>
                <PrimaryButton onClick={submitJob} disabled={busy || selectedIds.length < 2 || !config.formationGroup || !dataPreflightPassed} icon={Play}>
                  {busy ? '处理中…' : !dataPreflightPassed ? '请先数据预验' : '创建训练任务'}
                </PrimaryButton>
              </div>
            </div>
          </div>
        )}

        {preflight && (
          <div className={`mt-6 border-l-4 px-4 py-3 ${preflight.ok ? 'border-emerald-600 bg-emerald-50' : 'border-red-600 bg-red-50'}`}>
            <div className="flex items-center gap-2 font-medium text-sm">
              {preflight.ok ? <CheckCircle2 size={17} className="text-emerald-700" /> : <AlertTriangle size={17} className="text-red-700" />}
              {preflight.ok ? `预检通过：${preflight.wells.length} 口井，${preflight.labelNames?.length ?? 0} 类微相` : '预检未通过'}
              <span className="text-xs font-normal text-slate-400">
                {preflight.mode === 'fast' ? '快速模式' : '严格模式'}
              </span>
            </div>
            {preflight.ok && <p className="text-xs mt-1.5 text-slate-600">目标组：{preflight.config?.formationGroup} · 训练方式：{config?.trainingMode === 'manual_split' ? '手动训练集 / 验证集' : '默认交叉验证'}</p>}
            {preflight.ok && config?.trainingMode === 'manual_split' && <p className="text-xs mt-1 text-slate-600">训练集 {selectedIds.length - config.validationDatasetIds.length} 口 · 验证集 {config.validationDatasetIds.length} 口</p>}
            {preflight.ok && preflight.mode === 'fast' && (
              <p className="text-xs mt-1 text-amber-700">
                快速模式：已通过轻量校验；曲线逐行检查将在任务启动后由训练端执行，如有问题任务会在预处理完成后立即失败并给出原因。
              </p>
            )}
            {preflight.ok && preflight.wells.map((well) => (
              <p key={well.datasetId} className="text-xs mt-1 text-slate-600">
                • {well.wellName}：
                {well.depthMin != null && well.depthMax != null && well.selectedRows != null && well.windowCount != null
                  ? `${well.depthMin.toFixed(3)}–${well.depthMax.toFixed(3)} m，${well.selectedRows} 点，${well.windowCount} 个窗口`
                  : '深度 / 窗口统计未计算（快速模式不扫描曲线表）'}
              </p>
            ))}
            {[...preflight.errors, ...preflight.warnings].map((message) => (
              <p key={message} className="text-xs mt-1.5 text-slate-600">• {message}</p>
            ))}
            {!preflight.ok && preflight.stage && preflight.stage !== 'done' && (
              <p className="text-xs mt-2 text-slate-400">
                拦截于「{PREFLIGHT_STAGE_LABEL[preflight.stage] ?? preflight.stage}」阶段：修复以上问题并重新预检后，将自动继续后续阶段的检查。
              </p>
            )}
          </div>
        )}
      </SurfaceCard>

      <div className="grid grid-cols-1 xl:grid-cols-[0.9fr_1.1fr] gap-6 items-start">
        <SurfaceCard title="训练队列" description="任务按创建时间领取；每个 Worker 同时执行一个 GPU 任务。" padded={false}>
          <div className="divide-y divide-slate-100">
            {jobs.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-400">尚未创建单井训练任务。</div>
            ) : jobs.map((job) => {
              const selected = selectedJobId === job.id;
              return (
                <div
                  key={job.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedJobId(job.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedJobId(job.id);
                    }
                  }}
                  className={`w-full text-left grid grid-cols-[6px_1fr_auto] gap-4 px-5 py-4 transition-colors cursor-pointer ${selected ? 'bg-stone-50' : 'hover:bg-stone-50/70'}`}
                >
                  <span className="relative h-full min-h-16 bg-slate-100 overflow-hidden">
                    <span className="absolute inset-x-0 bottom-0 bg-oil-red transition-all" style={{ height: `${job.progress}%` }} />
                  </span>
                  <span className="min-w-0">
                    <span className="flex items-center gap-2 flex-wrap">
                      <strong className="text-sm text-slate-800 truncate">{job.name}</strong>
                      <StatusBadge tone={statusTone(job.status)}>{job.statusLabel}</StatusBadge>
                      {job.status === 'completed' && job.modelVersionId && (
                        <Link
                          to={`/models?focus=${job.modelVersionId}`}
                          onClick={(e) => e.stopPropagation()}
                          className="text-xs text-oil-red hover:underline"
                        >
                          查看模型
                        </Link>
                      )}
                    </span>
                    <span className="block text-xs text-slate-500 mt-1.5">{stageNames[job.stage] ?? job.stage} · {job.datasetCount ?? 0} 口井 · {job.config?.formationGroup || '历史全井'} · {job.config?.trainingMode === 'manual_split' ? '手动训练/验证集' : '交叉验证'} · {job.config?.modelName}</span>
                    <span className="block text-[11px] text-slate-400 mt-1 truncate">{job.latestMessage || '等待状态更新'}</span>
                  </span>
                  <span className="flex items-center gap-2 self-center">
                    <span className="font-mono text-xs text-slate-500">{Math.round(job.progress)}%</span>
                    <ChevronRight size={16} className="text-slate-300" />
                  </span>
                </div>
              );
            })}
          </div>
        </SurfaceCard>

        <SurfaceCard
          title={selectedJob?.name ?? '任务详情'}
          description={selectedJob ? `${stageNames[selectedJob.stage] ?? selectedJob.stage} · ${selectedJob.latestMessage ?? ''}` : '从左侧选择任务查看指标和运行日志。'}
          headerExtra={selectedJob && (
            <div className="flex gap-2">
              {!terminalStatuses.has(selectedJob.status) && <SecondaryButton size="sm" icon={Square} onClick={() => cancelTrainingJob(selectedJob.id).then(loadJobs)}>取消</SecondaryButton>}
              {['failed', 'canceled'].includes(selectedJob.status) && <SecondaryButton size="sm" icon={RotateCcw} onClick={() => retryTrainingJob(selectedJob.id).then((x) => { setSelectedJobId(x.id); loadJobs(); })}>重试</SecondaryButton>}
            </div>
          )}
        >
          {!selectedJob ? (
            <div className="h-80 flex items-center justify-center text-sm text-slate-400"><Cpu size={24} className="mr-2" />等待选择任务</div>
          ) : (
            <div className="space-y-5">
              <div className="grid grid-cols-4 gap-px bg-oil-border border border-oil-border">
                {[
                  ['阶段', stageNames[selectedJob.stage] ?? selectedJob.stage],
                  ['进度', `${Math.round(selectedJob.progress)}%`],
                  ['地层组', selectedJob.config?.formationGroup || '历史全井'],
                  ['模型', selectedJob.config?.modelName ?? '—'],
                ].map(([label, value]) => (
                  <div key={label} className="bg-white p-3"><p className="text-[10px] uppercase tracking-widest text-slate-400">{label}</p><p className="text-sm font-medium text-slate-800 mt-1">{value}</p></div>
                ))}
              </div>

              {epochSeries.length > 0 && (
                <div>
                  <p className="text-xs font-medium text-slate-500 mb-2">Epoch Loss</p>
                  <div className="h-44 border border-oil-border p-2">
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart data={epochSeries}>
                        <XAxis dataKey="key" hide /><YAxis width={36} tick={{ fontSize: 10 }} />
                        <Tooltip /><Line type="monotone" dataKey="trainLoss" stroke="#374151" dot={false} />
                        <Line type="monotone" dataKey="valLoss" stroke="#0066CC" dot={false} />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              )}

              {foldMetrics.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="text-left text-slate-400 border-b border-oil-border"><th className="py-2">验证井</th><th>Accuracy</th><th>Macro F1</th><th>Macro IoU</th><th>Best Epoch</th></tr></thead>
                    <tbody>{foldMetrics.map((metric) => <tr key={metric.id} className="border-b border-slate-100"><td className="py-2 font-medium">{metric.wellName}</td><td>{Number(metric.metrics.accuracy).toFixed(4)}</td><td>{Number(metric.metrics.macroF1).toFixed(4)}</td><td>{Number(metric.metrics.macroIoU).toFixed(4)}</td><td>{metric.metrics.bestEpoch}</td></tr>)}</tbody>
                  </table>
                </div>
              )}

              <div className="oil-terminal h-44 overflow-y-auto p-3 text-[11px] leading-5">
                <div className="flex items-center gap-2 text-stone-500 mb-2"><Terminal size={13} />TASK EVENT STREAM</div>
                {logs.length === 0 ? <p className="text-stone-600">等待 Worker 事件…</p> : logs.map((item) => <p key={item.id}><span className="term-info">[{item.stage ?? 'event'}]</span> {item.message}</p>)}
              </div>
            </div>
          )}
        </SurfaceCard>
      </div>
    </div>
  );
};

export default Training;
