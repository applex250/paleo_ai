// 2D 地震剖面 → SEG-Y rev1（大端、4 字节 IBM 浮点）写出器。
// 数据来自 CubeReader 的原始剖面（raw 振幅），不是浏览器展示用的 int16 量化/裁剪结果；
// 每道 240 B 道头 + 每样值 4 B，道头标准位置：Inline 189–192、Crossline 193–196（big-endian int32），
// 采样数 115–116，采样间隔 117–118（μs），延迟记录时间 109–110（ms）。
// 无 Inline/Crossline 道头的二维单测线（CubeMeta.traceOrdered）不伪造线号：IL/XL 清零、只按物理道序；
// 有真实线号的二维/三维剖面仍按真实线号写道头。
// 仅写单条 2D 剖面（il / xl / 任意折线），不是整个三维数据体。
import type { CubeReader } from './segyCore';

export const SEGY_TEXT_HEADER_BYTES = 3200;
export const SEGY_BIN_HEADER_BYTES = 400;
export const SEGY_TRACE_HEADER_BYTES = 240;

/** IEEE float64/JS number → IBM System/360 32-bit 浮点位型（SEG-Y 格式码 1）。 */
export const f32ToIbm = (value: number): number => {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? 0x8000_0000 : 0;
  let v = Math.abs(value);
  let exp = 64;
  while (v >= 1) {
    v /= 16;
    exp++;
  }
  while (v < 1 / 16) {
    v *= 16;
    exp--;
  }
  if (exp <= 0) return 0; // 下溢
  let mant = Math.round(v * 2 ** 24);
  if (mant >= 2 ** 24) {
    mant = Math.round(mant / 16);
    exp++;
  }
  if (exp > 127) return (sign | 0x7f00_0000 | 0x00ff_ffff) >>> 0; // 上溢饱和
  return (sign | (exp << 24) | (mant & 0x00ff_ffff)) >>> 0;
};

const clampInt16 = (v: number): number => {
  if (!Number.isFinite(v)) return 0;
  const n = Math.round(v);
  return n > 32767 ? 32767 : n < -32768 ? -32768 : n;
};

const asciiCard = (line: string): string => {
  const ascii = line.replace(/[^\x20-\x7e]/g, '?');
  return ascii.length >= 80 ? ascii.slice(0, 80) : ascii + ' '.repeat(80 - ascii.length);
};

export interface SegySectionBufferInput {
  /** 源数据集文件名（写入文本卷头，仅 ASCII） */
  sourceName: string;
  /** 剖面名称，如 INLINE 1400 */
  sectionLabel: string;
  /** [rows, cols] 行主序：rows=每道采样数，cols=道数（每道是一条剖面道） */
  data: Float32Array;
  rows: number;
  cols: number;
  /** 每道的 Inline / Crossline 线号（长度 = cols；非整数会四舍五入到 int32 道头） */
  inlineNo: ArrayLike<number>;
  crosslineNo: ArrayLike<number>;
  /** 采样间隔（μs） */
  sampleIntervalUs: number;
  /** 起始时间/延迟记录时间（ms） */
  t0Ms: number;
  /** 附加说明行（写入文本卷头） */
  notes?: string[];
}

