/**
 * @file ADB 工具箱 - 应用详情与操作面板组件
 * 展示选中应用的名称、包名、版本/SDK/安装来源、`系统`/`可调试` 标识以及分组调试与高危操作按钮。
 */
import React from "react";
import {
  Database,
  Download,
  ExternalLink,
  PackageSearch,
  Filter,
  Play,
  RotateCw,
  ShieldCheck,
  ShieldOff,
  Square,
  Trash2,
} from "lucide-react";
import type { AdbPackageInfo, AdbPackageTimestamps } from "../../../types";
import type { I18nMessages } from "../../../i18n";

export interface AdbAppDetailPaneProps {
  t: I18nMessages;
  selectedPkg: string;
  resolvedSelectedName: string;
  isLoadingLabel: boolean;
  isLoadingInfo: boolean;
  pkgInfo: AdbPackageInfo | null;
  pkgTimestamps?: AdbPackageTimestamps | null;
  busyAction: string | null;
  onCopy: (text: string) => void;
  onLaunch: (pkg: string) => void;
  onRestart: (pkg: string) => void;
  onForceStop: (pkg: string) => void;
  onFilterPackage: (pkg: string) => void;
  onInspectStorage: (pkg: string) => void;
  onInspectApk: (pkg: string) => void;
  onOpenAppSettings: (pkg: string) => void;
  onPullApk: () => void;
  onGrantPerms: (pkg: string) => void;
  onRevokePerms: (pkg: string) => void;
  onRequestClearData: (pkg: string) => void;
  onRequestUninstall: (pkg: string) => void;
}

/**
 * 应用管理右侧详情面板：复用统一的徽章渲染并按「运行 / 调试 / 高危」组织操作。
 */
