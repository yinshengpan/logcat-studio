/**
 * @file 独立「ADB 工具箱」窗口根组件
 * 复用统一 `ToolWindowShell` 与 `useToolWindowEnv`，与「Xlog 解密」「应用存储检查器」保持一致的
 * IntelliJ IDEA New UI 骨架、拖放高亮遮罩、可关闭错误横幅、右下 Toast 与 24px 底部状态栏体验。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AppWindow, Cpu, FileArchive, TerminalSquare, Upload, Wrench } from "lucide-react";
import {
  adbGetActiveBugreports,
  closeAdbToolsWindow,
  filterPackageInMain,
  listConnectedDevices,
  onAdbToolsOpenTarget,
  onBugreportProgress,
  onDevicesChanged,
  takePendingAdbToolsLaunch,
} from "../../../api/tauri";
import { useToolWindowEnv } from "../../../hooks/useToolWindowEnv";
import type {
  AdbDeviceOverview,
  AdbToolsTabId,
  AdbToolsWindowLaunch,
  BugreportProgressEvent,
  DeviceInfo,
} from "../../../types";
import { copyText } from "../../../utils/clipboard";
import { ToolWindowShell } from "../../window/ToolWindowShell";
import { AdbAppsSection } from "./AdbAppsSection";
import { AdbDeviceSection } from "./AdbDeviceSection";
import { AdbActionsSection } from "./AdbActionsSection";
import { AdbBugreportSection, type BugreportHistoryItem } from "./AdbBugreportSection";

const MAX_BUGREPORT_HISTORY = 5;

/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialAdbToolsLaunchPromise: ReturnType<typeof takePendingAdbToolsLaunch> | null = null;
function getInitialAdbToolsLaunch() {
  if (!initialAdbToolsLaunchPromise) {
    initialAdbToolsLaunchPromise = takePendingAdbToolsLaunch().catch(() => null);
  }
  return initialAdbToolsLaunchPromise;
}

function isValidTabId(v: unknown): v is AdbToolsTabId {
  return v === "apps" || v === "device" || v === "actions" || v === "bugreport";
}

/**
 * 独立「ADB 工具箱」窗口主组件。
 */
