/**
 * @file DEX 类结构存根与字段/方法成员面板组件（ApkStructurePanel）
 * 上方展示带高亮的 Java 声明存根代码，下方展示可点击定位与支持键盘跳转类型的字段/方法列表。
 */
import React from "react";
import type { I18nMessages } from "../../i18n";
import type { ApkClassDetail } from "../../types";
import {
  HighlightedJavaCode,
  shortenJavaType,
  type CodeLineEntry,
} from "./HighlightedJavaCode";

export interface ApkStructurePanelProps {
  classDetail: ApkClassDetail;
  lines: CodeLineEntry[];
  findQuery: string;
  activeLine: number;
  containerRef: React.RefObject<HTMLPreElement | null>;
  t: I18nMessages;
  onSelectSearch: (target: string) => void;
  onJumpToType: (typeName: string) => void;
}

/** DEX 类结构双栏/堆叠视图（类型标签支持鼠标与键盘 Enter/Space 跳转）。 */
export const ApkStructurePanel: React.FC<ApkStructurePanelProps> = ({
  classDetail,
  lines,
  findQuery,
  activeLine,
  containerRef,
  t,
  onSelectSearch,
  onJumpToType,
}) => {
  const renderTypeBadge = (rawType: string) => {
    const jumpable = rawType.includes(".");
    if (!jumpable) {
      return (
        <span className="apk-member-type java-type" title={rawType}>
          {shortenJavaType(rawType)}
        </span>
      );
    }
    return (
      <button
        type="button"
        className="apk-member-type java-type is-jumpable"
        title={`${rawType} — ${t.apkJumpClassTip}`}
        onClick={() => onJumpToType(rawType)}
      >
        {shortenJavaType(rawType)}
      </button>
    );
  };

  return (
    <div className="apk-structure-layout">
      <div className="apk-structure-code">
        <HighlightedJavaCode
          lines={lines}
          findQuery={findQuery}
          activeLine={activeLine}
          containerRef={containerRef}
        />
      </div>
      {(classDetail.fields.length > 0 || classDetail.methods.length > 0) && (
        <div className="apk-member-panel">
          <div className="apk-member-panel-scroll">
            {classDetail.fields.length > 0 && (
              <div className="apk-member-section">
                <div className="apk-member-title">
                  {t.apkFieldsSection(classDetail.fields.length)}
                </div>
                {classDetail.fields.map((f, i) => {
                  const fullSig = `${f.modifiers ? `${f.modifiers} ` : ""}${f.fieldType} ${f.name}${
                    f.mappedName && f.mappedName !== f.name ? ` ← ${f.mappedName}` : ""
                  }`;
                  return (
                    <div key={i} className="apk-member-row mono" title={fullSig}>
                      <button
                        type="button"
                        className="apk-member-main-btn"
                        onClick={() => onSelectSearch(f.name)}
                      >
                        <span className="apk-kind-badge kind-field" aria-hidden="true">
                          F
                        </span>
                        <span className="apk-member-sig">{f.name}</span>
                        {f.mappedName && f.mappedName !== f.name && (
                          <span className="apk-member-mapped">← {f.mappedName}</span>
                        )}
                      </button>
                      <span className="apk-member-right">
                        {renderTypeBadge(f.fieldType)}
                        {f.modifiers && <span className="apk-member-mod">{f.modifiers}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
            {classDetail.methods.length > 0 && (
              <div className="apk-member-section">
                <div className="apk-member-title">
                  {t.apkMethodsSection(classDetail.methods.length)}
                </div>
                {classDetail.methods.map((m, i) => {
                  const shortParams = m.params.map(shortenJavaType).join(", ");
                  const fullSig = `${m.modifiers ? `${m.modifiers} ` : ""}${m.returnType} ${m.name}(${m.params.join(", ")})${
                    m.mappedName && m.mappedName !== m.name ? ` ← ${m.mappedName}` : ""
                  }`;
                  const searchTarget =
                    m.name === "<clinit>"
                      ? "static {"
                      : m.name === "<init>"
                        ? classDetail.className.split(".").pop() || m.name
                        : m.name;
                  return (
                    <div key={i} className="apk-member-row mono" title={fullSig}>
                      <button
                        type="button"
                        className="apk-member-main-btn"
                        onClick={() => onSelectSearch(searchTarget)}
                      >
                        <span className="apk-kind-badge kind-method" aria-hidden="true">
                          M
                        </span>
                        <span className="apk-member-sig">
                          {m.name}({shortParams})
                        </span>
                        {m.mappedName && m.mappedName !== m.name && (
                          <span className="apk-member-mapped">← {m.mappedName}</span>
                        )}
                      </button>
                      <span className="apk-member-right">
                        {renderTypeBadge(m.returnType)}
                        {m.modifiers && <span className="apk-member-mod">{m.modifiers}</span>}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
