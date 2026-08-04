import React, { createContext, useCallback, useContext, useRef, useState } from 'react';

/**
 * 全局 Toast（plan §7.2）：context + 右下角堆叠渲染；每条 4 秒自动消失，最多同时 3 条；
 * success 绿色 / error 红色左边条。App.tsx 用 ToastProvider 包裹路由内容。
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

export const ToastProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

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
            className={`min-w-[220px] max-w-sm border-l-4 px-4 py-3 text-sm shadow-lg ${
              t.kind === 'success'
                ? 'border-emerald-600 bg-emerald-50 text-emerald-700'
                : 'border-red-600 bg-red-50 text-red-700'
            }`}
          >
            {t.message}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
};
