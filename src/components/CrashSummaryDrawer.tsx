/**
 * @file 崩溃与 ANR 汇总抽屉组件（CrashSummaryDrawer）
 * 支持展示去重聚合后的崩溃堆栈、一键 R8 Retrace 还原、堆栈源码跳转与定位至日志视口原行。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatBackendError } from "../utils/errorMessages";
import { isNoMappingError, retraceText } from "../api/tauri";
import { ChevronDown, ChevronRight, Copy, LocateFixed, PackageSearch, Sparkles, X } from "lucide-react";
import { CrashKind, CrashSummaryItem } from "../types";
import { formatTimestamp } from "../utils/formatters";
import { copyText } from "../utils/clipboard";
import { extractCrashSymbol } from "../utils/crashSymbol";
import { I18nMessages } from "../i18n";
import { JsonCodeView } from "./JsonCodeView";

/**
 * 崩溃/ANR 汇总面板属性定义
 */
interface CrashSummaryDrawerProps {
  /** 多语言文案对象 */
  t: I18nMessages;
  /** 当前窗格过滤结果中的所有崩溃与 ANR 列表 */
  items: CrashSummaryItem[];
  /** 当前时间戳显示格式（日期时间 / 仅时间） */
  timestampFormat: "datetime" | "time";
  /** 外部编辑器命令模板（支持展开堆栈点击跳源码） */
  externalEditorCmd?: string;
  /** 本地源码根目录 */
  projectRoot?: string;
  /** 点击定位按钮或条目后跳转到日志列表对应下标 */
  onJumpToIndex: (filteredIndex: number) => void;
  /** 触发 R8 Retrace 还原弹窗回调（未传入时隐藏还原按钮，例如 iOS 设备） */
  onOpenRetraceModal?: (text: string) => void;
  /** 打开 APK 检查器 / 反编译窗口诊断目标符号 */
  onOpenApkInspector?: (opts: {
    packageName?: string;
    targetClass?: string;
    targetMember?: string;
    exceptionSummary?: string;
  }) => void;
  /** 弹出轻量提示信息 */
  onShowToast: (msg: string) => void;
  /** 关闭汇总抽屉 */
  onClose: () => void;
  /** 是否嵌入统一 BottomToolWindow 容器（隐藏重复关闭按钮并撑满容器高度） */
  embedded?: boolean;
}

type FilterTab = "all" | CrashKind;

/**
 * 按类型与时间顺序筛选、汇总崩溃与 ANR 的纯函数，便于单元测试覆盖
 */
export function filterCrashItems(
  items: CrashSummaryItem[],
  filter: FilterTab,
  newestFirst: boolean
): CrashSummaryItem[] {
  const list = filter === "all" ? items : items.filter((item) => item.kind === filter);
  return newestFirst ? [...list].reverse() : list;
}

/**
 * 非模态崩溃/ANR 汇总抽屉面板：
 * 展示当前日志流中的所有 Java 崩溃、Native 崩溃与 ANR，支持类型筛选、点击直达、复制堆栈和 R8 还原。
 */
