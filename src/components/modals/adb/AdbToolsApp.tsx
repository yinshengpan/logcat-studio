/**
 * @file 独立「ADB 工具箱」窗口根组件
 * 复用统一 `ToolWindowShell` 与 `useToolWindowEnv`，与「Xlog 解密」「应用存储检查器」保持一致的
 * IntelliJ IDEA New UI 骨架、拖放高亮遮罩、可关闭错误横幅、右下 Toast 与 24px 底部状态栏体验。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  Compass,
  FileArchive,
  Globe,
  SlidersHorizontal,
  Upload,
  Wrench,
} from "lucide-react";
import {
  adbGetActiveBugreports,
  closeAdbToolsWindow,
  filterPackageInMain,
  onAdbToolsOpenTarget,
  onBugreportProgress,
  takePendingAdbToolsLaunch,
} from "../../../api/tauri";
import { useAdbDeviceOverview } from "../../../hooks/useAdbDeviceOverview";
import { useSingleFlightLaunch } from "../../../hooks/useSingleFlightLaunch";
import { useTauriFileDrop } from "../../../hooks/useTauriFileDrop";
import { useToolWindowDevices } from "../../../hooks/useToolWindowDevices";
import { useToolWindowEnv } from "../../../hooks/useToolWindowEnv";
import { ConfirmModal } from "../ConfirmModal";
import { getActiveAndroidSerial } from "../../../utils/devicePlatform";
import { formatBackendError } from "../../../utils/errorMessages";
import type {
  AdbToolsTabId,
  AdbToolsWindowLaunch,
  BugreportProgressEvent,
} from "../../../types";
import { ToolWindowShell } from "../../window/ToolWindowShell";
import { ToolWindowDeviceSelect } from "../../window/ToolWindowDeviceSelect";
import { AdbAppsSection } from "./AdbAppsSection";
import { AdbDeviceSection } from "./AdbDeviceSection";
import { AdbProxySection } from "./AdbProxySection";
import { AdbActionsSection } from "./AdbActionsSection";
import { AdbBugreportSection, type BugreportHistoryItem } from "./AdbBugreportSection";

const MAX_BUGREPORT_HISTORY = 5;

function isValidTabId(v: unknown): v is AdbToolsTabId {
  return (
    v === "apps" || v === "device" || v === "proxy" || v === "actions" || v === "bugreport"
  );
}

/**
 * 独立「ADB 工具箱」窗口主组件。
 */
