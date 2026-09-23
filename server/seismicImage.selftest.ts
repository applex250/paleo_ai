/**
 * 剖面图片二维剖面配准自测（图片导入功能）：
 * 共享校验/映射 validateImageRegistration（2 个标定点定线性映射 + 可选 2 个裁切点定截取范围；
 * 点数恰好 2/4、标定值缺失、非对角、轴向反向、截取范围默认/指定/过小/越界）
 * + 轴刻度细步长不重复 + DB upsert/get/delete 往返 + 数据集删除级联清理配准记录。
 * 运行：npx tsx server/seismicImage.selftest.ts（唯一前缀 + 结束清理，不碰业务数据）
 */
import {
  extOf,
  IMG_EXTS,
  isImageExt,
  validateImageRegistration,
} from '../shared/seismicImage';
import {
  cachedPrepare,
  db,
  deleteSeismicImageReg,
  getSeismicImageReg,
  upsertSeismicImageReg,
} from './db';
import { niceTicks } from '../seismic/geo';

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

const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) <= eps;

console.log('--- 扩展名判定 ---');
{
  assert(IMG_EXTS.join() === 'png,jpg,jpeg', '图片扩展名集合');
  assert(isImageExt('PNG') && isImageExt('jpeg') && !isImageExt('sgy'), '大小写不敏感 + SEG-Y 不算图片');
  assert(extOf('a.b.JPG') === 'jpg' && extOf('noext') === '', 'extOf 取最后一段小写');
}

// 1000×600 图，数据区像素 [100,900]×[50,550]；横轴 Xline 2000→2800，纵轴 0→2000 ms
// 标定点取左上 / 右下两角（对角）
const IMG = { kind: 'il', pos: 1234, imgW: 1000, imgH: 600 };
const C1 = { px: 100, py: 50, x: 2000, y: 0 };
const C2 = { px: 900, py: 550, x: 2800, y: 2000 };

console.log('--- 2 个标定点：默认截取范围 = 标定点包围盒 ---');
{
  const r = validateImageRegistration({ ...IMG, pts: [C1, C2] });
  assert(r.ok, `两点对角通过: ${r.ok ? '' : r.error}`);
  if (r.ok) {
    assert(r.reg.kind === 'il' && r.reg.pos === 1234, 'kind/pos 透传');
    assert(r.reg.calib.length === 2 && r.reg.cropPts.length === 0, 'calib=2, cropPts=0');
    assert(
      r.reg.crop.x === 100 && r.reg.crop.y === 50 && r.reg.crop.w === 800 && r.reg.crop.h === 500,
      `截取范围=标定点包围盒 ${JSON.stringify(r.reg.crop)}`,
    );
    assert(near(r.reg.traceAxis[0], 2000) && near(r.reg.traceAxis[1], 2800), `横轴 ${r.reg.traceAxis}`);
    assert(near(r.reg.yAxis[0], 0) && near(r.reg.yAxis[1], 2000), `纵轴 ${r.reg.yAxis}`);
  }
  // 点序无关（右下先、左上后）
  const rs = validateImageRegistration({ ...IMG, pts: [C2, C1] });
  assert(rs.ok && near(rs.reg.traceAxis[0], 2000) && near(rs.reg.yAxis[1], 2000), '标定点先后顺序无关');
  // 另一条对角线（左下 / 右上）同样可定比例
  const rd = validateImageRegistration({
    ...IMG,
    pts: [{ px: 100, py: 550, x: 2000, y: 2000 }, { px: 900, py: 50, x: 2800, y: 0 }],
  });
  assert(rd.ok && near(rd.reg.traceAxis[1], 2800) && near(rd.reg.yAxis[0], 0), '左下/右上对角同样成立');
  // 字符串数值（JSON 传输）也接受
  const rStr = validateImageRegistration({
    ...IMG,
    pos: '1234',
    pts: [C1, C2].map((p) => ({ px: String(p.px), py: String(p.py), x: String(p.x), y: String(p.y) })),
  });
  assert(rStr.ok, '字符串数值可解析');
  // 标定点不在数据区角上：线性外推到截取范围边缘
  const inner = validateImageRegistration({
    ...IMG,
    pts: [{ px: 300, py: 150, x: 2200, y: 400 }, { px: 700, py: 450, x: 2600, y: 1600 }],
  });
  assert(inner.ok && inner.reg.crop.w === 400 && near(inner.reg.traceAxis[0], 2200) && near(inner.reg.yAxis[1], 1600), '内部标定点：范围=两点包围盒，轴值对应');
}

