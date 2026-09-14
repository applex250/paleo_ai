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
    // data01/ 在仓库根目录内且写入频繁（SQLite WAL/-shm 每个事务都在变、ML 任务产物
    // 持续落盘）。这些文件与前端模块无关，但会以海量事件冲击 Windows 上的文件监听器，
    // 是开发服务器随机崩溃（exit code 3221226505 / 0xC0000409）与内存膨胀的诱因，必须排除。
    watch: {
      ignored: ['**/data01/**', '**/node_modules/**'],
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
