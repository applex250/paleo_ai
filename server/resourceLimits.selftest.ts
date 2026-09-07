/**
 * 阶段五训练资源边界自测（plan §9.1）：危险配置在入队前被拒绝（模型相关窗口/batch 上限、
 * CPU 上限、显存预估超配额）。运行：npm run test:res
 */
import assert from 'node:assert/strict';
import {
  normalizeMlConfig,
  estimateTrainingVramBytes,
} from './mlCore';

const base = {
  formationGroup: 'G',
  trainingMode: 'cross_validation' as const,
  validationDatasetIds: [] as number[],
  modelName: 'cnn',
  numFeats: ['GR'],
  epochs: 1,
  batchSize: 8,
  window: 64,
  stride: 32,
  lr: 0.002,
  weightDecay: 0.0001,
  seed: 1,
  device: 'cuda' as const,
  useLithSegFeatures: true,
  useClassWeights: false,
  lossMode: 'cls',
  lambdaMap: 0.05,
  lambdaCons: 0.02,
  reproducibilityMode: 'strict' as const,
  ampDtype: '' as const,
};

let exitCode = 0;
try {
  // 1. 合理配置通过
  assert.doesNotThrow(() => normalizeMlConfig(base), '合理 cuda 配置应通过');

  // 2. 注意力模型窗口超上限（transformer ≤1024）
  assert.throws(
    () => normalizeMlConfig({ ...base, modelName: 'transformer', window: 2048 }),
    /窗口上限/,
    '注意力模型窗口超限应拒绝',
  );

  // 3. 注意力模型 batch 超上限（transformer ≤64）
  assert.throws(
    () => normalizeMlConfig({ ...base, modelName: 'transformer', batchSize: 128, window: 512 }),
    /batch 上限/,
    '注意力模型 batch 超限应拒绝',
  );

  // 4. CPU 训练窗口超上限（≤512）
  assert.throws(
    () => normalizeMlConfig({ ...base, device: 'cpu', window: 1024 }),
    /CPU 训练窗口/,
    'CPU 窗口超限应拒绝',
  );

  // 5. CPU 训练 epoch 超上限（≤50）
  assert.throws(
    () => normalizeMlConfig({ ...base, device: 'cpu', epochs: 100 }),
    /CPU 训练 epoch/,
    'CPU epoch 超限应拒绝',
  );

  // 6. 显存预估超配额：ML_MAX_VRAM_GB=1，transformer window=1024 batch=64（在模型上限内，但显存超 1GB）
  process.env.ML_MAX_VRAM_GB = '1';
  assert.throws(
    () => normalizeMlConfig({ ...base, modelName: 'transformer', window: 1024, batchSize: 64 }),
    /显存/,
    '预估显存超配额应在入队前拒绝',
  );
  delete process.env.ML_MAX_VRAM_GB;

  // 7. 注意力显存含 window² 项 → window 翻倍增长明显超线性（>2.5x，纯线性仅 2x）
  const a1 = estimateTrainingVramBytes({ ...base, modelName: 'transformer', window: 512 });
  const a2 = estimateTrainingVramBytes({ ...base, modelName: 'transformer', window: 1024 });
  assert.ok(a2 > a1 * 2.5, `注意力显存应超线性增长（>2.5x），got ${a1}->${a2}（${(a2/a1).toFixed(2)}x）`);

  // 8. 非注意力显存近线性（无 window² 项）
  const n1 = estimateTrainingVramBytes({ ...base, modelName: 'cnn', window: 512 });
  const n2 = estimateTrainingVramBytes({ ...base, modelName: 'cnn', window: 1024 });
  assert.ok(n2 < n1 * 2.2, `非注意力显存应近线性（2x→~2x），got ${n1}->${n2}`);

  console.log('resourceLimits.selftest: PASS');
} catch (error) {
  console.error('resourceLimits.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  delete process.env.ML_MAX_VRAM_GB;
}
process.exitCode = exitCode;
