/**
 * 地层组缓存自测（空间换时间优化）：
 * 1. 冷调用生成缓存，结果与无缓存路径一致；
 * 2. 热调用（磁盘 + LRU）结果一致，且内容相同的不同 id 文件命中同一条目；
 * 3. 源文件内容变化 → 新哈希 → 自动失效重算；
 * 4. 结构错误（缺必需 sheet）也被缓存且重复调用一致；
 * 5. warmFormationCache 预热后 listFormationGroups 直接命中。
 *
 * 运行：npm run test:formation-cache   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as XLSX from 'xlsx';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-formation-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

const { db, importDanjing, closeDb } = await import('./db');
const { listFormationGroups, warmFormationCache } = await import('./mlCore');

function workbookBytes(well: string, groupName: string): Buffer {
  const curves: unknown[][] = [['井号', '深度', 'GR']];
  for (let i = 0; i < 32; i++) curves.push([well, 2000 + i * 0.125, 60 + i]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(curves), '测井曲线');
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '顶深', '底深', '岩性'], [well, '岩性', 2000, 2004, '砂岩']]),
    '岩性道',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '层号', '顶深', '底深'], [well, '组', groupName, 2000, 2004]]),
    '地层单位道',
  );
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([['井号', '道名', '层号', '顶深', '底深', '文本'], [well, '微相', null, 2000, 2004, '河口坝']]),
    '文本道',
  );
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as ArrayBuffer);
}

const addDataset = (well: string, groupName: string, bytes?: Buffer): number => {
  const imported = importDanjing(bytes ?? workbookBytes(well, groupName), well, 'T');
  db.prepare('UPDATE danjing_dataset SET status=3 WHERE id=?').run(imported.id);
  return imported.id;
};
const danjingPath = (id: number): string =>
  path.join(process.env.DATA_DIR as string, 'danjing', String(id) + '.xlsx');

let exitCode = 0;
try {
  const cacheDir = path.join(process.env.DATA_DIR as string, 'ml', 'formation-cache');

  // ---- 1. 冷调用：解析 + 落盘缓存，结果与直接解析一致 ----
  const a = addDataset('W-A', '测试组');
  const b = addDataset('W-B', '测试组');
  const cold = await listFormationGroups('T', [a, b]);
  assert.equal(cold.errors.length, 0, '冷调用不应有错误：' + cold.errors.join(';'));
  const coldGroup = cold.groups.find((g) => g.name === '测试组');
  assert.ok(coldGroup, '冷调用应返回测试组');
  assert.equal(coldGroup?.available, true, '两口井同组 → available');
  assert.deepEqual(
    coldGroup?.wells.map((w) => w.wellName).sort(),
    ['W-A', 'W-B'],
    '组内井名正确',
  );
  assert.deepEqual(
    coldGroup?.wells[0]?.intervals,
    [{ top: 2000, bottom: 2004 }],
    '区间顶底深正确',
  );
  assert.ok(fs.readdirSync(cacheDir).length >= 2, '冷调用后应写入缓存条目');

  // ---- 2. 热调用：磁盘/LRU 命中，结果与冷调用一致 ----
  const hot = await listFormationGroups('T', [a, b]);
  assert.deepEqual(hot, cold, '热调用结果应与冷调用完全一致');

  // 内容相同的不同 id → 命中同一条目（键是内容哈希，不是路径/id）
  const aBytes = fs.readFileSync(danjingPath(a));
  const same = addDataset('W-A', '测试组', aBytes);
  const viaSame = await listFormationGroups('T', [same]);
  assert.equal(
    viaSame.groups.find((g) => g.name === '测试组')?.available,
    false,
    '单口井 available=false（ids.length<2），但组仍应返回',
  );
  assert.equal(
    fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json')).length,
    2,
    '相同内容的第二口井不应新增缓存条目',
  );

  // ---- 3. 源文件内容变化 → 哈希变 → 失效重算 ----
  fs.writeFileSync(danjingPath(b), workbookBytes('W-B', '新组'));
  const refreshed = await listFormationGroups('T', [a, b]);
  assert.equal(refreshed.errors.length, 0);
  assert.ok(
    refreshed.groups.some((g) => g.name === '新组'),
    '文件改写后应看到新组',
  );
  assert.equal(
    refreshed.groups.find((g) => g.name === '测试组')?.available,
    false,
    '新组只有一口井 → 旧组 available=false',
  );

  // ---- 4. 结构错误（缺必需 sheet）也被缓存且重复一致 ----
  const badWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet([['井号', '深度', 'GR'], ['W-X', 1, 2]]), '测井曲线');
  const badBytes = Buffer.from(XLSX.write(badWb, { type: 'buffer', bookType: 'xlsx' }) as ArrayBuffer);
  const badId = addDataset('W-X', 'unused', badBytes);
  const badFirst = await listFormationGroups('T', [badId]);
  assert.ok(
    badFirst.errors.some((e) => e.includes('结构不符合要求') || e.includes('数量应为 1') || e.includes('无法读取')),
    '坏工作簿应产生错误：' + badFirst.errors.join(';'),
  );
  assert.equal(badFirst.groups.length, 0, '坏工作簿不应产出任何组');
  const badSecond = await listFormationGroups('T', [badId]);
  assert.deepEqual(badSecond.errors, badFirst.errors, '错误结果也应被缓存且重复一致');

  // ---- 5. 预热：warmFormationCache 后缓存就绪 ----
  const c = addDataset('W-C', '预热组');
  const cacheBefore = fs.readdirSync(cacheDir).length;
  await warmFormationCache(c);
  assert.ok(
    fs.readdirSync(cacheDir).length > cacheBefore,
    'warmFormationCache 应写入缓存条目',
  );
  const warmed = await listFormationGroups('T', [c]);
  assert.ok(
    warmed.groups.some((g) => g.name === '预热组'),
    '预热后应能返回预热组',
  );

  console.log('formationCache.selftest: PASS');
} catch (error) {
  console.error('formationCache.selftest: FAIL');
  console.error(error);
  exitCode = 1;
} finally {
  try {
    closeDb();
  } catch {
    /* ignore */
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
process.exitCode = exitCode;
