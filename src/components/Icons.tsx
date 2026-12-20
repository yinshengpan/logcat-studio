/**
 * @file 自定义 SVG 图标组件集合。
 * 提供贴合 IntelliJ New UI 风格的工具栏与操作按钮图标，支持通过 size 和 className 控制尺寸与样式。
 */
import React from "react";

/** 通用 SVG 图标组件入参定义。 */
interface IconProps {
  /** 图标宽高尺寸（单位 px），默认 16（FilterFunnelIcon 默认 15）。 */
  size?: number;
  /** 可选附加 CSS 类名。 */
  className?: string;
}

/**
 * 清空日志图标（垃圾桶造型）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const ClearIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M5.5 2.5h5M2.5 4h11M12 4l-.65 8.5a1.2 1.2 0 0 1-1.2 1.1H5.85a1.2 1.2 0 0 1-1.2-1.1L4 4M6.5 6.5v4.5M9.5 6.5v4.5"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 暂停日志流图标（双竖条）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const PauseIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <rect x="4" y="3" width="2.5" height="10" rx="0.7" fill="currentColor" />
    <rect x="9.5" y="3" width="2.5" height="10" rx="0.7" fill="currentColor" />
  </svg>
);

/**
 * 恢复/继续日志流图标（绿色右向实心三角）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const ResumeIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path d="M4.5 3.2L12.5 8L4.5 12.8V3.2Z" fill="#59A869" stroke="#59A869" strokeLinejoin="round" />
  </svg>
);

/**
 * 重启日志流图标（顺时针环形刷新箭头）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const RestartIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M12.5 6.5A4.8 4.8 0 1 0 13 9.5M12.8 3.2V6.6H9.4"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 滚动到底部图标（向下箭头加底线）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const ScrollEndIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M8 2.5v8.2M4.5 7.5L8 11l3.5-3.5M3.5 13.5h9"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 跳转上一个堆栈图标（向上箭头加顶线）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const PrevStackIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M8 12.5V4M4.5 7.2L8 3.7l3.5 3.5"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path d="M3 2h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity="0.6" />
  </svg>
);

/**
 * 跳转下一个堆栈图标（向下箭头加底线）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const NextStackIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M8 3.5V12M4.5 8.8L8 12.3l3.5-3.5"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path d="M3 14h10" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity="0.6" />
  </svg>
);

/**
 * 自动换行开关图标（折返箭头与多行文本线）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const SoftWrapIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M2.5 4h11M2.5 8h8.2a2.1 2.1 0 1 1 0 4.2H8.5m0 0l1.8-1.6M8.5 12.2l1.8 1.6M2.5 12h3.5"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 视图格式化选项图标（列表线条与设置圆环）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const FormattingIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
    />
    <circle cx="12" cy="11.5" r="2" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);

/**
 * 向右分屏图标（左右两栏窗口）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const SplitRightIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <rect x="2.2" y="2.5" width="11.6" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
    <path d="M8 2.5v11" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);

/**
 * 向下分屏图标（上下两栏窗口）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const SplitDownIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <rect x="2.2" y="2.5" width="11.6" height="11" rx="1.5" stroke="currentColor" strokeWidth="1.2" />
    <path d="M2.2 8h11.6" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);

/**
 * 设备截屏图标（相机造型）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const ScreenshotIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M2.5 5.2A1.2 1.2 0 0 1 3.7 4h1.6l.9-1.3h3.6l.9 1.3h1.6a1.2 1.2 0 0 1 1.2 1.2v6.6a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V5.2Z"
      stroke="currentColor"
      strokeWidth="1.2"
    />
    <circle cx="8" cy="8.4" r="2.2" stroke="currentColor" strokeWidth="1.2" />
  </svg>
);

/**
 * 设备录屏图标（摄像机造型），录制中时切换为红色高亮并显示中心红点。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.recording 是否处于正在录屏状态
 * @param props.className 附加样式类名
 */
export const RecordIcon: React.FC<IconProps & { /** 是否正在录屏中，为 true 时图标高亮为红色。 */ recording?: boolean }> = ({
  size = 16,
  recording,
  className,
}) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <rect
      x="2"
      y="4"
      width="8.5"
      height="8"
      rx="1.3"
      stroke={recording ? "#F75464" : "currentColor"}
      strokeWidth="1.2"
    />
    <path
      d="M10.5 6.8l3.5-2v6.4l-3.5-2V6.8Z"
      stroke={recording ? "#F75464" : "currentColor"}
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
    {recording && <circle cx="6.2" cy="8" r="2" fill="#F75464" />}
  </svg>
);

/**
 * 导出/导入日志图标（向上箭头出框造型）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const ExportImportIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M3 10.5v2.2a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-2.2M8 2.5v7.8M5 5.5L8 2.5l3 3"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 筛选漏斗图标，用于查询栏的历史与收藏下拉触发按钮。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 15
 * @param props.className 附加样式类名
 */
export const FilterFunnelIcon: React.FC<IconProps> = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M2.5 3.2h11l-4.2 5v4.3l-2.6 1.2V8.2l-4.2-5Z"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * 崩溃/ANR 汇总图标（警示三角感叹号造型）。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 16
 * @param props.className 附加样式类名
 */
export const CrashSummaryIcon: React.FC<IconProps> = ({ size = 16, className }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className}>
    <path
      d="M8 2.3L14 13H2L8 2.3Z"
      stroke="currentColor"
      strokeWidth="1.25"
      strokeLinejoin="round"
    />
    <path d="M8 6.3v3.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="8" cy="11.2" r="0.7" fill="currentColor" />
  </svg>
);

/**
 * GitHub Octocat 单色图标，用于顶栏与使用指南中的仓库直达入口。
 * @param props 图标属性
 * @param props.size 图标尺寸，默认 14
 * @param props.className 附加样式类名
 */
export const GitHubIcon: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
    className={className}
  >
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);
