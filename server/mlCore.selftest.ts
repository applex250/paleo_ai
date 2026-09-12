/** 单井数据预检负向场景。运行：npm run test:ml-core */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-ml-core-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

interface FixtureOptions {
  missingGr?: boolean;
  duplicateDepth?: boolean;
  invalidCurve?: boolean;
  blankCurve?: boolean;
  descendingDepth?: boolean;
  mixedWell?: boolean;
  noLabel?: boolean;
  step?: number;
  label?: string;
  rows?: number;
  suffix?: boolean;
  groupName?: string;
  selectedGroupRows?: number;
  invalidCurveAt?: number;
  missingCoordinates?: boolean;
}

function workbookBytes(well: string, options: FixtureOptions = {}): Buffer {
  const rows = options.rows ?? 24;
  const curveHeader = ['井号', '深度', 'TVD', 'TVDSS', ...(options.missingGr ? [] : ['GR'])];
  const curves: unknown[][] = [curveHeader];
  for (let index = 0; index < rows; index++) {
    const sampleIndex = options.duplicateDepth && index === 5
      ? 4
      : options.descendingDepth && index === 6 ? 3 : index;
    const depth = 2000 + sampleIndex * (options.step ?? 0.125);
    const curveWell = options.mixedWell && index === 0 ? well + '-OTHER' : well;
    const row: unknown[] = [curveWell, depth, depth, depth - 100];
    if (!options.missingGr) {
      row.push(
        options.invalidCurve && index === (options.invalidCurveAt ?? 3) ? 'bad'
          : options.blankCurve && index === 3 ? null : 60 + index,
      );
    }
    curves.push(row);
  }
  const lith = [
    ['井号', '道名', '顶深', '底深', '岩性'],
    [well, '岩性', 2000, 2100, '细砂岩'],
  ];
  const step = options.step ?? 0.125;
  const selectedBottom = options.selectedGroupRows
    ? 2000 + options.selectedGroupRows * step
    : 2100;
  const formation: unknown[][] = [
    ['井号', '道名', '层号', '顶深', '底深'],
    [well, '组', options.groupName ?? '测试组', 2000, selectedBottom],
    [well, '段', '测试段', 2000, 2100],
  ];
  if (options.selectedGroupRows) formation.push([well, '组', '组外层', selectedBottom, 2100]);
  const text = [
    ['井号', '道名', '层号', '顶深', '底深', '文本'],
    [well, '微相', null, 2000, 2100, options.noLabel ? null : options.label ?? '河口坝'],
  ];
  const suffix = options.suffix ? `-${well}井` : '';
  const workbook = XLSX.utils.book_new();
  if (!options.missingCoordinates) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['X', well === 'W-B' ? 110 : 100], ['Y', well === 'W-B' ? 210 : 200]]), '坐标');
  }
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(curves), `测井曲线${suffix}`);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(lith), `岩性道${suffix}`);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(formation), `地层单位道${suffix}`);
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(text), `文本道${suffix}`);
  return Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
}

