import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { SecondaryButton } from './OilUI';

/**
 * 分页条（plan §7.2）：左侧「第 x–y 条 · 共 N 条」，右侧「上一页 / 页码 / 下一页」；
 * 边界禁用；total <= limit 时不渲染。置于 SurfaceCard(padded=false) 底部，自带顶部分隔线。
 */
export interface PaginationProps {
  total: number;
  limit: number;
  offset: number;
  onChange: (offset: number) => void;
}

export const Pagination: React.FC<PaginationProps> = ({ total, limit, offset, onChange }) => {
  if (total <= limit) return null;
  const page = Math.floor(offset / limit) + 1;
  const pages = Math.ceil(total / limit);
  const prevOffset = Math.max(0, offset - limit);
  const nextOffset = offset + limit >= total ? null : offset + limit;
  const rangeStart = offset + 1;
  const rangeEnd = Math.min(offset + limit, total);
  return (
    <div className="flex items-center justify-between gap-3 border-t border-oil-border px-5 py-3.5 text-xs text-slate-500">
      <span className="oil-num">
        第 {rangeStart}–{rangeEnd} 条 · 共 {total} 条
      </span>
      <div className="flex items-center gap-2">
        <SecondaryButton size="sm" icon={ChevronLeft} disabled={offset === 0} onClick={() => onChange(prevOffset)}>
          上一页
        </SecondaryButton>
        <span className="oil-chip oil-num">
          {page} / {pages}
        </span>
        <SecondaryButton size="sm" disabled={nextOffset === null} onClick={() => nextOffset !== null && onChange(nextOffset)}>
          下一页
          <ChevronRight size={16} />
        </SecondaryButton>
      </div>
    </div>
  );
};
