/**
 * @file ADB 工具箱 - 顶层 Activity 诊断、DeepLink 跳转与快捷按键输入分区组件
 */
import React, { useState } from "react";
import { Copy, ExternalLink, RefreshCw, Send } from "lucide-react";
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
      ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, MAX_RECENT_DEEPLINKS)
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
  const [isBusy, setIsBusy] = useState(false);

  const handleInspectTopActivity = async () => {
    if (!serial) return;
    setIsInspecting(true);
    try {
      const res = await adbGetTopActivity(serial);
      setTopActivity(res);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsInspecting(false);
    }
  };

  const handleOpenDeeplink = async (rawUri: string) => {
    const uri = rawUri.trim();
    if (!uri || !serial) return;
    setIsBusy(true);
    try {
      await adbQuickAction(serial, "deeplink", uri);
      setRecentUris((prev) => {
        const next = [uri, ...prev.filter((u) => u !== uri)].slice(0, MAX_RECENT_DEEPLINKS);
        saveRecentDeeplinks(next);
        return next;
      });
      onFeedback(`${t.adbToolsDone}: ${uri}`, false);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleSendText = async () => {
    if (!textInput || !serial) return;
    setIsBusy(true);
    try {
      await adbQuickAction(serial, "input_text", textInput);
      setTextInput("");
      onFeedback(t.adbToolsDone, false);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleKey = async (code: string, label: string) => {
    if (!serial) return;
    setIsBusy(true);
    try {
      await adbQuickAction(serial, "keyevent", code);
      onFeedback(`${t.adbToolsDone}: ${label}`, false);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  const handleOpenDevSettings = async () => {
    if (!serial) return;
    setIsBusy(true);
    try {
      await adbQuickAction(serial, "open_dev_settings");
      onFeedback(t.adbToolsDone, false);
    } catch (e) {
      onFeedback(String(e), true);
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <>
      <div className="settings-page-title">{t.adbToolsNavActions}</div>

      {/* 顶层 Activity 诊断 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-header">
          <span className="adb-tools-card-title">{t.adbToolsTopActTitle}</span>
          <button
            type="button"
            className="ij-btn primary"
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

        {!topActivity ? (
          <div className="adb-tools-empty">{t.adbToolsTopActEmpty}</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="adb-tools-kv-grid">
              <span className="adb-tools-kv-label">{t.adbToolsTopActPkg}</span>
              <span className="mono adb-tools-kv-val">{topActivity.packageName}</span>
              <span className="adb-tools-kv-label">{t.adbToolsTopActClass}</span>
              <span className="mono adb-tools-kv-val">{topActivity.activityName}</span>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                className="ij-btn"
                onClick={() => {
                  void copyText(topActivity.activityName);
                  onFeedback(t.copiedBtn, false);
                }}
              >
                <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                <span>{t.copyContent}</span>
              </button>
              <button
                type="button"
                className="ij-btn"
                onClick={() => onFilterPackage(topActivity.packageName)}
              >
                {t.adbToolsActFilterLogcat}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* DeepLink / URI 跳转 */}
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
                void handleOpenDeeplink(deeplink);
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
                <button
                  key={u}
                  type="button"
                  className="ij-btn mono"
                  style={{ height: 22, fontSize: 11, padding: "0 8px", maxWidth: "100%" }}
                  title={u}
                  onClick={() => {
                    setDeeplink(u);
                    void handleOpenDeeplink(u);
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {u}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* 文本输入与快捷按键 */}
      <div className="adb-tools-card">
        <div className="adb-tools-card-title">{t.adbToolsInputTitle}</div>
        <div style={{ display: "flex", gap: 6 }}>
          <input
            type="text"
            className="ij-input mono"
            style={{ flex: 1, minWidth: 0 }}
            placeholder={t.adbToolsInputPlaceholder}
            value={textInput}
            onChange={(e) => setTextInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                void handleSendText();
              }
            }}
          />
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

        <div className="adb-tools-action-grid">
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_BACK", t.adbToolsKeyBack)}>
            {t.adbToolsKeyBack}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_HOME", t.adbToolsKeyHome)}>
            {t.adbToolsKeyHome}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_APP_SWITCH", t.adbToolsKeyRecents)}>
            {t.adbToolsKeyRecents}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_POWER", t.adbToolsKeyPower)}>
            {t.adbToolsKeyPower}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_VOLUME_UP", t.adbToolsKeyVolUp)}>
            {t.adbToolsKeyVolUp}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleKey("KEYCODE_VOLUME_DOWN", t.adbToolsKeyVolDown)}>
            {t.adbToolsKeyVolDown}
          </button>
          <button type="button" className="ij-btn" disabled={isBusy} onClick={() => void handleOpenDevSettings()}>
            {t.adbToolsKeyDevSettings}
          </button>
        </div>
      </div>
    </>
  );
};
