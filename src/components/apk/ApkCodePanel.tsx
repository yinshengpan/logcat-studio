/**
 * @file APK 检查器右侧反编译代码与类结构查看器面板（ApkCodePanel）
 * 承载多类标签栏、前进/后退历史导航、反编译/结构切换、页内查找/换行/折叠 import/跳转行号/保存/复制，
 * 以及 JADX 状态引导、整包等待、错误重试、高亮代码与结构视图正文。
 */
import React from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Copy,
  FoldVertical,
  Hash,
  Loader2,
  Save,
  Search,
  WrapText,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type {
  ApkClassDetail,
  ApkDecompileResult,
  ApkMappingStatus,
  ApkSessionSummary,
  ApkWorkspaceDecompileStatus,
  JadxStatus,
} from "../../types";
import { ApkStructurePanel } from "./ApkStructurePanel";
import {
  HighlightedJavaCode,
  shortenJavaType,
  type CodeLineEntry,
} from "./HighlightedJavaCode";

export interface ApkCodePanelProps {
  t: I18nMessages;
  session: ApkSessionSummary;
  classDetail: ApkClassDetail;
  openTabs: string[];
  classHistory: string[];
  historyIndex: number;
  codeTab: "decompiled" | "structure";
  mappingStatus: ApkMappingStatus;
  useMappingForDecompile: boolean;
  jadxStatus: JadxStatus | null;
  isDecompiling: boolean;
  decompileResult: ApkDecompileResult | null;
  decompileError: string | null;
  workspaceStatus: ApkWorkspaceDecompileStatus | null;
  activeCode: string;
  activeCodeLines: CodeLineEntry[];
  codeSearch: string;
  codeHitLines: number[];
  activeHitIdx: number;
  highlightLine: number;
  wordWrap: boolean;
  collapseImports: boolean;
  showGoToLine: boolean;
  goToLineInput: string;
  codeSearchInputRef: React.RefObject<HTMLInputElement | null>;
  goToLineInputRef: React.RefObject<HTMLInputElement | null>;
  codePreRef: React.RefObject<HTMLPreElement | null>;
  onOpenClass: (
    sessionId: string,
    className: string,
    opts?: { skipHistory?: boolean }
  ) => void;
  onCloseClassTab: (tabClass: string) => void;
  onHistoryStep: (delta: -1 | 1) => void;
  onChangeCodeTab: (tab: "decompiled" | "structure") => void;
  onToggleUseMapping: (checked: boolean) => void;
  onTriggerDecompile: (
    sessionId: string,
    className: string,
    useMapping: boolean,
    forceSingle?: boolean
  ) => void;
  onRetryDetectJadx: () => void;
  onJumpToType: (typeName: string) => void;
  onChangeCodeSearch: (q: string) => void;
  onStepCodeHit: (delta: number) => void;
  onToggleWordWrap: () => void;
  onToggleCollapseImports: () => void;
  onSetShowGoToLine: (show: boolean) => void;
  onChangeGoToLineInput: (val: string) => void;
  onConfirmGoToLine: () => void;
  onSaveJavaFile: () => void;
  onCopy: (text: string) => void;
  onToggleHighlightLine: (idx: number) => void;
}