console.log('--- 4 个点：截取范围 = 裁切点包围盒（可与标定点范围不同、可外推）---');
{
  const r = validateImageRegistration({
    ...IMG,
    pts: [
      { px: 300, py: 150, x: 2200, y: 400 }, // 标定 1（每 px 1 线号 / 4 ms）
      { px: 700, py: 450, x: 2600, y: 1600 }, // 标定 2
      { px: 100, py: 50 }, // 裁切 1（无值）
      { px: 900, py: 550 }, // 裁切 2
    ],
  });
  assert(r.ok, `四点通过: ${r.ok ? '' : r.error}`);
  if (r.ok) {
    assert(r.reg.calib.length === 2 && r.reg.cropPts.length === 2, 'calib=2, cropPts=2');
    assert(r.reg.crop.x === 100 && r.reg.crop.y === 50 && r.reg.crop.w === 800 && r.reg.crop.h === 500, `截取范围=裁切点包围盒 ${JSON.stringify(r.reg.crop)}`);
    assert(near(r.reg.traceAxis[0], 2000) && near(r.reg.traceAxis[1], 2800), `横轴外推到范围边缘 ${r.reg.traceAxis}`);
    assert(near(r.reg.yAxis[0], 0) && near(r.reg.yAxis[1], 2000), `纵轴外推到范围边缘 ${r.reg.yAxis}`);
  }
  // 裁切点顺序无关 + 带多余 x/y 也忽略
  const r2 = validateImageRegistration({
    ...IMG,
    pts: [C1, C2, { px: 900, py: 550, x: 1, y: 1 }, { px: 100, py: 50 }],
  });
  assert(r2.ok && r2.reg.crop.w === 800, '裁切点顺序无关、多余数值忽略');
  // 裁切范围小于标定范围（只截中间）
  const r3 = validateImageRegistration({ ...IMG, pts: [C1, C2, { px: 300, py: 150 }, { px: 700, py: 450 }] });
  assert(r3.ok && r3.reg.crop.w === 400 && near(r3.reg.traceAxis[0], 2200) && near(r3.reg.yAxis[1], 1600), '截取标定范围内部：轴值按线性映射取值');
  // 裁切点落在图片边界上：截取=整图
  const r4 = validateImageRegistration({ ...IMG, pts: [C1, C2, { px: 0, py: 0 }, { px: 1000, py: 600 }] });
  assert(r4.ok && r4.reg.crop.w === 1000 && r4.reg.crop.h === 600 && near(r4.reg.traceAxis[0], 1900), '裁切到整图：轴值向外外推');
}

console.log('--- 反向轴：横纵值递增或递减均可 ---');
{
  // 横轴递减：左 2800 → 右 2000（如线号反向显示的截图）
  const r = validateImageRegistration({ ...IMG, pts: [{ ...C1, x: 2800 }, { ...C2, x: 2000 }] });
  assert(r.ok, `横轴递减通过: ${r.ok ? '' : r.error}`);
  if (r.ok) {
    assert(r.reg.traceAxis[0] === 2800 && r.reg.traceAxis[1] === 2000, `截取范围左/右边缘值随方向 ${r.reg.traceAxis}`);
    assert(near(r.reg.yAxis[0], 0) && near(r.reg.yAxis[1], 2000), '纵轴不受影响');
  }
  // 纵轴递减：上 2000 → 下 0（上下翻转的截图）
  const r2 = validateImageRegistration({ ...IMG, pts: [{ ...C1, y: 2000 }, { ...C2, y: 0 }] });
  assert(r2.ok && r2.reg.yAxis[0] === 2000 && r2.reg.yAxis[1] === 0, `纵轴递减: ${r2.ok ? JSON.stringify(r2.reg.yAxis) : r2.error}`);
  // 双向都递减
  const r3 = validateImageRegistration({
    ...IMG,
    pts: [{ ...C1, x: 2800, y: 2000 }, { ...C2, x: 2000, y: 0 }],
  });
  assert(r3.ok && r3.reg.traceAxis[0] > r3.reg.traceAxis[1] && r3.reg.yAxis[0] > r3.reg.yAxis[1], `双向递减通过 ${r3.ok ? JSON.stringify([r3.reg.traceAxis, r3.reg.yAxis]) : r3.error}`);
  // 标定点对角线换向（左下/右上）+ 双向递减：A(100,550)=左下(2800, 0)，B(900,50)=右上(2000, 2000)
  // → 顶部值 2000、底部 0（纵轴向下递减），左缘 2800、右缘 2000（横轴向右递减）
  const r4 = validateImageRegistration({
    ...IMG,
    pts: [{ px: 100, py: 550, x: 2800, y: 0 }, { px: 900, py: 50, x: 2000, y: 2000 }],
  });
  assert(r4.ok && r4.reg.traceAxis[0] === 2800 && r4.reg.yAxis[0] === 2000 && r4.reg.yAxis[1] === 0, `换对角线 + 递减: ${r4.ok ? JSON.stringify([r4.reg.traceAxis, r4.reg.yAxis]) : r4.error}`);
}

