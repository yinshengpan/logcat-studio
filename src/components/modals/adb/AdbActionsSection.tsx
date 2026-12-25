/**
 * @file ADB 工具箱 - 当前前台页面、DeepLink 跳转与焦点输入文本分区组件
 * 采用统一吸顶主头部；切换到本页时自动抓取前台 Activity，文本输入支持全字符推送。
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Copy, ExternalLink, Filter, RefreshCw, Send, TerminalSquare, X } from "lucide-react";
import { adbGetTopActivity, adbQuickAction } from "../../../api/tauri";
import type { AdbTopActivity } from "../../../types";
import type { I18nMessages } from "../../../i18n";
import { copyText } from "../../../utils/clipboard";

const RECENT_DEEPLINKS_KEY = "logcat_studio_recent_deeplinks_v1";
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
  onFeedback: (msg: string, isError?: boolean) => void;
  onFilterPackage: (pkg: string) => void;
}

export const AdbActionsSection: React.FC<AdbActionsSectionProps> = ({
  t,
  serial,
  onFeedback,
  onFilterPackage,
}) => {
  const [topActivity, setTopActivity] = useState<AdbTopActivity | null>(null);
  const [isInspecting, setIsInspecting] = useState(false);

  const [deeplink, setDeeplink] = useState("");
  const [recentUris, setRecentUris] = useState<string[]>(() => loadRecentDeeplinks());
  const [textInput, setTextInput] = useState("");
  const [pressEnterAfterSend, setPressEnterAfterSend] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const mountedRef = useRef(true);
  const serialRef = useRef(serial);
  serialRef.current = serial;
  const inspectSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inspectSeqRef.current += 1;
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
    const seq = inspectSeqRef.current + 1;
    inspectSeqRef.current = seq;
    setIsInspecting(true);
    try {
      const res = await adbGetTopActivity(activeSerial);
      if (!mountedRef.current || serialRef.current !== activeSerial || inspectSeqRef.current !== seq) {
        return;
      }
      setTopActivity(res);
    } catch (e) {
      if (!mountedRef.current || serialRef.current !== activeSerial || inspectSeqRef.current !== seq) {
        return;
      }
      setTopActivity(null);
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial && inspectSeqRef.current === seq) {
        setIsInspecting(false);
      }
    }
  }, [serial, onFeedback]);

  // 切换设备时立即清空旧 Activity 并自动抓取一次新设备前台 Activity
  useEffect(() => {
    inspectSeqRef.current += 1;
    setTopActivity(null);
    setIsInspecting(false);
    setIsBusy(false);
    void handleInspectTopActivity();
  }, [handleInspectTopActivity]);

  const handleOpenDeeplink = async (rawUri: string) => {
    const uri = rawUri.trim();
    if (!uri || !serial || isBusy) return;
    const activeSerial = serial;
    setIsBusy(true);
    try {
      await adbQuickAction(activeSerial, "deeplink", uri);
      if (!mountedRef.current || serialRef.current !== activeSerial) return;
      setRecentUris((prev) => {
        const next = [uri, ...prev.filter((u) => u !== uri)].slice(0, MAX_RECENT_DEEPLINKS);
        saveRecentDeeplinks(next);
        return next;
      });
      onFeedback(`${t.adbToolsDone}: ${uri}`, false);
    } catch (e) {
      if (!mountedRef.current || serialRef.current !== activeSerial) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial) setIsBusy(false);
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
    const actionKind = pressEnterAfterSend ? "input_text_enter" : "input_text";
    setIsBusy(true);
    try {
      const mode = await adbQuickAction(activeSerial, actionKind, textInput);
      if (!mountedRef.current || serialRef.current !== activeSerial) return;
      setTextInput("");
      onFeedback(mode === "clipboard" ? t.adbToolsInputPastedOk : t.adbToolsDone, false);
    } catch (e) {
      if (!mountedRef.current || serialRef.current !== activeSerial) return;
      onFeedback(String(e), true);
    } finally {
      if (mountedRef.current && serialRef.current === activeSerial) setIsBusy(false);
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
      </div>
    </main>
  );
};
