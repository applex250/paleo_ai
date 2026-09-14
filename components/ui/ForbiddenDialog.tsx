import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { Modal } from './Modal';
import { PrimaryButton } from './OilUI';
import { setForbiddenHandler } from '../../services/http';

/**
 * 全局「无法使用」对话框（v3）：后端返回 403 + 中文原因时由 http.ts 拦截触发。
 * 设计约定：前端不做按钮隐藏/禁用——所有按钮可点，无权限就点按后弹此窗告知。
 * App 顶层注册 setForbiddenHandler(forbidden)。
 */
interface ForbiddenApi {
  forbidden: (message: string) => void;
}

const ForbiddenContext = createContext<ForbiddenApi | null>(null);

export const useForbidden = (): ForbiddenApi => {
  const ctx = useContext(ForbiddenContext);
  if (!ctx) throw new Error('useForbidden 必须在 ForbiddenProvider 内使用');
  return ctx;
};

export const ForbiddenProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');

  // 连续多个 403 时只展示最后一条原因
  const forbidden = useCallback((msg: string): void => {
    setMessage(msg);
    setOpen(true);
  }, []);

  const close = useCallback((): void => setOpen(false), []);

  // 挂载即接管全局 403 处理；卸载时归还（登录页无 Provider 场景回到静默）
  useEffect(() => {
    setForbiddenHandler(forbidden);
    return () => setForbiddenHandler(null);
  }, [forbidden]);

  return (
    <ForbiddenContext.Provider value={{ forbidden }}>
      {children}
      <Modal
        open={open}
        onClose={close}
        title="无法使用"
        eyebrow="PERMISSION DENIED"
        width="md"
        footer={
          <PrimaryButton onClick={close}>知道了</PrimaryButton>
        }
      >
        <div className="flex items-start gap-4">
          <div className="mt-0.5 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-600">
            <ShieldAlert size={22} />
          </div>
          <div className="min-w-0">
            <p className="text-sm leading-relaxed text-slate-700">{message}</p>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              项目内权限分为「标注员 / 可编辑 / 所有者」三级；如需更高权限，请联系项目所有者在「我的项目」中调整。
            </p>
          </div>
        </div>
      </Modal>
    </ForbiddenContext.Provider>
  );
};
