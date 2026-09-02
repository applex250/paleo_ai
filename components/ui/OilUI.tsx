import React from 'react';
import type { LucideIcon } from 'lucide-react';

/**
 * 岩相古地理AI智能服务 · 共享 UI 组件
 * -------------------------------------------------------------------------
 * 集中导出可复用、类型安全、零额外依赖的组件：
 *   - PageHeader      页面标题区（主标题 + 副标题 + 右侧操作槽）
 *   - SurfaceCard     白底卡片容器（细边 / 轻阴影 / 红边小节标题）
 *   - PrimaryButton   主操作按钮（红，支持图标，转发 ref 与原生 button 属性）
 *   - SecondaryButton 次操作按钮（白底 / 细边，与 PrimaryButton 配对）
 *   - StatusBadge     状态徽章（按语义色调着色）
 * （PageHeader / SurfaceCard / PrimaryButton / StatusBadge 为本轮验收的四类，
 *  SecondaryButton 一并提供以承接下一阶段的「主/次」按钮语义。）
 *
 * 所有样式基于 styles/oil-theme.css 中的 oil-* 工具类与 Tailwind 工具类，
 * 不引入任何第三方依赖。
 */

// ───────────────────────────────────────────────────────────────────────────
// 表单控件
// ───────────────────────────────────────────────────────────────────────────
/** 输入框 / 下拉框统一外观（直角、细边、红色聚焦环）。 */
export const oilInputClass =
  'w-full rounded-sm border border-oil-border bg-white px-3 py-2 text-sm text-slate-800 outline-none focus:border-oil-red focus:ring-2 focus:ring-oil-red/10';

// ───────────────────────────────────────────────────────────────────────────
// PageHeader
// ───────────────────────────────────────────────────────────────────────────
export interface PageHeaderProps {
  /** 主标题 */
  title: string;
  /** 副标题 / 一句话描述 */
  subtitle?: string;
  /** 右上角操作区（按钮、筛选器等） */
  actions?: React.ReactNode;
  /** 附加到根容器的类名 */
  className?: string;
}

/** 页面标题区：红/黑主色标题 + 灰色副标题 + 右侧操作槽。 */
export const PageHeader: React.FC<PageHeaderProps> = ({
  title,
  subtitle,
  actions,
  className,
}) => (
  <div className={`flex items-end justify-between gap-4 ${className ?? ''}`}>
    <div className="min-w-0">
      <h1 className="oil-page-title">{title}</h1>
      {subtitle ? <p className="oil-page-subtitle">{subtitle}</p> : null}
    </div>
    {actions ? <div className="flex items-center gap-3 shrink-0">{actions}</div> : null}
  </div>
);

// ───────────────────────────────────────────────────────────────────────────
// SurfaceCard
// ───────────────────────────────────────────────────────────────────────────
export interface SurfaceCardProps {
  /** 卡片小节标题（可选；为空则不渲染标题行） */
  title?: string;
  /** 标题下的一句描述 */
  description?: string;
  /** 标题右侧的轻量元素（标签、链接、操作按钮等） */
  headerExtra?: React.ReactNode;
  /** 卡片正文 */
  children?: React.ReactNode;
  /** 附加到卡片根节点的类名 */
  className?: string;
  /** 附加到正文容器的类名 */
  bodyClassName?: string;
  /** 是否保留卡片默认 24px 内边距；列表、表格等通栏内容可关闭 */
  padded?: boolean;
}

/** 白底卡片容器：细边、轻阴影、红边小节标题。 */
export const SurfaceCard: React.FC<SurfaceCardProps> = ({
  title,
  description,
  headerExtra,
  children,
  className,
  bodyClassName,
  padded = true,
}) => (
  <article className={`oil-surface ${padded ? 'p-6' : ''} ${className ?? ''}`}>
    {title || headerExtra ? (
      <div
        className={`flex flex-col gap-4 mb-4 sm:flex-row sm:items-start sm:justify-between ${
          padded ? '' : 'px-6 pt-6'
        }`}
      >
        <div className="min-w-0">
          {title ? <h2 className="oil-section-title text-lg">{title}</h2> : null}
          {description ? <p className="text-xs text-stone-400 mt-2">{description}</p> : null}
        </div>
        {headerExtra ? <div className="min-w-0 sm:shrink-0">{headerExtra}</div> : null}
      </div>
    ) : null}
    <div className={bodyClassName}>{children}</div>
  </article>
);