export const ApkCodePanel: React.FC<ApkCodePanelProps> = React.memo(
  ({
    t,
    session,
    classDetail,
    openTabs,
    classHistory,
    historyIndex,
    codeTab,
    mappingStatus,
    useMappingForDecompile,
    jadxStatus,
    isDecompiling,
    decompileResult,
    decompileError,
    workspaceStatus,
    activeCode,
    activeCodeLines,
    codeSearch,
    codeHitLines,
    activeHitIdx,
    highlightLine,
    wordWrap,
    collapseImports,
    showGoToLine,
    goToLineInput,
    codeSearchInputRef,
    goToLineInputRef,
    codePreRef,
    onOpenClass,
    onCloseClassTab,
    onHistoryStep,
    onChangeCodeTab,
    onToggleUseMapping,
    onTriggerDecompile,
    onRetryDetectJadx,
    onJumpToType,
    onChangeCodeSearch,
    onStepCodeHit,
    onToggleWordWrap,
    onToggleCollapseImports,
    onSetShowGoToLine,
    onChangeGoToLineInput,
    onConfirmGoToLine,
    onSaveJavaFile,
    onCopy,
    onToggleHighlightLine,
  }) => {
    return (
      <div className="apk-viewer">
        {openTabs.length > 0 && (
          <div className="apk-class-tabs" role="tablist" aria-label={t.apkModeDecompile}>
            {openTabs.map((tabClass) => {
              const active = tabClass === classDetail.className;
              const shortName = tabClass.split(".").pop() || tabClass;
              return (
                <div
                  key={tabClass}
                  className={`apk-class-tab ${active ? "active" : ""}`}
                  title={tabClass}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className="apk-class-tab-btn mono"
                    onClick={() => {
                      if (!active) {
                        onOpenClass(session.sessionId, tabClass, { skipHistory: true });
                      }
                    }}
                  >
                    {shortName}
                  </button>
                  <button
                    type="button"
                    className="apk-class-tab-close"
                    aria-label={t.close}
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseClassTab(tabClass);
                    }}
                  >
                    <X size={10} strokeWidth={1.6} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div className="apk-viewer-header">
          <div className="apk-viewer-title-group">
            <div className="apk-viewer-fqcn-row">
              <div className="apk-history-nav">
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  disabled={historyIndex <= 0}
                  title={t.apkNavBackTip}
                  aria-label={t.apkNavBackTip}
                  onClick={() => onHistoryStep(-1)}
                >
                  <ArrowLeft size={12} strokeWidth={1.6} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  disabled={historyIndex < 0 || historyIndex >= classHistory.length - 1}
                  title={t.apkNavForwardTip}
                  aria-label={t.apkNavForwardTip}
                  onClick={() => onHistoryStep(1)}
                >
                  <ArrowRight size={12} strokeWidth={1.6} aria-hidden="true" />
                </button>
              </div>
              <div className="apk-viewer-fqcn mono" title={classDetail.className}>
                {classDetail.className}
              </div>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20, flexShrink: 0 }}
                title={t.apkCopyClassNameTip}
                aria-label={t.apkCopyClassNameTip}
                onClick={() => onCopy(classDetail.className)}
              >
                <Copy size={11} strokeWidth={1.5} aria-hidden="true" />
              </button>
            </div>
            <div className="apk-viewer-badges">
              {classDetail.modifiers && (
                <span className="tw-badge muted mono">{classDetail.modifiers}</span>
              )}
              {classDetail.mappedOriginal &&
                classDetail.mappedOriginal !== classDetail.className && (
                  <span className="tw-badge accent mono">← {classDetail.mappedOriginal}</span>
                )}
              <span className="tw-badge muted mono">{classDetail.dexName}</span>
              {classDetail.sourceFile && (
                <span className="tw-badge muted mono">{classDetail.sourceFile}</span>
              )}
            </div>
          </div>
          <div
            className="apk-viewer-tabs"
            role="tablist"
            aria-label={t.apkModeDecompile}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const nextIdx = codeTab === "decompiled" ? 1 : 0;
                onChangeCodeTab(nextIdx === 0 ? "decompiled" : "structure");
                const tabs = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
                tabs[nextIdx]?.focus();
              }
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={codeTab === "decompiled"}
              tabIndex={codeTab === "decompiled" ? 0 : -1}
              className={`crash-filter-tab ${codeTab === "decompiled" ? "active" : ""}`}
              onClick={() => onChangeCodeTab("decompiled")}
            >
              {t.apkTabDecompiled}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={codeTab === "structure"}
              tabIndex={codeTab === "structure" ? 0 : -1}
              className={`crash-filter-tab ${codeTab === "structure" ? "active" : ""}`}
              onClick={() => onChangeCodeTab("structure")}
            >
              {t.apkTabStructure}
            </button>
          </div>
        </div>

        <div className="apk-viewer-subbar">
          {codeTab === "decompiled" ? (
            <>
              <label className="apk-checkbox-label">
                <input
                  type="checkbox"
                  checked={mappingStatus.loaded && useMappingForDecompile}
                  disabled={!mappingStatus.loaded}
                  onChange={(e) => onToggleUseMapping(e.target.checked)}
                />
                <span>{t.apkApplyMapping}</span>
              </label>
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                disabled={isDecompiling || !jadxStatus?.available}
                onClick={() =>
                  onTriggerDecompile(
                    session.sessionId,
                    classDetail.className,
                    useMappingForDecompile
                  )
                }
              >
                {t.apkDecompileBtn}
              </button>
              {decompileResult?.fromWorkspace ? (
                <span className="tw-badge ok" title={t.apkWorkspaceReadyTip}>
                  {t.apkWorkspaceBadge}
                </span>
              ) : (
                decompileResult?.cached && (
                  <span className="tw-badge muted">{t.apkCachedBadge}</span>
                )
              )}
              {decompileResult?.usedMapping && (
                <span className="tw-badge ok">{t.apkMappingAppliedBadge}</span>
              )}
              {decompileResult?.fallbackNote && (
                <span className="apk-fallback-note">{decompileResult.fallbackNote}</span>
              )}
            </>
          ) : (
            <div className="apk-structure-summary">
              <span className="tw-badge muted">
                {t.apkFieldsSection(classDetail.fields.length)}
              </span>
              <span className="tw-badge muted">
                {t.apkMethodsSection(classDetail.methods.length)}
              </span>
              {classDetail.superclass && classDetail.superclass !== "java.lang.Object" && (
                <button
                  type="button"
                  className="apk-extends-btn mono"
                  title={`${classDetail.superclass} — ${t.apkJumpClassTip}`}
                  onClick={() => onJumpToType(classDetail.superclass!)}
                >
                  extends {shortenJavaType(classDetail.superclass)}
                </button>
              )}
            </div>
          )}
          <div className="apk-code-tools">
            <div className="tw-search-wrap" style={{ width: 170 }}>
              <Search size={11} className="tw-search-icon" aria-hidden="true" />
              <input
                ref={codeSearchInputRef}
                type="text"
                className="ij-input tw-search-input"
                style={{ height: 22, fontSize: 11 }}
                placeholder={t.apkCodeSearchPlaceholder}
                aria-label={t.apkCodeSearchPlaceholder}
                value={codeSearch}
                onChange={(e) => onChangeCodeSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onStepCodeHit(e.shiftKey ? -1 : 1);
                  }
                }}
              />
              {codeSearch && (
                <button
                  type="button"
                  className="tw-search-clear"
                  aria-label={t.close}
                  onClick={() => onChangeCodeSearch("")}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </div>
            {codeSearch.trim() && (
              <>
                <span className="mono apk-hit-count">
                  {codeHitLines.length > 0 ? `${activeHitIdx + 1}/${codeHitLines.length}` : "0"}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  onClick={() => onStepCodeHit(-1)}
                  aria-label={t.prevMatch}
                >
                  <ChevronUp size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 20, height: 20 }}
                  onClick={() => onStepCodeHit(1)}
                  aria-label={t.nextMatch}
                >
                  <ChevronDown size={12} aria-hidden="true" />
                </button>
              </>
            )}
            <button
              type="button"
              className={`icon-btn apk-tool-toggle ${wordWrap ? "is-active" : ""}`}
              style={{ width: 22, height: 22 }}
              title={t.apkWordWrapTip}
              aria-label={t.apkWordWrapTip}
              aria-pressed={wordWrap}
              onClick={onToggleWordWrap}
            >
              <WrapText size={12} strokeWidth={1.5} aria-hidden="true" />
            </button>
            {codeTab === "decompiled" && (
              <button
                type="button"
                className={`icon-btn apk-tool-toggle ${collapseImports ? "is-active" : ""}`}
                style={{ width: 22, height: 22 }}
                title={t.apkCollapseImportsTip}
                aria-label={t.apkCollapseImportsTip}
                aria-pressed={collapseImports}
                onClick={onToggleCollapseImports}
              >
                <FoldVertical size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
            {showGoToLine ? (
              <input
                ref={goToLineInputRef}
                type="text"
                className="ij-input mono apk-goto-input"
                placeholder={`1-${Math.max(1, activeCodeLines.length)}`}
                aria-label={t.apkGoToLineTip}
                value={goToLineInput}
                onChange={(e) => onChangeGoToLineInput(e.target.value.replace(/[^\d]/g, ""))}
                onBlur={() => onSetShowGoToLine(false)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onConfirmGoToLine();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    onSetShowGoToLine(false);
                    onChangeGoToLineInput("");
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                disabled={activeCodeLines.length === 0}
                title={t.apkGoToLineTip}
                aria-label={t.apkGoToLineTip}
                onClick={() => {
                  onSetShowGoToLine(true);
                  window.requestAnimationFrame(() => goToLineInputRef.current?.focus());
                }}
              >
                <Hash size={12} strokeWidth={1.5} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
              disabled={!activeCode}
              onClick={onSaveJavaFile}
            >
              <Save size={11} aria-hidden="true" />
              <span>{t.apkSaveJavaBtn}</span>
            </button>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11, padding: "0 8px" }}
              disabled={!activeCode}
              onClick={() => onCopy(activeCode)}
            >
              <Copy size={11} aria-hidden="true" />
              <span>{t.apkCopyCodeBtn}</span>
            </button>
          </div>
        </div>

        <div className={`apk-viewer-body ${codeTab === "structure" ? "is-structure" : ""}`}>
          {codeTab === "decompiled" && !jadxStatus?.available ? (
            <div className="apk-jadx-hint">
              <div className="apk-jadx-hint-title">
                {jadxStatus?.path ? t.apkJadxErrorTitle : t.apkJadxMissingTitle}
              </div>
              <p>{t.apkJadxMissingDesc}</p>
              {!jadxStatus?.path && (
                <pre className="apk-diag-keep-pre mono">
                  {"# macOS (Homebrew)\nbrew install jadx\n\n# Windows (Scoop / Winget)\nscoop install jadx\nwinget install Skylot.jadx"}
                </pre>
              )}
              {jadxStatus?.error && (
                <pre className="apk-diag-keep-pre apk-fallback-note mono">{jadxStatus.error}</pre>
              )}
              <div className="apk-jadx-hint-actions">
                <button type="button" className="ij-btn primary" onClick={onRetryDetectJadx}>
                  <span>{t.apkRetryDetectBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => onChangeCodeTab("structure")}
                >
                  <span>{t.apkSwitchToStructureBtn}</span>
                </button>
              </div>
            </div>
          ) : codeTab === "decompiled" && isDecompiling ? (
            <div className="apk-empty-state">
              <Loader2 size={22} className="spin-icon" aria-hidden="true" />
              <div className="apk-empty-hint">{t.apkDecompiling}</div>
              <button
                type="button"
                className="ij-btn"
                onClick={() => onChangeCodeTab("structure")}
              >
                <span>{t.apkSwitchToStructureBtn}</span>
              </button>
            </div>
          ) : codeTab === "decompiled" && decompileError === "WORKSPACE_DECOMPILING" ? (
            <div className="apk-jadx-hint">
              <div className="apk-jadx-hint-title">{t.apkWorkspaceWaitingTitle}</div>
              <p>{t.apkWorkspaceWaitingDesc}</p>
              {workspaceStatus?.status === "running" && (
                <div className="apk-export-banner-meta mono">
                  <span className="apk-export-stage" title={workspaceStatus.stage}>
                    {workspaceStatus.percent !== null ? `${workspaceStatus.percent}% · ` : ""}
                    {workspaceStatus.stage}
                  </span>
                </div>
              )}
              <div className="apk-jadx-hint-actions">
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => onChangeCodeTab("structure")}
                >
                  <span>{t.apkSwitchToStructureBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn primary"
                  onClick={() =>
                    onTriggerDecompile(
                      session.sessionId,
                      classDetail.className,
                      useMappingForDecompile,
                      true
                    )
                  }
                >
                  <span>{t.apkForceSingleDecompileBtn}</span>
                </button>
              </div>
            </div>
          ) : codeTab === "decompiled" && decompileError ? (
            <div className="apk-jadx-hint">
              <div className="apk-jadx-hint-title">
                {decompileError === "JADX_NOT_FOUND"
                  ? t.apkJadxMissingTitle
                  : t.apkDecompileFailedTitle}
              </div>
              {decompileError !== "JADX_NOT_FOUND" && (
                <pre className="apk-diag-keep-pre apk-error-pre mono">{decompileError}</pre>
              )}
              <div className="apk-jadx-hint-actions">
                {jadxStatus?.available && (
                  <button
                    type="button"
                    className="ij-btn primary"
                    onClick={() =>
                      onTriggerDecompile(
                        session.sessionId,
                        classDetail.className,
                        useMappingForDecompile
                      )
                    }
                  >
                    <span>{t.apkDecompileBtn}</span>
                  </button>
                )}
                {decompileError !== "JADX_NOT_FOUND" && (
                  <button
                    type="button"
                    className="ij-btn"
                    onClick={() => onCopy(decompileError)}
                  >
                    <Copy size={11} aria-hidden="true" />
                    <span>{t.apkCopyErrorBtn}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => onChangeCodeTab("structure")}
                >
                  <span>{t.apkSwitchToStructureBtn}</span>
                </button>
              </div>
            </div>
          ) : codeTab === "decompiled" ? (
            <HighlightedJavaCode
              lines={activeCodeLines}
              findQuery={codeSearch}
              activeLine={codeHitLines[activeHitIdx] ?? -1}
              highlightLine={highlightLine}
              wordWrap={wordWrap}
              collapseImports={collapseImports}
              collapsedFoldLabel={t.apkImportsFoldLabel}
              onToggleImports={onToggleCollapseImports}
              onLineNumberClick={onToggleHighlightLine}
              onJumpToClass={onJumpToType}
              containerRef={codePreRef}
            />
          ) : (
            <ApkStructurePanel
              classDetail={classDetail}
              lines={activeCodeLines}
              findQuery={codeSearch}
              activeLine={codeHitLines[activeHitIdx] ?? -1}
              containerRef={codePreRef}
              t={t}
              onSelectSearch={onChangeCodeSearch}
              onJumpToType={onJumpToType}
            />
          )}
        </div>
      </div>
    );
  }
);

ApkCodePanel.displayName = "ApkCodePanel";
