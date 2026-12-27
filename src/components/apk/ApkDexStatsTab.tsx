/**
 * @file DEX 64K 引用上限与包体积分布视图（ApkDexStatsTab）
 * 展示每个 `classes*.dex` 的方法/字段引用占比条及按包名前缀聚合的 DEX 估算体积，
 * 支持一键跳转到「代码反编译」模式并自动按 DEX 或包名筛选。
 */
import React, { useMemo } from "react";
import { Code2 } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkDexFileStat, ApkDexPackageStat } from "../../types";
import { formatBytes } from "../../utils/formatters";

const DEX_REF_LIMIT = 65_536;

export interface ApkDexStatsTabProps {
  dexFiles: ApkDexFileStat[];
  dexPackages: ApkDexPackageStat[];
  mappingLoaded: boolean;
  onJumpToDex: (dexName: string) => void;
  onJumpToPackage: (prefix: string) => void;
  t: I18nMessages;
}

/** DEX 64K 方法数上限与包体积分布视图组件。 */
export const ApkDexStatsTab: React.FC<ApkDexStatsTabProps> = ({
  dexFiles,
  dexPackages,
  mappingLoaded,
  onJumpToDex,
  onJumpToPackage,
  t,
}) => {
  const maxPkgBytes = useMemo(
    () => dexPackages.reduce((m, p) => Math.max(m, p.estimatedBytes), 1),
    [dexPackages]
  );

  if (dexFiles.length === 0 && dexPackages.length === 0) {
    return <div className="apka-empty-inline">{t.apkDexNoStats}</div>;
  }

  return (
    <div className="apka-tab-scroll">
      <div className="apka-section-label">{t.apkDexTableTitle}</div>
      <div className="apka-table-wrap">
        <table className="apka-table">
          <thead>
            <tr>
              <th>{t.apkDexColName}</th>
              <th>{t.apkDexColMethods}</th>
              <th>{t.apkDexColFields}</th>
              <th className="num">{t.apkDexColClasses}</th>
              <th className="num">{t.apkDexColSize}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {dexFiles.map((df) => {
              const mPct = Math.min(100, (df.methodIds / DEX_REF_LIMIT) * 100);
              const fPct = Math.min(100, (df.fieldIds / DEX_REF_LIMIT) * 100);
              return (
                <tr key={df.dexName}>
                  <td className="mono apka-cell-path">{df.dexName}</td>
                  <td className="apka-cell-meter">
                    <div className="apka-meter-label mono">
                      <span>{df.methodIds.toLocaleString()}</span>
                      <span className="apka-muted">{mPct.toFixed(1)}%</span>
                    </div>
                    <div className="apka-bar-track">
                      <div
                        className={`apka-bar-fill ${
                          mPct >= 95 ? "is-err" : mPct >= 85 ? "is-warn" : "is-dex"
                        }`}
                        style={{ width: `${mPct}%` }}
                      />
                    </div>
                  </td>
                  <td className="apka-cell-meter">
                    <div className="apka-meter-label mono">
                      <span>{df.fieldIds.toLocaleString()}</span>
                      <span className="apka-muted">{fPct.toFixed(1)}%</span>
                    </div>
                    <div className="apka-bar-track">
                      <div
                        className={`apka-bar-fill ${
                          fPct >= 95 ? "is-err" : fPct >= 85 ? "is-warn" : "is-dex"
                        }`}
                        style={{ width: `${fPct}%` }}
                      />
                    </div>
                  </td>
                  <td className="num mono">{df.classDefs.toLocaleString()}</td>
                  <td className="num mono">
                    {formatBytes(df.rawSize)}
                    <span className="apka-muted"> / {formatBytes(df.compressedSize)}</span>
                  </td>
                  <td className="num">
                    <button
                      type="button"
                      className="ij-btn"
                      style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                      onClick={() => onJumpToDex(df.dexName)}
                    >
                      <Code2 size={11} aria-hidden="true" />
                      <span>{t.apkDexBrowseBtn}</span>
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {dexPackages.length > 0 && (
        <>
          <div className="apka-section-head">
            <span className="apka-section-label">{t.apkDexPackagesTitle}</span>
            {mappingLoaded && (
              <span className="tw-badge ok">{t.apkDexPackagesMappingHint}</span>
            )}
          </div>
          <div className="apka-table-wrap">
            <table className="apka-table">
              <thead>
                <tr>
                  <th>{t.apkDexColPackage}</th>
                  <th className="num">{t.apkDexColClasses}</th>
                  <th className="num">{t.apkDexColMethods}</th>
                  <th>{t.apkDexColEstSize}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {dexPackages.map((pkg) => (
                  <tr key={pkg.prefix}>
                    <td className="mono apka-cell-path">{pkg.prefix}</td>
                    <td className="num mono">{pkg.classCount.toLocaleString()}</td>
                    <td className="num mono">{pkg.methodCount.toLocaleString()}</td>
                    <td className="apka-cell-meter">
                      <div className="apka-meter-label mono">
                        <span>{formatBytes(pkg.estimatedBytes)}</span>
                      </div>
                      <div className="apka-bar-track">
                        <div
                          className="apka-bar-fill is-dex"
                          style={{
                            width: `${Math.max(3, (pkg.estimatedBytes / maxPkgBytes) * 100)}%`,
                          }}
                        />
                      </div>
                    </td>
                    <td className="num">
                      {pkg.prefix !== "(default)" && (
                        <button
                          type="button"
                          className="ij-btn"
                          style={{ height: 22, fontSize: 11, padding: "0 8px" }}
                          onClick={() => onJumpToPackage(pkg.prefix)}
                        >
                          <Code2 size={11} aria-hidden="true" />
                          <span>{t.apkDexBrowsePkgBtn}</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
};