// ───────────────────────────────────────────────────────────────────────────
// PrimaryButton
// ───────────────────────────────────────────────────────────────────────────
type ButtonSize = 'sm' | 'md';
/** 按钮语义：primary=主操作（保存/完成/确认）；danger=破坏性主操作（删除）。两者均为品牌红。 */
type ButtonTone = 'primary' | 'danger';

const buttonSizeClass: Record<ButtonSize, string> = {
  sm: 'px-3 py-1.5 text-sm',
  md: 'px-4 py-2.5 text-sm',
};

const buttonToneClass: Record<ButtonTone, string> = {
  // primary：标准品牌红（oil-primary 已含 hover/focus/disabled）
  primary: 'oil-primary',
  // danger：同品牌红，额外加红色描边以语义化「破坏性主操作」
  danger: 'oil-primary border border-[#c90000]',
};

export interface PrimaryButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 按钮尺寸 */
  size?: ButtonSize;
  /** 语义色调：主操作（默认）或破坏性主操作；两者均渲染为品牌红 */
  tone?: ButtonTone;
  /** 左侧图标（任意接受 { size?, className? } 的组件，如 lucide 图标） */
  icon?: LucideIcon;
}

/**
 * 主操作按钮（红）。默认 type="button" 避免误触发表单提交，
 * 转发 ref 并透传全部原生 button 属性（onClick / disabled / aria-* 等）。
 */
export const PrimaryButton = React.forwardRef<HTMLButtonElement, PrimaryButtonProps>(
  ({ size = 'md', tone = 'primary', icon: Icon, className, children, type = 'button', ...rest }, ref) => (
    <button
      ref={ref}
      type={type}
      className={`${buttonToneClass[tone]} inline-flex items-center justify-center gap-2 font-medium rounded-sm transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${buttonSizeClass[size]} ${className ?? ''}`}
      {...rest}
    >
      {Icon ? <Icon size={16} /> : null}
      {children}
    </button>
  ),
);
PrimaryButton.displayName = 'PrimaryButton';

// ───────────────────────────────────────────────────────────────────────────
// SecondaryButton
// ───────────────────────────────────────────────────────────────────────────
export interface SecondaryButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  /** 按钮尺寸 */
  size?: ButtonSize;
  /** 左侧图标（任意接受 { size?, className? } 的组件，如 lucide 图标） */
  icon?: LucideIcon;
}

/**
 * 次操作按钮（白底 / 细边 / 深色文字）。用于与 PrimaryButton 并列的非主操作，
 * 例如「取消」「重置」「导出」。转发 ref，透传全部原生 button 属性。
 */
export const SecondaryButton = React.forwardRef<HTMLButtonElement, SecondaryButtonProps>(
  ({ size = 'md', icon: Icon, className, children, type = 'button', ...rest }, ref) => (
    <button
      ref={ref}
      type={type}
      className={`inline-flex items-center justify-center gap-2 font-medium rounded-sm border border-oil-border bg-white text-oil-ink transition-colors hover:bg-[#faf9f7] disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${buttonSizeClass[size]} ${className ?? ''}`}
      {...rest}
    >
      {Icon ? <Icon size={16} /> : null}
      {children}
    </button>
  ),
);
SecondaryButton.displayName = 'SecondaryButton';

// ───────────────────────────────────────────────────────────────────────────
// StatusBadge
// ───────────────────────────────────────────────────────────────────────────
export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const badgeToneClass: Record<BadgeTone, string> = {
  neutral: 'bg-slate-100 text-slate-600',
  info: 'bg-blue-50 text-blue-700',
  success: 'bg-green-100 text-green-800',
  warning: 'bg-yellow-100 text-yellow-800',
  danger: 'bg-oil-red text-white',
};

export interface StatusBadgeProps {
  /** 语义色调 */
  tone?: BadgeTone;
  /** 徽章内容（文本或节点） */
  children: React.ReactNode;
  /** 附加类名 */
  className?: string;
}

/** 状态徽章：统一圆角与字号，按语义色调着色。 */
export const StatusBadge: React.FC<StatusBadgeProps> = ({
  tone = 'neutral',
  children,
  className,
}) => (
  <span
    className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${badgeToneClass[tone]} ${className ?? ''}`}
  >
    {children}
  </span>
);