export const AdbToolsApp: React.FC = () => {
  const { prefs, resolvedLang, t, toast, showToast } = useToolWindowEnv({
    getWindowTitle: (msg) => msg.adbToolsModalTitle,
    onCloseWindow: closeAdbToolsWindow,
  });
  const tRef = useRef(t);
  tRef.current = t;

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedSerial, setSelectedSerial] = useState("");
  const [activeTab, setActiveTab] = useState<AdbToolsTabId>("apps");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastStatus, setLastStatus] = useState<string>("");
  const [isDraggingApk, setIsDraggingApk] = useState(false);
  const [pendingDroppedApk, setPendingDroppedApk] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const [pkgCount, setPkgCount] = useState<number | null>(null);
  const [deviceQuickInfo, setDeviceQuickInfo] = useState<{
    androidVersion?: string;
    apiLevel?: string;
    httpProxy?: string;
  } | null>(null);
  const [bugreportJobs, setBugreportJobs] = useState<Record<string, BugreportProgressEvent>>({});
  const [bugreportStartedAt, setBugreportStartedAt] = useState<Record<string, number>>({});
  const [bugreportHistory, setBugreportHistory] = useState<BugreportHistoryItem[]>([]);

  const devicesRef = useRef<DeviceInfo[]>([]);
  devicesRef.current = devices;

  const onlineDevices = useMemo(
    () => devices.filter((d) => !d.isOfflineFile && d.state === "device"),
    [devices]
  );

  const applyLaunchPayload = useCallback((payload: AdbToolsWindowLaunch | null | undefined) => {
    if (!payload) return;
    if (payload.serial && !payload.serial.startsWith("offline://")) {
      setSelectedSerial(payload.serial);
    }
    if (isValidTabId(payload.tab)) {
      setActiveTab(payload.tab);
    }
    if (payload.apkPath) {
      setActiveTab("apps");
      setPendingDroppedApk({ path: payload.apkPath, nonce: Date.now() });
    }
  }, []);

  // 先注册热投递与设备监听，再通过模块级单飞合并初始化设备列表与启动载荷（兼容 StrictMode 双挂载与启动期热投递）
  useEffect(() => {
    let disposed = false;
    let receivedPush = false;
    let receivedHotLaunch = false;

    const unlistenDevP = onDevicesChanged((list) => {
      if (disposed) return;
      receivedPush = true;
      setDevices(list);
      setSelectedSerial((prev) => {
        if (list.some((d) => d.serial === prev && d.state === "device")) return prev;
        return list.find((d) => !d.isOfflineFile && d.state === "device")?.serial ?? "";
      });
    });

    const unlistenLaunchP = onAdbToolsOpenTarget((payload) => {
      if (disposed) return;
      receivedHotLaunch = true;
      applyLaunchPayload(payload);
    });

    Promise.all([
      listConnectedDevices().catch(() => [] as DeviceInfo[]),
      getInitialAdbToolsLaunch(),
    ]).then(([list, payload]) => {
      if (disposed) return;
      if (!receivedPush) {
        setDevices(list);
      }
      const online = list.filter((d) => !d.isOfflineFile && d.state === "device");
      if (!receivedHotLaunch) {
        if (payload?.serial && !payload.serial.startsWith("offline://")) {
          setSelectedSerial(payload.serial);
        } else if (online[0]) {
          setSelectedSerial((prev) => prev || online[0].serial);
        }
        if (payload) {
          if (isValidTabId(payload.tab)) setActiveTab(payload.tab);
          if (payload.apkPath) {
            setActiveTab("apps");
            setPendingDroppedApk({ path: payload.apkPath, nonce: Date.now() });
          }
        }
      }
    });

    return () => {
      disposed = true;
      unlistenDevP.then((fn) => fn()).catch(() => {});
      unlistenLaunchP.then((fn) => fn()).catch(() => {});
    };
  }, [applyLaunchPayload]);

  // 设备列表更新时兜底修正选中的序列号（兼容启动载荷早于设备列表到达的场景）
  useEffect(() => {
    if (onlineDevices.length === 0) return;
    if (!onlineDevices.some((d) => d.serial === selectedSerial)) {
      setSelectedSerial(onlineDevices[0].serial);
    }
  }, [onlineDevices, selectedSerial]);

  // 切换设备时清理旧设备摘要与错误横幅
  useEffect(() => {
    setErrorMsg(null);
    setPkgCount(null);
    setDeviceQuickInfo(null);
  }, [selectedSerial]);

  // 恢复正在进行的 Bugreport 后台任务并订阅实时进度
  useEffect(() => {
    let disposed = false;
    adbGetActiveBugreports()
      .then((list) => {
        if (disposed || list.length === 0) return;
        setBugreportJobs((prev) => {
          const next = { ...prev };
          for (const ev of list) {
            if (!next[ev.serial]) next[ev.serial] = ev;
          }
          return next;
        });
        setBugreportStartedAt((prev) => {
          const next = { ...prev };
          for (const ev of list) {
            if (!next[ev.serial]) next[ev.serial] = ev.startedAtMs ?? Date.now();
          }
          return next;
        });
      })
      .catch(() => {});

    const unlistenP = onBugreportProgress((ev) => {
      if (disposed) return;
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

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, [showToast]);

  // 支持直接将本地 .apk 拖入独立 ADB 工具箱窗口并展示全窗虚线高亮遮罩
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (disposed) return;
        if (ev.payload.type === "over") {
          setIsDraggingApk(true);
        } else if (ev.payload.type === "leave") {
          setIsDraggingApk(false);
        } else if (ev.payload.type === "drop") {
          setIsDraggingApk(false);
          const apk = ev.payload.paths.find((p) => /\.apk$/i.test(p));
          if (!apk) {
            showToast(tRef.current.adbToolsDropUnsupportedApk);
            return;
          }
          setActiveTab("apps");
          setPendingDroppedApk({ path: apk, nonce: Date.now() });
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [showToast]);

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

  const handleOverviewChange = useCallback((overview: AdbDeviceOverview | null) => {
    if (!overview) {
      setDeviceQuickInfo(null);
      return;
    }
    setDeviceQuickInfo({
      androidVersion: overview.androidVersion,
      apiLevel: overview.apiLevel,
      httpProxy: overview.httpProxy,
    });
  }, []);

  const handleCopyError = useCallback(
    (msg: string) => {
      void copyText(msg)
        .then(() => showToast(tRef.current.copiedBtn))
        .catch(() => {});
    },
    [showToast]
  );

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
  const hasActiveProxy = Boolean(deviceQuickInfo?.httpProxy);

  const topbarBadge = selectedDevice ? (
    <span className="tw-badge ok mono">
      {deviceQuickInfo?.androidVersion || deviceQuickInfo?.apiLevel
        ? `Android ${deviceQuickInfo.androidVersion || "?"} · API ${deviceQuickInfo.apiLevel || "?"}`
        : selectedDeviceModel}
    </span>
  ) : (
    <span className="tw-badge muted">{t.adbToolsDeviceDisconnectedBadge}</span>
  );

  const topbarRight = (
    <select
      className="ij-select mono"
      style={{ height: 24, maxWidth: 280, fontSize: 11.5 }}
      aria-label={t.adbToolsDeviceLabel}
      disabled={onlineDevices.length === 0}
      value={onlineDevices.length === 0 ? "" : selectedSerial}
      onChange={(e) => {
        setSelectedSerial(e.target.value);
        setErrorMsg(null);
      }}
    >
      {onlineDevices.length === 0 ? (
        <option value="">{t.explorerNoOnlineDevice}</option>
      ) : (
        onlineDevices.map((d) => (
          <option key={d.serial} value={d.serial}>
            {d.model ? `${d.model} (${d.serial})` : d.serial}
          </option>
        ))
      )}
    </select>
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
          <Cpu size={14} strokeWidth={1.5} style={{ flexShrink: 0 }} aria-hidden="true" />
          <span className="tw-nav-label">{t.adbToolsNavDevice}</span>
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
          <TerminalSquare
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
      errorMsg={errorMsg}
      onDismissError={() => setErrorMsg(null)}
      onCopyError={handleCopyError}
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
              onOverviewChange={handleOverviewChange}
              onFeedback={handleFeedback}
            />
          </div>
          <div style={{ display: activeTab === "actions" ? "contents" : "none" }}>
            <AdbActionsSection
              t={t}
              serial={selectedSerial}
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
    </ToolWindowShell>
  );
};

export default AdbToolsApp;
