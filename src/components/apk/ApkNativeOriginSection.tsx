/**
 * @file Native `.so` 来源依赖与调用归因展示区块（ApkNativeOriginSection）
 * 在右侧 `.so` 预览抽屉中按需异步加载并展示：
 * 1. 疑似来源依赖（常见库字典、`META-INF/*.version`、包名前缀）；
 * 2. DEX `loadLibrary` / `System.load` 调用点（点击类名直接跳转「代码反编译」）；
 * 3. ELF 导出的 JNI 类/方法与 `JNI_OnLoad` 标记（支持一键跳转类源码）；
 * 4. `DT_NEEDED` 正向依赖与同 ABI 反向依赖（点击包内 `.so` 直接联动切换详情）。
 */
import React, { useEffect, useRef, useState } from "react";
import { AlertTriangle, Code2, Copy, Loader2 } from "lucide-react";
import { apkInspectNativeOrigin } from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type { ApkNativeDepHint, ApkNativeOriginReport } from "../../types";
import { formatBackendError } from "../../utils/errorMessages";

export interface ApkNativeOriginSectionProps {
  sessionId: string;
  entryPath: string;
  onSelectEntry: (path: string) => void;
  onJumpToClass: (className: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** 格式化依赖推断来源徽标文案。 */
function formatHintSource(src: ApkNativeDepHint["source"], t: I18nMessages): string {
  switch (src) {
    case "known_lib":
      return t.apkOriginSrcKnown;
    case "meta_inf":
      return t.apkOriginSrcMetaInf;
    case "jni_package":
      return t.apkOriginSrcJniPkg;
    default:
      return t.apkOriginSrcCallerPkg;
  }
}

/** Native `.so` 来源依赖与调用归因异步区块组件。 */
export const ApkNativeOriginSection: React.FC<ApkNativeOriginSectionProps> = ({
  sessionId,
  entryPath,
  onSelectEntry,
  onJumpToClass,
  onCopy,
  t,
}) => {
  const [data, setData] = useState<ApkNativeOriginReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    const seq = ++seqRef.current;
    setLoading(true);
    setError(null);
    setData(null);

    apkInspectNativeOrigin(sessionId, entryPath)
      .then((res) => {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setData(res);
      })
      .catch((e) => {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setError(formatBackendError(e, t));
      })
      .finally(() => {
        if (mountedRef.current && seq === seqRef.current) {
          setLoading(false);
        }
      });
  }, [entryPath, sessionId, t]);

