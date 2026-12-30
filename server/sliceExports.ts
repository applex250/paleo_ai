// 地震数据标注结果配对：qiepian 分类下 <基名>.png + <基名>.json 成对即一条导出记录，
// SEG-Y 来源剖面另可带 <基名>.sgy（2D 剖面 SEG-Y）；图片剖面没有 .sgy。
// 纯函数：文件行 + JSON 读取器注入，便于自测；路由层负责 scope 过滤与磁盘读取。
import { formatBytes } from './util';
import { isSliceExportJson, resolveExportScale, sliceScaleText } from '../seismic/annoGeoJson';
import type { SectionSel } from '../seismic/types';

export interface SliceFileRow {
  filename: string;
  project?: string;
  sizeBytes: number;
  date: string;
}

export interface SlicePairOut {
  name: string;
  png: string;
  json: string;
  /** 配对的 2D 剖面 SEG-Y 文件名（旧导出/图片剖面可能没有） */
  sgy?: string;
  project?: string;
  date: string;
  sizeText: string;
  /** JSON 元数据可解析；坏文件仍列出（可下载/删除）但不可预览 */
  ok: boolean;
  source?: string;
  sourceFormat?: 'segy' | 'image';
  section?: SectionSel;
  /** 二维无 Inline/Crossline 道头（v5+）：剖面横轴为道号，列表/预览不按 Inline/Xline 命名 */
  traceOrdered?: boolean;
  width?: number;
  height?: number;
  /** 坐标尺度摘要（v2+ 才有；v1 旧文件无 scale） */
  scaleText?: string;
  counts?: { total: number; confirmed: number; draft: number; byKind: Record<string, number> };
  exportedAt?: string;
}

const extOf = (f: string): string => (f.includes('.') ? (f.split('.').pop() as string).toLowerCase() : '');

export const pairSliceExports = (
  rows: SliceFileRow[],
  readJson: (filename: string) => unknown,
): SlicePairOut[] => {
  const groups = new Map<string, { png?: SliceFileRow; json?: SliceFileRow; sgy?: SliceFileRow }>();
  for (const r of rows) {
    const ext = extOf(r.filename);
    if (ext !== 'png' && ext !== 'json' && ext !== 'sgy') continue;
    const base = r.filename.slice(0, -(ext.length + 1));
    const g = groups.get(base) ?? {};
    if (ext === 'png') g.png = r;
    else if (ext === 'json') g.json = r;
    else g.sgy = r;
    groups.set(base, g);
  }
  const out: SlicePairOut[] = [];
  for (const [name, g] of groups) {
    if (!g.png || !g.json) continue;
    const item: SlicePairOut = {
      name,
      png: g.png.filename,
      json: g.json.filename,
      sgy: g.sgy?.filename,
      project: g.png.project ?? g.json.project,
      date: [g.png.date, g.json.date, g.sgy?.date ?? ''].sort().reverse()[0],
      sizeText: formatBytes((g.png.sizeBytes || 0) + (g.json.sizeBytes || 0) + (g.sgy?.sizeBytes || 0)),
      ok: false,
    };
    try {
      const d = readJson(g.json.filename);
      if (isSliceExportJson(d)) {
        const m = d.metadata;
        item.ok = true;
        item.source = m.source;
        item.sourceFormat = m.sourceFormat;
        item.section = m.section;
        item.traceOrdered = m.traceOrdered === true;
        item.width = Number(m.width);
        item.height = Number(m.height);
        // v2 直接读 metadata.scale；v1 旧文件按端点值现算同一尺度（与预览尺标一致）
        item.scaleText = sliceScaleText({ scale: resolveExportScale(m) }) ?? undefined;
        item.counts = m.counts;
        item.exportedAt = m.exportedAt;
      }
    } catch {
      /* JSON 损坏：ok=false */
    }
    out.push(item);
  }
  out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.name.localeCompare(b.name)));
  return out;
};
