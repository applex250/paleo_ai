// 统一的 fetch 封装：带 cookie（credentials:'include'）+ 401 全局拦截跳登录页
// + 403 全局拦截弹「无法使用」对话框（v3：后端权限不足返回 403 + 中文原因）。
// 同源下 fetch 默认也会带 cookie，这里显式 include 以兼容将来跨域部署。
let onUnauthorized: (() => void) | null = null;
let onForbidden: ((message: string) => void) | null = null;

// 注册 401 处理（App 顶层注册：清 user 状态 + 跳 /login）
export const setUnauthorizedHandler = (fn: (() => void) | null): void => {
  onUnauthorized = fn;
};

// 注册 403 处理（App 顶层注册：ForbiddenDialog 显示后端返回的中文原因）
export const setForbiddenHandler = (fn: ((message: string) => void) | null): void => {
  onForbidden = fn;
};

export const apiFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  const res = await fetch(url, { credentials: 'include', ...init });
  if (res.status === 401 && onUnauthorized) {
    onUnauthorized();
  } else if (res.status === 403 && onForbidden) {
    // 读取后端中文原因；非 JSON 或读取失败时给通用文案。不抛错、不中断调用方逻辑，
    // 调用方仍会拿到 403 Response 自行处理（多数直接 return）。
    try {
      const body = (await res.clone().json()) as { error?: string };
      onForbidden(String(body?.error ?? '无法使用：你没有执行该操作的权限'));
    } catch {
      onForbidden('无法使用：你没有执行该操作的权限');
    }
  }
  return res;
};