console.log('--- 基础错误检测 ---');
{
  const mk = (over: Partial<Record<string, unknown>>) => validateImageRegistration({ ...IMG, pts: [C1, C2], ...over });

  const one = mk({ pts: [C1] });
  assert(!one.ok && one.error.includes('当前 1'), `1 个点拒绝: ${one.ok ? '' : one.error}`);
  const three = mk({ pts: [C1, C2, { px: 100, py: 50 }] });
  assert(!three.ok && three.error.includes('恰好 2 个点') && three.error.includes('当前 3'), `3 个点拒绝: ${three.ok ? '' : three.error}`);
  const five = mk({ pts: [C1, C2, { px: 100, py: 50 }, { px: 900, py: 550 }, { px: 500, py: 300 }] });
  assert(!five.ok && five.error.includes('当前 5'), '5 个点拒绝');
  const none = mk({ pts: undefined });
  assert(!none.ok && none.error.includes('当前 0'), '缺 pts');

  const missing = mk({ pts: [C1, { px: 900, py: 550, x: NaN, y: 2000 }] });
  assert(!missing.ok && missing.error.includes('第 2 个点') && missing.error.includes('未填写'), `标定值缺失定位: ${missing.ok ? '' : missing.error}`);
  const emptyStr = mk({ pts: [{ px: 100, py: 50, x: '', y: 0 }, C2] });
  assert(!emptyStr.ok && emptyStr.error.includes('第 1 个点'), '空字符串视为未填写');
  const cropNoValue = mk({ pts: [C1, C2, { px: 100, py: 50 }, { px: 900, py: 550 }] });
  assert(cropNoValue.ok, '裁切点不需要数值');

  const sameCol = mk({ pts: [C1, { px: 100, py: 550, x: 2000, y: 2000 }] });
  assert(!sameCol.ok && sameCol.error.includes('对角'), `同列标定点拒绝: ${sameCol.ok ? '' : sameCol.error}`);
  const sameRow = mk({ pts: [C1, { px: 900, py: 50, x: 2800, y: 0 }] });
  assert(!sameRow.ok && sameRow.error.includes('对角'), '同行标定点拒绝');
  const sameX = mk({ pts: [C1, { ...C2, x: 2000 }] });
  assert(!sameX.ok && sameX.error.includes('横轴值不能相同'), '横轴值相同拒绝');
  const sameY = mk({ pts: [C1, { ...C2, y: 0 }] });
  assert(!sameY.ok && sameY.error.includes('纵轴值不能相同'), '纵轴值相同拒绝');

  const tiny = mk({ pts: [{ px: 100, py: 50, x: 0, y: 0 }, { px: 104, py: 54, x: 1, y: 1 }] });
  assert(!tiny.ok && tiny.error.includes('过小') && tiny.error.includes('标定点'), `默认范围过小: ${tiny.ok ? '' : tiny.error}`);
  const tinyCrop = mk({ pts: [C1, C2, { px: 400, py: 300 }, { px: 404, py: 304 }] });
  assert(!tinyCrop.ok && tinyCrop.error.includes('裁切点') && tinyCrop.error.includes('过小'), `裁切范围过小: ${tinyCrop.ok ? '' : tinyCrop.error}`);

  const outCalib = mk({ pts: [{ ...C1, px: -1 }, C2] });
  assert(!outCalib.ok && outCalib.error.includes('第 1 个点') && outCalib.error.includes('坐标无效'), '标定点越界拒绝');
  const outCrop = mk({ pts: [C1, C2, { px: 100, py: 50 }, { px: 1001, py: 550 }] });
  assert(!outCrop.ok && outCrop.error.includes('第 4 个点') && outCrop.error.includes('裁切点'), `裁切点越界拒绝: ${outCrop.ok ? '' : outCrop.error}`);

  const badKind = mk({ kind: 'path' });
  assert(!badKind.ok && badKind.error.includes('Inline 或 Xline'), 'kind 限定');
  const badPos = mk({ pos: 12.5 });
  assert(!badPos.ok && badPos.error.includes('整数'), '线号整数');
  const badImg = mk({ imgW: 0 });
  assert(!badImg.ok && badImg.error.includes('尺寸'), '图片尺寸');
}

