import React from 'react';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import { Modal } from './Modal';
import { PrimaryButton, SecondaryButton } from './OilUI';

/**
 * 通用确认对话框（plan §7.2）：基于 Modal，danger 时标题带红色警示图标；
 * busy 时禁止关闭（Esc / 遮罩 / 取消均禁用）。确认按钮 PrimaryButton（danger 时红色描边）。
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
}) => (
  <Modal
    open={open}
    onClose={onCancel}
    closable={!busy}
    title={
      <span className="flex items-center gap-2.5">
        <span
          className={`flex h-8 w-8 shrink-0 items-center justify-center border ${
            danger ? 'border-oil-red-line bg-oil-red-soft text-oil-red' : 'border-oil-border bg-stone-50 text-slate-500'
          }`}
        >
          {danger ? <AlertTriangle size={16} /> : <HelpCircle size={16} />}
        </span>
        {title}
      </span>
    }
    footer={
      <>
        <SecondaryButton onClick={onCancel} disabled={busy}>
          {cancelText}
        </SecondaryButton>
        <PrimaryButton tone={danger ? 'danger' : 'primary'} onClick={onConfirm} disabled={busy}>
          {busy ? '处理中…' : confirmText}
        </PrimaryButton>
      </>
    }
  >
    {description ? <div className="text-sm leading-relaxed text-slate-600">{description}</div> : null}
  </Modal>
);