export const AdbAppDetailPane: React.FC<AdbAppDetailPaneProps> = ({
  t,
  selectedPkg,
  resolvedSelectedName,
  isLoadingLabel,
  isLoadingInfo,
  pkgInfo,
  pkgTimestamps = null,
  busyAction,
  onCopy,
  onLaunch,
  onRestart,
  onForceStop,
  onFilterPackage,
  onInspectStorage,
  onInspectApk,
  onOpenAppSettings,
  onPullApk,
  onGrantPerms,
  onRevokePerms,
  onRequestClearData,
  onRequestUninstall,
}) => {
  const statusBadges = (
    <>
      {pkgInfo?.isSystem && (
        <span className="adb-tools-badge">{t.adbToolsBadgeSystem}</span>
      )}
      {pkgInfo?.isDebuggable && (
        <span className="adb-tools-badge ok">{t.adbToolsBadgeDebuggable}</span>
      )}
    </>
  );
  const firstInstallTime = pkgInfo?.firstInstallTime || pkgTimestamps?.firstInstallTime || "";
  const lastUpdateTime = pkgInfo?.lastUpdateTime || pkgTimestamps?.lastUpdateTime || "";

  return (
    <section className="adb-apps-detail-pane">
      {!selectedPkg ? (
        <div className="adb-tools-empty">{t.adbToolsAppsSelectHint}</div>
      ) : (
        <>
          <div className="adb-app-detail-head">
            {resolvedSelectedName || isLoadingLabel ? (
              <>
                <div className="adb-app-detail-title-row">
                  <button
                    type="button"
                    className="adb-app-detail-name"
                    title={resolvedSelectedName || undefined}
                    disabled={!resolvedSelectedName}
                    onClick={() => {
                      if (resolvedSelectedName) onCopy(resolvedSelectedName);
                    }}
                  >
                    {isLoadingLabel && !resolvedSelectedName ? "..." : resolvedSelectedName}
                  </button>
                  {statusBadges}
                </div>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  style={{ fontSize: 11.5, color: "var(--text-secondary)" }}
                  title={selectedPkg}
                  onClick={() => onCopy(selectedPkg)}
                >
                  {selectedPkg}
                </button>
              </>
            ) : (
              <div className="adb-app-detail-title-row">
                <button
                  type="button"
                  className="adb-app-detail-name mono"
                  title={selectedPkg}
                  onClick={() => onCopy(selectedPkg)}
                >
                  {selectedPkg}
                </button>
                {statusBadges}
              </div>
            )}
            <div className="adb-app-meta-pills">
              <button
                type="button"
                className="tw-badge mono"
                style={{ cursor: pkgInfo ? "pointer" : "default" }}
                disabled={!pkgInfo}
                title={t.copyContent}
                onClick={() => {
                  if (!pkgInfo) return;
                  onCopy(`${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`);
                }}
              >
                {t.adbToolsPkgVersion}:{" "}
                {isLoadingInfo
                  ? "..."
                  : pkgInfo
                    ? `${pkgInfo.versionName || "-"} (${pkgInfo.versionCode || "-"})`
                    : "-"}
              </button>
              <span className="tw-badge mono">
                SDK:{" "}
                {isLoadingInfo
                  ? "..."
                  : pkgInfo
                    ? `${pkgInfo.minSdk || "-"} / ${pkgInfo.targetSdk || "-"}`
                    : "-"}
              </span>
              {pkgInfo?.installer && (
                <button
                  type="button"
                  className="tw-badge mono"
                  style={{ cursor: "pointer" }}
                  title={pkgInfo.installer}
                  onClick={() => onCopy(pkgInfo.installer)}
                >
                  {t.adbToolsPkgInstaller}: {pkgInfo.installer}
                </button>
              )}
              {firstInstallTime && (
                <button
                  type="button"
                  className="tw-badge mono"
                  style={{ cursor: "pointer" }}
                  title={t.copyContent}
                  onClick={() => onCopy(firstInstallTime)}
                >
                  {t.adbToolsPkgFirstInstall}: {firstInstallTime}
                </button>
              )}
              {lastUpdateTime && (
                <button
                  type="button"
                  className="tw-badge mono"
                  style={{ cursor: "pointer" }}
                  title={t.copyContent}
                  onClick={() => onCopy(lastUpdateTime)}
                >
                  {t.adbToolsPkgLastUpdate}: {lastUpdateTime}
                </button>
              )}
            </div>
          </div>

          <div className="adb-tools-action-group">
            <span className="adb-tools-group-label">{t.adbToolsGroupRun}</span>
            <div className="adb-tools-action-grid">
              <button
                type="button"
                className="ij-btn primary"
                disabled={busyAction !== null}
                onClick={() => onLaunch(selectedPkg)}
              >
                <Play size={12} strokeWidth={1.6} aria-hidden="true" />
                <span>{t.adbToolsActLaunch}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onRestart(selectedPkg)}
              >
                <RotateCw size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActRestart}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onForceStop(selectedPkg)}
              >
                <Square size={11} strokeWidth={1.6} aria-hidden="true" />
                <span>{t.adbToolsActForceStop}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                onClick={() => onFilterPackage(selectedPkg)}
              >
                <Filter size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActFilterLogcat}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                onClick={() => onInspectStorage(selectedPkg)}
              >
                <Database size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActInspectStorage}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                onClick={() => onInspectApk(selectedPkg)}
              >
                <PackageSearch size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActInspectApk}</span>
              </button>
            </div>
          </div>

          <div className="adb-tools-action-group">
            <span className="adb-tools-group-label">{t.adbToolsGroupDebug}</span>
            <div className="adb-tools-action-grid">
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onOpenAppSettings(selectedPkg)}
              >
                <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActAppSettings}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={onPullApk}
              >
                <Download size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActPullApk}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onGrantPerms(selectedPkg)}
              >
                <ShieldCheck size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActGrantPerms}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onRevokePerms(selectedPkg)}
              >
                <ShieldOff size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActRevokePerms}</span>
              </button>
            </div>
          </div>

          <div className="adb-tools-action-group adb-tools-danger-group">
            <span className="adb-tools-group-label">{t.adbToolsGroupDanger}</span>
            <div className="adb-tools-action-grid">
              <button
                type="button"
                className="ij-btn"
                disabled={busyAction !== null}
                onClick={() => onRequestClearData(selectedPkg)}
              >
                {t.adbToolsActClearData}
              </button>
              <button
                type="button"
                className="ij-btn danger"
                disabled={busyAction !== null}
                onClick={() => onRequestUninstall(selectedPkg)}
              >
                <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.adbToolsActUninstall}</span>
              </button>
            </div>
          </div>
        </>
      )}
    </section>
  );
};
