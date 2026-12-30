/**
 * 二维单测线 SEG-Y 导入 → 标注 JSON / 2D 剖面 SEG-Y 导出对齐自测。
 * 覆盖：
 *  1) 无 Inline/Crossline 道头（道序回退，traceOrdered）
 *  2) IL 固定、XL 变化（真实线号）
 *  3) XL 固定、IL 变化（真实线号）
 *  4) 整条线复用同一组线号（道序回退，不丢道）
 * 每个用例真实生成源 SEG-Y → buildCube/CubeReader → buildSliceExportJson → buildSectionSegy，
 * 再按 JSON 公式从导出的 SEG-Y 逐道读取道头与样值，与 JSON 元数据/标注 sectionCoords 逐项对拍。
 * 运行：npx tsx server/seismic2dExport.selftest.ts（临时目录，不触碰 data01/）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CubeReader, buildCube, ibmToF32, openSegyHeader } from './segyCore';
import { buildSectionSegy, buildSegySectionBuffer } from './segyWrite';
import { SLICE_EXPORT_VERSION, buildSliceExportJson } from '../seismic/annoGeoJson';
import type { SectionSel, SeismicAnnotation } from '../seismic/types';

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
const near = (a: number, b: number, tol = 1e-9): boolean => Math.abs(a - b) <= tol;

const NS = 5;
const NT = 4;
const data = new Float32Array(NS * NT);
for (let r = 0; r < NS; r++) {
  for (let c = 0; c < NT; c++) data[r * NT + c] = (c + 1) * 10 + r * 0.25;
}
const src01 = (N: number): number[] =>
  Array.from({ length: NT }, (_, i) => N + i);

interface Case {
  key: string;
  sourceName: string;
  inlineNo: number[];
  crosslineNo: number[];
  zeroHeaders?: boolean;
  /** 导入后应选择的剖面 */
  sel: Extract<SectionSel, { kind: 'il' | 'xl' }>;
  traceOrdered: boolean;
  expectedLabel: string;
  expectedUnit: string;
}

