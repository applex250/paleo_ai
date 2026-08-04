import React, { useEffect } from 'react';
import { PrimaryButton, SecondaryButton } from './OilUI';

/**
 * 通用确认对话框（plan §7.2）：半透明遮罩 + 居中面板；busy 时禁止关闭；
 * Esc 关闭（busy 时禁用）。确认按钮 PrimaryButton（danger 时红色描边）。
 */
export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description?: React.ReactNode;
  confirmText?: string; // 默认 '确认'
  cancelText?: string; // 默认 '取消'
  danger?: boolean; // 确认按钮 tone="danger"
  busy?: boolean; // 确认中：两按钮禁用，确认文案 '处理中…'
  onConfirm: () => void;
  onCancel: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  description,
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-5"
      onClick={() => {
        if (!busy) onCancel();
      }}
    >
      <div className="oil-surface w-full max-w-md p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="text-lg font-bold text-slate-800">{title}</h2>
        {description ? <div className="mt-2 text-sm text-slate-600 leading-relaxed">{description}</div> : null}
        <div className="mt-6 flex justify-end gap-3">
          <SecondaryButton onClick={onCancel} disabled={busy}>
            {cancelText}
          </SecondaryButton>
          <PrimaryButton tone={danger ? 'danger' : 'primary'} onClick={onConfirm} disabled={busy}>
            {busy ? '处理中…' : confirmText}
          </PrimaryButton>
        </div>
      </div>
    </div>
  );
};
