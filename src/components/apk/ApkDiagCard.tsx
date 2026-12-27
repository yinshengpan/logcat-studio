/**
 * @file R8/ProGuard 四态混淆与裁剪诊断卡片组件（ApkDiagCard）
 * 展示诊断结论、原始类/混淆类映射关系、命中成员、相似候选类以及可一键复制的 `-keep` 规则。
 */
import React from "react";
import { AlertTriangle, CheckCircle2, Copy, GitCompareArrows, X, XCircle } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { SymbolDiagnostic } from "../../types";

export interface ApkDiagCardProps {
  diagResult: SymbolDiagnostic;
  sessionId: string | null;
  t: I18nMessages;
  onInspectClass: (sessionId: string, className: string) => void;
  onCopy: (text: string) => void;
  onClose: () => void;
}

/** R8 四态诊断结果卡片。 */
export const ApkDiagCard: React.FC<ApkDiagCardProps> = ({
  diagResult,
  sessionId,
  t,
  onInspectClass,
  onCopy,
  onClose,
}) => {
  const diagMeta = (() => {
    switch (diagResult.status) {
      case "kept":
        return { label: t.apkDiagKept, cls: "kept", Icon: CheckCircle2 };
      case "obfuscated":
        return { label: t.apkDiagObfuscated, cls: "obfuscated", Icon: GitCompareArrows };
      case "member_missing":
        return { label: t.apkDiagMemberMissing, cls: "warn", Icon: AlertTriangle };
      default:
        return { label: t.apkDiagStripped, cls: "stripped", Icon: XCircle };
    }
  })();

  const mappedFrom = diagResult.mappedOriginalClass || diagResult.queriedClass;

  return (
    <section className={`apk-diag-card ${diagMeta.cls}`}>
      <div className="apk-diag-head">
        <div className="apk-diag-title">
          <diagMeta.Icon size={15} strokeWidth={1.8} aria-hidden="true" />
          <span>{diagMeta.label}</span>
          <span className="mono apk-diag-target">
            {diagResult.queriedClass}
            {diagResult.queriedMember ? `#${diagResult.queriedMember}` : ""}
          </span>
        </div>
        <div className="apk-diag-actions">
          {diagResult.resolvedDexClass && sessionId && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 22, fontSize: 11 }}
              onClick={() => onInspectClass(sessionId, diagResult.resolvedDexClass!)}
            >
              {t.apkDiagJumpClass}: {diagResult.resolvedDexClass}
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 22, height: 22 }}
            onClick={onClose}
            aria-label={t.close}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      {!diagResult.hasMapping && diagResult.status === "stripped" && (
        <div className="apk-diag-note">{t.apkDiagNoMappingHint}</div>
      )}

      {diagResult.resolvedDexClass && mappedFrom !== diagResult.resolvedDexClass && (
        <div className="apk-diag-line mono">
          {mappedFrom} → <strong>{diagResult.resolvedDexClass}</strong>
        </div>
      )}

      {diagResult.matchedMembers.length > 0 && (
        <div className="apk-diag-block">
          <div className="apk-diag-label">{t.apkDiagMatchedMembers}</div>
          <div className="apk-diag-chips">
            {diagResult.matchedMembers.slice(0, 6).map((sig, i) => (
              <code key={i} className="apk-diag-chip mono">
                {sig}
              </code>
            ))}
          </div>
        </div>
      )}

      {diagResult.similarClasses.length > 0 && sessionId && (
        <div className="apk-diag-block">
          <div className="apk-diag-label">{t.apkDiagSimilarClasses}</div>
          <div className="apk-diag-chips">
            {diagResult.similarClasses.map((label) => {
              const dexTarget = label.includes(" -> ") ? label.split(" -> ")[1] : label;
              return (
                <button
                  key={label}
                  type="button"
                  className="apk-pkg-pill mono"
                  onClick={() => onInspectClass(sessionId, dexTarget)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {diagResult.suggestedKeepRules.length > 0 && (
        <div className="apk-diag-keep">
          <div className="apk-diag-keep-head">
            <span>{t.apkDiagKeepSuggestion}</span>
            <button
              type="button"
              className="ij-btn"
              style={{ height: 20, fontSize: 10.5, padding: "0 7px" }}
              onClick={() => onCopy(diagResult.suggestedKeepRules.join("\n"))}
            >
              <Copy size={10} aria-hidden="true" />
              <span>{t.apkCopyKeepBtn}</span>
            </button>
          </div>
          <pre className="apk-diag-keep-pre mono">
            {diagResult.suggestedKeepRules.join("\n")}
          </pre>
        </div>
      )}
    </section>
  );
};
