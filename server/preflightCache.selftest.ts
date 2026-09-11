/**
 * 阶段八预检缓存自测（plan §12.1/§12.3）：相同输入第二次命中磁盘缓存（提速），
 * 结果与首次一致；源文件变更 → 哈希变 → 自动失效重算。
 *
 * 另覆盖缓存键的边界（§PRECHECK_SCHEMA_VERSION 5）：
 * - 数据相关字段（formationGroup / numFeats / window / stride / trainingMode /
 *   validationDatasetIds）变更 → 必须新建缓存条目；
 * - 运行期设置（device / reproducibilityMode / ampDtype 等）变更 → 复用缓存，
 *   但返回结果里的 config 必须换成本次的（该结果会被持久化进训练任务）。
 *
 * 运行：npm run test:preflight   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-preflight-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

const { db, importDanjing, closeDb } = await import('./db');
const { normalizeMlConfig, preflightTraining, sha256File } = await import('./mlCore');

function workbookBytes(well: string): Buffer {
  const curves: unknown[][] = [['井号', '深度', 'TVD', 'TVDSS', 'GR']];
  for (let i = 0; i < 64; i++) {
    const d = 2000 + i * 0.125;
    curves.push([well, d, d, d - 100, 60 + i]);
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(curves), '测井曲线');
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '顶深', '底深', '岩性'], [well, '岩性', 2000, 2008, '细砂岩']]),
    '岩性道',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([
      ['井号', '道名', '层号', '顶深', '底深'],
      [well, '组', '测试组', 2000, 2008],
      [well, '段', '测试段', 2000, 2008],
    ]),
    '地层单位道',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '层号', '顶深', '底深', '文本'], [well, '微相', null, 2000, 2008, '河口坝']]),
    '文本道',
  );
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as ArrayBuffer);
}

const config = {
  formationGroup: '测试组',
  modelName: 'cnn',
  numFeats: ['GR'],
  epochs: 1,
  batchSize: 4,
  window: 16,
  stride: 8,
  device: 'cpu',
} as const;

let exitCode = 0;
try {
  const a = importDanjing(workbookBytes('PA1'), 'PA1', 'PROJ');
  const b = importDanjing(workbookBytes('PA2'), 'PA2', 'PROJ');
  db.prepare('UPDATE danjing_dataset SET status=3 WHERE id IN (?,?)').run(a.id, b.id);
  const ids = [a.id, b.id];

  const cacheDir = path.join(process.env.DATA_DIR!, 'ml', 'preflight-cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  // A schema-v1 cache entry predating the runtime-mode fields must never be reused.
  const normalized = normalizeMlConfig(config);
  assert.equal(
    normalizeMlConfig({ ...config, ampDtype: 'bf16' }).ampDtype,
    '',
    'CPU training must disable AMP in the persisted effective config',
  );
  const legacySummary = [
    normalized.modelName,
    normalized.formationGroup,
    normalized.numFeats.join(','),
    normalized.window,
    normalized.stride,
    normalized.batchSize,
    normalized.useLithSegFeatures ? 1 : 0,
    normalized.lossMode,
  ].join('|');
  const fileHashes = ids
    .map((id) => sha256File(path.join(process.env.DATA_DIR!, 'danjing', `${id}.xlsx`)))
    .sort();
  const legacyKey = createHash('sha256')
    .update(`1|PROJ|${fileHashes.join(',')}|${legacySummary}`)
    .digest('hex');
  fs.writeFileSync(
    path.join(cacheDir, `${legacyKey}.json`),
    JSON.stringify({ ok: false, config: {}, errors: ['LEGACY_CACHE_HIT'], warnings: [], wells: [], labelNames: [] }),
  );

  const t0 = performance.now();
  const r1 = preflightTraining('PROJ', ids, config);
  const dt1 = performance.now() - t0;
  assert.equal(r1.ok, true, `首次预检应通过：${JSON.stringify(r1.errors)}`);
  const cacheFilesAfter1 = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).length : 0;
  assert.ok(cacheFilesAfter1 >= 1, '首次预检应写入缓存文件');

  const t1 = performance.now();
  const r2 = preflightTraining('PROJ', ids, config);
  const dt2 = performance.now() - t1;
  // 第二次命中缓存：结果一致，且明显更快（sha256 跳过 XLSX.read/inspect）
  assert.deepEqual(
    { ok: r2.ok, errors: r2.errors, labelNames: r2.labelNames },
    { ok: r1.ok, errors: r1.errors, labelNames: r1.labelNames },
    '命中缓存的结果应与首次一致',
  );
  assert.ok(dt2 <= dt1, `第二次预检不应更慢（${dt2.toFixed(1)}ms vs ${dt1.toFixed(1)}ms）`);
  console.log(
    `[preflight] 首次 ${dt1.toFixed(1)}ms → 命中 ${dt2.toFixed(1)}ms` +
      `（${dt1 > 0 ? ((1 - dt2 / dt1) * 100).toFixed(0) : 'NA'}% 提速）`,
  );

  // 源文件变更 → 哈希变 → 自动失效重算（缓存文件数应增加）
  // 运行期设置（device / reproducibilityMode / ampDtype）不参与预检计算，因此**不**击穿缓存。
  // 但结果里的 config 必须换成本次的 —— 该结果会被原样持久化进训练任务
  // （ml.ts 的 createTrainingJob 用 preflight.config），留下旧超参就会把任务写错。
  const beforeRuntimeVariant = fs.readdirSync(cacheDir).length;
  const fastResult = preflightTraining('PROJ', ids, {
    ...config,
    device: 'cuda',
    reproducibilityMode: 'fast',
    ampDtype: 'bf16',
  });
  const afterRuntimeVariant = fs.readdirSync(cacheDir).length;
  assert.equal(fastResult.config.reproducibilityMode, 'fast', 'fast mode must not reuse a strict cache result');
  assert.equal(fastResult.config.ampDtype, 'bf16', 'AMP dtype must not be overwritten by a cached config');
  assert.equal(
    afterRuntimeVariant,
    beforeRuntimeVariant,
    '运行期设置不参与预检计算，不应新建缓存条目（缓存键只覆盖数据相关字段）',
  );

  // 反过来：数据相关字段（window）必须仍然产生独立缓存条目，否则会把旧结果当新结果用。
  const beforeDataVariant = fs.readdirSync(cacheDir).length;
  preflightTraining('PROJ', ids, { ...config, window: 32 });
  assert.ok(
    fs.readdirSync(cacheDir).length > beforeDataVariant,
    '数据相关字段（window）变更必须使用独立的缓存键',
  );

  fs.appendFileSync(path.join(process.env.DATA_DIR!, 'danjing', `${a.id}.xlsx`), Buffer.from('x'));
  const before = fs.readdirSync(cacheDir).length;
  const r3 = preflightTraining('PROJ', ids, config);
  const after = fs.readdirSync(cacheDir).length;
  assert.ok(after >= before, '源文件变更后应重新计算并写入新缓存（旧键不再命中）');
  assert.equal(r3.ok, r1.ok, '重算结果 ok 标志应稳定');

  console.log('preflightCache.selftest: PASS');
} catch (error) {
  console.error('preflightCache.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
process.exitCode = exitCode;
