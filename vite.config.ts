import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 后端已抽离为独立 Express 服务（server/），开发期通过 proxy 把 /api 转发到 :2999。
// 生产：vite build 产出 dist/，由 Nginx 托管静态资源 + 反代 /api 到 Express。
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:2999',
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        // 拆分大体积第三方到独立命名 chunk，避免它们塞进入口或重复打包进各页面 chunk（plan §13.1）。
        manualChunks: {
          'react-vendor': ['react', 'react-dom', 'react-router', 'react-router-dom'],
          recharts: ['recharts'],
          xlsx: ['xlsx'],
          'three-vendor': ['three'], // 地震相三维体视图（seismic-facies-plan §8）
        },
      },
    },
  },
});
