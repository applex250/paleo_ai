// 地震剖面图片（PNG/JPG）二维剖面配准（图片导入功能）：
// 图片不经过 SEG-Y 解析，直接以原图渲染；配准分两步——
//   ① 标定点 2 个（对角位置）：各填横轴值（Xline/Inline 线号）与纵轴值（TWT ms），
//      两点即唯一确定横、纵两条线性映射（像素 ↔ 线号/ms，等比例）；
//   ② 裁切点 2 个（可选）：只取像素位置，其包围盒 = 截取范围；不放则默认用两个标定点的包围盒。
// 点数只允许恰好 2 或 4（3 个属于裁切范围没放完）。
// 校验与映射为纯函数，前端（配准确认前的预检）与服务端（PUT 落库前）共用同一份实现。
export const IMG_EXTS = ['png', 'jpg', 'jpeg'] as const;

export const isImageExt = (ext: string): boolean =>
  IMG_EXTS.includes(ext.toLowerCase() as (typeof IMG_EXTS)[number]);

/** 从文件名取小写扩展名。 */
export const extOf = (filename: string): string =>
  filename.includes('.') ? (filename.split('.').pop() as string).toLowerCase() : '';

/** 标定点：图片像素 + 该处的横轴值（kind=il 为 Xline 号，kind=xl 为 Inline 号）与纵轴值（TWT ms）。 */
export interface RegCalibPoint {
  px: number;
  py: number;
  x: number;
  y: number;
}

/** 裁切点：只有图片像素位置。 */
export interface RegPixel {
  px: number;
  py: number;
}

/** 配准输入点（PUT 请求体 pts 的元素）：前 2 个须带 x/y，后 2 个只看 px/py。 */
export interface RegInputPoint {
  px: number;
  py: number;
  x?: number | null;
  y?: number | null;
}

/** 一份已确认的配准（服务端 seismic_image_regs.reg 的 JSON 结构）。 */
export interface ImageRegistration {
  kind: 'il' | 'xl';
  pos: number; // 本图片对应的测线号（Inline 或 Xline）
  imgW: number;
  imgH: number;
  /** 标定点，恰好 2 个 */
  calib: RegCalibPoint[];
  /** 裁切点，0 或 2 个；空 = 截取范围取标定点包围盒 */
  cropPts: RegPixel[];
  /** 截取范围（原图坐标系，已夹取到图片边界） */
  crop: { x: number; y: number; w: number; h: number };
  /** 截取范围左右边缘对应的横轴值（与 crop.w 像素等比例线性对应） */
  traceAxis: [number, number];
  /** 截取范围上下边缘对应的纵轴值（上浅下深，随像素等比例线性对应） */
  yAxis: [number, number];
}

export interface RegValidationInput {
  kind: unknown;
  pos: unknown;
  imgW: unknown;
  imgH: unknown;
  pts: unknown;
}

export type RegValidation =
  | { ok: true; reg: ImageRegistration }
  | { ok: false; error: string };

/** 数值解析：空串 / null / undefined / 布尔 视为缺失（Number('') 会得到 0，不能直接用）。 */
const num = (v: unknown): number =>
  v === '' || v == null || typeof v === 'boolean' ? NaN : Number(v);

/**
 * 配准基础错误检测 + 映射。用户契约：
 * - 点数恰好 2（只标定）或 4（标定 + 裁切范围），其他一律拒绝；
 * - 前 2 个标定点横纵值齐全，且必须取对角（横向、纵向像素都错开；横轴值、纵轴值也各不相同）；
 * - 轴向方向不限：横纵轴值随像素递增或递减都接受（截图可能反向显示，如线号右小左大）；
 * - 截取范围（裁切点包围盒，或默认标定点包围盒）落在图内且足够大。
 * 任何一项不满足都返回中文错误（调用方负责清空点位并提示重新标注）。
 */