try {
  const { db, importDanjing, closeDb } = await import('./db');
  const { listFormationGroups, preflightTraining, readTrainingCoordinates } = await import('./mlCore');
  const add = (well: string, options: FixtureOptions = {}): number => {
    const imported = importDanjing(workbookBytes(well, options), well, 'T');
    db.prepare('UPDATE danjing_dataset SET status=3 WHERE id=?').run(imported.id);
    return imported.id;
  };
  const overwrite = (id: number, bytes: Buffer): void => {
    fs.writeFileSync(
      path.join(process.env.DATA_DIR as string, 'danjing', String(id) + '.xlsx'),
      bytes,
    );
  };  const config = { formationGroup: '测试组', modelName: 'cnn', numFeats: ['GR'], epochs: 1, batchSize: 4, window: 16, stride: 8 };

  const validA = add('W-A', { suffix: true });
  const validB = add('W-B');
  const valid = preflightTraining('T', [validA, validB], config);
  assert.equal(valid.ok, true, valid.errors.join('\n'));
  assert.equal(valid.wells[0].wellName, 'W-A');
  assert.equal(valid.wells[0].formationGroup, '测试组');
  assert.ok((valid.wells[0].windowCount ?? 0) > 0);
  const coordinates = readTrainingCoordinates('T', [validA, validB]);
  assert.equal(coordinates.errors.length, 0, coordinates.errors.join('\n'));
  assert.deepEqual(coordinates.coordinates.map((item) => [item.x, item.y]), [[100, 200], [110, 210]]);
  assert.match(
    preflightTraining('T', [validA, validB], { ...config, formationGroup: '' }).errors.join('\n'),
    /必须选择一个地层组/,
  );
  const manual = preflightTraining('T', [validA, validB], {
    ...config,
    trainingMode: 'manual_split',
    validationDatasetIds: [validB],
  });
  assert.equal(manual.ok, true, manual.errors.join('\n'));
  assert.deepEqual(manual.trainingDatasetIds, [validA]);
  assert.deepEqual(manual.validationDatasetIds, [validB]);
  const groups = await listFormationGroups('T', [validA, validB]);
  assert.equal(groups.errors.length, 0);
  assert.equal(groups.groups.find((group) => group.name === '测试组')?.available, true);

  const missingCoordinates = add('W-COORD-MISSING', { missingCoordinates: true });
  const missingCoordinateResult = readTrainingCoordinates('T', [validA, missingCoordinates]);
  assert.match(missingCoordinateResult.errors.join('\n'), /缺少“坐标”Sheet/);

  const missingGroup = add('W-B2', { groupName: '其他组' });
  const partialGroups = await listFormationGroups('T', [validA, missingGroup]);
  assert.equal(partialGroups.groups.find((group) => group.name === '测试组')?.available, false);
  assert.match(preflightTraining('T', [validA, missingGroup], config).errors.join('\n'), /不存在地层组/);

  const outsideInvalid = add('W-B3', { rows: 40, selectedGroupRows: 24, invalidCurve: true, invalidCurveAt: 30 });
  const outsideResult = preflightTraining('T', [validA, outsideInvalid], config);
  assert.equal(outsideResult.ok, true, outsideResult.errors.join('\n'));

  const missingCurve = add('W-C', { missingGr: true });
  assert.equal(preflightTraining('T', [validA, missingCurve], config).ok, false);

  const invalidCurve = add('W-D', { invalidCurve: true });
  assert.match(preflightTraining('T', [validA, invalidCurve], config).errors.join('\n'), /为空或非数值/);

  const blankCurve = add('W-D2', { blankCurve: true });
  assert.match(preflightTraining('T', [validA, blankCurve], config).errors.join('\n'), /为空或非数值/);
  const duplicateDepth = add('W-E', { duplicateDepth: true });
  assert.match(preflightTraining('T', [validA, duplicateDepth], config).errors.join('\n'), /重复深度/);

  const descendingDepth = add('W-E2', { descendingDepth: true });
  assert.match(preflightTraining('T', [validA, descendingDepth], config).errors.join('\n'), /不是升序/);
  const shortWell = add('W-F', { rows: 12 });
  assert.match(preflightTraining('T', [validA, shortWell], config).errors.join('\n'), /不足窗口/);

  const noLabel = add('W-F2', { noLabel: true });
  assert.match(preflightTraining('T', [validA, noLabel], config).errors.join('\\n'), /没有可训练的“微相”标签/);
  const uniqueLabel = add('W-G', { label: '仅此井类别' });
  assert.match(preflightTraining('T', [validA, uniqueLabel], config).errors.join('\n'), /未覆盖的微相/);

  const mixedWell = add('W-H');
  overwrite(mixedWell, workbookBytes('W-H', { mixedWell: true }));
  assert.match(preflightTraining('T', [validA, mixedWell], config).errors.join('\\n'), /必须且只能包含一口井/);

  const missingSheet = add('W-I');
  const missingWorkbook = XLSX.read(workbookBytes('W-I'), { type: 'buffer' });
  const textSheet = missingWorkbook.SheetNames.find((name) => name.startsWith('文本道')) as string;
  missingWorkbook.SheetNames = missingWorkbook.SheetNames.filter((name) => name !== textSheet);
  delete missingWorkbook.Sheets[textSheet];
  overwrite(
    missingSheet,
    Buffer.from(XLSX.write(missingWorkbook, { type: 'buffer', bookType: 'xlsx' })),
  );
  assert.match(preflightTraining('T', [validA, missingSheet], config).errors.join('\\n'), /text 分类 Sheet 数量应为 1/);

  const unusualStep = add('W-J', { step: 0.25 });
  const unusualStepResult = preflightTraining('T', [validA, unusualStep], config);
  assert.equal(unusualStepResult.ok, true, unusualStepResult.errors.join('\n'));
  assert.match(unusualStepResult.warnings.join('\n'), /0.2500m/);

  // ---- 分级瀑布（strict）：失败必须拦截在正确的阶段，且不再执行后续级别 ----
  const missingCurveResult = preflightTraining('T', [validA, missingCurve], config);
  assert.equal(missingCurveResult.stage, 'curves', '曲线列缺失应拦截于曲线逐行校验');
  const missingGroupResult = preflightTraining('T', [validA, missingGroup], config);
  assert.equal(missingGroupResult.stage, 'structure', '地层组缺失应拦截于轻量结构');
  const noLabelResult = preflightTraining('T', [validA, noLabel], config);
  assert.equal(noLabelResult.stage, 'structure', '无标签应拦截于轻量结构');
  const badConfigResult = preflightTraining('T', [validA], config);
  assert.equal(badConfigResult.stage, 'config', '井数不足应拦截于配置与状态');
  assert.equal(badConfigResult.wells.length, 0, 'S0 失败不应产出任何井摘要');

  // ---- fast 模式：S0–S2 同样拦截；曲线级问题放行给 Worker 兜底 ----
  const fastReused = preflightTraining('T', [validA, validB], config, { mode: 'fast' });
  assert.equal(fastReused.ok, true, fastReused.errors.join('\n'));
  assert.equal(fastReused.mode, 'fast');
  assert.ok((fastReused.wells[0].windowCount ?? 0) > 0, '严格通过条目可被快速请求复用（信息超集）');
  // 独立键（window 不同）强制走 fast 的全新计算路径：曲线统计为 null。
  const fastValid = preflightTraining('T', [validA, validB], { ...config, window: 24 }, { mode: 'fast' });
  assert.equal(fastValid.ok, true, fastValid.errors.join('\n'));
  assert.equal(fastValid.mode, 'fast');
  assert.equal(fastValid.wells[0].wellName, 'W-A');
  assert.equal(fastValid.wells[0].windowCount, null, 'fast 全新计算不解析曲线表，窗口数应为 null');
  assert.equal(fastValid.wells[0].depthMin, null);
  assert.deepEqual(fastValid.labelNames, ['河口坝']);
  // 曲线级缺陷（缺列/重复深度/乱序）在 fast 下放行 —— 由 Python 端全量校验兜底。
  // 此前 strict 调用已在同一键缓存了「curves 阶段失败」条目；快速请求不得复用它（隔离规则）。
  assert.equal(preflightTraining('T', [validA, missingCurve], config, { mode: 'fast' }).ok, true);
  assert.equal(preflightTraining('T', [validA, duplicateDepth], config, { mode: 'fast' }).ok, true);
  assert.equal(preflightTraining('T', [validA, descendingDepth], config, { mode: 'fast' }).ok, true);
  // 结构级与覆盖级缺陷 fast 同样拦截（便宜且决定训练是否有意义）。
  assert.equal(
    preflightTraining('T', [validA, missingGroup], config, { mode: 'fast' }).stage,
    'structure',
  );
  assert.equal(
    preflightTraining('T', [validA, uniqueLabel], config, { mode: 'fast' }).stage,
    'structure',
    '覆盖违规应在轻量结构阶段被拦截（标签集来自小表）',
  );
  // 手动划分 fast：坐标检查仍执行（坐标表只有 2 行，属轻量级别）。
  const fastManual = preflightTraining('T', [validA, validB], {
    ...config,
    trainingMode: 'manual_split',
    validationDatasetIds: [validB],
  }, { mode: 'fast' });
  assert.equal(fastManual.ok, true, fastManual.errors.join('\n'));
  closeDb();
  console.log('mlCore.selftest: PASS');
} finally {
  // Windows：断言失败时 db 句柄尚未关闭，直接 rmSync 会 EPERM 并掩盖真实错误 → 重试容忍。
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}
