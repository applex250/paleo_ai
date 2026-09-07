import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/**
 * 通用模态框（视觉统一层）
 * -------------------------------------------------------------------------
 * 墨黑半透明遮罩 + 轻模糊 + 居中 oil-surface 面板（4px 品牌红顶边，与全局
 * 页眉的红色底边呼应）；头部支持眉题（oil-eyebrow）/ 标题 / 等宽副标题，
 * 底部可选操作条。Esc 与点击遮罩关闭（closable=false 时禁用，用于提交中）。
 * 进入动效：遮罩 oil-fade-in、面板 oil-pop-in（prefers-reduced-motion 自动关闭）。
 */
export interface ModalProps {
  open: boolean;
  onClose: () => void;
  /** 标题（可传入带图标的节点） */
  title: React.ReactNode;
  /** 顶部红色眉题，如 "MODEL ARTIFACT" */
  eyebrow?: string;
  /** 标题下等宽小字（版本号 / 任务 ID 等） */
  subtitle?: React.ReactNode;
  /** 面板宽度档 */
  width?: 'md' | 'lg' | 'xl' | '2xl';
  /** 是否允许 Esc / 遮罩 / 关闭按钮关闭（提交中传 false） */
  closable?: boolean;
  /** 底部操作条（取消 / 确认按钮组） */
  footer?: React.ReactNode;
  children: React.ReactNode;
}

const widthClass: Record<NonNullable<ModalProps['width']>, string> = {
  md: 'max-w-md',
  lg: 'max-w-lg',
  xl: 'max-w-3xl',
  '2xl': 'max-w-5xl',
};

export const Modal: React.FC<ModalProps> = ({
  open,
  onClose,
  title,
  eyebrow,
  subtitle,
  width = 'md',
  closable = true,
  footer,
  children,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && closable) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, closable, onClose]);

  if (!open) return null;
  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/55 p-5 backdrop-blur-[2px] oil-fade-in"
      onClick={() => {
        if (closable) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`oil-modal-panel oil-pop-in flex max-h-[86vh] w-full flex-col shadow-2xl ${widthClass[width]}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-oil-border px-6 py-5">
          <div className="min-w-0">
            {eyebrow ? <p className="oil-eyebrow">{eyebrow}</p> : null}
            <h2 className="mt-1 truncate text-lg font-extrabold text-slate-800">{title}</h2>
            {subtitle ? <div className="mt-1 truncate font-mono text-xs text-slate-400">{subtitle}</div> : null}
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={!closable}
            className="-mr-1 p-1.5 text-slate-400 transition-colors hover:text-oil-red disabled:opacity-40"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </div>
        <div className="overflow-y-auto px-6 py-5">{children}</div>
        {footer ? (
          <div className="flex shrink-0 justify-end gap-3 border-t border-oil-border bg-[#faf9f7] px-6 py-4">
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
};