  return (
    <div className="apka-origin-section">
      <div className="apka-origin-head">
        <span className="apka-section-label">{t.apkOriginTitle}</span>
        {data?.hasJniOnload && (
          <span className="tw-badge ok mono">{t.apkOriginJniOnloadBadge}</span>
        )}
      </div>

      {loading ? (
        <div className="apka-origin-loading">
          <Loader2 size={13} className="spin-icon" aria-hidden="true" />
          <span>{t.apkOriginLoading}</span>
        </div>
      ) : error ? (
        <div className="apka-origin-empty is-error">{error}</div>
      ) : data ? (
        <>
          {data.elfSymbolsTruncated && (
            <div className="apka-preview-note">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>{t.apkOriginTruncatedHint}</span>
            </div>
          )}

          {/* 1. 疑似来源依赖 */}
          {data.dependencyHints.length > 0 && (
            <div className="apka-origin-block">
              <div className="apka-origin-sublabel">{t.apkOriginDepHints}</div>
              <div className="apka-origin-chip-row">
                {data.dependencyHints.map((hint, i) => (
                  <button
                    key={`${hint.source}-${hint.name}-${i}`}
                    type="button"
                    className="apka-origin-hint-chip"
                    title={hint.coordinate || hint.name}
                    onClick={() => onCopy(hint.coordinate || hint.name)}
                  >
                    <span className="apka-origin-hint-src">{formatHintSource(hint.source, t)}</span>
                    <span className="apka-origin-hint-name">
                      {hint.coordinate ? `${hint.name} (${hint.coordinate})` : hint.name}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 2. DEX loadLibrary / load 调用点 */}
          <div className="apka-origin-block">
            <div className="apka-origin-sublabel">
              {t.apkOriginLoaders} ({data.loaderCalls.length})
            </div>
            {data.loaderCalls.length === 0 ? (
              <div className="apka-origin-empty">{t.apkOriginLoadersEmpty}</div>
            ) : (
              <ul className="apka-origin-list">
                {data.loaderCalls.map((call, i) => {
                  const displayCls = call.originalClassName || call.className;
                  return (
                    <li
                      key={`${call.className}-${call.methodName}-${i}`}
                      className="apka-origin-row"
                    >
                      <button
                        type="button"
                        className="apka-origin-class-btn mono"
                        title={`${t.apkOriginJumpClassTip}: ${displayCls}`}
                        onClick={() => onJumpToClass(call.className)}
                      >
                        <Code2 size={11} aria-hidden="true" />
                        <span className="apka-origin-cls-text">
                          {displayCls}.{call.methodName}()
                        </span>
                      </button>
                      <span className="tw-badge muted mono apka-origin-api">{call.loadApi}</span>
                      <button
                        type="button"
                        className="icon-btn apka-perm-copy-btn"
                        title={t.apkCopyCodeBtn}
                        aria-label={t.apkCopyCodeBtn}
                        onClick={() => onCopy(`${displayCls}.${call.methodName}`)}
                      >
                        <Copy size={11} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 3. JNI 导出类与方法 */}
          <div className="apka-origin-block">
            <div className="apka-origin-sublabel">
              {t.apkOriginJniExports} ({data.jniClasses.length})
            </div>
            {data.jniClasses.length === 0 ? (
              <div className="apka-origin-empty">{t.apkOriginJniEmpty}</div>
            ) : (
              <ul className="apka-origin-list">
                {data.jniClasses.map((cls) => {
                  const displayCls = cls.originalClassName || cls.className;
                  return (
                    <li key={cls.className} className="apka-origin-jni-item">
                      <div className="apka-origin-jni-head">
                        {cls.inDex ? (
                          <button
                            type="button"
                            className="apka-origin-class-btn mono"
                            title={`${t.apkOriginJumpClassTip}: ${displayCls}`}
                            onClick={() => onJumpToClass(cls.className)}
                          >
                            <Code2 size={11} aria-hidden="true" />
                            <span className="apka-origin-cls-text">{displayCls}</span>
                          </button>
                        ) : (
                          <span className="mono apka-origin-cls-text apka-muted">
                            {displayCls}
                          </span>
                        )}
                        <button
                          type="button"
                          className="icon-btn apka-perm-copy-btn"
                          title={t.apkCopyCodeBtn}
                          aria-label={t.apkCopyCodeBtn}
                          onClick={() => onCopy(displayCls)}
                        >
                          <Copy size={11} aria-hidden="true" />
                        </button>
                      </div>
                      <div className="apka-origin-methods mono">
                        {cls.methods.join(", ")}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* 4. 正向依赖 DT_NEEDED */}
          {data.neededLibs.length > 0 && (
            <div className="apka-origin-block">
              <div className="apka-origin-sublabel">
                {t.apkOriginNeeded} ({data.neededLibs.length})
              </div>
              <div className="apka-origin-chip-row">
                {data.neededLibs.map((dep) =>
                  dep.inApkPath ? (
                    <button
                      key={dep.libName}
                      type="button"
                      className="apka-origin-dep-btn mono"
                      title={t.apkOriginJumpLibTip}
                      onClick={() => onSelectEntry(dep.inApkPath!)}
                    >
                      {dep.libName}
                    </button>
                  ) : (
                    <span key={dep.libName} className="tw-badge muted mono">
                      {dep.libName}
                      {dep.isSystem ? ` (${t.apkOriginSysLib})` : ""}
                    </span>
                  )
                )}
              </div>
            </div>
          )}

          {/* 5. 反向依赖 Required by */}
          {data.requiredBy.length > 0 && (
            <div className="apka-origin-block">
              <div className="apka-origin-sublabel">
                {t.apkOriginRequiredBy} ({data.requiredBy.length})
              </div>
              <div className="apka-origin-chip-row">
                {data.requiredBy.map((dep) =>
                  dep.inApkPath ? (
                    <button
                      key={dep.libName}
                      type="button"
                      className="apka-origin-dep-btn mono"
                      title={t.apkOriginJumpLibTip}
                      onClick={() => onSelectEntry(dep.inApkPath!)}
                    >
                      {dep.libName}
                    </button>
                  ) : (
                    <span key={dep.libName} className="tw-badge muted mono">
                      {dep.libName}
                    </span>
                  )
                )}
              </div>
            </div>
          )}
        </>
      ) : null}
    </div>
  );
};
