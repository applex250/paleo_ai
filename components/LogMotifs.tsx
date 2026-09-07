import React from 'react';

/**
 * 测井行业装饰组件（纯装饰，无交互）
 * -------------------------------------------------------------------------
 * - DepthRuler    竖向深度标尺刻度条（CSS 实现，贴章节侧缘）
 * - CurveDivider  测井曲线 SVG 分隔线（GR/RT 风格的连续曲线，章节间装饰）
 * - LogGrid       工程图幅细线网格背景容器（浅色 / 深色两变体）
 *
 * 所有组件 aria-hidden，不参与可访问性树；颜色跟随红/金/黑品牌令牌。
 */

// ───────────────────────────────────────────────────────────────────────────
// DepthRuler
// ───────────────────────────────────────────────────────────────────────────
export interface DepthRulerProps {
  /** 刻度条高度，默认撑满父容器 */
  className?: string;
  /** 刻度颜色，默认墨色 20% */
  color?: string;
}

/** 竖向深度标尺刻度条：细刻度 10px 一档、主刻度 50px 一档加粗。 */
export const DepthRuler: React.FC<DepthRulerProps> = ({ className, color }) => (
  <div
    aria-hidden="true"
    className={`oil-depth-ruler w-3 ${className ?? ''}`}
    style={{ color: color ?? 'rgba(40,40,40,.28)' }}
  />
);

// ───────────────────────────────────────────────────────────────────────────
// CurveDivider
// ───────────────────────────────────────────────────────────────────────────

/** 自然伽马风格曲线（低频摆动 + 尖峰）与电阻率风格曲线（快变锯齿）路径。 */
const GR_CURVE =
  'M0,30 C40,28 60,14 90,18 C120,22 140,44 180,40 C220,36 250,10 290,14 ' +
  'C330,18 360,46 400,42 C440,38 470,16 510,20 C550,24 580,44 620,40 ' +
  'C660,36 690,12 730,16 C770,20 800,42 840,38 C880,34 910,14 950,18 ' +
  'C990,22 1020,44 1060,40 C1100,36 1130,12 1170,16 C1190,18 1195,20 1200,20';
const RT_CURVE =
  'M0,44 L50,40 L80,50 L120,30 L150,52 L200,26 L230,48 L280,22 L320,50 ' +
  'L370,28 L410,52 L460,24 L500,46 L550,20 L590,50 L640,26 L680,48 ' +
  'L730,22 L770,52 L820,28 L860,46 L910,20 L950,50 L1000,26 L1040,48 ' +
  'L1090,24 L1130,50 L1170,30 L1200,36';

export interface CurveDividerProps {
  /** 双色：gold=红金双色曲线（默认）；mono=单色墨线 */
  variant?: 'brand' | 'mono';
  className?: string;
}

/** 测井曲线分隔线：GR（金）+ RT（红/墨）双曲线 + 深度刻度基线。 */
export const CurveDivider: React.FC<CurveDividerProps> = ({ variant = 'brand', className }) => {
  const grColor = variant === 'brand' ? '#66AAFF' : 'rgba(51,51,51,.30)';
  const rtColor = variant === 'brand' ? '#0066CC' : 'rgba(51,51,51,.45)';
  return (
    <div aria-hidden="true" className={`relative select-none ${className ?? ''}`}>
      <svg viewBox="0 0 1200 64" preserveAspectRatio="none" className="block h-16 w-full">
        {/* 刻度基线 */}
        <line x1="0" y1="56" x2="1200" y2="56" stroke="rgba(40,40,40,.18)" strokeWidth="1" />
        {Array.from({ length: 25 }, (_, i) => (
          <line
            key={i}
            x1={i * 50}
            y1="56"
            x2={i * 50}
            y2={i % 5 === 0 ? '46' : '51'}
            stroke="rgba(40,40,40,.28)"
            strokeWidth="1"
          />
        ))}
        <path d={GR_CURVE} fill="none" stroke={grColor} strokeWidth="1.6" opacity={variant === 'brand' ? 0.85 : 1} />
        <path d={RT_CURVE} fill="none" stroke={rtColor} strokeWidth="1.1" opacity={variant === 'brand' ? 0.55 : 0.8} />
      </svg>
    </div>
  );
};

// ───────────────────────────────────────────────────────────────────────────
// LogGrid
// ───────────────────────────────────────────────────────────────────────────
export interface LogGridProps {
  /** dark=深色底网格（用于油深底/墨黑区），默认浅色 */
  dark?: boolean;
  className?: string;
  children?: React.ReactNode;
}

/** 工程图幅细线网格背景容器。 */
export const LogGrid: React.FC<LogGridProps> = ({ dark, className, children }) => (
  <div className={`${dark ? 'oil-log-grid-dark' : 'oil-log-grid'} ${className ?? ''}`}>
    {children}
  </div>
);