export const CrashSummaryDrawer: React.FC<CrashSummaryDrawerProps> = ({
  t,
  items,
  timestampFormat,
  externalEditorCmd = "",
  projectRoot = "",
  onJumpToIndex,
  onOpenRetraceModal,
  onOpenApkInspector,
  onShowToast,
  onClose,
  embedded = false,
}) => {
  const stackLinkConfig = useMemo(
    () => ({ externalEditorCmd, projectRoot, t, onToast: onShowToast }),
    [externalEditorCmd, projectRoot, t, onShowToast]
  );
  const [filterKind, setFilterKind] = useState<FilterTab>("all");
  const [newestFirst, setNewestFirst] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Record<number, boolean>>({});
  const [retracingId, setRetracingId] = useState<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 统计各类型数量，用于标签页角标展示
  const counts = useMemo(() => {
    let java = 0;
    let native = 0;
    let anr = 0;
    for (const it of items) {
      if (it.kind === "anr") anr++;
      else if (it.kind === "native_crash") native++;
      else java++;
    }
    return { total: items.length, java, native, anr };
  }, [items]);

  const visibleItems = useMemo(
    () => filterCrashItems(items, filterKind, newestFirst),
    [items, filterKind, newestFirst]
  );

  const toggleExpand = (entryId: number) => {
    setExpandedIds((prev) => ({ ...prev, [entryId]: !prev[entryId] }));
  };

  const handleCopy = async (e: React.MouseEvent, msg: string) => {
    e.stopPropagation();
    try {
      await copyText(msg);
      onShowToast(t.toastCopiedMsg);
    } catch (err) {
      onShowToast(t.toastActionFailed(formatBackendError(err, t)));
    }
  };

  const handleRetrace = async (e: React.MouseEvent, entryId: number, msg: string) => {
    e.stopPropagation();
    const openRetrace = onOpenRetraceModal;
    if (!openRetrace || retracingId !== null) return;
    setRetracingId(entryId);
    try {
      const res = await retraceText(msg);
      if (!mountedRef.current) return;
      openRetrace(res);
    } catch (err) {
      if (!mountedRef.current) return;
      onShowToast(
        isNoMappingError(err)
          ? t.retraceNoMapping
          : t.toastActionFailed(formatBackendError(err, t))
      );
    } finally {
      if (mountedRef.current) setRetracingId(null);
    }
  };

  const kindLabel = (kind: CrashKind) => {
    if (kind === "anr") return t.crashKindAnr;
    if (kind === "native_crash") return t.crashKindNative;
    return t.crashKindJava;
  };

  return (
    <div className={`crash-drawer ${embedded ? "embedded" : ""}`}>
      <div className="crash-drawer-header">
        <div className="crash-drawer-title-group">
          {!embedded && <span className="crash-drawer-title">{t.crashSummaryTitle(counts.total)}</span>}
          <div className="crash-filter-tabs">
            <button
              type="button"
              className={`crash-filter-tab ${filterKind === "all" ? "active" : ""}`}
              onClick={() => setFilterKind("all")}
            >
              {t.crashFilterAll} ({counts.total})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filterKind === "java_crash" ? "active" : ""}`}
              onClick={() => setFilterKind("java_crash")}
            >
              {t.crashKindJava} ({counts.java})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filterKind === "native_crash" ? "active" : ""}`}
              onClick={() => setFilterKind("native_crash")}
            >
              {t.crashKindNative} ({counts.native})
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${filterKind === "anr" ? "active" : ""}`}
              onClick={() => setFilterKind("anr")}
            >
              {t.crashKindAnr} ({counts.anr})
            </button>
          </div>
        </div>

        <div className="crash-drawer-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 22, fontSize: 11, padding: "0 8px" }}
            onClick={() => setNewestFirst((v) => !v)}
          >
            {newestFirst ? t.crashSortNewest : t.crashSortOldest}
          </button>
          {!embedded && (
            <button type="button" className="icon-btn" title={t.close} aria-label={t.close} onClick={onClose}>
              <X size={14} strokeWidth={1.5} />
            </button>
          )}
        </div>
      </div>

      <div className="crash-drawer-body">
        {visibleItems.length === 0 ? (
          <div className="crash-drawer-empty">{t.crashSummaryEmpty}</div>
        ) : (
          visibleItems.map((item) => {
            const expanded = Boolean(expandedIds[item.entryId]);
            return (
              <div key={item.entryId} className="crash-item">
                <div
                  className="crash-item-top"
                  onClick={() => onJumpToIndex(item.filteredIndex)}
                >
                  <button
                    type="button"
                    className="icon-btn crash-expand-btn"
                    title={t.toggleExpandTip}
                    aria-label={t.toggleExpandTip}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleExpand(item.entryId);
                    }}
                  >
                    {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  </button>
                  <span className={`crash-kind-badge ${item.kind}`}>{kindLabel(item.kind)}</span>
                  <span className="crash-item-meta mono">
                    {formatTimestamp(item.timestampSec, item.timestampNanos, timestampFormat)}
                  </span>
                  <span className="crash-item-meta mono">PID:{item.pid}</span>
                  {(item.packageName || item.tag) && (
                    <span className="crash-item-pkg mono" title={item.packageName || item.tag}>
                      {item.packageName || item.tag}
                    </span>
                  )}
                  <span className="crash-item-summary mono" title={item.summary}>
                    {item.summary}
                  </span>
                  <div className="crash-item-btns">
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.crashJumpTip}
                      aria-label={t.crashJumpTip}
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToIndex(item.filteredIndex);
                      }}
                    >
                      <LocateFixed size={13} aria-hidden="true" />
                    </button>
                    {onOpenRetraceModal && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.ctxRetrace}
                        aria-label={t.ctxRetrace}
                        disabled={retracingId !== null}
                        onClick={(e) => handleRetrace(e, item.entryId, item.message)}
                      >
                        <Sparkles size={13} aria-hidden="true" />
                      </button>
                    )}
                    {onOpenApkInspector && item.kind === "java_crash" && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.crashCheckApkTip}
                        aria-label={t.crashCheckApkTip}
                        onClick={(e) => {
                          e.stopPropagation();
                          const sym = extractCrashSymbol(item.message);
                          onOpenApkInspector({
                            packageName: item.packageName || undefined,
                            ...(sym
                              ? {
                                  targetClass: sym.className,
                                  targetMember: sym.memberName,
                                  exceptionSummary: sym.summary,
                                }
                              : {}),
                          });
                        }}
                      >
                        <PackageSearch size={13} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon-btn"
                      title={t.ctxCopyMsg}
                      aria-label={t.ctxCopyMsg}
                      onClick={(e) => handleCopy(e, item.message)}
                    >
                      <Copy size={13} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                {expanded && (
                  <pre className="crash-item-detail mono">
                    <JsonCodeView
                      text={item.message}
                      isJson={false}
                      matches={[]}
                      activeHit={-1}
                      stackLinkConfig={stackLinkConfig}
                    />
                  </pre>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
