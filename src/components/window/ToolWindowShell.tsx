/**
 * @file 独立工具窗口统一外壳组件（IntelliJ IDEA New UI Tool Window 风格）
 * 统一「ADB 工具箱 / Xlog 解密 / 应用存储检查器 / APK 检查器 / 网络抓包」五个独立窗口的 40px 顶栏（含 macOS 交通灯边距）、
 * 可选上下文工具栏、可关闭/可复制错误横幅、双栏主体、24px 底部状态栏、右下 Toast 与全窗拖放遮罩。
 */
import React from "react";
import { Copy, X } from "lucide-react";
import { IS_MAC } from "../../utils/hostPlatform";
import { GlobalTooltip } from "../GlobalTooltip";

export interface ToolWindowDropOverlay {
  visible: boolean;
  icon: React.ReactNode;
  label: string;
}

export interface ToolWindowShellProps {
  /** 顶栏左侧图标 */
  icon: React.ReactNode;
  /** 顶栏标题 */
  title: string;
  /** 标题右侧轻量状态胶囊 */
  badge?: React.ReactNode;
  /** 顶栏右侧窗口级上下文或主操作区 */
  topbarRight?: React.ReactNode;
  /** 可选次级上下文工具栏（如 Storage 的设备/包名扫描栏） */
  toolbar?: React.ReactNode;
  /** 顶栏下方错误横幅文案（支持完整展示与一键复制） */
  errorMsg?: string | null;
  onDismissError?: () => void;
  onCopyError?: (msg: string) => void;
  /** 关闭按钮无障碍文案 */
  closeLabel: string;
  /** 复制按钮无障碍文案 */
  copyLabel: string;
  /** 左侧栏内容 */
  sidebar?: React.ReactNode;
  /** 主工作区内容（通常为 `.tw-main`） */
  children: React.ReactNode;
  /** 底部状态栏左侧摘要 */
  statusLeft?: React.ReactNode;
  /** 底部状态栏右侧统计或提示 */
  statusRight?: React.ReactNode;
  /** 右下角轻反馈 Toast */
  toast?: string | null;
  /** 全窗拖放文件高亮遮罩 */
  dropOverlay?: ToolWindowDropOverlay;
}

/**
 * 五大独立工具窗口共享的 IDEA New UI 工具窗口外壳。
 */
export const ToolWindowShell: React.FC<ToolWindowShellProps> = ({
  icon,
  title,
  badge,
  topbarRight,
  toolbar,
  errorMsg,
  onDismissError,
  onCopyError,
  closeLabel,
  copyLabel,
  sidebar,
  children,
  statusLeft,
  statusRight,
  toast,
  dropOverlay,
}) => {
  return (
    <div className="tw-window">
      <header
        className={`tw-topbar ${IS_MAC ? "is-mac" : ""}`}
        data-tauri-drag-region=""
      >
        <div className="tw-brand" data-tauri-drag-region="">
          {icon}
          <span>{title}</span>
        </div>
        {badge}
        <div className="tw-topbar-spacer" data-tauri-drag-region="" />
        {topbarRight}
      </header>

      {toolbar && <div className="tw-toolbar">{toolbar}</div>}

      {errorMsg && (
        <div className="tw-error-banner" role="alert">
          <span className="tw-error-banner-text">{errorMsg}</span>
          <div className="tw-error-banner-actions">
            {onCopyError && (
              <button
                type="button"
                className="icon-btn"
                title={copyLabel}
                aria-label={copyLabel}
                onClick={() => onCopyError(errorMsg)}
              >
                <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
            {onDismissError && (
              <button
                type="button"
                className="icon-btn"
                title={closeLabel}
                aria-label={closeLabel}
                onClick={onDismissError}
              >
                <X size={13} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="tw-body">
        {sidebar}
        {children}
      </div>

      <footer className="tw-statusbar">
        <div className="tw-status-left">{statusLeft}</div>
        <div className="tw-status-right">{statusRight}</div>
      </footer>

      {toast && (
        <div className="tw-toast" role="status">
          {toast}
        </div>
      )}

      {dropOverlay?.visible && (
        <div className="tw-drop-overlay" aria-hidden="true">
          {dropOverlay.icon}
          <span>{dropOverlay.label}</span>
        </div>
      )}

      <GlobalTooltip />
    </div>
  );
};
