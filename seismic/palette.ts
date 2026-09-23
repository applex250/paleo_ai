// 地震相标注形状配色（8 色循环，按标注 id 取色）。
// 标注画布（SectionCanvas）与切片导出预览（SliceExportViewer）共用，保证同一条标注两处颜色一致。
export const SHAPE_PALETTE = [
  '#e69f00', '#56b4e9', '#009e73', '#cc79a7',
  '#d55e00', '#0072b2', '#b8a000', '#66a6ff',
];

export const shapeColor = (id: number): string => SHAPE_PALETTE[Math.abs(id) % SHAPE_PALETTE.length];