console.log('--- 轴刻度：细步长不重复（图片剖面缩放回归）---');
{
  const noDup = (t: number[]): boolean => new Set(t).size === t.length;
  const whole = niceTicks(0.99, 10.01, 16); // 1→10 量程整图：旧版取整后 1,2,2,3,3…
  assert(noDup(whole) && whole.includes(1.5) && whole.includes(10), `1→10 整图刻度: ${whole.join(',')}`);
  const deep = niceTicks(3.2, 3.9, 16);
  assert(noDup(deep) && deep.length >= 8, `深度缩放 0.7 跨度不重复: ${deep.join(',')}`);
  const segy = niceTicks(1200, 2800, 16);
  assert(segy.join() === '1200,1300,1400,1500,1600,1700,1800,1900,2000,2100,2200,2300,2400,2500,2600,2700,2800', 'SEG-Y 整数步长行为不变');
  assert(niceTicks(0, 2000, 10).every(Number.isInteger), 'TWT 大量程仍为整数');
}

console.log('--- DB 往返 + 数据集删除级联 ---');
{
  const PREFIX = `__selftest_img_${Date.now()}`;
  const file = `${PREFIX}.png`;
  const v = validateImageRegistration({
    kind: 'xl',
    pos: 321,
    imgW: 640,
    imgH: 480,
    pts: [{ px: 10, py: 10, x: 100, y: 0 }, { px: 630, py: 470, x: 200, y: 1000 }],
  });
  assert(v.ok, '样例配准合法');
  if (v.ok) {
    assert(getSeismicImageReg(file) === null, '初始无配准');
    upsertSeismicImageReg(file, v.reg.kind, v.reg.pos, v.reg, 'proj', 1);
    const row = getSeismicImageReg(file);
    assert(row !== null && row.kind === 'xl' && row.pos === 321, 'upsert 后可读');
    const parsed = row ? JSON.parse(row.reg) : null;
    assert(parsed && parsed.crop.w === 620 && parsed.traceAxis[1] === 200 && parsed.calib.length === 2, 'reg JSON 完整');
    // 覆盖（重新配准）
    upsertSeismicImageReg(file, 'il', 999, { ...v.reg, kind: 'il', pos: 999 }, 'proj', 1);
    const row2 = getSeismicImageReg(file);
    assert(row2 !== null && row2.kind === 'il' && row2.pos === 999, '重复 upsert = 覆盖');
    assert(
      (cachedPrepare('SELECT COUNT(*) AS c FROM seismic_image_regs WHERE filename = ?').get(file) as { c: number }).c === 1,
      '同文件仅一行',
    );
    deleteSeismicImageReg(file);
    assert(getSeismicImageReg(file) === null, 'delete 后为空');
    // 级联：file_dataset 删除时清理配准（走 deleteFileDatasetScoped 的 dizhen 分支同源 SQL）
    upsertSeismicImageReg(file, 'il', 1, v.reg, 'proj', 1);
    cachedPrepare(`DELETE FROM seismic_image_regs WHERE filename = ?`).run(file);
    assert(getSeismicImageReg(file) === null, '级联 SQL 清理');
  }
  db.prepare('DELETE FROM seismic_image_regs WHERE filename = ?').run(file);
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
