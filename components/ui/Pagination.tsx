import React from 'react';
import { SecondaryButton } from './OilUI';

/**
 * 分页条（plan §7.2）：「上一页 / 第 x / y 页 · 共 N 条 / 下一页」；边界禁用；
 * total <= limit 时不渲染。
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
  return (
    <div className="flex items-center justify-center gap-3 py-4 text-xs text-slate-500">
      <SecondaryButton size="sm" disabled={offset === 0} onClick={() => onChange(prevOffset)}>
        上一页
      </SecondaryButton>
      <span>
        第 {page} / {pages} 页 · 共 {total} 条
      </span>
      {nextOffset === null ? (
        <SecondaryButton size="sm" disabled>
          下一页
        </SecondaryButton>
      ) : (
        <SecondaryButton size="sm" onClick={() => onChange(nextOffset)}>
          下一页
        </SecondaryButton>
      )}
    </div>
  );
};