const cases: Case[] = [
  {
    key: 'no-hdr',
    sourceName: 'line2d-nohdr.sgy',
    inlineNo: src01(1000),
    crosslineNo: src01(500),
    zeroHeaders: true,
    sel: { kind: 'il', pos: 1 },
    traceOrdered: true,
    expectedLabel: '道号',
    expectedUnit: '道',
  },
  {
    key: 'with-il',
    sourceName: 'line2d-il.sgy',
    inlineNo: new Array<number>(NT).fill(1000),
    crosslineNo: src01(500),
    sel: { kind: 'il', pos: 1000 },
    traceOrdered: false,
    expectedLabel: 'Xline',
    expectedUnit: '线号',
  },
  {
    key: 'with-xl',
    sourceName: 'line2d-xl.sgy',
    inlineNo: src01(1000),
    crosslineNo: new Array<number>(NT).fill(500),
    sel: { kind: 'xl', pos: 500 },
    traceOrdered: false,
    expectedLabel: 'Inline',
    expectedUnit: '线号',
  },
  {
    key: 'same-line',
    sourceName: 'line2d-same.sgy',
    inlineNo: new Array<number>(NT).fill(1000),
    crosslineNo: new Array<number>(NT).fill(500),
    sel: { kind: 'il', pos: 1 },
    traceOrdered: true,
    expectedLabel: '道号',
    expectedUnit: '道',
  },
];

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'segy2dexport-selftest-'));
try {
  console.log('--- 二维单测线：导入 → JSON ↔ 2D SEG-Y 逐道/逐样对齐 ---');
  for (const kase of cases) {
    const fp = path.join(tmpRoot, kase.sourceName);
    let buf = buildSegySectionBuffer({
      sourceName: kase.sourceName,
      sectionLabel: 'SOURCE 2D LINE',
      data,
      rows: NS,
      cols: NT,
      inlineNo: kase.inlineNo,
      crosslineNo: kase.crosslineNo,
      sampleIntervalUs: 2000,
      t0Ms: 0,
    });
    const srcStride = 240 + NS * 4;
    if (kase.zeroHeaders) {
      // 清零标准 IL/XL 道头字节位，模拟只有道序、没有 Inline/Crossline 的二维线
      for (let t = 0; t < NT; t++) {
        buf.writeInt32BE(0, 3600 + t * srcStride + 188);
        buf.writeInt32BE(0, 3600 + t * srcStride + 192);
      }
    }
    fs.writeFileSync(fp, buf);

    const cache = path.join(tmpRoot, `cache-${kase.key}`);
    const meta = buildCube(fp, cache);
    assert(meta.dimension === '2d' && meta.traceOrdered === kase.traceOrdered, `[${kase.key}] 解析为二维 single-line，traceOrdered=${kase.traceOrdered}`);
    const reader = new CubeReader(cache);
    try {
      const sec = kase.sel.kind === 'il' ? reader.inlineSection(kase.sel.pos) : reader.xlineSection(kase.sel.pos);
      const traceAxis: [number, number] =
        kase.sel.kind === 'il'
          ? [meta.xlines[0], meta.xlines[meta.nXl - 1]]
          : [meta.ilines[0], meta.ilines[meta.nIl - 1]];
      const yAxis: [number, number] = [meta.samplesMs[0], meta.samplesMs[NS - 1]];
      const panel = { rows: sec.rows, cols: sec.cols, traceAxis, yAxis };
      const step = (traceAxis[1] - traceAxis[0]) / (NT - 1);
      const annotations: SeismicAnnotation[] = Array.from({ length: NT }, (_, t) => ({
        id: t + 1,
        filename: kase.sourceName,
        kind: 'point' as const,
        section: kase.sel,
        pts: [[traceAxis[0] + t * step, meta.samplesMs[2]]] as Array<[number, number]>,
        sf: null,
        confidence: null,
        certainty: null,
        status: 'confirmed' as const,
        description: null,
        createdBy: 1,
        createdAt: '2026-12-29T00:00:00.000Z',
        updatedAt: null,
      }));
      const json = buildSliceExportJson({
        source: kase.sourceName,
        sourceFormat: 'segy',
        sel: kase.sel,
        panel,
        annotations,
        imageName: 'out.png',
        sgy: 'out.sgy',
        traceOrdered: kase.traceOrdered,
        render: 'selftest',
        now: new Date('2026-12-29T00:00:00.000Z'),
      });
      const m = json.metadata;
      const info = m.sgyInfo!;
      assert(m.version === SLICE_EXPORT_VERSION && m.traceOrdered === kase.traceOrdered, `[${kase.key}] JSON v${SLICE_EXPORT_VERSION} 且 traceOrdered=${kase.traceOrdered}`);
      assert(
        m.traceAxisLabel === kase.expectedLabel &&
          m.scale.x.label === kase.expectedLabel &&
          m.scale.x.unit === kase.expectedUnit &&
          near(m.scale.x.perDataStep, step),
        `[${kase.key}] JSON 横轴 ${m.traceAxisLabel}/${m.scale.x.unit}，每道增量 ${m.scale.x.perDataStep}`,
      );
      assert(
        info.traces === m.dataCols &&
          info.samplesPerTrace === m.dataRows &&
          info.sampleIntervalUs === 2000 &&
          info.t0Ms === m.yAxis[0],
        `[${kase.key}] sgyInfo 道数/采样数/采样间隔/t0 与 JSON 一致`,
      );
      assert(
        info.traceOrdered === kase.traceOrdered &&
          info.lineHeaderMode === (kase.traceOrdered ? 'zero' : 'actual') &&
          info.traceHeaderRounding === (kase.traceOrdered ? 'none' : 'exact'),
        `[${kase.key}] sgyInfo 道头模式 ${info.lineHeaderMode} / rounding=${info.traceHeaderRounding}`,
      );
      if (kase.traceOrdered) {
        assert(info.traceColumns === undefined, `[${kase.key}] 无真实线号：sgyInfo 不输出虚拟 traceColumns`);
        assert(m.pixelCoord.includes('道头 189–196') && info.traceIndexFormula.includes('traceOrdered'), `[${kase.key}] JSON 明确 IL/XL 清零与道序公式`);
      } else {
        assert(info.traceHeaderRounding === 'exact', `[${kase.key}] 真实线号精确写出`);
        const expectInline = kase.sel.kind === 'il' ? new Array<number>(NT).fill(kase.sel.pos) : kase.inlineNo;
        const expectXline = kase.sel.kind === 'il' ? kase.crosslineNo : new Array<number>(NT).fill(kase.sel.pos);
        assert(
          info.traceColumns?.inline.join() === expectInline.join() &&
            info.traceColumns?.xline.join() === expectXline.join(),
          `[${kase.key}] traceColumns 逐道保留真实 IL/XL`,
        );
      }

      // 实际导出 SEG-Y（服务端 buildSectionSegy），并检查卷头/道头
      const outBuf = buildSectionSegy(reader, kase.sel, kase.sourceName);
      const outFp = path.join(tmpRoot, `out-${kase.key}.sgy`);
      fs.writeFileSync(outFp, outBuf);
      const h = openSegyHeader(outFp);
      assert(
        h.nTraces === NT && h.nSamples === NS && h.sampleIntervalUs === 2000 && h.t0Ms === 0 && h.formatCode === 1,
        `[${kase.key}] 导出 SEG-Y 卷头：${h.nTraces} 道 × ${h.nSamples} 采样，dt=${h.sampleIntervalUs}μs`,
      );
      const text = outBuf.subarray(0, 3200).toString('ascii');
      assert(
        kase.traceOrdered
          ? text.includes('2D TRACE-ORDERED PROFILE') && text.includes('INLINE/CROSSLINE HEADERS')
          : !text.includes('2D TRACE-ORDERED PROFILE'),
        `[${kase.key}] SEG-Y 文本卷头标明来源类型`,
      );

      let headersOk = true;
      for (let t = 0; t < NT; t++) {
        const off = h.dataStart + t * h.stride;
        const il = outBuf.readInt32BE(off + 188);
        const xl = outBuf.readInt32BE(off + 192);
        if (kase.traceOrdered) {
          if (il !== 0 || xl !== 0) headersOk = false;
        } else if (info.traceColumns) {
          if (il !== Math.round(info.traceColumns.inline[t]) || xl !== Math.round(info.traceColumns.xline[t])) {
            headersOk = false;
          }
        }
      }
      assert(
        headersOk,
        kase.traceOrdered
          ? `[${kase.key}] 导出 SEG-Y 所有道 IL/XL 道头清零`
          : `[${kase.key}] 导出 SEG-Y 全部 ${NT} 道 IL/XL 与 sgyInfo.traceColumns 一致`,
      );

      // 按 JSON 的 traceIndexFormula / sampleIndexFormula 把每个 feature 的 sectionCoords 定位到
      // 导出的 SEG-Y 道/采样，再与源 CubeReader 剖面样值逐点比较。
      let coordsOk = true;
      let count = 0;
      for (const f of json.features) {
        const [traceX, twt] = f.properties.sectionCoords[0];
        const ti = (traceX - m.traceAxis[0]) / m.scale.x.perDataStep;
        const si = (twt - m.yAxis[0]) / m.scale.sampleIntervalMs;
        const tiR = Math.round(ti);
        const siR = Math.round(si);
        if (!near(ti, tiR, 1e-6) || !near(si, siR, 1e-6) || tiR < 0 || tiR >= NT || siR < 0 || siR >= NS) {
          coordsOk = false;
          continue;
        }
        const v = ibmToF32(outBuf.readUInt32BE(h.dataStart + tiR * h.stride + 240 + siR * 4));
        const src = sec.data[siR * NT + tiR];
        if (!near(v, src, 1e-6)) coordsOk = false;
        count++;
      }
      assert(
        coordsOk && count === NT && json.features.length === NT,
        `[${kase.key}] JSON ${count} 个 sectionCoords → SEG-Y 道/采样索引 → 样值与源剖面逐点一致`,
      );
    } finally {
      reader.close();
    }
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\n结果: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
