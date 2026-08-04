// 全局并发上传限流（plan §6.4.3）。零依赖，可单元测试。
import type { Request, Response, NextFunction } from 'express';

export interface UploadLimiter {
  (req: Request, res: Response, next: NextFunction): void;
  readonly active: number;
}

/**
 * 返回一个「同时进行中的上传数」信号量中间件：超过 max 时直接 429（中文错误），
 * 响应结束/连接关闭时释放占用。挂在 POST 上传路由、位于 requireAuth 与 express.raw 之间，
 * 因此未认证请求不会进入计数，超限请求也不会读取主体。
 *
 * 返回的函数同时可读 `.active`（当前并发上传数），供 §14.4 指标端点采集。
 */
export const makeUploadLimiter = (max: number): UploadLimiter => {
  let active = 0;
  const middleware = (req: Request, res: Response, next: NextFunction): void => {
    if (active >= max) {
      res.status(429).json({ error: '上传并发数已达上限，请稍后重试' });
      return;
    }
    active += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
    };
    res.on('finish', release);
    res.on('close', release);
    next();
  };
  Object.defineProperty(middleware, 'active', { get: () => active });
  return middleware as UploadLimiter;
};
