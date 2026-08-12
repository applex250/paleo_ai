import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, X } from 'lucide-react';

/**
 * 全局 Toast（plan §7.2）：context + 右下角堆叠渲染；每条 4 秒自动消失，最多同时 3 条；
 * 白底细边卡片 + 语义色左边条与图标，支持手动关闭，进入动效 oil-toast-in。
 * App.tsx 用 ToastProvider 包裹路由内容。
 */
type ToastKind = 'success' | 'error';
interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}
export interface ToastApi {
  success: (msg: string) => void;
  error: (msg: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export const useToast = (): ToastApi => {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
};

const kindStyle: Record<ToastKind, { bar: string; icon: string }> = {
  success: { bar: 'border-l-emerald-600', icon: 'text-emerald-600' },
  error: { bar: 'border-l-oil-red-dark', icon: 'text-oil-red-dark' },
};

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number): void => {
    setItems((cur) => cur.filter((t) => t.id !== id));
  }, []);

  const push = useCallback((kind: ToastKind, message: string): void => {
    const id = (seq.current += 1);
    setItems((cur) => [...cur, { id, kind, message }].slice(-3)); // 最多 3 条
    window.setTimeout(() => {
      setItems((cur) => cur.filter((t) => t.id !== id));
    }, 4000);
  }, []);

  const api: ToastApi = {
    success: (m) => push('success', m),
    error: (m) => push('error', m),
  };

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="fixed bottom-5 right-5 z-[60] space-y-2">
        {items.map((t) => (
          <div
            key={t.id}
            role="status"
            className={`oil-toast-in flex min-w-[240px] max-w-sm items-start gap-3 rounded-sm border border-oil-border border-l-4 bg-white px-4 py-3 text-sm shadow-xl ${kindStyle[t.kind].bar}`}
          >
            {t.kind === 'success' ? (
              <CheckCircle2 size={17} className={`mt-0.5 shrink-0 ${kindStyle[t.kind].icon}`} />
            ) : (
              <AlertTriangle size={17} className={`mt-0.5 shrink-0 ${kindStyle[t.kind].icon}`} />
            )}
            <p className="flex-1 leading-snug text-slate-700">{t.message}</p>
            <button
              type="button"
              aria-label="关闭提示"
              className="-mr-1 shrink-0 p-0.5 text-slate-300 transition-colors hover:text-slate-600"
              onClick={() => dismiss(t.id)}
            >
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
};
