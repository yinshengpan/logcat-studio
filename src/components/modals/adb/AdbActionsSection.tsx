/**
 * @file ADB 工具箱 - 当前前台页面、DeepLink 跳转与焦点输入文本分区组件
 * 采用统一吸顶主头部；切换到本页时自动抓取前台 Activity，文本输入支持全字符推送。
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  Copy,
  ExternalLink,
  Filter,
  Plus,
  RefreshCw,
  Send,
  TerminalSquare,
  Trash2,
  X,
} from "lucide-react";
import {
  adbAddReverse,
  adbGetTopActivity,
  adbListReverse,
  adbQuickAction,
  adbRemoveReverse,
} from "../../../api/tauri";
import type { AdbReverseRule, AdbTopActivity } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";
import { STORAGE_KEYS } from "../../../utils/storageKeys";

const RECENT_DEEPLINKS_KEY = STORAGE_KEYS.RECENT_DEEPLINKS;
const MAX_RECENT_DEEPLINKS = 6;

function loadRecentDeeplinks(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_DEEPLINKS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .slice(0, MAX_RECENT_DEEPLINKS)
      : [];
  } catch {
    return [];
  }
}

function saveRecentDeeplinks(items: string[]) {
  try {
    localStorage.setItem(RECENT_DEEPLINKS_KEY, JSON.stringify(items.slice(0, MAX_RECENT_DEEPLINKS)));
  } catch {
    // 忽略受限存储异常
  }
}

export interface AdbActionsSectionProps {
  t: I18nMessages;
  serial: string;
  /** 当前是否处于可见激活 Tab（切入时自动刷新顶层 Activity，首次切入加载 reverse 规则） */
  isActive?: boolean;
  onFeedback: (msg: string, isError?: boolean) => void;
  onFilterPackage: (pkg: string) => void;
}

