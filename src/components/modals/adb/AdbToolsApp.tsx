/**
 * @file 独立「ADB 工具箱」窗口根组件
 * 与「应用存储检查器」保持一致的独立操作系统窗口体验，支持主题/语言/别名跨窗口实时同步、
 * 本地 `.apk` 直接拖入安装、Bugreport 后台采集状态重开恢复、以及一键回传包名到主窗口筛选。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { AppWindow, Cpu, FileArchive, TerminalSquare, Wrench } from "lucide-react";
import {
  adbGetActiveBugreports,
  closeAdbToolsWindow,
  filterPackageInMain,
  listConnectedDevices,
  onAdbToolsOpenTarget,
  onBugreportProgress,
  onDevicesChanged,
  showMainWindow,
  takePendingAdbToolsLaunch,
} from "../../../api/tauri";
import { I18N, resolveLanguage } from "../../../i18n";
import type {
  AdbToolsTabId,
  AdbToolsWindowLaunch,
  BugreportProgressEvent,
  DeviceInfo,
  LanguageMode,
  PackageAliases,
  ThemeMode,
} from "../../../types";
import { IS_MAC } from "../../../utils/platform";
import { GlobalTooltip } from "../../GlobalTooltip";
import { AdbAppsSection } from "./AdbAppsSection";
import { AdbDeviceSection } from "./AdbDeviceSection";
import { AdbActionsSection } from "./AdbActionsSection";
import { AdbBugreportSection } from "./AdbBugreportSection";

const WORKSPACE_STORAGE_KEY = "logcat_studio_workspace_v1";

/** 模块级单飞缓存，确保 React 19 StrictMode 双挂载共享同一次冷启动载荷拉取结果 */
let initialAdbToolsLaunchPromise: ReturnType<typeof takePendingAdbToolsLaunch> | null = null;
function getInitialAdbToolsLaunch() {
  if (!initialAdbToolsLaunchPromise) {
    initialAdbToolsLaunchPromise = takePendingAdbToolsLaunch().catch(() => null);
  }
  return initialAdbToolsLaunchPromise;
}

function readWorkspacePrefs(): {
  themeMode: ThemeMode;
  language: LanguageMode;
  aliases: PackageAliases;
} {
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (!raw) return { themeMode: "system", language: "auto", aliases: { mine: [] } };
    const parsed = JSON.parse(raw) as {
      settings?: { themeMode?: ThemeMode; language?: LanguageMode };
      aliases?: PackageAliases;
    };
    const themeMode =
      parsed.settings?.themeMode === "dark" ||
      parsed.settings?.themeMode === "light" ||
      parsed.settings?.themeMode === "system"
        ? parsed.settings.themeMode
        : "system";
    const language =
      parsed.settings?.language === "zh" ||
      parsed.settings?.language === "en" ||
      parsed.settings?.language === "auto"
        ? parsed.settings.language
        : "auto";
    const aliases =
      parsed.aliases && typeof parsed.aliases === "object"
        ? parsed.aliases
        : { mine: [] };
    return { themeMode, language, aliases };
  } catch {
    return { themeMode: "system", language: "auto", aliases: { mine: [] } };
  }
}

function isValidTabId(v: unknown): v is AdbToolsTabId {
  return v === "apps" || v === "device" || v === "actions" || v === "bugreport";
}

/**
 * 独立「ADB 工具箱」窗口主组件。
 */