/** 把二维剖面数据写成单卷 SEG-Y rev1（大端、IBM 浮点）Buffer。 */
export const buildSegySectionBuffer = (input: SegySectionBufferInput): Buffer => {
  const { data, rows, cols, sourceName, sectionLabel } = input;
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows <= 0 || cols <= 0) {
    throw new Error(`SEG-Y 剖面尺寸非法: rows=${rows}, cols=${cols}`);
  }
  if (rows > 32767) throw new Error(`SEG-Y 每道采样数超过 rev1 上限 32767: ${rows}`);
  if (data.length < rows * cols) throw new Error('SEG-Y 剖面样值不足');
  const dtUs = clampInt16(input.sampleIntervalUs);
  if (dtUs <= 0) throw new Error(`SEG-Y 采样间隔非法: ${input.sampleIntervalUs} μs`);
  const t0Ms = clampInt16(input.t0Ms);

  const text = Buffer.alloc(SEGY_TEXT_HEADER_BYTES);
  const lines: string[] = new Array(40).fill('');
  lines[0] = 'C 1 2D SEISMIC SECTION EXPORT (AILABELING)';
  lines[1] = `C 2 SOURCE DATASET: ${sourceName}`;
  lines[2] = `C 3 SECTION: ${sectionLabel}`;
  lines[3] = `C 4 TRACES: ${cols}  SAMPLES/TRACE: ${rows}`;
  lines[4] = `C 5 SAMPLE INTERVAL: ${dtUs} US  START TIME: ${t0Ms} MS`;
  lines[5] = 'C 6 SAMPLE FORMAT: 4-BYTE IBM FLOAT (CODE 1), BIG-ENDIAN';
  lines[6] = 'C 7 TRACE HEADERS: INLINE @189-192, CROSSLINE @193-196';
  (input.notes ?? []).forEach((n, i) => {
    if (8 + i <= 38) lines[7 + i] = `C ${8 + i} ${n}`;
  });
  lines[39] = 'C 40 END OF TEXTUAL HEADER';
  for (let i = 0; i < 40; i++) {
    text.write(asciiCard(lines[i] ?? ''), i * 80, 80, 'ascii');
  }

  const bin = Buffer.alloc(SEGY_BIN_HEADER_BYTES);
  bin.writeInt32BE(1, 0); // 3201–3204 job id
  bin.writeInt16BE(Math.min(cols, 32767), 12); // 3213–3214 data traces per record
  bin.writeInt16BE(dtUs, 16); // 3217–3218 sample interval (μs)
  bin.writeInt16BE(dtUs, 18); // 3219–3220 original sample interval
  bin.writeInt16BE(rows, 20); // 3221–3222 samples per trace
  bin.writeInt16BE(rows, 22); // 3223–3224 original samples per trace
  bin.writeInt16BE(1, 24); // 3225–3226 format code: 4-byte IBM float
  bin.writeInt16BE(1, 26); // 3227–3228 ensemble fold
  bin.writeInt16BE(3, 28); // 3229–3230 sorting code: single fold continuous profile
  bin.writeInt16BE(1, 54); // 3255–3256 measurement system: meters
  bin.writeInt16BE(0x0100, 300); // 3501–3502 SEG-Y rev 1.0
  bin.writeInt16BE(1, 302); // 3503–3504 fixed length trace flag
  bin.writeInt16BE(0, 304); // 3505–3506 extended textual headers

  const traceBytes = SEGY_TRACE_HEADER_BYTES + rows * 4;
  const out = Buffer.alloc(SEGY_TEXT_HEADER_BYTES + SEGY_BIN_HEADER_BYTES + cols * traceBytes);
  text.copy(out, 0);
  bin.copy(out, SEGY_TEXT_HEADER_BYTES);
  const base = SEGY_TEXT_HEADER_BYTES + SEGY_BIN_HEADER_BYTES;

  for (let c = 0; c < cols; c++) {
    const tr = out.subarray(base + c * traceBytes, base + (c + 1) * traceBytes);
    tr.writeInt32BE(c + 1, 0); // 1–4 trace sequence number within line
    tr.writeInt32BE(c + 1, 4); // 5–8 trace sequence number within file
    tr.writeInt32BE(c + 1, 12); // 13–16 trace number within original field record
    tr.writeInt32BE(c + 1, 20); // 21–24 ensemble number
    tr.writeInt16BE(1, 28); // 29–30 trace identification code: seismic data
    tr.writeInt16BE(1, 34); // 35–36 data use: production
    tr.writeInt16BE(1, 70); // 71–72 source/group scalar
    tr.writeInt16BE(t0Ms, 108); // 109–110 delay recording time (ms)
    tr.writeInt16BE(rows, 114); // 115–116 number of samples
    tr.writeInt16BE(dtUs, 116); // 117–118 sample interval (μs)
    tr.writeInt32BE(Math.round(Number(input.inlineNo[c] ?? 0)), 188); // 189–192 inline
    tr.writeInt32BE(Math.round(Number(input.crosslineNo[c] ?? 0)), 192); // 193–196 crossline
    tr.writeInt16BE(1, 214); // 215–216 time scalar
    const sampleOff = SEGY_TRACE_HEADER_BYTES;
    for (let r = 0; r < rows; r++) {
      tr.writeUInt32BE(f32ToIbm(data[r * cols + c]), sampleOff + r * 4);
    }
  }
  return out;
};

type SegySel =
  | { kind: 'il' | 'xl'; pos: number }
  | { kind: 'path'; points: Array<[number, number]> };

