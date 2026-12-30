// 地震相标注数据导出（地震数据标注结果）：浏览器端渲染当前剖面 PNG + 组装 GeoJSON mask，
// SEG-Y 来源剖面另附 2D 剖面 SEG-Y（原始振幅，服务端生成），一起上传到 qiepian 分类。
// PNG 在浏览器端生成：SEG-Y 用现成的 renderToCanvas 烘焙（原始振幅 + 灰阶，全幅 1px/采样，
// 与当前显示配色/属性无关，导出确定性）；图片剖面直接用配准裁切 canvas（原图像素）。
import { renderToCanvas } from './colormaps';
import { buildSliceExportJson, exportBaseName, type ExportPathColumns, type ImageSize } from './annoGeoJson';
import { apiFetch } from '../services/http';
import { fetchSeismicBin } from '../services/seismic';
import type { ImageRegistration } from '../shared/seismicImage';
import type { SectionSel, SeismicAnnotation, SeismicPanelData } from './types';

export { segyExportSize } from './annoGeoJson';

export const RENDER_NOTE_SEGY =
  '原始振幅（attr=raw），99 分位裁剪后灰阶映射；完整剖面按工作台显示比例重采样（dataCols×dataRows 为原始道数×采样数）';
export const RENDER_NOTE_IMAGE = '配准裁切后的原图像素（未缩放、未调色）';

export const canvasToPngBlob = (canvas: HTMLCanvasElement): Promise<Blob> =>
  new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png');
  });

/**
 * SEG-Y 剖面：重新拉取 raw 属性并灰阶烘焙（不复用当前显示面板，避免属性/配色影响导出），
 * 再按目标尺寸重采样成完整剖面 PNG。
 */
export const renderSegySectionPng = async (
  filename: string,
  sel: SectionSel,
  target: (panel: SeismicPanelData) => ImageSize,
): Promise<{ blob: Blob; panel: SeismicPanelData; imageSize: ImageSize }> => {
  const q = `name=${encodeURIComponent(filename)}`;
  const url =
    sel.kind === 'path'
      ? `/api/seismic/path_section.bin?${q}&points=${sel.points.map((p) => p.join(',')).join(';')}&attr=raw`
      : `/api/seismic/section.bin?${q}&${sel.kind}=${sel.pos}&attr=raw`;
  const panel = await fetchSeismicBin(url);
  const src = renderToCanvas(panel, 'grayS');
  const imageSize = target(panel);
  let out = src;
  if (imageSize.width !== src.width || imageSize.height !== src.height) {
    out = document.createElement('canvas');
    out.width = imageSize.width;
    out.height = imageSize.height;
    const ctx = out.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, src.width, src.height, 0, 0, out.width, out.height);
  }
  const blob = await canvasToPngBlob(out);
  return { blob, panel, imageSize };
};

/** 请求当前剖面的 2D SEG-Y（原始振幅、大端 IBM 浮点，仅 SEG-Y 来源剖面）。 */
export const fetchSegySectionBlob = async (filename: string, sel: SectionSel): Promise<Blob> => {
  const q = `name=${encodeURIComponent(filename)}`;
  const url =
    sel.kind === 'path'
      ? `/api/seismic/path_section.sgy?${q}&points=${sel.points.map((p) => p.join(',')).join(';')}`
      : `/api/seismic/section.sgy?${q}&${sel.kind}=${sel.pos}`;
  const res = await apiFetch(url);
  if (!res.ok) {
    let reason = `HTTP ${res.status}`;
    try {
      const d = (await res.json()) as { error?: string };
      if (d?.error) reason = String(d.error);
    } catch {
      /* 非 JSON 响应保留状态码 */
    }
    throw new Error(reason);
  }
  return res.blob();
};

interface UploadResult {
  ok: boolean;
  error?: string;
}

const uploadQiepian = async (name: string, project: string, body: Blob): Promise<UploadResult> => {
  const qs = new URLSearchParams({ filename: name, project });
  try {
    const res = await apiFetch(`/api/datasets/qiepian?${qs.toString()}`, { method: 'POST', body });
    if (res.ok) return { ok: true };
    let reason = `HTTP ${res.status}`;
    try {
      const d = (await res.json()) as { error?: string };
      if (d?.error) reason = String(d.error);
    } catch {
      /* 非 JSON 响应保留状态码 */
    }
    return { ok: false, error: reason };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '网络错误' };
  }
};

