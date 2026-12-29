/**
 * @file 日志视口头部组件（LogViewportHeader）
 * 承载耗时基准行横幅（`delta-base-banner`）与可拖拽调节列宽的吸顶列表头（`log-col-header`）。
 */
import React from "react";
import type { I18nMessages } from "../i18n";
import { STANDARD_FORMATTING, type FormattingOptions } from "../types";
import { formatTimestamp } from "../utils/formatters";

/** LogViewportHeader 组件属性 */
export interface LogViewportHeaderProps {
  /** 当前语言的国际化文案表 */
  t: I18nMessages;
  /** 日志格式化与列显示配置 */
  formatting: FormattingOptions;
  /** 耗时差（+Δt）计算的自定义基准日志行 */
  deltaBaseEntry?: { id: number; timestampSec: number; timestampNanos: number } | null;
  /** 清除耗时基准行回调 */
  onClearDeltaBase?: () => void;
  /** 当前日志字号（px） */
  fontSize: number;
  /** 吸顶表头内层容器 ref，用于与横向滚动位置保持同步 */
  colHeaderInnerRef: React.RefObject<HTMLDivElement | null>;
  /** 时间戳列固定宽度（ch） */
  tsWidthChars: number;
  /** PID/TID 列固定宽度（ch） */
  pidWidthChars: number;
  /** 拖拽列头分隔线调节 Tag / Package 列宽 */
  startResizeCol: (col: "tag" | "package", initialChars: number, e: React.MouseEvent) => void;
  /** 更新局部格式化配置（用于双击重置列宽） */
  onUpdateFormatting: (patch: Partial<FormattingOptions>) => void;
}

/** 渲染耗时基准横幅与可拖拽调整列宽的吸顶列表头。 */
export const LogViewportHeader: React.FC<LogViewportHeaderProps> = ({
  t,
  formatting,
  deltaBaseEntry,
  onClearDeltaBase,
  fontSize,
  colHeaderInnerRef,
  tsWidthChars,
  pidWidthChars,
  startResizeCol,
  onUpdateFormatting,
}) => (
  <>
    {formatting.showDeltaTime && deltaBaseEntry && onClearDeltaBase && (
      <div className="delta-base-banner">
        <span className="mono">
          {t.deltaBaseActive(
            formatTimestamp(
              deltaBaseEntry.timestampSec,
              deltaBaseEntry.timestampNanos,
              formatting.timestampFormat
            )
          )}
        </span>
        <button
          type="button"
          className="ij-btn"
          style={{ height: 20, fontSize: 10.5, padding: "0 8px" }}
          onClick={onClearDeltaBase}
        >
          {t.clearDeltaBaseBtn}
        </button>
      </div>
    )}
    {/* 可拖拽调节列宽的吸顶列表头（使用显式 ch 宽度与正文列严格对齐，兼容中文全角表头与任意字号缩放） */}
    {(formatting.showTag || formatting.showPackage || formatting.showDeltaTime) && (
      <div className="log-col-header mono" style={{ fontSize }}>
        <div ref={colHeaderInnerRef} className="log-col-header-inner">
          {formatting.showTimestamp && (
            <span className="log-col-header-cell" style={{ width: `${tsWidthChars}ch` }}>
              <span className="log-col-header-text">{t.colTime}</span>
            </span>
          )}
          {formatting.showDeltaTime && (
            <span
              className="log-col-header-cell"
              style={{ width: "10ch", justifyContent: "flex-end" }}
            >
              <span className="log-col-header-text">{t.colDeltaTime}</span>
            </span>
          )}
          {formatting.showPid && (
            <span className="log-col-header-cell" style={{ width: `${pidWidthChars}ch` }}>
              <span className="log-col-header-text">
                {formatting.showTid ? t.colPid : "PID"}
              </span>
            </span>
          )}
          {formatting.showTag && (
            <span className="log-col-header-cell" style={{ width: `${formatting.tagWidth}ch` }}>
              <span className="log-col-header-text">{t.colTag}</span>
              <span
                className="col-resizer"
                title={t.doubleClickResetColWidth}
                onMouseDown={(e) => startResizeCol("tag", formatting.tagWidth, e)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onUpdateFormatting({ tagWidth: STANDARD_FORMATTING.tagWidth });
                }}
              />
            </span>
          )}
          {formatting.showPackage && (
            <span
              className="log-col-header-cell"
              style={{ width: `${formatting.packageWidth}ch` }}
            >
              <span className="log-col-header-text">{t.colPackage}</span>
              <span
                className="col-resizer"
                title={t.doubleClickResetColWidth}
                onMouseDown={(e) => startResizeCol("package", formatting.packageWidth, e)}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onUpdateFormatting({ packageWidth: STANDARD_FORMATTING.packageWidth });
                }}
              />
            </span>
          )}
          <span className="log-col-header-cell" style={{ width: 17, marginRight: 8 }}>
            {" "}
          </span>
          <span className="log-col-header-cell" style={{ flex: 1, minWidth: 0 }}>
            <span className="log-col-header-text">{t.colMessage}</span>
          </span>
        </div>
      </div>
    )}
  </>
);
