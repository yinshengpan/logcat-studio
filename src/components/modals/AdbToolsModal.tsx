/**
 * @file ADB 工具箱弹窗组件（IntelliJ IDEA New UI 双栏布局）
 * 聚合应用管理、设备概览与开发者开关、HTTP 代理及 DeepLink / 按键快捷操作；
 * 默认联动当前聚焦窗格的在线设备，并支持弹窗内切换其他在线设备。
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AppWindow, Cpu, FolderTree, TerminalSquare, Wrench, X } from "lucide-react";
import type { DeviceInfo, PackageAliases } from "../../types";
import type { I18nMessages } from "../../i18n";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import { AdbAppsSection } from "./adb/AdbAppsSection";
import { AdbDeviceSection } from "./adb/AdbDeviceSection";
import { AdbActionsSection } from "./adb/AdbActionsSection";
import { AdbExplorerSection } from "./adb/AdbExplorerSection";

type AdbToolsTabId = "apps" | "device" | "actions" | "explorer";

export interface AdbToolsModalProps {
  t: I18nMessages;
  devices: DeviceInfo[];
  initialSerial: string;
  aliases: PackageAliases;
  droppedApk?: { path: string; nonce: number } | null;
  onFilterPackage: (pkg: string) => void;
  onOpenLogFile: (localPath: string) => Promise<void> | void;
  onOpenXlogFile: (localPath: string) => void;
  onClose: () => void;
}

export const AdbToolsModal: React.FC<AdbToolsModalProps> = ({
  t,
  devices,
  initialSerial,
  aliases,
  droppedApk = null,
  onFilterPackage,
  onOpenLogFile,
  onOpenXlogFile,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const ctxMenuOutsideRef = useRef<HTMLDivElement | null>(null);
  const escapeInterceptorRef = useRef<(() => boolean) | null>(null);
  // 内部可能叠开卸载/清数据 ConfirmModal，并支持 Portal 右键菜单，故将菜单容器纳入焦点陷阱白名单
  useFocusTrap(cardRef, true, { allowOutsideRefs: [ctxMenuOutsideRef] });

  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  const [selectedSerial, setSelectedSerial] = useState<string>(() => {
    if (onlineDevices.some((d) => d.serial === initialSerial)) return initialSerial;
    return onlineDevices[0]?.serial ?? "";
  });
  const [activeTab, setActiveTab] = useState<AdbToolsTabId>("apps");
  const [feedback, setFeedback] = useState<{ msg: string; isError: boolean } | null>(null);
  const [pendingDroppedApk, setPendingDroppedApk] = useState<{
    path: string;
    nonce: number;
  } | null>(droppedApk);

  // 拖入 .apk 文件时自动切到「应用管理」页，且由子分区消费后清空，避免切回 Tab 重复覆盖用户输入
  useEffect(() => {
    if (!droppedApk?.path) return;
    setActiveTab("apps");
    setPendingDroppedApk(droppedApk);
  }, [droppedApk]);

  const handleConsumeDroppedApk = useCallback(() => {
    setPendingDroppedApk(null);
  }, []);

  useEffect(() => {
    if (onlineDevices.length === 0) {
      setSelectedSerial("");
      return;
    }
    if (!onlineDevices.some((d) => d.serial === selectedSerial)) {
      setSelectedSerial(onlineDevices[0].serial);
    }
  }, [onlineDevices, selectedSerial]);

  const handleFeedback = useCallback((msg: string, isError = false) => {
    setFeedback({ msg, isError });
  }, []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (escapeInterceptorRef.current?.()) return;
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  const navItems = useMemo(
    () =>
      [
        { id: "apps" as const, label: t.adbToolsNavApps, icon: AppWindow },
        { id: "explorer" as const, label: t.adbToolsNavExplorer, icon: FolderTree },
        { id: "device" as const, label: t.adbToolsNavDevice, icon: Cpu },
        { id: "actions" as const, label: t.adbToolsNavActions, icon: TerminalSquare },
      ] as const,
    [
      t.adbToolsNavApps,
      t.adbToolsNavDevice,
      t.adbToolsNavActions,
      t.adbToolsNavExplorer,
    ]
  );

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        ref={cardRef}
        tabIndex={-1}
        className="modal-card settings-modal-card adb-tools-modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <span id={titleId} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <Wrench size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.adbToolsModalTitle}</span>
          </span>

          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            {onlineDevices.length > 0 && (
              <select
                className="ij-select mono"
                style={{ height: 24, maxWidth: 260, fontSize: 11.5 }}
                aria-label={t.adbToolsDeviceLabel}
                value={selectedSerial}
                onChange={(e) => {
                  setSelectedSerial(e.target.value);
                  setFeedback(null);
                }}
              >
                {onlineDevices.map((d) => (
                  <option key={d.serial} value={d.serial}>
                    {d.model || d.serial} ({d.serial})
                  </option>
                ))}
              </select>
            )}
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
        </div>

        <div className="settings-layout">
          <aside className="settings-sidebar adb-tools-sidebar">
            <nav className="settings-nav-list" aria-label={t.adbToolsModalTitle}>
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-nav-item ${active ? "active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    onClick={() => setActiveTab(item.id)}
                  >
                    <Icon size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>

          <div className="settings-content">
            {onlineDevices.length === 0 || !selectedSerial ? (
              <div className="adb-tools-empty-state">{t.adbToolsNoOnlineDevice}</div>
            ) : (
              <>
                {activeTab === "apps" && (
                  <AdbAppsSection
                    key={selectedSerial}
                    t={t}
                    serial={selectedSerial}
                    aliases={aliases}
                    droppedApk={pendingDroppedApk}
                    onConsumeDroppedApk={handleConsumeDroppedApk}
                    onFeedback={handleFeedback}
                    onFilterPackage={onFilterPackage}
                  />
                )}
                {activeTab === "device" && (
                  <AdbDeviceSection
                    key={selectedSerial}
                    t={t}
                    serial={selectedSerial}
                    onFeedback={handleFeedback}
                  />
                )}
                {activeTab === "actions" && (
                  <AdbActionsSection
                    key={selectedSerial}
                    t={t}
                    serial={selectedSerial}
                    onFeedback={handleFeedback}
                    onFilterPackage={onFilterPackage}
                  />
                )}
                {activeTab === "explorer" && (
                  <AdbExplorerSection
                    key={selectedSerial}
                    t={t}
                    serial={selectedSerial}
                    menuContainerRef={ctxMenuOutsideRef}
                    escapeInterceptorRef={escapeInterceptorRef}
                    onFeedback={handleFeedback}
                    onOpenLogFile={onOpenLogFile}
                    onOpenXlogFile={onOpenXlogFile}
                  />
                )}
              </>
            )}
          </div>
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between", gap: 10 }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            {feedback && (
              <span
                role={feedback.isError ? "alert" : "status"}
                className={`adb-tools-feedback ${feedback.isError ? "error" : "ok"}`}
                title={feedback.msg}
              >
                <span
                  className={`adb-tools-feedback-dot ${feedback.isError ? "error" : "ok"}`}
                  aria-hidden="true"
                />
                <span className="adb-tools-feedback-text">{feedback.msg}</span>
              </span>
            )}
          </div>
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