export const AdbToolsApp: React.FC = () => {
  const [prefs, setPrefs] = useState(readWorkspacePrefs);
  const [systemDark, setSystemDark] = useState(() =>
    window.matchMedia("(prefers-color-scheme: dark)").matches
  );

  // 实时同步主窗口主题、语言与包名别名变更
  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      if (ev.key === WORKSPACE_STORAGE_KEY) {
        setPrefs(readWorkspacePrefs());
      }
    };
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onMedia = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    window.addEventListener("storage", onStorage);
    mq.addEventListener("change", onMedia);
    return () => {
      window.removeEventListener("storage", onStorage);
      mq.removeEventListener("change", onMedia);
    };
  }, []);

  const resolvedTheme: "dark" | "light" =
    prefs.themeMode === "system" ? (systemDark ? "dark" : "light") : prefs.themeMode;
  const resolvedLang = resolveLanguage(prefs.language);
  const t = I18N[resolvedLang];
  const tRef = useRef(t);
  tRef.current = t;

  useLayoutEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.lang = resolvedLang === "zh" ? "zh-CN" : "en";
    document.title = `${t.adbToolsModalTitle} — Logcat Studio`;
  }, [resolvedTheme, resolvedLang, t.adbToolsModalTitle]);

  // 下一宏任务立即显窗（不依赖隐藏 WebView 容易被节流的双 rAF）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      showMainWindow().catch(() => {});
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  // 独立窗口快捷键守卫：拦截刷新/打印/导航/生产 DevTools，支持 Cmd/Ctrl+W 关闭当前窗口
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const keyLower = e.key.toLowerCase();
      const meta = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      const isReloadOrPrint =
        e.key === "F5" ||
        (meta && !e.altKey && (keyLower === "r" || keyLower === "p" || keyLower === "u"));
      const isFindOrCaret =
        (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "F3" || e.key === "F7")) ||
        (meta && !e.altKey && keyLower === "g");
      const isHistoryNav =
        (e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          (e.key === "ArrowLeft" || e.key === "ArrowRight")) ||
        (IS_MAC && meta && !e.altKey && !e.shiftKey && (e.key === "[" || e.key === "]"));
      const isProdDevtools =
        import.meta.env.PROD &&
        e.key === "F12" &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey;
      if (isReloadOrPrint || isFindOrCaret || isHistoryNav || isProdDevtools) {
        e.preventDefault();
        return;
      }
      if (
        meta &&
        !e.altKey &&
        !e.shiftKey &&
        keyLower === "w" &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        e.preventDefault();
        closeAdbToolsWindow().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedSerial, setSelectedSerial] = useState("");
  const [activeTab, setActiveTab] = useState<AdbToolsTabId>("apps");
  const [feedback, setFeedback] = useState<{ msg: string; isError: boolean } | null>(null);
  const [pendingDroppedApk, setPendingDroppedApk] = useState<{
    path: string;
    nonce: number;
  } | null>(null);
  const [bugreportJobs, setBugreportJobs] = useState<Record<string, BugreportProgressEvent>>({});
  const [bugreportStartedAt, setBugreportStartedAt] = useState<Record<string, number>>({});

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
          setFeedback({ msg: tRef.current.adbToolsBugreportDoneToast(name), isError: false });
        } else if (ev.status === "error" && ev.error) {
          setFeedback({ msg: ev.error, isError: true });
        }
      }
    });

    return () => {
      disposed = true;
      unlistenP.then((fn) => fn()).catch(() => {});
    };
  }, []);

  // 支持直接将本地 .apk 拖入独立 ADB 工具箱窗口自动填入安装输入框
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (ev.payload.type !== "drop") return;
        const apk = ev.payload.paths.find((p) => /\.apk$/i.test(p));
        if (!apk || disposed) return;
        setActiveTab("apps");
        setPendingDroppedApk({ path: apk, nonce: Date.now() });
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
  }, []);

  const handleFeedback = useCallback((msg: string, isError = false) => {
    setFeedback({ msg, isError });
  }, []);

  const handleConsumeDroppedApk = useCallback(() => {
    setPendingDroppedApk(null);
  }, []);

  const handleFilterPackage = useCallback((pkg: string) => {
    filterPackageInMain(pkg).catch((e) => {
      setFeedback({ msg: String(e), isError: true });
    });
  }, []);

  const navItems = useMemo(
    () =>
      [
        { id: "apps" as const, label: t.adbToolsNavApps, icon: AppWindow },
        { id: "device" as const, label: t.adbToolsNavDevice, icon: Cpu },
        { id: "actions" as const, label: t.adbToolsNavActions, icon: TerminalSquare },
        { id: "bugreport" as const, label: t.adbToolsNavBugreport, icon: FileArchive },
      ] as const,
    [t.adbToolsNavApps, t.adbToolsNavDevice, t.adbToolsNavActions, t.adbToolsNavBugreport]
  );

  const selectedDeviceModel = useMemo(
    () => onlineDevices.find((d) => d.serial === selectedSerial)?.model || selectedSerial,
    [onlineDevices, selectedSerial]
  );
  const selectedBugreportJob = selectedSerial ? bugreportJobs[selectedSerial] ?? null : null;
  const selectedBugreportStartedAt = selectedSerial
    ? bugreportStartedAt[selectedSerial] ?? null
    : null;
  const hasRunningBugreportForSelected = selectedBugreportJob?.status === "running";

  return (
    <div className="adb-tools-window">
      <GlobalTooltip />

      <header
        className={`adb-tools-topbar ${IS_MAC ? "is-mac" : ""}`}
        data-tauri-drag-region
      >
        <div className="adb-tools-brand" data-tauri-drag-region>
          <Wrench size={15} strokeWidth={1.6} aria-hidden="true" />
          <span>{t.adbToolsModalTitle}</span>
        </div>

        <div style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
          {onlineDevices.length > 0 && (
            <select
              className="ij-select mono"
              style={{ height: 24, maxWidth: 280, fontSize: 11.5 }}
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
        </div>
      </header>

      <div className="adb-tools-body">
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
                  {item.id === "bugreport" && hasRunningBugreportForSelected && (
                    <span className="adb-tools-nav-dot" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </nav>
        </aside>

        <main className="settings-content">
          {onlineDevices.length === 0 || !selectedSerial ? (
            <div className="adb-tools-empty-state">{t.adbToolsNoOnlineDevice}</div>
          ) : (
            <>
              {activeTab === "apps" && (
                <AdbAppsSection
                  t={t}
                  preferZh={resolvedLang === "zh"}
                  serial={selectedSerial}
                  aliases={prefs.aliases}
                  droppedApk={pendingDroppedApk}
                  onConsumeDroppedApk={handleConsumeDroppedApk}
                  onFeedback={handleFeedback}
                  onFilterPackage={handleFilterPackage}
                />
              )}
              {activeTab === "device" && (
                <AdbDeviceSection
                  t={t}
                  serial={selectedSerial}
                  onFeedback={handleFeedback}
                />
              )}
              {activeTab === "actions" && (
                <AdbActionsSection
                  t={t}
                  serial={selectedSerial}
                  onFeedback={handleFeedback}
                  onFilterPackage={handleFilterPackage}
                />
              )}
              {activeTab === "bugreport" && (
                <AdbBugreportSection
                  t={t}
                  serial={selectedSerial}
                  deviceModel={selectedDeviceModel}
                  job={selectedBugreportJob}
                  startedAt={selectedBugreportStartedAt}
                  onFeedback={handleFeedback}
                />
              )}
            </>
          )}
        </main>
      </div>

      <footer className="adb-tools-footer">
        {feedback ? (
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
        ) : (
          <span />
        )}
      </footer>
    </div>
  );
};

export default AdbToolsApp;
