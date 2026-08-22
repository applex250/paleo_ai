// 色标条（docs/seismic-facies-plan.md §12）：canvas 竖条 + 上下刻度值。
import { useEffect, useRef } from 'react';
import { defaultCmap, lutColor, ATTR_LABELS } from '../colormaps';
import type { SeismicPanelData } from '../types';

/** 分档格式化：大值整数、中值 1 位、小值 2 位小数。 */
export const fmtAttrVal = (v: number): string =>
  Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(1) : v.toFixed(2);

export default function Colorbar({ panel, cmap, h }: { panel: SeismicPanelData; cmap?: string; h: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const cm = cmap ?? defaultCmap(panel.signed);
  const barH = Math.max(h - 80, 60);
  useEffect(() => {
    const cv = ref.current;
    if (!cv) return;
    cv.width = 16;
    cv.height = barH;
    const ctx = cv.getContext('2d')!;
    for (let y = 0; y < barH; y++) {
      const tt = 1 - y / (barH - 1); // 顶 = 最大值
      const v = panel.signed ? tt * 2 - 1 : tt;
      const [r, g, b] = lutColor(panel.signed, cm, v);
      ctx.fillStyle = `rgb(${r},${g},${b})`;
      ctx.fillRect(0, y, 16, 1);
    }
  }, [panel.signed, cm, barH]);
  const vmax = 32000 * panel.scale;
  const fmt = fmtAttrVal;
  const unit = panel.attr === 'freq' ? ' Hz' : panel.attr === 'lnfreq' ? ' ln(Hz)' : '';
  return (
    <div className="flex flex-col items-center gap-1 w-[74px] shrink-0 py-1">
      <span className="text-[10px] text-stone-500 truncate max-w-full" title={ATTR_LABELS[panel.attr] ?? panel.attr}>
        {ATTR_LABELS[panel.attr] ?? panel.attr}
      </span>
      <span className="text-[10px] text-stone-500">{fmt(vmax)}{unit}</span>
      <canvas ref={ref} className="rounded-sm border border-stone-300" />
      <span className="text-[10px] text-stone-500">{panel.signed ? fmt(-vmax) : '0'}{unit}</span>
    </div>
  );
}