export interface ExportSliceInput {
  source: string;
  sourceFormat: 'segy' | 'image';
  project: string;
  sel: SectionSel;
  panel: Pick<SeismicPanelData, 'rows' | 'cols' | 'traceAxis' | 'yAxis'>;
  pngBlob: Blob;
  /** PNG 实际尺寸（缺省 = 数据网格 cols×rows，如图片剖面的裁切图） */
  imageSize?: ImageSize;
  annotations: SeismicAnnotation[];
  /** 任意测线剖面：逐道 (Inline, Xline)，随导出写入 metadata.pathColumns */
  pathColumns?: ExportPathColumns;
  /** 图片剖面：配准记录，随导出写入 metadata.registration */
  registration?: ImageRegistration;
  /** 二维单测线无可用 Inline/Crossline 道头：JSON 用道号，配对 SEG-Y 的 IL/XL 清零 */
  traceOrdered?: boolean;
  render: string;
}

export interface ExportSliceResult {
  ok: boolean;
  error?: string;
  baseName?: string;
  count?: number;
  /** 已上传的 2D 剖面 SEG-Y 文件名（图片剖面无原始地震道，不生成） */
  sgy?: string;
}

const deleteQiepian = async (name: string): Promise<void> => {
  await apiFetch(`/api/datasets/qiepian?name=${encodeURIComponent(name)}`, { method: 'DELETE' }).catch(
    () => undefined,
  );
};

/**
 * 上传 PNG + JSON（SEG-Y 来源剖面另附 .sgy）；任一步失败回删已上传文件，不留下孤儿文件。
 * 同一剖面再次导出 = 覆盖（服务端 file_dataset INSERT OR REPLACE + 覆盖写盘）。
 */
export const exportSlicePair = async (input: ExportSliceInput): Promise<ExportSliceResult> => {
  const project = input.project.trim();
  if (!project) return { ok: false, error: '该数据集没有项目归属，无法导出到地震数据标注结果' };
  const baseName = exportBaseName(input.source, input.sel);
  const pngName = `${baseName}.png`;
  const jsonName = `${baseName}.json`;
  const sgyName = input.sourceFormat === 'segy' ? `${baseName}.sgy` : undefined;
  const json = buildSliceExportJson({
    source: input.source,
    sourceFormat: input.sourceFormat,
    sel: input.sel,
    panel: input.panel,
    annotations: input.annotations,
    imageName: pngName,
    imageSize: input.imageSize,
    pathColumns: input.pathColumns,
    registration: input.registration,
    sgy: sgyName,
    traceOrdered: input.traceOrdered,
    render: input.render,
  });
  if (json.features.length === 0) return { ok: false, error: '当前剖面没有可导出的标注' };
  let sgyBlob: Blob | null = null;
  if (sgyName) {
    try {
      sgyBlob = await fetchSegySectionBlob(input.source, input.sel);
    } catch (e) {
      return { ok: false, error: `SEG-Y 生成失败：${e instanceof Error ? e.message : String(e)}` };
    }
  }

  const uploaded: string[] = [];
  const rollback = async (): Promise<void> => {
    for (const name of uploaded.reverse()) await deleteQiepian(name);
  };
  const up1 = await uploadQiepian(pngName, project, input.pngBlob);
  if (!up1.ok) return { ok: false, error: `PNG 上传失败：${up1.error}` };
  uploaded.push(pngName);
  const jsonBlob = new Blob([JSON.stringify(json, null, 2)], { type: 'application/octet-stream' });
  const up2 = await uploadQiepian(jsonName, project, jsonBlob);
  if (!up2.ok) {
    await rollback();
    return { ok: false, error: `JSON 上传失败：${up2.error}` };
  }
  uploaded.push(jsonName);
  if (sgyName && sgyBlob) {
    const up3 = await uploadQiepian(sgyName, project, sgyBlob);
    if (!up3.ok) {
      await rollback();
      return { ok: false, error: `SEG-Y 上传失败：${up3.error}` };
    }
    uploaded.push(sgyName);
  }
  return { ok: true, baseName, count: json.features.length, sgy: sgyName };
};
