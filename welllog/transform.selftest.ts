/**
 * transformWellLog 自测：测井白名单/表头序/有效数值过滤、离散数值列、
 * 保留列排除、同名测井优先、DT/AC/RT/RXO 独立、MLR 不进测井、非曲线轨道收敛。
 * 运行：npx tsx welllog/transform.selftest.ts
 */
import { DEFAULT_TRACKS, wellLogBaseTracks } from './config';
import { transformWellLog } from './transform';
import { MEASURED_CURVE_ALLOWLIST } from '../shared/wellWorkbookSchema';

let passed = 0;
let failed = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) {
    passed++;
    console.log(`  OK  ${msg}`);
  } else {
    failed++;
    console.error(`  FAIL ${msg}`);
  }
}

function assertEq(a: unknown, b: unknown, msg: string): void {
  const ok = Object.is(a, b) || JSON.stringify(a) === JSON.stringify(b);
  assert(ok, `${msg} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);
}

type Matrix = unknown[][];

function measuredMatrix(headers: string[], rows: unknown[][]): Matrix {
  return [headers, ...rows];
}

console.log('--- DEFAULT_TRACKS 仅六条 ---');
{
  const labels = DEFAULT_TRACKS.map((t) => t.label);
  assertEq(labels, ['组', '段', '岩性', '微相', '亚相', '相'], 'DEFAULT_TRACKS labels');
  assert(
    !DEFAULT_TRACKS.some((t) =>
      ['系', '统', '体系域', '层序', '岩性描述'].includes(t.label),
    ),
    '不含系/统/体系域/层序/岩性描述',
  );
}

console.log('--- 测井白名单 ∩ 表头 ∩ 有效数值，保表头序 ---');
{
  // 表头故意打乱白名单顺序：GR 在 CAL 前；含非白名单 CNCF；含全缺测 PE
  const headers = [
    '井号',
    '深度',
    'TVD',
    'TVDSS',
    'GR',
    'CNCF',
    'CAL',
    'PE',
    'DT',
    'AC',
    'RT',
    'RXO',
    'MLR4C',
    'MLR1C',
  ];
  const rows: unknown[][] = [
    ['W1', 100, 100, -100, 50, 1.2, 8.5, -9999, 70, 71, 10, 5, 9, 4],
    ['W1', 100.125, 100.125, -100.125, 51, 1.3, 8.6, -9999, 72, 73, 11, 6, 10, 5],
  ];
  const sheets: Record<string, Matrix> = {
    测井曲线: measuredMatrix(headers, rows),
    岩性道: [
      ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
    ],
    地层单位道: [
      [
        '井号',
        '道名',
        '层号',
        '顶深',
        '顶TVD',
        '顶TVDSS',
        '底深',
        '底TVD',
        '底TVDSS',
        '相类型',
        '顶部不整合',
        '底部不整合',
        '底部未钻穿',
      ],
    ],
    文本道: [
      ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
    ],
  };
  const data = transformWellLog(sheets, 'W1');
  const names = data.curves.map((c) => c.name);

  // 仅白名单且有有效值；保测井表头顺序 GR → CAL → DT → AC → RT → RXO
  assertEq(names, ['GR', 'CAL', 'DT', 'AC', 'RT', 'RXO'], '测井曲线名与顺序');
  assert(!names.includes('CNCF'), '非白名单 CNCF 不进测井');
  assert(!names.includes('PE'), '全缺测 PE 过滤');
  assert(!names.includes('MLR4C') && !names.includes('MLR1C'), 'MLR 不因别名进测井');
  assert(names.includes('DT') && names.includes('AC'), 'DT 与 AC 独立');
  assert(names.includes('RT') && names.includes('RXO'), 'RT 与 RXO 独立');
  assertEq(data.curves.find((c) => c.name === 'DT')?.name, 'DT', 'DT name 不改写为 AC');
  assertEq(data.curves.find((c) => c.name === 'AC')?.name, 'AC', 'AC 独立名');
}

console.log('--- 离散：有效数值非保留列；测井同名优先 ---');
{
  // sheet 键序故意让离散出现在测井前，验证处理顺序仍测井优先
  const sheets: Record<string, Matrix> = {
    离散曲线: [
      ['井号', '深度', 'TVD', 'TVDSS', 'GR', 'TOC', 'PERM', '道名'],
      ['W1', 10, 10, -10, 999, 2.5, 100, 'x'],
      ['W1', 20, 20, -20, 998, 3.0, -9999, 'x'],
    ],
    测井曲线: [
      ['井号', '深度', 'TVD', 'TVDSS', 'GR', 'BS'],
      ['W1', 10, 10, -10, 40, 12],
      ['W1', 20, 20, -20, 41, 12.1],
    ],
    岩性道: [
      ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
    ],
    地层单位道: [
      [
        '井号',
        '道名',
        '层号',
        '顶深',
        '顶TVD',
        '顶TVDSS',
        '底深',
        '底TVD',
        '底TVDSS',
        '相类型',
        '顶部不整合',
        '底部不整合',
        '底部未钻穿',
      ],
    ],
    文本道: [
      ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
    ],
  };
  const data = transformWellLog(sheets, 'W1');
  const names = data.curves.map((c) => c.name);
  const gr = data.curves.find((c) => c.name === 'GR');

  assert(names.includes('GR'), '含 GR');
  assert(names.includes('BS'), '测井 BS');
  assert(names.includes('TOC'), '离散 TOC');
  // PERM 第二行 -9999 但第一行 100 → 应保留
  assert(names.includes('PERM'), '离散 PERM 有有效值');
  assert(!names.includes('井号') && !names.includes('深度') && !names.includes('TVD'), '排除保留列');
  assert(!names.includes('道名'), '排除道名保留列');
  // GR 来自测井（值 40/41），非离散 999
  assertEq(gr?.values[0], 40, '同名 GR 测井优先（值来自测井）');
  // 顺序：测井先（GR, BS）再离散新增（TOC, PERM）
  assertEq(names, ['GR', 'BS', 'TOC', 'PERM'], '测井优先后离散追加');
}

console.log('--- 白名单全集与 MLR 排除 ---');
{
  const headers = ['井号', '深度', 'TVD', 'TVDSS', ...MEASURED_CURVE_ALLOWLIST, 'MLR1C', 'MLR4C', 'EXTRA'];
  const row = ['W1', 1, 1, -1, ...MEASURED_CURVE_ALLOWLIST.map((_, i) => i + 1), 8, 9, 10];
  const sheets: Record<string, Matrix> = {
    测井曲线: [headers, row],
    岩性道: [
      ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
    ],
    地层单位道: [
      [
        '井号',
        '道名',
        '层号',
        '顶深',
        '顶TVD',
        '顶TVDSS',
        '底深',
        '底TVD',
        '底TVDSS',
        '相类型',
        '顶部不整合',
        '底部不整合',
        '底部未钻穿',
      ],
    ],
    文本道: [
      ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
    ],
  };
  const data = transformWellLog(sheets, 'W1');
  const names = data.curves.map((c) => c.name);
  assertEq(names, [...MEASURED_CURVE_ALLOWLIST], '测井 = 白名单全集（表头序）');
  assert(!names.includes('MLR1C') && !names.includes('MLR4C'), 'MLR 不进测井集');
  assert(!names.includes('EXTRA'), '非白名单 EXTRA 不进测井');
}

console.log('--- 非曲线：仅岩性/组/段/微相/亚相/相 ---');
{
  const sheets: Record<string, Matrix> = {
    测井曲线: [
      ['井号', '深度', 'TVD', 'TVDSS', 'GR'],
      ['W1', 100, 100, -100, 50],
    ],
    岩性道: [
      ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
      ['W1', '岩性', 100, 100, -100, 120, 120, -120, '泥岩'],
    ],
    地层单位道: [
      [
        '井号',
        '道名',
        '层号',
        '顶深',
        '顶TVD',
        '顶TVDSS',
        '底深',
        '底TVD',
        '底TVDSS',
        '相类型',
        '顶部不整合',
        '底部不整合',
        '底部未钻穿',
      ],
      ['W1', '组', '珠海组', 100, 100, -100, 200, 200, -200, '', '', '', ''],
      ['W1', '段', '一段', 100, 100, -100, 150, 150, -150, '', '', '', ''],
      ['W1', '砂层组', 'S1', 100, 100, -100, 110, 110, -110, '', '', '', ''],
    ],
    文本道: [
      ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
      ['W1', '微相', '', 100, 100, -100, 120, 120, -120, '潮道'],
      ['W1', '亚相', '', 100, 100, -100, 150, 150, -150, '潮坪'],
      ['W1', '相', '', 100, 100, -100, 200, 200, -200, '三角洲'],
      ['W1', '其它说明', '', 100, 100, -100, 110, 110, -110, '忽略'],
    ],
    // 不应解析的辅助 sheet
    体系域: [
      ['井号', '名称', '顶深', '底深'],
      ['W1', 'HST', 100, 150],
    ],
    层序: [
      ['井号', '名称', '顶深', '底深'],
      ['W1', 'SQ1', 100, 200],
    ],
    岩性描述: [
      ['井号', '道名', '顶深', '底深', '文本'],
      ['W1', '岩性描述', 100, 120, '灰绿色泥岩'],
    ],
    砂层组道: [
      ['井号', '道名', '层号', '顶深', '底深'],
      ['W1', '砂层组', 'A', 100, 110],
    ],
  };
  const data = transformWellLog(sheets, 'W1');
  assertEq(data.lithology.length, 1, '岩性 1 条');
  assertEq(data.lithology[0]?.lithology, '泥岩', '岩性名');
  assertEq(data.intervals?.formation.length, 1, '组 1 条');
  assertEq(data.intervals?.formation[0]?.name, '珠海组', '组名');
  assertEq(data.intervals?.member.length, 1, '段 1 条');
  assertEq(data.intervals?.member[0]?.name, '一段', '段名');
  assertEq(data.intervals?.facies.microPhase.length, 1, '微相 1');
  assertEq(data.intervals?.facies.subPhase.length, 1, '亚相 1');
  assertEq(data.intervals?.facies.phase.length, 1, '相 1');
  assertEq(data.intervals?.facies.microPhase[0]?.name, '潮道', '微相名');
  assertEq(data.intervals?.systemsTract.length, 0, '体系域不解析');
  assertEq(data.intervals?.sequence.length, 0, '层序不解析');
  assertEq(data.intervals?.lithologyDesc.length, 0, '岩性描述不解析');
  assertEq(data.intervals?.series.length, 0, '系统空');
  assertEq(data.intervals?.system.length, 0, '系空');
}

console.log('--- sheet 名带井号后缀仍可分类 ---');
{
  const sheets: Record<string, Matrix> = {
    '测井曲线-W1': [
      ['井号', '深度', 'TVD', 'TVDSS', 'ZDEN'],
      ['W1', 1, 1, -1, 2.4],
    ],
    '岩性道_W1': [
      ['井号', '道名', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '岩性'],
      ['W1', '岩性', 1, 1, -1, 2, 2, -2, '砂岩'],
    ],
    '地层单位道-W1': [
      [
        '井号',
        '道名',
        '层号',
        '顶深',
        '顶TVD',
        '顶TVDSS',
        '底深',
        '底TVD',
        '底TVDSS',
        '相类型',
        '顶部不整合',
        '底部不整合',
        '底部未钻穿',
      ],
      ['W1', '组', '恩平组', 1, 1, -1, 10, 10, -10, '', '', '', ''],
    ],
    '文本道_W1': [
      ['井号', '道名', '层号', '顶深', '顶TVD', '顶TVDSS', '底深', '底TVD', '底TVDSS', '文本'],
      ['W1', '相', '', 1, 1, -1, 10, 10, -10, '滨岸'],
    ],
  };
  const data = transformWellLog(sheets, 'W1');
  assertEq(data.curves.map((c) => c.name), ['ZDEN'], '后缀测井 sheet');
  assertEq(data.lithology[0]?.lithology, '砂岩', '后缀岩性');
  assertEq(data.intervals?.formation[0]?.name, '恩平组', '后缀组');
  assertEq(data.intervals?.facies.phase[0]?.name, '滨岸', '后缀相');
}

console.log('--- AI预测结果仅生成只读预测微相轨道数据 ---');
{
  const data = transformWellLog({
    测井曲线: [
      ['井号', '深度', 'GR'],
      ['W-P', 100, 10],
      ['W-P', 101, 11],
      ['W-P', 102, 12],
      ['W-P', 110, 13],
    ],
    AI预测结果: [
      ['井号', '深度', '预测标签', '预测微相', '预测置信度'],
      ['W-P', 100, 1, '河道', 0.7],
      ['W-P', 101, 1, '河道', 0.8],
      ['W-P', 102, 2, '河口坝', 0.9],
      ['W-P', 110, 2, '河口坝', 0.6],
    ],
  }, 'W-P');
  assertEq(
    data.intervals?.predictionMicroPhase?.map((item) => item.name),
    ['河道', '河口坝', '河口坝'],
    '同相连续点合并，大深度断点拆段',
  );
  assertEq(
    wellLogBaseTracks(true).map((track) => track.label),
    ['组', '段', '岩性', '预测微相', '微相', '亚相', '相'],
    '预测微相插入岩性与人工微相之间',
  );
}

console.log(`\n=== transform.selftest: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
