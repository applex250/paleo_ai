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
         * 勘探开发一体化协同研究平台 UI 规范的品牌令牌。
         * 保留 oil-* 名称以兼容历史页面；其中 oil-red 是历史别名，实际为
         * 规范品牌蓝 #0066CC。新页面仍应优先使用语义组件而非颜色名称。
         */
        oil: {
          paper: '#F5F5F5',
          surface: '#ffffff',
          border: '#CCCCCC',
          ink: '#333333',
          deep: '#003399',
          // 信息横幅专用：比深蓝更通透，避免大面积背景显得压抑。
          banner: '#146EC4',
          red: '#0066CC',
          'red-dark': '#003399',
          'red-soft': '#EAF3FF',
          'red-line': '#66AAFF',
          gold: '#FFCC00',
          'gold-soft': '#FFF7D6',
        },
      },
    },
  },
  plugins: [],
};
