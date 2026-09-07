import React from 'react';

/**
 * 登录 / 注册页共享外壳：左侧品牌 hero + 右侧表单卡片框。
 * children 为白色卡片内的表单内容（标题、输入框、按钮、底部链接）。
 */
const AuthShell: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="min-h-screen grid grid-cols-[1.2fr_.8fr] bg-oil-deep">
    <section
      className="relative overflow-hidden flex flex-col justify-end p-16 bg-cover bg-center"
      style={{ backgroundImage: "url('/oil-assets/login-background.png')" }}
    >
      <div className="absolute inset-0 bg-gradient-to-t from-[#003399]/95 via-[#003399]/65 to-[#0066CC]/40" />
      <div className="absolute inset-0 oil-log-grid-dark opacity-40" />
      <div className="absolute left-8 top-0 bottom-0 oil-depth-ruler w-3 text-oil-gold/50" aria-hidden="true" />
      <div className="relative max-w-2xl text-white">
        <div className="w-12 h-1 bg-oil-gold mb-7" />
        <p className="text-sm tracking-[.22em] text-oil-gold mb-4">CNOOC · WELL LOG INTELLIGENCE</p>
        <h1 className="text-5xl font-bold leading-tight">油气数据智能标注<br />与模型作业平台</h1>
        <p className="mt-6 text-stone-200 max-w-lg leading-7">贯通测井数据、沉积相标注、模型训练与应用，为油气勘探开发提供可信赖的作业能力。</p>
      </div>
    </section>
    <section className="relative flex items-center justify-center bg-oil-paper px-14">
      <div className="absolute inset-0 oil-log-grid" aria-hidden="true" />
      <div className="absolute top-0 left-0 right-0 h-1 bg-oil-red" />
      <div className="relative w-full max-w-md">
        <div className="flex items-center gap-4 mb-12">
          <img src="/oil-assets/cnooc-logo.png" alt="中国海油" className="w-14 h-14 object-contain" />
          <div className="border-l-2 border-oil-red pl-4">
            <p className="font-bold text-xl text-oil-ink">油气智能作业平台</p>
            <p className="text-xs tracking-widest text-stone-500 mt-1">安全作业入口</p>
          </div>
        </div>
        <div className="bg-white border border-oil-border rounded-lg shadow-2xl shadow-blue-900/10 px-10 py-11">{children}</div>
      </div>
    </section>
  </div>
);

export default AuthShell;
