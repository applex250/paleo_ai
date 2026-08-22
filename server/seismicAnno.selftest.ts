/**
 * 地震相标注校验自测（docs/seismic-facies-plan.md §6）：
 * 受控词表校验（必填/词表值/未知键）、剖面选择与点数校验、ROI 相交判定、
 * 同剖面 ROI 不重叠 DB 检查 + asciiJson 头转义。
 * 运行：npx tsx server/seismicAnno.selftest.ts（唯一前缀 + 结束清理，不碰业务数据）
 */
import {
  CERTAINTY,
  checkRoiNoOverlap,
  KIND_MAX_PTS,
  KIND_MIN_PTS,
  parsePts,
  parseSectionSel,
  roiOverlaps,
  sectionKey,
} from './seismic';
import { checkSeismicFacets, SF_REQUIRED, sfLabel } from '../shared/seismicFacets';
import { cachedPrepare, db } from './db';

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

console.log('--- 受控词表校验 checkSeismicFacets ---');
{
  const ok = checkSeismicFacets(
    { amplitude: '高振幅', continuity: '连续', config: '前积(S形)' },
    true,
  );
  assert(ok.ok, '合法必填三项通过');
  const miss = checkSeismicFacets({ amplitude: '高振幅' }, true);
  assert(!miss.ok && miss.error.includes('连续性'), `缺必填报错: ${!miss.ok ? miss.error : ''}`);
  const bad = checkSeismicFacets({ amplitude: '超高振幅', continuity: '连续', config: '平行' }, true);
  assert(!bad.ok && bad.error.includes('不合法'), `词表外值拒绝: ${!bad.ok ? bad.error : ''}`);
  const unk = checkSeismicFacets({ amplitude: '高振幅', continuity: '连续', config: '平行', extra: 'x' }, true);
  assert(!unk.ok && unk.error.includes('未知'), '未知键拒绝');
  const optional = checkSeismicFacets(
    { amplitude: '低振幅', continuity: '断续', config: '空白', frequency: '高频', form: '席状' },
    true,
  );
  assert(optional.ok, '全五项通过');
  const none = checkSeismicFacets(null, false);
  assert(none.ok, 'roi（requireAll=false）可空');
  assert(SF_REQUIRED.length === 3, '必填三项');
}

console.log('--- sfLabel 概要 ---');
{
  const s = sfLabel({ amplitude: '高振幅', continuity: '连续', config: '平行', frequency: '高频' });
  assert(s === '高振幅·连续·高频·平行', `顺序拼接: ${s}`);
}

console.log('--- 剖面选择 parseSectionSel ---');
{
  const il = parseSectionSel({ kind: 'il', pos: 1500 });
  assert(il.ok && il.sel.kind === 'il' && il.sel.pos === 1500, 'il 剖面');
  const path = parseSectionSel({ kind: 'path', points: [[1000, 500], [1002, 503]] });
  assert(path.ok && path.sel.kind === 'path', 'path 剖面');
  assert(!parseSectionSel({ kind: 'xx', pos: 1 }).ok, '未知 kind 拒绝');
  assert(!parseSectionSel({ kind: 'il', pos: 'abc' }).ok, 'pos 非整数拒绝');
  assert(!parseSectionSel({ kind: 'path', points: [[1, 2]] }).ok, 'path 单点拒绝');
  assert(sectionKey({ kind: 'il', pos: 5 }) === 'il:5', 'sectionKey il');
  assert(
    sectionKey({ kind: 'path', points: [[1, 2], [3, 4]] }) === 'path:[[1,2],[3,4]]',
    'sectionKey path 含点列',
  );
}

console.log('--- 点数校验 parsePts ---');
{
  for (const [kind, min] of Object.entries(KIND_MIN_PTS)) {
    const bad = parsePts(Array.from({ length: min - 1 }, () => [1, 1]), kind);
    assert(!bad.ok, `${kind} 少于 ${min} 点拒绝`);
  }
  assert(parsePts([[1, 2]], 'point').ok, 'point 单点通过');
  assert(parsePts([[1, 2], [3, 4], [5, 6]], 'polygon').ok, 'polygon 三点通过');
  assert(!parsePts([[1, 2], [3, 4]], 'polygon').ok, 'polygon 两点拒绝');
  assert(!parsePts([[1, 2], [3, 4], [5, 6]], 'roi').ok, 'roi 三点拒绝');
  assert(!parsePts([[1, 'x']], 'point').ok, '非数字坐标拒绝');
  assert(!parsePts(Array.from({ length: KIND_MAX_PTS.line + 1 }, (_, i) => [i, i]), 'line').ok, 'line 点数超上限拒绝');
}

console.log('--- ROI 相交判定 roiOverlaps ---');
{
  const a: Array<[number, number]> = [
    [10, 100],
    [20, 200],
  ];
  assert(roiOverlaps(a, [[15, 150], [25, 250]]), '相交');
  assert(!roiOverlaps(a, [[30, 100], [40, 200]]), '相离');
  assert(!roiOverlaps(a, [[20, 100], [40, 200]]), '边贴边（x 相接）不算相交');
  assert(roiOverlaps(a, [[12, 180], [18, 220]]), '部分重叠');
  // 对角点乱序也应正确归一化
  assert(
    roiOverlaps(
      [
        [20, 200],
        [10, 100],
      ],
      [
        [15, 150],
        [25, 250],
      ],
    ),
    '对角点乱序仍判相交',
  );
}

console.log('--- 同剖面 ROI 不重叠（DB 级）---');
{
  const PREFIX = `__selftest_seis_${Date.now()}`;
  const file = `${PREFIX}.sgy`;
  const sel = { kind: 'il' as const, pos: 1500 };
  const insert = cachedPrepare(
    `INSERT INTO seismic_annotations (filename, kind, section, geometry, status, created_at)
     VALUES (?, 'roi', ?, ?, 'draft', ?)`,
  );
  insert.run(file, JSON.stringify(sel), JSON.stringify([[10, 100], [20, 200]]), new Date().toISOString());
  const r1 = checkRoiNoOverlap(file, sel, [[15, 150], [25, 250]]);
  assert(r1 !== null && r1.includes('相交'), `同剖面相交拒绝: ${r1}`);
  assert(checkRoiNoOverlap(file, sel, [[30, 100], [40, 200]]) === null, '同剖面相离通过');
  assert(checkRoiNoOverlap(file, { kind: 'xl', pos: 1500 }, [[10, 100], [20, 200]]) === null, '不同剖面通过');
  assert(CERTAINTY.join() === '确定,较确定,存疑', '把握度三档');
  // 清理
  db.prepare('DELETE FROM seismic_annotations WHERE filename = ?').run(file);
  assert(checkRoiNoOverlap(file, sel, [[15, 150], [25, 250]]) === null, '删除后不再冲突');
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
