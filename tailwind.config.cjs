/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './index.html',
    './App.tsx',
    './index.tsx',
    './types.ts',
    './{components,pages,hooks,welllog,seismic,shared}/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        /**
         * 油气平台「红 / 黄 / 黑」品牌调色板（权威令牌）。
         * 新代码与共享组件请优先使用 bg-oil-red / text-oil-gold / bg-oil-deep 等。
         *
         * 注意：刻意【不】重映射 Tailwind 默认 blue / indigo 调色板 ——
         * 浅蓝信息提示、状态徽章、图表色与测井工具的语义色需保持原意，
         * 仅在 styles/oil-theme.css 中对「主操作 CTA」类做有限的兼容覆盖。
         */
        oil: {
          paper: '#f4f2ef',
          surface: '#ffffff',
          border: '#e7e2dc',
          ink: '#282828',
          deep: '#1f1f1f',
          red: '#f40404',
          'red-dark': '#c90000',
          'red-soft': '#fff0f0',
          'red-line': '#f2b4b4',
          gold: '#ffb800',
          'gold-soft': '#fff6dd',
        },
      },
    },
  },
  plugins: [],
};
