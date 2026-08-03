import { useEffect, useRef } from 'react';

/**
 * 受控轮询（plan §13.2.3）：
 * - in-flight 防重：上一次未完成不发起新请求；
 * - AbortController：每次请求可经 signal 取消；
 * - 页面不可见暂停：document.hidden 时不轮询，可见时立即拉一次；
 * - 错误退避：失败按 interval→2x→…→上限 退避，成功重置。
 *
 * 用法：usePolling(async (signal) => { await fetch(..., { signal }); }, 3000, enabled)
 */
export function usePolling(
  fn: (signal: AbortSignal) => Promise<void>,
  intervalMs: number,
  enabled = true,
): void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const inFlight = useRef(false);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoff = intervalMs;
    const maxBackoff = Math.max(intervalMs * 8, 30_000);

    const schedule = () => {
      if (cancelled) return;
      timer = setTimeout(run, backoff);
    };
    const run = async () => {
      if (cancelled) {
        return;
      }
      // 页面不可见暂停；in-flight 防重
      if (document.hidden || inFlight.current) {
        schedule();
        return;
      }
      inFlight.current = true;
      const controller = new AbortController();
      try {
        await fnRef.current(controller.signal);
        backoff = intervalMs; // 成功 → 重置退避
      } catch {
        backoff = Math.min(backoff * 2, maxBackoff); // 错误指数退避
      } finally {
        inFlight.current = false;
      }
      schedule();
    };

    const onVisibility = () => {
      if (!cancelled && !document.hidden && !inFlight.current) {
        if (timer) clearTimeout(timer);
        run();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    schedule();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, intervalMs]);
}