/** 从已解析的 CubeReader 生成当前 2D 剖面的 SEG-Y（raw 原始振幅）。 */
export const buildSectionSegy = (reader: CubeReader, sel: SegySel, sourceName: string): Buffer => {
  const meta = reader.meta;
  const dtUs = Math.max(1, Math.round(meta.dtMs * 1000));
  const t0Ms = Math.round(meta.samplesMs[0] ?? meta.t0Ms);
  const traceOrdered = meta.traceOrdered === true;
  if (sel.kind === 'path') {
    const { section, cols: pathCols } = reader.pathSection(sel.points);
    const pathText = sel.points.map((p) => `${p[0]},${p[1]}`).join('; ');
    return buildSegySectionBuffer({
      sourceName,
      sectionLabel: `ARBITRARY PATH (${sel.points.length} POINTS)`,
      data: section.data,
      rows: section.rows,
      cols: section.cols,
      inlineNo: pathCols.map((p) => p[0]),
      crosslineNo: pathCols.map((p) => p[1]),
      sampleIntervalUs: dtUs,
      t0Ms,
      notes: [
        'ARBITRARY LINE: INLINE/CROSSLINE TRACE HEADERS ROUNDED TO NEAREST INTEGER',
        `PATH: ${pathText}`,
      ],
    });
  }
  if (sel.kind === 'il') {
    const section = reader.inlineSection(sel.pos);
    if (traceOrdered) {
      // 无真实线号：不要用内部虚拟的 ilines=[1]/xlines=[1..N] 伪造 Inline/Crossline 道头。
      // 导出 SEG-Y 仅按物理道序承载数据，JSON 侧同样按道号（traceOrdered）对齐。
      return buildSegySectionBuffer({
        sourceName,
        sectionLabel: '2D TRACE-ORDERED PROFILE',
        data: section.data,
        rows: section.rows,
        cols: section.cols,
        inlineNo: new Array<number>(section.cols).fill(0),
        crosslineNo: new Array<number>(section.cols).fill(0),
        sampleIntervalUs: dtUs,
        t0Ms,
        notes: ['2D TRACE-ORDERED: NO INLINE/CROSSLINE HEADERS (189-196 ZERO); TRACES IN PHYSICAL ORDER'],
      });
    }
    const xlines = meta.xlines;
    const span = xlines[xlines.length - 1] - xlines[0];
    const step = section.cols > 1 ? span / (section.cols - 1) : 0;
    const xlineNo = Array.from({ length: section.cols }, (_, i) => xlines[0] + i * step);
    return buildSegySectionBuffer({
      sourceName,
      sectionLabel: `INLINE ${sel.pos}`,
      data: section.data,
      rows: section.rows,
      cols: section.cols,
      inlineNo: new Array<number>(section.cols).fill(sel.pos),
      // 与 JSON traceAxis/scale 的线性道轴一致（常规数据 = meta.xlines 原值）
      crosslineNo: xlineNo,
      sampleIntervalUs: dtUs,
      t0Ms,
      notes: [`XLINE RANGE: ${meta.xlines[0]}..${meta.xlines[meta.xlines.length - 1]}`],
    });
  }
  const section = reader.xlineSection(sel.pos);
  if (traceOrdered) {
    return buildSegySectionBuffer({
      sourceName,
      sectionLabel: '2D TRACE-ORDERED PROFILE',
      data: section.data,
      rows: section.rows,
      cols: section.cols,
      inlineNo: new Array<number>(section.cols).fill(0),
      crosslineNo: new Array<number>(section.cols).fill(0),
      sampleIntervalUs: dtUs,
      t0Ms,
      notes: ['2D TRACE-ORDERED: NO INLINE/CROSSLINE HEADERS (189-196 ZERO); TRACES IN PHYSICAL ORDER'],
    });
  }
  const ilines = meta.ilines;
  const span = ilines[ilines.length - 1] - ilines[0];
  const step = section.cols > 1 ? span / (section.cols - 1) : 0;
  const inlineNo = Array.from({ length: section.cols }, (_, i) => ilines[0] + i * step);
  return buildSegySectionBuffer({
    sourceName,
    sectionLabel: `XLINE ${sel.pos}`,
    data: section.data,
    rows: section.rows,
    cols: section.cols,
    inlineNo,
    crosslineNo: new Array<number>(section.cols).fill(sel.pos),
    sampleIntervalUs: dtUs,
    t0Ms,
    notes: [`ILINE RANGE: ${meta.ilines[0]}..${meta.ilines[meta.ilines.length - 1]}`],
  });
};
