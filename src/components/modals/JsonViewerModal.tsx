/**
 * @file 格式化 JSON 预览弹窗组件。
 * 复用 `JsonCodeView` 与 `jsonHighlight` 提供 JSON 语法高亮（主题语义变量）、
 * 弹窗内关键字搜索与上下跳转（Cmd/Ctrl+F、Enter / Shift+Enter），以及一键复制格式化 / 压缩版本。
 */
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Copy, Search, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { findSearchMatches, parseJsonView } from "../../utils/jsonHighlight";
import { IS_MAC } from "../../utils/hostPlatform";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import { JsonCodeView } from "../JsonCodeView";

/** JsonViewerModal 组件的入参定义。 */
interface JsonViewerModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 待展示的格式化 JSON 文本（或其它等宽详情文本）。 */
  jsonText: string;
  /** 可选自定义弹窗标题，未传时默认使用国际化默认标题。 */
  title?: string;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
  /** 可选：在非 JSON 文本（如 R8 Retrace 还原结果）中启用堆栈帧点击跳转外部编辑器 */
  enableStackLinks?: boolean;
  /** 外部编辑器命令模板 */
  externalEditorCmd?: string;
  /** 本地源码根目录 */
  projectRoot?: string;
  /** 轻提示回调 */
  onToast?: (msg: string) => void;
}

/** 默认预览字符上限（超长 JSON 需点击展开全文，复制按钮始终复制完整内容） */
const MAX_PREVIEW_CHARS = 128 * 1024;

/**
 * 格式化 JSON 内容预览弹窗。
 */
export const JsonViewerModal: React.FC<JsonViewerModalProps> = ({
  t,
  jsonText,
  title,
  onClose,
  enableStackLinks = false,
  externalEditorCmd = "",
  projectRoot = "",
  onToast,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);
  const preRef = useRef<HTMLPreElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const [showFull, setShowFull] = useState(false);
  const [activeHit, setActiveHit] = useState(0);
  const [copiedMode, setCopiedMode] = useState<"pretty" | "minified" | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  // 通过捕获阶段 onEscape 优先清空搜索词，为空时再关闭弹窗（避免被 useFocusTrap 提前吞掉 Escape）
  useFocusTrap(cardRef, true, {
    onEscape: () => {
      if (searchQueryRef.current) {
        setSearchQuery("");
        searchInputRef.current?.focus();
      } else {
        onClose();
      }
    },
  });

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    []
  );

  const jsonInfo = useMemo(() => parseJsonView(jsonText), [jsonText]);
  const fullText = jsonInfo.pretty;
  const isTruncated = fullText.length > MAX_PREVIEW_CHARS && !showFull;
  const displayText = useMemo(() => {
    if (!isTruncated) return fullText;
    const lastCode = fullText.charCodeAt(MAX_PREVIEW_CHARS - 1);
    const cut =
      lastCode >= 0xd800 && lastCode <= 0xdbff ? MAX_PREVIEW_CHARS - 1 : MAX_PREVIEW_CHARS;
    return fullText.slice(0, cut);
  }, [fullText, isTruncated]);
  const matches = useMemo(
    () => findSearchMatches(displayText, searchQuery),
    [displayText, searchQuery]
  );

  useEffect(() => {
    setActiveHit(0);
  }, [searchQuery, displayText]);

  useEffect(() => {
    if (matches.length === 0 || !preRef.current) return;
    const target = preRef.current.querySelector<HTMLElement>('[data-json-hit="active"]');
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeHit, matches]);

  // 弹窗内 Cmd/Ctrl+F 快捷聚焦搜索输入框（仅在当前弹窗位于模态栈顶时生效）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const stepHit = (delta: number) => {
    if (matches.length === 0) return;
    setActiveHit((cur) => (cur + delta + matches.length) % matches.length);
  };

  const handleCopy = async (text: string, mode: "pretty" | "minified") => {
    try {
      await copyText(text);
      setCopiedMode(mode);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedMode(null);
      }, 1500);
    } catch {
      // 复制失败时不误显示“已复制”
    }
  };

  const stackLinkConfig = useMemo(
    () =>
      enableStackLinks && !jsonInfo.isValidJson && onToast
        ? { externalEditorCmd, projectRoot, t, onToast }
        : undefined,
    [enableStackLinks, jsonInfo.isValidJson, onToast, externalEditorCmd, projectRoot, t]
  );

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card wide"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId}>{title ?? t.jsonModalTitle}</span>
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <div className="tw-search-wrap" style={{ flex: 1 }}>
              <Search size={13} strokeWidth={1.5} className="tw-search-icon" aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className="ij-input tw-search-input"
                placeholder={t.jsonSearchPlaceholder}
                aria-label={t.jsonSearchPlaceholder}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    stepHit(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape" && searchQuery) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSearchQuery("");
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="tw-search-clear"
                  title={t.close}
                  aria-label={t.close}
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
            {searchQuery.trim() && (
              <span
                className="mono"
                style={{ fontSize: 11, color: "var(--text-secondary)", minWidth: 44, textAlign: "center" }}
              >
                {matches.length > 0 ? t.jsonSearchHits(activeHit + 1, matches.length) : "0"}
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              title={t.prevMatch}
              aria-label={t.prevMatch}
              disabled={matches.length === 0}
              onClick={() => stepHit(-1)}
            >
              <ChevronUp size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t.nextMatch}
              aria-label={t.nextMatch}
              disabled={matches.length === 0}
              onClick={() => stepHit(1)}
            >
              <ChevronDown size={13} aria-hidden="true" />
            </button>
          </div>
          {isTruncated && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: "4px 8px",
                fontSize: 11,
                borderRadius: 4,
                background: "var(--bg-surface)",
                color: "var(--text-secondary)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <span>
                {t.detailTruncatedBanner(
                  displayText.length.toLocaleString(),
                  fullText.length.toLocaleString()
                )}
              </span>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() => setShowFull(true)}
              >
                {t.detailShowFull}
              </button>
            </div>
          )}
          <pre
            ref={preRef}
            className="mono"
            style={{
              margin: 0,
              padding: 12,
              background: "var(--bg-editor)",
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
              fontSize: 12,
              maxHeight: "60vh",
              overflow: "auto",
              userSelect: "text",
            }}
          >
            <JsonCodeView
              text={displayText}
              isJson={jsonInfo.isValidJson}
              matches={matches}
              activeHit={activeHit}
              stackLinkConfig={stackLinkConfig}
            />
          </pre>
        </div>
        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
          {jsonInfo.isValidJson && jsonInfo.minified !== null ? (
            <>
              <button
                type="button"
                className="ij-btn"
                onClick={() => void handleCopy(jsonInfo.minified!, "minified")}
              >
                <Copy size={13} /> {copiedMode === "minified" ? t.copiedBtn : t.jsonCopyMinified}
              </button>
              <button
                type="button"
                className="ij-btn primary"
                onClick={() => void handleCopy(fullText, "pretty")}
              >
                <Copy size={13} /> {copiedMode === "pretty" ? t.copiedBtn : t.jsonCopyPretty}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ij-btn primary"
              onClick={() => void handleCopy(fullText, "pretty")}
            >
              <Copy size={13} /> {copiedMode === "pretty" ? t.copiedBtn : t.copyContent}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
