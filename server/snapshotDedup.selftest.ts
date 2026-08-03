/**
 * 阶段八 快照内容寻址去重自测（plan §12.2/§12.3）：相同内容命中同一 canonical（不重复复制），
 * 任务输入硬链接到 canonical（新增磁盘 ~0），快照与源变更隔离。
 *
 * 运行：npm run test:snap   （隔离 DATA_DIR，不接触 data01/）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-labeling-snap-'));
process.env.DATA_DIR = path.join(tempRoot, 'data01');

const { ensureCanonicalSnapshot, linkSnapshot, sha256File, cleanOrphanSnapshots } = await import('./mlCore');
const { closeDb } = await import('./db');

const snapshotStoreBytes = (): number => {
  const dir = path.join(process.env.DATA_DIR!, 'ml', 'snapshots');
  if (!fs.existsSync(dir)) return 0;
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.xlsx'))
    .reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);
};

let exitCode = 0;
try {
  const srcA1 = path.join(tempRoot, 'a1.bin');
  const srcA2 = path.join(tempRoot, 'a2.bin'); // 与 a1 内容相同、路径不同
  const srcB = path.join(tempRoot, 'b.bin');
  fs.writeFileSync(srcA1, Buffer.from('content-A'.repeat(1000)));
  fs.writeFileSync(srcA2, Buffer.from('content-A'.repeat(1000)));
  fs.writeFileSync(srcB, Buffer.from('content-B-different'.repeat(1000)));

  // 1. 相同内容命中同一 canonical，存储不增长
  const r1 = ensureCanonicalSnapshot(srcA1);
  const sizeAfter1 = snapshotStoreBytes();
  const r1b = ensureCanonicalSnapshot(srcA2);
  assert.equal(r1b.hash, r1.hash, '相同内容应得相同 sha256');
  assert.equal(r1b.canonical, r1.canonical, '相同内容应命中同一 canonical');
  assert.equal(snapshotStoreBytes(), sizeAfter1, '重复内容不应新增 canonical 存储');

  // 2. 不同内容 → 不同 canonical
  const r2 = ensureCanonicalSnapshot(srcB);
  assert.notEqual(r2.hash, r1.hash, '不同内容应得不同 sha256');
  assert.ok(snapshotStoreBytes() > sizeAfter1, '不同内容应新增 canonical');

  // 3. 硬链接到 canonical：多个任务输入共享同一物理文件，新增磁盘 ~0
  const input1 = path.join(tempRoot, 'job1', 'input');
  const input2 = path.join(tempRoot, 'job2', 'input');
  fs.mkdirSync(input1, { recursive: true });
  fs.mkdirSync(input2, { recursive: true });
  const t1 = path.join(input1, '1.xlsx');
  const t2 = path.join(input2, '1.xlsx');
  const storeBeforeLink = snapshotStoreBytes();
  linkSnapshot(r1.canonical, t1);
  linkSnapshot(r1.canonical, t2);
  assert.equal(sha256File(t1), r1.hash, '任务输入应与 canonical 同内容');
  assert.equal(sha256File(t2), r1.hash);
  assert.equal(snapshotStoreBytes(), storeBeforeLink, '硬链接不应新增 canonical 存储（§12.3）');
  // 同文件系统硬链接 → 同 inode（若回退复制则内容仍等，二者择一通过）
  const sameInode = fs.statSync(t1).ino === fs.statSync(t2).ino;
  assert.ok(sameInode, '同文件系统应硬链接（同 inode）');

  // 4. 快照隔离：变更源不影响 canonical
  fs.appendFileSync(srcA1, Buffer.from('MUTATION'));
  assert.equal(sha256File(r1.canonical), r1.hash, '源变更后 canonical 应保持不变（快照隔离）');

  // 5. 孤儿 canonical 清理（plan §12.2.5）：测试库无 job 引用 → 全部为孤儿可清理
  const beforeClean = snapshotStoreBytes();
  assert.ok(beforeClean > 0, '清理前应有 canonical 存储');
  const result = cleanOrphanSnapshots();
  assert.ok(result.removed.length >= 2, `应清理孤儿 canonical，got ${result.removed.length}`);
  assert.equal(snapshotStoreBytes(), 0, '清理后 canonical 存储应归零');

  console.log('snapshotDedup.selftest: PASS');
} catch (error) {
  console.error('snapshotDedup.selftest: FAIL');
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
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
process.exitCode = exitCode;
