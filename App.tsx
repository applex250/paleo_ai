import React, { useEffect, useState, lazy, Suspense } from 'react';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import Layout from './components/Layout';
import Login from './pages/Login';
import Register from './pages/Register';
import { ToastProvider } from './components/ui/Toast';
import { ForbiddenProvider } from './components/ui/ForbiddenDialog';
import { ProjectProvider } from './components/ProjectContext';
import { apiFetch, setUnauthorizedHandler } from './services/http';
import type { AuthUser } from './types';

// 路由级按需加载（plan §13.1）：welllog/recharts/xlsx 等重依赖随对应页面拆到独立 chunk，
// 入口只保留 App/Layout/Login/router。首次访问非训练页不下载训练图表/xlsx 解析代码。
const Home = lazy(() => import('./pages/Home'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const DataManager = lazy(() => import('./pages/DataManager'));
const Annotation = lazy(() => import('./pages/Annotation'));
const Training = lazy(() => import('./pages/Training'));
const ModelRegistry = lazy(() => import('./pages/ModelRegistry'));
const Evaluation = lazy(() => import('./pages/Evaluation'));
const Serving = lazy(() => import('./pages/Serving'));
const Monitoring = lazy(() => import('./pages/Monitoring'));
const ApiDocs = lazy(() => import('./pages/ApiDocs'));
const PredictionResults = lazy(() => import('./pages/PredictionResults'));
const Settings = lazy(() => import('./pages/Settings'));
const Projects = lazy(() => import('./pages/Projects'));
const Contacts = lazy(() => import('./pages/Contacts'));

const PageFallback: React.FC = () => (
  <div className="flex items-center justify-center h-96 text-slate-400 text-sm">加载中…</div>
);

/** 包裹懒加载路由，统一 Suspense 边界。 */
const lazyRoute = (Comp: React.ComponentType): React.ReactElement => (
  <Suspense fallback={<PageFallback />}>
    <Comp />
  </Suspense>
);

// Placeholder components for routes not yet fully implemented
const Placeholder: React.FC<{ title: string }> = ({ title }) => (
  <div className="flex flex-col items-center justify-center h-96 text-center">
    <div className="bg-slate-100 p-6 rounded-full mb-4">
      <span className="text-4xl">🚧</span>
    </div>
    <h2 className="text-2xl font-bold text-slate-800">{title}</h2>
    <p className="text-slate-500 mt-2">此模块正在开发中...</p>
  </div>
);

const App: React.FC = () => {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    // 全局 401 拦截：清登录态 + 跳登录页（保留来源路径）
    setUnauthorizedHandler(() => {
      setUser(null);
      const cur = window.location.hash.replace(/^#/, '').split('?')[0] || '/';
      if (cur !== '/login') {
        window.location.hash = '/login?from=' + encodeURIComponent(cur);
      }
    });
    // 403 弹窗由 ForbiddenProvider 自行注册/注销（此处不得置空：
    // 子组件效应先于父组件执行，父级置空会把 Provider 的注册覆盖掉）
    // 启动探活
    apiFetch('/api/auth/me')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { user?: AuthUser } | null) => setUser(d?.user ?? null))
      .catch(() => setUser(null))
      .finally(() => setReady(true));
  }, []);

  const handleLogout = async (): Promise<void> => {
    await apiFetch('/api/auth/logout', { method: 'POST' });
    setUser(null);
    window.location.hash = '/login';
  };

  if (!ready) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-slate-50">
        <div className="text-slate-400 text-sm">加载中…</div>
      </div>
    );
  }

  return (
    <HashRouter>
      <ToastProvider>
      <ForbiddenProvider>
      <Routes>
        <Route path="/login" element={<Login onLogin={setUser} />} />
        <Route path="/register" element={<Register onRegister={setUser} />} />
        <Route
          path="/"
          element={
            user ? (
              <ProjectProvider user={user}>
                <Layout user={user} onLogout={handleLogout} />
              </ProjectProvider>
            ) : (
              <Navigate to="/login" replace />
            )
          }
        >
          <Route index element={lazyRoute(Home)} />
          <Route path="overview" element={lazyRoute(Dashboard)} />
          <Route path="data" element={lazyRoute(DataManager)} />
          <Route path="annotation" element={lazyRoute(Annotation)} />
          <Route path="training" element={lazyRoute(Training)} />
          <Route path="evaluation" element={lazyRoute(Evaluation)} />
          <Route path="models" element={lazyRoute(ModelRegistry)} />
          <Route path="serving" element={lazyRoute(Serving)} />
          <Route path="monitoring" element={lazyRoute(Monitoring)} />
          <Route path="api-docs" element={lazyRoute(ApiDocs)} />
          <Route path="prediction-results" element={lazyRoute(PredictionResults)} />
          <Route path="projects" element={lazyRoute(Projects)} />
          <Route path="contacts" element={lazyRoute(Contacts)} />
          {/* 系统管理仅 admin：member 直达 URL 时重定向首页（后端 /api/admin 仍是权威校验） */}
          <Route
            path="settings"
            element={user?.role === 'admin' ? lazyRoute(Settings) : <Navigate to="/" replace />}
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
      </ForbiddenProvider>
      </ToastProvider>
    </HashRouter>
  );
};

export default App;
