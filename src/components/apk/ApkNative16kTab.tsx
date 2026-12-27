/**
 * @file Native `.so` 与 16 KB 页大小适配专项检查面板（ApkNative16kTab）
 * 展示 ABI 体积矩阵、ELF `PT_LOAD` 16 KB 对齐与 ZIP 数据偏移联合检查结果，并支持一键复制未适配库清单。
 */
import React, { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Copy, ShieldAlert, XCircle } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { Apk16kSummary, ApkAbiStat, ApkNativeLibInfo } from "../../types";
import { formatAlignmentBytes } from "../../utils/apkAnalyzerTree";
import { formatBytes } from "../../utils/formatters";

type NativeFilter = "all" | "issues" | "64bit";

export interface ApkNative16kTabProps {
  nativeLibs: ApkNativeLibInfo[];
  abiStats: ApkAbiStat[];
  page16k: Apk16kSummary;
  selectedPath: string | null;
  onSelectEntry: (path: string) => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** Native `.so` 与 16 KB 适配专项视图。 */
export const ApkNative16kTab: React.FC<ApkNative16kTabProps> = ({
  nativeLibs,
  abiStats,
  page16k,
  selectedPath,
  onSelectEntry,
  onCopy,
  t,
}) => {
  const [filter, setFilter] = useState<NativeFilter>(
    page16k.elfIncompatibleLibs > 0 || page16k.zipUnalignedLibs > 0 ? "issues" : "all"
  );

  const filtered = useMemo(() => {
    if (filter === "issues") {
      return nativeLibs.filter(
        (l) =>
          l.is64bit &&
          (l.status === "incompatible" ||
            l.status === "zip_unaligned" ||
            l.status === "invalid_elf")
      );
    }
    if (filter === "64bit") {
      return nativeLibs.filter((l) => l.is64bit);
    }
    return nativeLibs;
  }, [filter, nativeLibs]);

  const maxAbiBytes = useMemo(
    () => abiStats.reduce((m, s) => Math.max(m, s.rawSize), 1),
    [abiStats]
  );

  const handleCopyIssues = () => {
    const issues = nativeLibs.filter(
      (l) =>
        l.is64bit &&
        (l.status === "incompatible" ||
          l.status === "zip_unaligned" ||
          l.status === "invalid_elf")
    );
    if (issues.length === 0) {
      onCopy(t.apkNativeNoIssuesToCopy);
      return;
    }
    const lines = issues.map(
      (l) => `- ${l.path} [${l.status}] ${l.detail}`
    );
    onCopy(lines.join("\n"));
  };

  if (nativeLibs.length === 0) {
    return <div className="apka-empty-inline">{t.apkNativeNoLibs}</div>;
  }

  const issueCount = page16k.elfIncompatibleLibs + page16k.zipUnalignedLibs;

  return (
    <div className="apka-tab-scroll">
      <div className={`apka-16k-banner is-${page16k.overallStatus}`}>
        <div className="apka-16k-banner-main">
          {page16k.overallStatus === "compatible" && (
            <CheckCircle2 size={16} aria-hidden="true" />
          )}
          {page16k.overallStatus === "incompatible" && (
            <XCircle size={16} aria-hidden="true" />
          )}
          {page16k.overallStatus === "warning" && (
            <AlertTriangle size={16} aria-hidden="true" />
          )}
          {page16k.overallStatus === "no_native" && (
            <ShieldAlert size={16} aria-hidden="true" />
          )}
          <div className="apka-16k-banner-text">
            <strong>
              {page16k.overallStatus === "compatible"
                ? t.apkNative16kIntroOk(page16k.total64bitLibs)
                : page16k.overallStatus === "no_native"
                  ? t.apk16kNoNativeBadge
                  : t.apkNative16kIntroBad(
                      page16k.elfIncompatibleLibs,
                      page16k.zipUnalignedLibs
                    )}
            </strong>
            <div className="apka-16k-caveat">{t.apkNative16kCaveat}</div>
          </div>
        </div>
        <button
          type="button"
          className="ij-btn"
          style={{ height: 24, fontSize: 11.5, flexShrink: 0 }}
          onClick={handleCopyIssues}
        >
          <Copy size={12} aria-hidden="true" />
          <span>{t.apkNativeCopyIssuesBtn}</span>
        </button>
      </div>

      {abiStats.length > 0 && (
        <div className="apka-abi-section">
          <div className="apka-section-label">{t.apkNativeAbiHeading}</div>
          <div className="apka-abi-grid">
            {abiStats.map((st) => (
              <div key={st.abi} className="apka-abi-card">
                <div className="apka-abi-card-head">
                  <span className="mono apka-abi-name">{st.abi}</span>
                  <span className="tw-badge muted">{st.libCount} .so</span>
                  {st.is64bit && st.unalignedCount > 0 && (
                    <span className="tw-badge warn">{st.unalignedCount} !</span>
                  )}
                </div>
                <div className="apka-abi-sizes mono">
                  <span>{formatBytes(st.rawSize)}</span>
                  <span className="apka-muted">({formatBytes(st.compressedSize)})</span>
                </div>
                <div className="apka-bar-track">
                  <div
                    className={`apka-bar-fill ${st.unalignedCount > 0 ? "is-err" : "is-native"}`}
                    style={{ width: `${Math.max(4, (st.rawSize / maxAbiBytes) * 100)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="apka-subtoolbar">
        <div className="apka-pill-group">
          <button
            type="button"
            className={`crash-filter-tab ${filter === "all" ? "active" : ""}`}
            onClick={() => setFilter("all")}
          >
            {t.apkNativeFilterAll} ({nativeLibs.length})
          </button>
          <button
            type="button"
            className={`crash-filter-tab ${filter === "issues" ? "active" : ""}`}
            onClick={() => setFilter("issues")}
          >
            {t.apkNativeFilterIssues} ({issueCount})
          </button>
          <button
            type="button"
            className={`crash-filter-tab ${filter === "64bit" ? "active" : ""}`}
            onClick={() => setFilter("64bit")}
          >
            {t.apkNativeFilter64} ({page16k.total64bitLibs})
          </button>
        </div>
        {page16k.extractNativeLibs !== null && (
          <span className="tw-badge muted mono">
            {page16k.extractNativeLibs ? t.apkExtractNativeTrue : t.apkExtractNativeFalse}
          </span>
        )}
      </div>

      <div className="apka-table-wrap">
        <table className="apka-table is-selectable">
          <thead>
            <tr>
              <th>{t.apkNativeColLib}</th>
              <th>{t.apkNativeColAbi}</th>
              <th className="num">{t.apkNativeColRaw}</th>
              <th>{t.apkNativeColPack}</th>
              <th>{t.apkNativeColElf}</th>
              <th>{t.apkNativeColZip}</th>
              <th>{t.apkNativeColStrip}</th>
              <th>{t.apkNativeColStatus}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((lib) => {
              const active = selectedPath === lib.path;
              const isBad =
                lib.is64bit &&
                (lib.status === "incompatible" ||
                  lib.status === "zip_unaligned" ||
                  lib.status === "invalid_elf");
              return (
                <tr
                  key={lib.path}
                  tabIndex={0}
                  aria-selected={active}
                  className={`${active ? "is-selected" : ""} ${isBad ? "is-bad-row" : ""}`}
                  title={lib.detail}
                  onClick={() => onSelectEntry(lib.path)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectEntry(lib.path);
                    }
                  }}
                >
                  <td className="mono apka-cell-path">{lib.libName}</td>
                  <td className="mono">{lib.abi}</td>
                  <td className="num mono">{formatBytes(lib.rawSize)}</td>
                  <td className="mono">
                    {lib.isStored ? t.apkPreviewStored : t.apkPreviewDeflated}
                  </td>
                  <td className="mono">
                    {lib.elfValid ? formatAlignmentBytes(lib.minLoadAlign) : "—"}
                  </td>
                  <td className="mono">
                    {lib.isStored
                      ? lib.zipAligned16k
                        ? `16K (0x${lib.zipDataOffset.toString(16)})`
                        : lib.zipAligned4k
                          ? `4K (0x${lib.zipDataOffset.toString(16)})`
                          : `0x${lib.zipDataOffset.toString(16)}`
                      : "—"}
                  </td>
                  <td>
                    {lib.stripStatus === "stripped"
                      ? t.apkNativeStripStripped
                      : lib.stripStatus === "has_debug"
                        ? t.apkNativeStripDebug
                        : t.apkNativeStripUnknown}
                  </td>
                  <td>
                    <span
                      className={`tw-badge ${
                        lib.status === "compatible"
                          ? "ok"
                          : lib.status === "not_applicable_32bit"
                            ? "muted"
                            : "warn"
                      }`}
                    >
                      {lib.status === "compatible"
                        ? t.apkNativeStatusOk
                        : lib.status === "incompatible"
                          ? t.apkNativeStatusElfBad
                          : lib.status === "zip_unaligned"
                            ? t.apkNativeStatusZipBad
                            : lib.status === "invalid_elf"
                              ? t.apkNativeStatusInvalid
                              : t.apkNativeStatus32}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};