export const AdbToolsApp: React.FC = () => {
  const closeGuardRef = useRef<() => boolean>(() => true);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const { prefs, resolvedLang, t, toast, showToast, copyErrorText } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.adbToolsModalTitle,
    onCloseWindow: closeAdbToolsWindow,
    onBeforeCloseWindow: () => closeGuardRef.current(),
  });
  const tRef = useRef(t);
  tRef.current = t;

  const {
    devicesRef,
    onlineDevices,
    selectedSerial,
    setSelectedSerial,
    selectLaunchedSerial,
  } = useToolWindowDevices();
  const [activeTab, setActiveTab] = useState<AdbToolsTabId>("apps");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastStatus, setLastStatus] = useState<string>("");
  const [pendingDroppedApk, setPendingDroppedApk] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const [pkgCount, setPkgCount] = useState<number | null>(null);
  const [bugreportJobs, setBugreportJobs] = useState<Record<string, BugreportProgressEvent>>({});
  closeGuardRef.current = () => {
    if (Object.values(bugreportJobs).some((j) => j.status === "running")) {
      setConfirmCloseOpen(true);
      return false;
    }
    return true;
  };
  const [bugreportStartedAt, setBugreportStartedAt] = useState<Record<string, number>>({});
  const [bugreportHistory, setBugreportHistory] = useState<BugreportHistoryItem[]>([]);

  const {
    overview,
    isLoading: isOverviewLoading,
    refreshCount: overviewRefreshCount,
    loadOverview,
    patchOverview,
  } = useAdbDeviceOverview({
    serial: selectedSerial,
    shouldLoad: activeTab === "device" || activeTab === "proxy",
    onError: setErrorMsg,
  });

  const applyLaunchPayload = useCallback(
    (payload: AdbToolsWindowLaunch | null | undefined) => {
      if (!payload) return;
      const targetSerial = getActiveAndroidSerial(payload.serial);
      if (targetSerial) {
        selectLaunchedSerial(targetSerial);
      }
      if (isValidTabId(payload.tab)) {
        setActiveTab(payload.tab);
      }
      if (payload.apkPath) {
        setActiveTab("apps");
        setPendingDroppedApk({ path: payload.apkPath, nonce: Date.now() });
      }
    },
    [selectLaunchedSerial]
  );

  useSingleFlightLaunch<AdbToolsWindowLaunch>({
    key: "adb-tools",
    takePending: takePendingAdbToolsLaunch,
    onHotTarget: onAdbToolsOpenTarget,
    onLaunch: applyLaunchPayload,
  });

  // 切换设备时清理旧设备摘要与错误横幅
  useEffect(() => {
    setErrorMsg(null);
    setPkgCount(null);
  }, [selectedSerial]);

  // 先挂载实时进度监听再拉取在途任务快照，防止两者并发窗口内丢失终态事件导致 UI 永久卡在 running
  useEffect(() => {
    let disposed = false;
    let unlistenFn: (() => void) | null = null;
    // 记录监听挂载后已收到实时事件的设备，避免快照晚到时覆盖终态或写入僵尸时间戳
    const seenEventSerials = new Set<string>();

    const setup = async () => {
      try {
        const unlisten = await onBugreportProgress((ev) => {
          if (disposed) return;
          seenEventSerials.add(ev.serial);
          setBugreportJobs((prev) => ({ ...prev, [ev.serial]: ev }));
          if (ev.status === "running") {
            setBugreportStartedAt((prev) =>
              prev[ev.serial] ? prev : { ...prev, [ev.serial]: ev.startedAtMs ?? Date.now() }
            );
          } else {
            setBugreportStartedAt((prev) => {
              if (!(ev.serial in prev)) return prev;
              const next = { ...prev };
              delete next[ev.serial];
              return next;
            });
            if (ev.status === "done") {
              const name = ev.outputPath.split(/[\\/]/).pop() || ev.outputPath;
              const model =
                devicesRef.current.find((d) => d.serial === ev.serial)?.model || ev.serial;
              const msg = tRef.current.adbToolsBugreportDoneToast(name);
              setLastStatus(msg);
              showToast(msg);
              setBugreportHistory((prev) => {
                const item: BugreportHistoryItem = {
                  serial: ev.serial,
                  deviceModel: model,
                  outputPath: ev.outputPath,
                  fileSizeBytes: ev.fileSizeBytes ?? null,
                  finishedAt: Date.now(),
                };
                return [item, ...prev.filter((x) => x.outputPath !== ev.outputPath)].slice(
                  0,
                  MAX_BUGREPORT_HISTORY
                );
              });
            } else if (ev.status === "error" && ev.error) {
              setErrorMsg(ev.error);
            }
          }
        });
        if (disposed) {
          unlisten();
          return;
        }
        unlistenFn = unlisten;
      } catch {
        // 监听挂载失败时继续尝试恢复快照
      }

      if (disposed) return;
      try {
        const list = await adbGetActiveBugreports();
        if (disposed || list.length === 0) return;
        const fresh = list.filter((ev) => !seenEventSerials.has(ev.serial));
        if (fresh.length === 0) return;
        setBugreportJobs((prev) => {
          const next = { ...prev };
          for (const ev of fresh) {
            if (!next[ev.serial]) next[ev.serial] = ev;
          }
          return next;
        });
        setBugreportStartedAt((prev) => {
          const next = { ...prev };
          for (const ev of fresh) {
            if (!next[ev.serial]) next[ev.serial] = ev.startedAtMs ?? Date.now();
          }
          return next;
        });
      } catch {
        // 忽略快照拉取异常
      }
    };

    void setup();
    return () => {
      disposed = true;
      if (unlistenFn) unlistenFn();
    };
  }, [showToast, devicesRef]);

  // 支持直接将本地 .apk 拖入独立 ADB 工具箱窗口并展示全窗虚线高亮遮罩
  const isDraggingApk = useTauriFileDrop((paths) => {
    const apk = paths.find((p) => /\.apk$/i.test(p));
    if (!apk) {
      showToast(tRef.current.adbToolsDropUnsupportedApk);
      return;
    }
    setActiveTab("apps");
    setPendingDroppedApk({ path: apk, nonce: Date.now() });
  });

  const handleFeedback = useCallback(
    (msg: string, isError = false) => {
      if (isError) {
        setErrorMsg(msg);
      } else {
        setLastStatus(msg);
        showToast(msg);
      }
    },
    [showToast]
  );

  const handleConsumeDroppedApk = useCallback(() => {
    setPendingDroppedApk(null);
  }, []);

  const handleFilterPackage = useCallback((pkg: string) => {
    filterPackageInMain(pkg).catch((e) => {
      setErrorMsg(String(e));
    });
  }, []);

  const selectedDevice = useMemo(
    () => onlineDevices.find((d) => d.serial === selectedSerial) ?? null,
    [onlineDevices, selectedSerial]
  );
  const selectedDeviceModel = selectedDevice?.model || selectedSerial;
  const selectedBugreportJob = selectedSerial ? bugreportJobs[selectedSerial] ?? null : null;
  const selectedBugreportStartedAt = selectedSerial
    ? bugreportStartedAt[selectedSerial] ?? null
    : null;
  const hasRunningBugreportForSelected = selectedBugreportJob?.status === "running";
  const hasActiveProxy = Boolean(overview?.httpProxy);

  const topbarBadge = selectedDevice ? (
    <span className="tw-badge ok mono">
      {overview?.androidVersion || overview?.apiLevel
        ? `Android ${overview.androidVersion || "?"} · API ${overview.apiLevel || "?"}`
        : selectedDeviceModel}
    </span>
  ) : (
    <span className="tw-badge muted">{t.adbToolsDeviceDisconnectedBadge}</span>
  );

  const topbarRight = (
    <ToolWindowDeviceSelect
      devices={onlineDevices}
      value={selectedSerial}
      ariaLabel={t.adbToolsDeviceLabel}
      emptyLabel={t.explorerNoOnlineDevice}
      style={{ height: 24, maxWidth: 280, fontSize: 11.5 }}
      onChange={(nextSerial) => {
        setSelectedSerial(nextSerial);
        setErrorMsg(null);
      }}
    />
  );

  const sidebar = (
    <aside className="tw-sidebar adb-sidebar">
      <div className="tw-sidebar-group">
        <div className="tw-sidebar-group-title">
          <span>{t.adbToolsNavGroupTools}</span>
        </div>
        <button
          type="button"
          className={`tw-nav-item ${activeTab === "apps" ? "active" : ""}`}
          aria-current={activeTab === "apps" ? "page" : undefined}
          onClick={() => setActiveTab("apps")}
        >
          <AppWindow size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.adbToolsNavApps}</span>
          {pkgCount !== null && <span className="tw-nav-meta">{pkgCount}</span>}
        </button>

        <button
          type="button"
          className={`tw-nav-item ${activeTab === "device" ? "active" : ""}`}
          aria-current={activeTab === "device" ? "page" : undefined}
          onClick={() => setActiveTab("device")}
        >
          <SlidersHorizontal size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.adbToolsNavDevice}</span>
        </button>

        <button
          type="button"
          className={`tw-nav-item ${activeTab === "proxy" ? "active" : ""}`}
          aria-current={activeTab === "proxy" ? "page" : undefined}
          onClick={() => setActiveTab("proxy")}
        >
          <Globe size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.adbToolsNavProxy}</span>
          {hasActiveProxy && (
            <span className="tw-nav-pill ok">{t.adbToolsProxyBadgeOn}</span>
          )}
        </button>

        <button
          type="button"
          className={`tw-nav-item ${activeTab === "actions" ? "active" : ""}`}
          aria-current={activeTab === "actions" ? "page" : undefined}
          onClick={() => setActiveTab("actions")}
        >
          <Compass
            size={14}
            strokeWidth={1.5}
            style={{ flexShrink: 0 }}
            aria-hidden="true"
          />
          <span className="tw-nav-label">{t.adbToolsNavActions}</span>
        </button>
      </div>

      <div className="tw-sidebar-group">
        <div className="tw-sidebar-group-title">
          <span>{t.adbToolsNavGroupDiagnostics}</span>
        </div>
        <button
          type="button"
          className={`tw-nav-item ${activeTab === "bugreport" ? "active" : ""}`}
          aria-current={activeTab === "bugreport" ? "page" : undefined}
          onClick={() => setActiveTab("bugreport")}
        >
          <FileArchive size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.adbToolsNavBugreport}</span>
          {hasRunningBugreportForSelected &&
            (selectedBugreportJob?.percent !== null &&
            selectedBugreportJob?.percent !== undefined ? (
              <span className="tw-nav-pill accent">{selectedBugreportJob.percent}%</span>
            ) : (
              <span className="tw-nav-dot accent" aria-hidden="true" />
            ))}
        </button>
      </div>
    </aside>
  );

  const statusLeft = selectedDevice ? (
    <>
      <span className="mono">
        {selectedDevice.model
          ? `${selectedDevice.model} (${selectedDevice.serial})`
          : selectedDevice.serial}
      </span>
      {lastStatus && (
        <>
          <span aria-hidden="true">·</span>
          <span>{lastStatus}</span>
        </>
      )}
    </>
  ) : (
    <span>{t.adbToolsDeviceDisconnectedBadge}</span>
  );

  const statusRight = hasRunningBugreportForSelected
    ? t.adbToolsBugreportRunningBadge
    : t.adbToolsStatusDropHint;

  return (
    <ToolWindowShell
      icon={<Wrench size={15} strokeWidth={1.6} aria-hidden="true" />}
      title={t.adbToolsModalTitle}
      badge={topbarBadge}
      topbarRight={topbarRight}
      errorMsg={errorMsg ? formatBackendError(errorMsg, t) : null}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={copyErrorText}
      closeLabel={t.close}
      copyLabel={t.copyContent}
      sidebar={sidebar}
      statusLeft={statusLeft}
      statusRight={statusRight}
      toast={toast}
      dropOverlay={{
        visible: isDraggingApk,
        icon: <Upload size={28} strokeWidth={1.5} aria-hidden="true" />,
        label: t.adbToolsDropApkOverlay,
      }}
    >
      {onlineDevices.length === 0 || !selectedSerial ? (
        <main className="tw-main">
          <div className="storage-empty">
            <Wrench size={28} strokeWidth={1.3} style={{ opacity: 0.45 }} aria-hidden="true" />
            <span>{t.adbToolsNoOnlineDevice}</span>
          </div>
        </main>
      ) : (
        <>
          <div style={{ display: activeTab === "apps" ? "contents" : "none" }}>
            <AdbAppsSection
              t={t}
              preferZh={resolvedLang === "zh"}
              serial={selectedSerial}
              aliases={prefs.aliases}
              findShortcut={prefs.keymap.findInPane}
              isActive={activeTab === "apps"}
              droppedApk={pendingDroppedApk}
              onConsumeDroppedApk={handleConsumeDroppedApk}
              onPackageCountChange={setPkgCount}
              onFeedback={handleFeedback}
              onFilterPackage={handleFilterPackage}
            />
          </div>
          <div style={{ display: activeTab === "device" ? "contents" : "none" }}>
            <AdbDeviceSection
              t={t}
              serial={selectedSerial}
              overview={overview}
              isLoading={isOverviewLoading}
              onRefreshOverview={loadOverview}
              onPatchOverview={patchOverview}
              onFeedback={handleFeedback}
            />
          </div>
          <div style={{ display: activeTab === "proxy" ? "contents" : "none" }}>
            <AdbProxySection
              t={t}
              serial={selectedSerial}
              overview={overview}
              isLoading={isOverviewLoading}
              refreshCount={overviewRefreshCount}
              onRefreshOverview={loadOverview}
              onPatchOverview={patchOverview}
              onFeedback={handleFeedback}
            />
          </div>
          <div style={{ display: activeTab === "actions" ? "contents" : "none" }}>
            <AdbActionsSection
              t={t}
              serial={selectedSerial}
              isActive={activeTab === "actions"}
              onFeedback={handleFeedback}
              onFilterPackage={handleFilterPackage}
            />
          </div>
          <div style={{ display: activeTab === "bugreport" ? "contents" : "none" }}>
            <AdbBugreportSection
              t={t}
              serial={selectedSerial}
              deviceModel={selectedDeviceModel}
              job={selectedBugreportJob}
              startedAt={selectedBugreportStartedAt}
              history={bugreportHistory}
              onFeedback={handleFeedback}
            />
          </div>
        </>
      )}
      {confirmCloseOpen && (
        <ConfirmModal
          danger
          title={t.toolWinCloseActiveTitle}
          message={t.toolWinCloseAdbMsg}
          confirmLabel={t.toolWinCloseConfirm}
          cancelLabel={t.cancel}
          onConfirm={() => {
            setConfirmCloseOpen(false);
            void closeAdbToolsWindow();
          }}
          onCancel={() => setConfirmCloseOpen(false)}
        />
      )}
    </ToolWindowShell>
  );
};

export default AdbToolsApp;