export const validateImageRegistration = (input: RegValidationInput): RegValidation => {
  if (input.kind !== 'il' && input.kind !== 'xl') {
    return { ok: false, error: '测线类型必须是 Inline 或 Xline' };
  }
  const kind = input.kind;
  const pos = num(input.pos);
  if (!Number.isFinite(pos) || !Number.isInteger(pos)) {
    return { ok: false, error: '测线号必须是整数' };
  }
  const imgW = num(input.imgW);
  const imgH = num(input.imgH);
  if (!Number.isInteger(imgW) || !Number.isInteger(imgH) || imgW < 8 || imgH < 8) {
    return { ok: false, error: '图片尺寸不合法' };
  }
  const n = Array.isArray(input.pts) ? input.pts.length : 0;
  if (!Array.isArray(input.pts) || (n !== 2 && n !== 4)) {
    return {
      ok: false,
      error: `配准需要恰好 2 个点（标定）或 4 个点（标定 + 裁切范围），当前 ${n} 个`,
    };
  }
  const raw = input.pts as Array<Record<string, unknown> | null>;
  const pixel = (i: number): RegPixel | null => {
    const p = raw[i];
    const px = num(p?.px);
    const py = num(p?.py);
    if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || px > imgW || py < 0 || py > imgH) {
      return null;
    }
    return { px, py };
  };
  // ① 标定点
  const calib: RegCalibPoint[] = [];
  for (let i = 0; i < 2; i++) {
    const pp = pixel(i);
    if (!pp) return { ok: false, error: `第 ${i + 1} 个点（标定点）的坐标无效` };
    const x = num(raw[i]?.x);
    const y = num(raw[i]?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return { ok: false, error: `第 ${i + 1} 个点（标定点）尚未填写横轴/纵轴数值（双击点位填写）` };
    }
    calib.push({ ...pp, x, y });
  }
  const [c1, c2] = calib;
  if (c1.px === c2.px || c1.py === c2.py) {
    return { ok: false, error: '两个标定点必须取对角位置（横向、纵向都要错开），否则无法确定比例' };
  }
  if (c1.x === c2.x) return { ok: false, error: '两个标定点的横轴值不能相同' };
  if (c1.y === c2.y) return { ok: false, error: '两个标定点的纵轴值不能相同' };
  // 两点唯一确定线性映射：x = a·px + b，y = c·py + d（a、c 已由「值不相同 + 像素错开」保证非零，
  // 方向可正可负：递增或递减的截图都合法）
  const a = (c2.x - c1.x) / (c2.px - c1.px);
  const b = c1.x - a * c1.px;
  const c = (c2.y - c1.y) / (c2.py - c1.py);
  const d = c1.y - c * c1.py;
  // ② 截取范围：裁切点包围盒，或默认标定点包围盒
  const cropPts: RegPixel[] = [];
  if (n === 4) {
    for (let i = 2; i < 4; i++) {
      const pp = pixel(i);
      if (!pp) return { ok: false, error: `第 ${i + 1} 个点（裁切点）的坐标无效` };
      cropPts.push(pp);
    }
  }
  const box: RegPixel[] = cropPts.length ? cropPts : calib;
  const x0 = Math.max(0, Math.min(box[0].px, box[1].px));
  const x1 = Math.min(imgW, Math.max(box[0].px, box[1].px));
  const y0 = Math.max(0, Math.min(box[0].py, box[1].py));
  const y1 = Math.min(imgH, Math.max(box[0].py, box[1].py));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 8 || h < 8) {
    return {
      ok: false,
      error: cropPts.length
        ? '两个裁切点围成的范围过小（每边至少 8 像素），请重新选点'
        : '两个标定点围成的默认截取范围过小（每边至少 8 像素）；请拉开标定点或另放 2 个裁切点',
    };
  }
  const round = (v: number): number => Math.round(v * 1e6) / 1e6;
  return {
    ok: true,
    reg: {
      kind,
      pos,
      imgW,
      imgH,
      calib,
      cropPts,
      crop: { x: Math.round(x0), y: Math.round(y0), w: Math.round(w), h: Math.round(h) },
      traceAxis: [round(a * x0 + b), round(a * x1 + b)],
      yAxis: [round(c * y0 + d), round(c * y1 + d)],
    },
  };
};