export const AdbActionsSection: React.FC<AdbActionsSectionProps> = ({
  t,
  serial,
  isActive = true,
  onFeedback,
  onFilterPackage,
}) => {
  const [topActivity, setTopActivity] = useState<AdbTopActivity | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);

  const [deeplink, setDeeplink] = useState("");
  const [recentUris, setRecentUris] = useState<string[]>(() => loadRecentDeeplinks());
  const [textInput, setTextInput] = useState("");
  const [pressEnterAfterSend, setPressEnterAfterSend] = useState(false);
  const [reverseRules, setReverseRules] = useState<AdbReverseRule[]>([]);
  const [reverseRemotePort, setReverseRemotePort] = useState("8081");
  const [reverseLocalPort, setReverseLocalPort] = useState("8081");
  const [isLoadingReverse, setIsLoadingReverse] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  // 每次切换设备递增代次，防范 A -> B -> A 切回时旧请求回写或提前复位 isBusy
  const serialEpochRef = useRef(0);
  const inspectSeqRef = useRef(0);
  const reverseSeqRef = useRef(0);
  const loadedReverseSerialRef = useRef("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      serialEpochRef.current += 1;
      inspectSeqRef.current += 1;
      reverseSeqRef.current += 1;
    };
  }, []);

  const handleCopy = useCallback(
    async (text: string) => {
      try {
        await copyText(text);
        if (mountedRef.current) onFeedback(t.copiedBtn, false);
      } catch (e) {
        if (mountedRef.current) onFeedback(String(e), true);
      }
    },
    [onFeedback, t.copiedBtn]
  );

  const handleInspectTopActivity = useCallback(async () => {
    if (!serial) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const seq = inspectSeqRef.current + 1;
    inspectSeqRef.current = seq;
    setIsInspecting(true);
    try {
      const res = await adbGetTopActivity(activeSerial);
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        serialRef.current !== activeSerial ||
        inspectSeqRef.current !== seq
      ) {
        return;
      }
      setTopActivity(res);
    } catch (e) {
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        serialRef.current !== activeSerial ||
        inspectSeqRef.current !== seq
      ) {
        return;
      }
      setTopActivity(null);
      onFeedback(String(e), true);
    } finally {
      if (
        mountedRef.current &&
        serialEpochRef.current === epoch &&
        serialRef.current === activeSerial &&
        inspectSeqRef.current === seq
      ) {
        setIsInspecting(false);
      }
    }
  }, [serial, onFeedback]);

  const loadReverseRules = useCallback(async () => {
    if (!serial) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const seq = reverseSeqRef.current + 1;
    reverseSeqRef.current = seq;
    setIsLoadingReverse(true);
    try {
      const list = await adbListReverse(activeSerial);
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        serialRef.current !== activeSerial ||
        reverseSeqRef.current !== seq
      ) {
        return;
      }
      setReverseRules(list);
      loadedReverseSerialRef.current = activeSerial;
    } catch (e) {
      if (
        !mountedRef.current ||
        serialEpochRef.current !== epoch ||
        serialRef.current !== activeSerial ||
        reverseSeqRef.current !== seq
      ) {
        return;
      }
      onFeedback(String(e), true);
    } finally {
      if (
        mountedRef.current &&
        serialEpochRef.current === epoch &&
        serialRef.current === activeSerial &&
        reverseSeqRef.current === seq
      ) {
        setIsLoadingReverse(false);
      }
    }
  }, [serial, onFeedback]);

  // 切换设备时递增代次并清空旧 Activity 与端口映射
  useEffect(() => {
    serialEpochRef.current += 1;
    inspectSeqRef.current += 1;
    reverseSeqRef.current += 1;
    loadedReverseSerialRef.current = "";
    setTopActivity(null);
    setReverseRules([]);
    setIsInspecting(false);
    setIsLoadingReverse(false);
    setIsBusy(false);
  }, [serial]);

  // 仅当本分区处于激活态时刷新顶层 Activity，并在当前设备尚未加载时按需拉取 reverse 列表
  useEffect(() => {
    if (!isActive || !serial) return;
    void handleInspectTopActivity();
    if (loadedReverseSerialRef.current !== serial) {
      void loadReverseRules();
    }
  }, [isActive, serial, handleInspectTopActivity, loadReverseRules]);

  const handleKeyEvent = async (key: string, label: string) => {
    if (!serial || isBusy) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsBusy(true);
    try {
      await adbQuickAction(activeSerial, "keyevent", key);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(`${t.adbToolsDone}: ${label}`, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsBusy(false);
    }
  };

  const handleAddReverse = async (remoteRaw: string, localRaw: string) => {
    if (!serial || isBusy) return;
    const remotePort = Number(remoteRaw.trim());
    const localPort = Number(localRaw.trim());
    if (
      !Number.isInteger(remotePort) ||
      !Number.isInteger(localPort) ||
      remotePort < 1 ||
      remotePort > 65535 ||
      localPort < 1 ||
      localPort > 65535
    ) {
      onFeedback(t.adbReverseInvalidPort, true);
      return;
    }
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const seq = reverseSeqRef.current + 1;
    reverseSeqRef.current = seq;
    setIsBusy(true);
    try {
      const updated = await adbAddReverse(activeSerial, remotePort, localPort);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      if (reverseSeqRef.current === seq) {
        setReverseRules(updated);
      }
      onFeedback(t.adbReverseAdded(remotePort, localPort), false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsBusy(false);
    }
  };

  const handleRemoveReverse = async (remote?: string) => {
    if (!serial || isBusy) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const seq = reverseSeqRef.current + 1;
    reverseSeqRef.current = seq;
    setIsBusy(true);
    try {
      const updated = await adbRemoveReverse(activeSerial, remote);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      if (reverseSeqRef.current === seq) {
        setReverseRules(updated);
      }
      onFeedback(t.adbReverseRemoved, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsBusy(false);
    }
  };

  const handleOpenDeeplink = async (rawUri: string) => {
    const uri = rawUri.trim();
    if (!uri || !serial || isBusy) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    setIsBusy(true);
    try {
      await adbQuickAction(activeSerial, "deeplink", uri);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      setRecentUris((prev) => {
        const next = [uri, ...prev.filter((u) => u !== uri)].slice(0, MAX_RECENT_DEEPLINKS);
        saveRecentDeeplinks(next);
        return next;
      });
      onFeedback(`${t.adbToolsDone}: ${uri}`, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsBusy(false);
    }
  };

  const handleRemoveRecentUri = (target: string) => {
    setRecentUris((prev) => {
      const next = prev.filter((u) => u !== target);
      saveRecentDeeplinks(next);
      return next;
    });
  };

  const handleSendText = async () => {
    if (!textInput || !serial || isBusy) return;
    const activeSerial = serial;
    const epoch = serialEpochRef.current;
    const actionKind = pressEnterAfterSend ? "input_text_enter" : "input_text";
    setIsBusy(true);
    try {
      const mode = await adbQuickAction(activeSerial, actionKind, textInput);
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      setTextInput("");
      onFeedback(mode === "clipboard" ? t.adbToolsInputPastedOk : t.adbToolsDone, false);
    } catch (e) {
      if (!mountedRef.current || serialEpochRef.current !== epoch) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialEpochRef.current === epoch) setIsBusy(false);
    }
  };

  return (
    <main className="tw-main">
      {/* 吸顶主头部 */}
      <div className="tw-main-header">
        <div className="tw-main-title">
          <TerminalSquare size={14} strokeWidth={1.6} aria-hidden="true" />
          <span className="tw-main-title-text">{t.adbToolsNavActions}</span>
        </div>
        <div className="tw-main-actions">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11, padding: "0 9px" }}
            disabled={isInspecting}
            onClick={() => void handleInspectTopActivity()}
          >
            <RefreshCw
              size={12}
              strokeWidth={1.5}
              className={isInspecting ? "spin-icon" : undefined}
              aria-hidden="true"
            />
            <span>{t.adbToolsTopActInspect}</span>
          </button>
        </div>
      </div>

      <div className="tw-main-scroll">
        {/* 当前前台页面（自动抓取） */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsTopActTitle}</div>

          {!topActivity ? (
            <div className="adb-tools-empty">
              {isInspecting ? "..." : t.adbToolsTopActEmpty}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="adb-tools-kv-grid">
                <span className="adb-tools-kv-label">{t.adbToolsTopActPkg}</span>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  title={topActivity.packageName}
                  onClick={() => void handleCopy(topActivity.packageName)}
                >
                  {topActivity.packageName}
                </button>
                <span className="adb-tools-kv-label">{t.adbToolsTopActClass}</span>
                <button
                  type="button"
                  className="mono adb-tools-kv-copy"
                  title={topActivity.activityName}
                  onClick={() => void handleCopy(topActivity.activityName)}
                >
                  {topActivity.activityName}
                </button>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => void handleCopy(topActivity.activityName)}
                >
                  <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.copyContent}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => onFilterPackage(topActivity.packageName)}
                >
                  <Filter size={12} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.adbToolsActFilterLogcat}</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* 打开 DeepLink / 网页链接 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsDeeplinkTitle}</div>
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type="text"
              className="ij-input mono"
              style={{ flex: 1, minWidth: 0 }}
              placeholder={t.adbToolsDeeplinkPlaceholder}
              value={deeplink}
              onChange={(e) => setDeeplink(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (!isBusy) void handleOpenDeeplink(deeplink);
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              disabled={!deeplink.trim() || isBusy}
              onClick={() => void handleOpenDeeplink(deeplink)}
            >
              <ExternalLink size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.adbToolsDeeplinkOpen}</span>
            </button>
          </div>

          {recentUris.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span className="mapping-menu-section-label" style={{ padding: 0 }}>
                {t.adbToolsDeeplinkRecent}
              </span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {recentUris.map((u) => (
                  <span key={u} className="adb-tools-recent-chip mono">
                    <button
                      type="button"
                      className="adb-tools-recent-main"
                      title={u}
                      disabled={isBusy}
                      onClick={() => {
                        setDeeplink(u);
                        void handleOpenDeeplink(u);
                      }}
                    >
                      {u}
                    </button>
                    <button
                      type="button"
                      className="adb-tools-recent-del"
                      aria-label={t.close}
                      onClick={() => handleRemoveRecentUri(u)}
                    >
                      <X size={10} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 发送文本到焦点输入框（纯 ASCII 直输，中文/Emoji/多行自动走剪贴板粘贴） */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsInputTitle}</div>
          <textarea
            rows={2}
            className="ij-input adb-tools-textarea"
            placeholder={t.adbToolsInputPlaceholder}
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                if (!isBusy) void handleSendText();
              }
            }}
          />
          <div className="adb-tools-input-actions">
            <label className="adb-tools-input-check">
              <input
                type="checkbox"
                checked={pressEnterAfterSend}
                onChange={(e) => setPressEnterAfterSend(e.target.checked)}
              />
              <span>{t.adbToolsInputPressEnter}</span>
            </label>
            <button
              type="button"
              className="ij-btn primary"
              disabled={!textInput || isBusy}
              onClick={() => void handleSendText()}
            >
              <Send size={12} strokeWidth={1.5} aria-hidden="true" />
              <span>{t.adbToolsInputSend}</span>
            </button>
          </div>
          <div className="settings-field-hint">{t.adbToolsInputHint}</div>
        </div>

        {/* 常用系统导航按键 */}
        <div className="adb-tools-card">
          <div className="adb-tools-card-title">{t.adbToolsKeysTitle}</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {(
              [
                ["back", t.adbKeyBack],
                ["home", t.adbKeyHome],
                ["recents", t.adbKeyRecents],
                ["power", t.adbKeyPower],
                ["volume_up", t.adbKeyVolUp],
                ["volume_down", t.adbKeyVolDown],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="ij-btn"
                disabled={!serial || isBusy}
                onClick={() => void handleKeyEvent(key, label)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {/* adb reverse 端口转发管理 */}
        <div className="adb-tools-card">
          <div
            className="adb-tools-card-title"
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <ArrowLeftRight size={13} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.adbReverseTitle}</span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 22, height: 22 }}
                title={t.refresh}
                aria-label={t.refresh}
                disabled={!serial || isLoadingReverse}
                onClick={() => void loadReverseRules()}
              >
                <RefreshCw
                  size={12}
                  strokeWidth={1.5}
                  className={isLoadingReverse ? "spin-icon" : undefined}
                  aria-hidden="true"
                />
              </button>
              {reverseRules.length > 0 && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11, padding: "0 7px" }}
                  disabled={!serial || isBusy}
                  onClick={() => void handleRemoveReverse(undefined)}
                >
                  {t.adbReverseRemoveAll}
                </button>
              )}
            </span>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <input
              type="number"
              min={1}
              max={65535}
              className="ij-input mono"
              style={{ width: 92 }}
              placeholder={t.adbReverseDevicePort}
              aria-label={t.adbReverseDevicePort}
              value={reverseRemotePort}
              onChange={(e) => setReverseRemotePort(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleAddReverse(reverseRemotePort, reverseLocalPort);
                }
              }}
            />
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>→</span>
            <input
              type="number"
              min={1}
              max={65535}
              className="ij-input mono"
              style={{ width: 92 }}
              placeholder={t.adbReverseLocalPort}
              aria-label={t.adbReverseLocalPort}
              value={reverseLocalPort}
              onChange={(e) => setReverseLocalPort(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleAddReverse(reverseRemotePort, reverseLocalPort);
                }
              }}
            />
            <button
              type="button"
              className="ij-btn primary"
              disabled={!serial || isBusy}
              onClick={() => void handleAddReverse(reverseRemotePort, reverseLocalPort)}
            >
              <Plus size={12} strokeWidth={1.6} aria-hidden="true" />
              <span>{t.adbReverseAdd}</span>
            </button>
            <div style={{ display: "inline-flex", gap: 4, flexWrap: "wrap" }}>
              {["8081", "8080", "3000"].map((port) => (
                <button
                  key={port}
                  type="button"
                  className="adb-quick-chip mono"
                  disabled={!serial || isBusy}
                  onClick={() => {
                    setReverseRemotePort(port);
                    setReverseLocalPort(port);
                    void handleAddReverse(port, port);
                  }}
                >
                  {port}→{port}
                </button>
              ))}
            </div>
          </div>

          {reverseRules.length === 0 ? (
            <div className="adb-tools-empty">{t.adbReverseEmpty}</div>
          ) : (
            <div className="adb-history-list">
              {reverseRules.map((rule) => (
                <div key={`${rule.remote}->${rule.local}`} className="adb-history-row">
                  <span className="mono" style={{ fontSize: 11.5 }}>
                    {rule.remote} → {rule.local}
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 22, height: 22 }}
                    title={t.adbReverseRemoveTip}
                    aria-label={t.adbReverseRemoveTip}
                    disabled={isBusy}
                    onClick={() => void handleRemoveReverse(rule.remote)}
                  >
                    <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </main>
  );
};
