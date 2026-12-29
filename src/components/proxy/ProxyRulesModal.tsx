/**
 * @file 抓包主动调试规则管理弹窗（ProxyRulesModal）
 * 支持 Map Local（内联 JSON / 本地文件 Mock）、Map Remote（重定向目标地址）与请求/响应断点规则的增删改查和启用切换。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  Copy,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  Plus,
  Route,
  Sparkles,
  Trash2,
  Upload,
  WrapText,
  X,
} from "lucide-react";
import { readTextFile, writeTextFile } from "../../api/tauri";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import { formatBackendError } from "../../utils/errorMessages";
import { formatBytes } from "../../utils/formatters";
import { parseJsonView } from "../../utils/jsonHighlight";
import { JsonCodeView } from "../JsonCodeView";
import {
  DEFAULT_DECRYPT_HEADER_NAME,
  DEFAULT_ENVELOPE,
  formatAlgorithmMap,
  normalizeEnvelope,
  parseAlgorithmMap,
  parseDecryptExtensionJson,
  serializeDecryptExtensionJson,
} from "./proxyDecryptExt";
import { clampHttpStatus, parseHeadersText } from "./proxyHelpers";
import type {
  ProxyBreakpointRule,
  ProxyDebugConfig,
  ProxyDecryptEnvelope,
  ProxyDecryptRule,
  ProxyHeaderPair,
  ProxyRewriteRule,
} from "../../types";

type RulesTab = "rewrite" | "breakpoints" | "decrypt";

const METHODS = ["ALL", "GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"];

function makeRuleId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function createEmptyRewriteRule(prefill?: Partial<ProxyRewriteRule> | null): ProxyRewriteRule {
  return {
    id: makeRuleId("rw"),
    name: prefill?.name ?? "",
    enabled: true,
    kind: prefill?.kind ?? "map_local",
    matchPattern: prefill?.matchPattern ?? "",
    method: prefill?.method ?? null,
    localStatus: prefill?.localStatus ?? 200,
    localContentType: prefill?.localContentType ?? "application/json",
    localHeaders: prefill?.localHeaders ?? [],
    localBodySource: prefill?.localBodySource ?? "inline",
    localBody: prefill?.localBody ?? '{\n  "ok": true\n}',
    localFilePath: prefill?.localFilePath ?? "",
    remoteTarget: prefill?.remoteTarget ?? "",
  };
}

function createEmptyBreakpointRule(
  prefill?: Partial<ProxyBreakpointRule> | null
): ProxyBreakpointRule {
  return {
    id: makeRuleId("bp"),
    name: prefill?.name ?? "",
    enabled: true,
    matchPattern: prefill?.matchPattern ?? "",
    method: prefill?.method ?? null,
    breakRequest: prefill?.breakRequest ?? true,
    breakResponse: prefill?.breakResponse ?? true,
  };
}

function createEmptyDecryptRule(
  prefill?: Partial<ProxyDecryptRule> | null
): ProxyDecryptRule {
  const preset: ProxyDecryptRule["preset"] = prefill?.preset ?? "aes_gcm";
  return {
    id: makeRuleId("dec"),
    name: prefill?.name ?? "",
    enabled: true,
    hostPattern: prefill?.hostPattern ?? "",
    pathPattern: prefill?.pathPattern ?? "",
    preset,
    keySource: prefill?.keySource ?? "header",
    headerName: prefill?.headerName ?? DEFAULT_DECRYPT_HEADER_NAME,
    staticKey: prefill?.staticKey ?? "",
    stripHeader: prefill?.stripHeader ?? true,
    envelope: preset === "envelope" ? normalizeEnvelope(prefill?.envelope) : null,
  };
}

function formatHeadersText(headers: ProxyHeaderPair[]): string {
  return headers.map((h) => `${h.name}: ${h.value}`).join("\n");
}

function normalizeHeaderRows(rows: ProxyHeaderPair[]): ProxyHeaderPair[] {
  return rows
    .map((h) => ({ name: h.name.trim(), value: h.value.trim() }))
    .filter((h) => h.name.length > 0);
}

function getFileBaseName(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) return "";
  return trimmed.split(/[\\/]/).pop() || trimmed;
}

export interface ProxyRulesModalProps {
  open: boolean;
  debugConfig: ProxyDebugConfig;
  prefillRule?: Partial<ProxyRewriteRule> | null;
  prefillBreakpoint?: Partial<ProxyBreakpointRule> | null;
  prefillDecrypt?: Partial<ProxyDecryptRule> | null;
  onSaveConfig: (next: ProxyDebugConfig) => Promise<void>;
  onToast?: (msg: string) => void;
  onClose: () => void;
  t: I18nMessages;
}

/** Map Local / Map Remote 与断点规则管理弹窗组件。 */
export const ProxyRulesModal: React.FC<ProxyRulesModalProps> = ({
  open,
  debugConfig,
  prefillRule,
  prefillBreakpoint,
  prefillDecrypt,
  onSaveConfig,
  onToast,
  onClose,
  t,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(cardRef, open, { onEscape: onClose });

  const [tab, setTab] = useState<RulesTab>("rewrite");
  const [editingRewrite, setEditingRewrite] = useState<ProxyRewriteRule | null>(null);
  const [statusDraft, setStatusDraft] = useState("200");
  const [headersMode, setHeadersMode] = useState<"kv" | "raw">("kv");
  const [headerRows, setHeaderRows] = useState<ProxyHeaderPair[]>([]);
  const [rwHeadersText, setRwHeadersText] = useState("");
  const [bodyMode, setBodyMode] = useState<"edit" | "preview">("edit");
  const [bodyWrap, setBodyWrap] = useState(true);
  const [editingBp, setEditingBp] = useState<ProxyBreakpointRule | null>(null);
  const [editingDecrypt, setEditingDecrypt] = useState<ProxyDecryptRule | null>(null);
  const [algoMapDraft, setAlgoMapDraft] = useState("");
  const [showStaticKey, setShowStaticKey] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  useEffect(() => {
    if (open) setModalError(null);
  }, [open]);
  const reportError = (e: unknown) => {
    const msg = formatBackendError(e, t);
    setModalError(msg);
    onToast?.(msg);
  };

  const localBodyText = editingRewrite?.localBody ?? "";
  const parsedLocalJson = useMemo(() => parseJsonView(localBodyText), [localBodyText]);
  const localBodyBytes = useMemo(
    () => new TextEncoder().encode(localBodyText).length,
    [localBodyText]
  );

  const startEditingRewrite = (rule: ProxyRewriteRule) => {
    setEditingRewrite({ ...rule });
    setStatusDraft(String(rule.localStatus));
    setHeaderRows(rule.localHeaders.map((h) => ({ ...h })));
    setRwHeadersText(formatHeadersText(rule.localHeaders));
    setHeadersMode("kv");
    setBodyMode("edit");
  };

  useEffect(() => {
    if (!open) return;
    if (prefillDecrypt) {
      const rule = createEmptyDecryptRule(prefillDecrypt);
      setTab("decrypt");
      setEditingDecrypt(rule);
      setAlgoMapDraft(formatAlgorithmMap(rule.envelope?.algorithmMap));
      setShowStaticKey(false);
      setEditingRewrite(null);
      setEditingBp(null);
    } else if (prefillBreakpoint) {
      setTab("breakpoints");
      setEditingBp(createEmptyBreakpointRule(prefillBreakpoint));
      setEditingRewrite(null);
      setEditingDecrypt(null);
    } else if (prefillRule) {
      const rule = createEmptyRewriteRule(prefillRule);
      setTab("rewrite");
      startEditingRewrite(rule);
      setEditingBp(null);
      setEditingDecrypt(null);
    } else {
      setEditingRewrite(null);
      setEditingBp(null);
      setEditingDecrypt(null);
    }
  }, [open, prefillBreakpoint, prefillDecrypt, prefillRule]);

  if (!open) return null;

  const trimmedLocalBody = localBodyText.trim();
  const looksLikeJson =
    Boolean(editingRewrite?.localContentType.toLowerCase().includes("json")) ||
    trimmedLocalBody.startsWith("{") ||
    trimmedLocalBody.startsWith("[");
  const activeHeaderCount =
    headersMode === "raw"
      ? parseHeadersText(rwHeadersText).length
      : normalizeHeaderRows(headerRows).length;

  const switchHeadersMode = (nextMode: "kv" | "raw") => {
    if (nextMode === headersMode) return;
    if (nextMode === "raw") {
      setRwHeadersText(formatHeadersText(normalizeHeaderRows(headerRows)));
    } else {
      setHeaderRows(parseHeadersText(rwHeadersText));
    }
    setHeadersMode(nextMode);
  };

  const handleToggleRewrite = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      rewriteRules: debugConfig.rewriteRules.map((r) =>
        r.id === id ? { ...r, enabled: !r.enabled } : r
      ),
    }).catch((e) => reportError(e));
  };

  const handleDeleteRewrite = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      rewriteRules: debugConfig.rewriteRules.filter((r) => r.id !== id),
    }).catch((e) => reportError(e));
    if (editingRewrite?.id === id) setEditingRewrite(null);
  };

  const handleSaveRewrite = async () => {
    if (!editingRewrite || !editingRewrite.matchPattern.trim()) return;
    const finalized: ProxyRewriteRule = {
      ...editingRewrite,
      name:
        editingRewrite.name.trim() ||
        editingRewrite.matchPattern.trim().slice(0, 32),
      matchPattern: editingRewrite.matchPattern.trim(),
      localStatus: clampHttpStatus(statusDraft, 200),
      localHeaders:
        headersMode === "raw"
          ? parseHeadersText(rwHeadersText)
          : normalizeHeaderRows(headerRows),
      localFilePath: editingRewrite.localFilePath.trim(),
      remoteTarget: editingRewrite.remoteTarget.trim(),
    };
    const exists = debugConfig.rewriteRules.some((r) => r.id === finalized.id);
    const nextRules = exists
      ? debugConfig.rewriteRules.map((r) => (r.id === finalized.id ? finalized : r))
      : [finalized, ...debugConfig.rewriteRules];
    try {
      await onSaveConfig({ ...debugConfig, rewriteRules: nextRules });
      setEditingRewrite(null);
    } catch (e) {
      onToast?.(formatBackendError(e, t));
    }
  };

  const handlePickLocalFile = async () => {
    try {
      const selected = await openDialog({ multiple: false, directory: false });
      if (typeof selected === "string") {
        setEditingRewrite((prev) =>
          prev ? { ...prev, localFilePath: selected } : prev
        );
      }
    } catch {
      // 忽略取消或对话框异常
    }
  };

  const handleToggleBp = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      breakpointRules: debugConfig.breakpointRules.map((r) =>
        r.id === id ? { ...r, enabled: !r.enabled } : r
      ),
    }).catch((e) => reportError(e));
  };

  const handleDeleteBp = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      breakpointRules: debugConfig.breakpointRules.filter((r) => r.id !== id),
    }).catch((e) => reportError(e));
    if (editingBp?.id === id) setEditingBp(null);
  };

  const handleSaveBp = async () => {
    if (!editingBp || !editingBp.matchPattern.trim()) return;
    const finalized: ProxyBreakpointRule = {
      ...editingBp,
      name: editingBp.name.trim() || editingBp.matchPattern.trim().slice(0, 32),
      matchPattern: editingBp.matchPattern.trim(),
    };
    const exists = debugConfig.breakpointRules.some((r) => r.id === finalized.id);
    const nextRules = exists
      ? debugConfig.breakpointRules.map((r) => (r.id === finalized.id ? finalized : r))
      : [finalized, ...debugConfig.breakpointRules];
    try {
      await onSaveConfig({ ...debugConfig, breakpointRules: nextRules });
      setEditingBp(null);
    } catch (e) {
      onToast?.(formatBackendError(e, t));
    }
  };

  const handleToggleDecrypt = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      decryptRules: debugConfig.decryptRules.map((r) =>
        r.id === id ? { ...r, enabled: !r.enabled } : r
      ),
    }).catch((e) => reportError(e));
  };

  const handleDeleteDecrypt = (id: string) => {
    void onSaveConfig({
      ...debugConfig,
      decryptRules: debugConfig.decryptRules.filter((r) => r.id !== id),
    }).catch((e) => reportError(e));
    if (editingDecrypt?.id === id) setEditingDecrypt(null);
  };

  const startEditingDecrypt = (rule: ProxyDecryptRule) => {
    const normalized: ProxyDecryptRule = {
      ...rule,
      envelope: rule.preset === "envelope" ? normalizeEnvelope(rule.envelope) : null,
    };
    setShowStaticKey(false);
    setAlgoMapDraft(formatAlgorithmMap(normalized.envelope?.algorithmMap));
    setEditingDecrypt(normalized);
  };

  const patchEnvelope = (patch: Partial<ProxyDecryptEnvelope>) => {
    setEditingDecrypt((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        envelope: {
          ...DEFAULT_ENVELOPE,
          ...prev.envelope,
          ...patch,
        },
      };
    });
  };

  const handleSaveDecrypt = async () => {
    if (!editingDecrypt || !editingDecrypt.hostPattern.trim()) return;
    const isEnvelope = editingDecrypt.preset === "envelope";
    const finalized: ProxyDecryptRule = {
      ...editingDecrypt,
      name:
        editingDecrypt.name.trim() || editingDecrypt.hostPattern.trim().slice(0, 32),
      hostPattern: editingDecrypt.hostPattern.trim(),
      pathPattern: editingDecrypt.pathPattern.trim(),
      headerName:
        editingDecrypt.headerName.trim() || DEFAULT_DECRYPT_HEADER_NAME,
      staticKey:
        editingDecrypt.keySource === "static" ? editingDecrypt.staticKey.trim() : "",
      envelope: isEnvelope
        ? normalizeEnvelope({
            ...DEFAULT_ENVELOPE,
            ...editingDecrypt.envelope,
            algorithmMap: parseAlgorithmMap(algoMapDraft),
          })
        : null,
    };
    const exists = debugConfig.decryptRules.some((r) => r.id === finalized.id);
    const nextRules = exists
      ? debugConfig.decryptRules.map((r) => (r.id === finalized.id ? finalized : r))
      : [finalized, ...debugConfig.decryptRules];
    try {
      await onSaveConfig({ ...debugConfig, decryptRules: nextRules });
      setEditingDecrypt(null);
      setShowStaticKey(false);
    } catch (e) {
      onToast?.(formatBackendError(e, t));
    }
  };

  const handleImportDecryptExt = async () => {
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (typeof selected !== "string") return;
      const content = await readTextFile(selected);
      const imported = parseDecryptExtensionJson(content);
      const merged = [...debugConfig.decryptRules];
      const added: ProxyDecryptRule[] = [];
      for (const rule of imported) {
        const idx = merged.findIndex((r) => r.id === rule.id);
        if (idx >= 0) {
          merged[idx] = rule;
        } else {
          added.push(rule);
        }
      }
      await onSaveConfig({ ...debugConfig, decryptRules: [...added, ...merged] });
      onToast?.(t.proxyDecryptImportSuccess(imported.length));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      onToast?.(t.proxyDecryptImportError(msg));
    }
  };

  const handleExportDecryptExt = async () => {
    if (debugConfig.decryptRules.length === 0) return;
    try {
      const dest = await saveDialog({
        defaultPath: "logcat-studio-decrypt-rules.json",
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (typeof dest !== "string") return;
      const json = serializeDecryptExtensionJson(debugConfig.decryptRules);
      await writeTextFile(dest, json);
      onToast?.(t.proxyDecryptExportSuccess(debugConfig.decryptRules.length));
    } catch (e) {
      onToast?.(formatBackendError(e, t));
    }
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={cardRef}
        className="modal-card proxy-rules-modal"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-rules-modal-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div id="proxy-rules-modal-title" className="proxy-modal-title">
            <Route size={15} strokeWidth={1.6} aria-hidden="true" />
            <span>{t.proxyRulesModalTitle}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t.close}
            onClick={onClose}
          >
            <X size={14} strokeWidth={1.6} aria-hidden="true" />
          </button>
        </div>

        <div className="proxy-detail-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "rewrite"}
            className={`crash-filter-tab ${tab === "rewrite" ? "active" : ""}`}
            onClick={() => setTab("rewrite")}
          >
            {t.proxyRulesTabRewrite} ({debugConfig.rewriteRules.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "breakpoints"}
            className={`crash-filter-tab ${tab === "breakpoints" ? "active" : ""}`}
            onClick={() => setTab("breakpoints")}
          >
            {t.proxyRulesTabBreakpoints} ({debugConfig.breakpointRules.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "decrypt"}
            className={`crash-filter-tab ${tab === "decrypt" ? "active" : ""}`}
            onClick={() => setTab("decrypt")}
          >
            {t.proxyRulesTabDecrypt} ({debugConfig.decryptRules.length})
          </button>
          <button
            type="button"
            className="ij-btn primary"
            style={{ height: 22, fontSize: 11, marginLeft: "auto" }}
            onClick={() => {
              if (tab === "rewrite") {
                startEditingRewrite(createEmptyRewriteRule());
              } else if (tab === "breakpoints") {
                setEditingBp(createEmptyBreakpointRule());
              } else {
                startEditingDecrypt(createEmptyDecryptRule());
              }
            }}
          >
            <Plus size={11} strokeWidth={1.5} aria-hidden="true" />
            <span>{t.proxyRuleAddBtn}</span>
          </button>
        </div>

        <div className="modal-body proxy-rules-body">
          {modalError && (
            <div className="tw-error-banner" role="alert" style={{ borderRadius: 6, marginBottom: 4 }}>
              <AlertTriangle size={13} strokeWidth={1.6} aria-hidden="true" />
              <span style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>{modalError}</span>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title={t.copyContent}
                aria-label={t.copyContent}
                onClick={() => void copyText(modalError).then(() => onToast?.(t.copiedBtn))}
              >
                <Copy size={12} strokeWidth={1.6} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-btn"
                style={{ width: 20, height: 20 }}
                title={t.close}
                aria-label={t.close}
                onClick={() => setModalError(null)}
              >
                <X size={12} strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
          )}
          {tab === "rewrite" && (
            <>
              {editingRewrite && (
                <div className="proxy-rule-editor">
                  <div className="proxy-rule-grid">
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleNameLabel}</span>
                      <input
                        type="text"
                        className="ij-input"
                        value={editingRewrite.name}
                        onChange={(e) =>
                          setEditingRewrite({ ...editingRewrite, name: e.target.value })
                        }
                      />
                    </label>
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleKindLabel}</span>
                      <select
                        className="ij-input"
                        value={editingRewrite.kind}
                        onChange={(e) =>
                          setEditingRewrite({
                            ...editingRewrite,
                            kind: e.target.value as "map_local" | "map_remote",
                          })
                        }
                      >
                        <option value="map_local">{t.proxyRuleKindLocal}</option>
                        <option value="map_remote">{t.proxyRuleKindRemote}</option>
                      </select>
                    </label>
                  </div>

                  <div className="proxy-rule-grid">
                    <label className="proxy-field-label">
                      <span>{t.proxyRulePatternLabel}</span>
                      <input
                        type="text"
                        className="ij-input mono"
                        placeholder="*api.example.com/v1/user*"
                        value={editingRewrite.matchPattern}
                        onChange={(e) =>
                          setEditingRewrite({
                            ...editingRewrite,
                            matchPattern: e.target.value,
                          })
                        }
                      />
                    </label>
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleMethodLabel}</span>
                      <select
                        className="ij-input mono"
                        value={editingRewrite.method || "ALL"}
                        onChange={(e) =>
                          setEditingRewrite({
                            ...editingRewrite,
                            method: e.target.value === "ALL" ? null : e.target.value,
                          })
                        }
                      >
                        {METHODS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {editingRewrite.kind === "map_local" ? (
                    <>
                      <div className="proxy-rule-grid-3">
                        <label className="proxy-field-label">
                          <span>{t.proxyRuleStatusLabel}</span>
                          <input
                            type="number"
                            className="ij-input mono"
                            min={100}
                            max={599}
                            value={statusDraft}
                            onChange={(e) => setStatusDraft(e.target.value)}
                          />
                        </label>
                        <label className="proxy-field-label">
                          <span>{t.proxyRuleContentTypeLabel}</span>
                          <input
                            type="text"
                            className="ij-input mono"
                            value={editingRewrite.localContentType}
                            onChange={(e) =>
                              setEditingRewrite({
                                ...editingRewrite,
                                localContentType: e.target.value,
                              })
                            }
                          />
                        </label>
                        <label className="proxy-field-label">
                          <span>{t.proxyRuleBodySourceLabel}</span>
                          <select
                            className="ij-input"
                            value={editingRewrite.localBodySource}
                            onChange={(e) =>
                              setEditingRewrite({
                                ...editingRewrite,
                                localBodySource: e.target.value as "inline" | "file",
                              })
                            }
                          >
                            <option value="inline">{t.proxyRuleBodySourceInline}</option>
                            <option value="file">{t.proxyRuleBodySourceFile}</option>
                          </select>
                        </label>
                      </div>

                      {editingRewrite.localBodySource === "file" ? (
                        <div className="proxy-app-check-row">
                          <input
                            type="text"
                            className="ij-input mono"
                            style={{ flex: 1 }}
                            value={editingRewrite.localFilePath}
                            placeholder="/path/to/mock.json"
                            onChange={(e) =>
                              setEditingRewrite({
                                ...editingRewrite,
                                localFilePath: e.target.value,
                              })
                            }
                          />
                          <button
                            type="button"
                            className="ij-btn"
                            onClick={() => void handlePickLocalFile()}
                          >
                            <FolderOpen size={12} strokeWidth={1.5} aria-hidden="true" />
                            <span>{t.proxyRulePickFileBtn}</span>
                          </button>
                        </div>
                      ) : (
                        <div className="proxy-field-label">
                          <div className="proxy-field-head">
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <span>{t.proxyBodyTitle}</span>
                              <span className="tw-nav-meta mono">
                                {formatBytes(localBodyBytes)}
                              </span>
                              {looksLikeJson && trimmedLocalBody.length > 0 && (
                                <span
                                  className={`proxy-body-status-badge ${
                                    parsedLocalJson.isValidJson ? "is-valid" : "is-invalid"
                                  }`}
                                >
                                  {parsedLocalJson.isValidJson
                                    ? t.proxyRuleJsonValid
                                    : t.proxyRuleJsonInvalid}
                                </span>
                              )}
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                              <span
                                className="proxy-seg-group"
                                role="group"
                                aria-label={t.proxyBodyTitle}
                              >
                                <button
                                  type="button"
                                  aria-pressed={bodyMode === "edit"}
                                  className={`ij-btn proxy-mini-toggle ${
                                    bodyMode === "edit" ? "is-active" : ""
                                  }`}
                                  onClick={() => setBodyMode("edit")}
                                >
                                  {t.proxyRuleBodyEditTab}
                                </button>
                                <button
                                  type="button"
                                  aria-pressed={bodyMode === "preview"}
                                  className={`ij-btn proxy-mini-toggle ${
                                    bodyMode === "preview" ? "is-active" : ""
                                  }`}
                                  onClick={() => setBodyMode("preview")}
                                >
                                  {t.proxyRuleBodyPreviewTab}
                                </button>
                              </span>
                              {bodyMode === "preview" && (
                                <button
                                  type="button"
                                  className={`ij-btn proxy-mini-toggle ${bodyWrap ? "is-active" : ""}`}
                                  title={t.proxyBodyWrap}
                                  aria-label={t.proxyBodyWrap}
                                  aria-pressed={bodyWrap}
                                  onClick={() => setBodyWrap((v) => !v)}
                                >
                                  <WrapText size={11} strokeWidth={1.5} aria-hidden="true" />
                                </button>
                              )}
                              <button
                                type="button"
                                className="ij-btn"
                                style={{ height: 22, fontSize: 10.5 }}
                                disabled={!parsedLocalJson.isValidJson}
                                onClick={() => {
                                  if (parsedLocalJson.isValidJson) {
                                    setEditingRewrite({
                                      ...editingRewrite,
                                      localBody: parsedLocalJson.pretty,
                                    });
                                  }
                                }}
                              >
                                <Sparkles size={10} strokeWidth={1.5} aria-hidden="true" />
                                <span>{t.proxyFormatJsonBtn}</span>
                              </button>
                            </span>
                          </div>
                          {bodyMode === "edit" ? (
                            <textarea
                              className="ij-input mono proxy-textarea is-body"
                              rows={8}
                              value={editingRewrite.localBody}
                              onChange={(e) =>
                                setEditingRewrite({
                                  ...editingRewrite,
                                  localBody: e.target.value,
                                })
                              }
                            />
                          ) : !trimmedLocalBody ? (
                            <div className="proxy-kv-editor-empty">
                              {t.proxyRuleBodyEmptyPreview}
                            </div>
                          ) : (
                            <div
                              className={`proxy-json-wrap proxy-rule-body-preview ${
                                bodyWrap ? "" : "is-nowrap"
                              }`}
                            >
                              <JsonCodeView
                                text={
                                  parsedLocalJson.isValidJson
                                    ? parsedLocalJson.pretty
                                    : editingRewrite.localBody
                                }
                                isJson={parsedLocalJson.isValidJson}
                                matches={[]}
                                activeHit={0}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      <div className="proxy-field-label">
                        <div className="proxy-field-head">
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                            <span>{t.proxyRuleHeadersTitle}</span>
                            <span className="tw-nav-meta mono">{activeHeaderCount}</span>
                          </span>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                            <button
                              type="button"
                              className="ij-btn"
                              style={{ height: 22, fontSize: 10.5 }}
                              onClick={() => {
                                if (headersMode === "raw") {
                                  const parsed = parseHeadersText(rwHeadersText);
                                  setHeaderRows([...parsed, { name: "", value: "" }]);
                                  setHeadersMode("kv");
                                } else {
                                  setHeaderRows((prev) => [...prev, { name: "", value: "" }]);
                                }
                              }}
                            >
                              <Plus size={10} strokeWidth={1.5} aria-hidden="true" />
                              <span>{t.proxyRuleHeaderAddBtn}</span>
                            </button>
                            <span
                              className="proxy-seg-group"
                              role="group"
                              aria-label={t.proxyRuleHeadersTitle}
                            >
                              <button
                                type="button"
                                aria-pressed={headersMode === "kv"}
                                className={`ij-btn proxy-mini-toggle ${
                                  headersMode === "kv" ? "is-active" : ""
                                }`}
                                onClick={() => switchHeadersMode("kv")}
                              >
                                {t.proxyRuleHeadersModeKv}
                              </button>
                              <button
                                type="button"
                                aria-pressed={headersMode === "raw"}
                                className={`ij-btn proxy-mini-toggle ${
                                  headersMode === "raw" ? "is-active" : ""
                                }`}
                                onClick={() => switchHeadersMode("raw")}
                              >
                                {t.proxyRuleHeadersModeRaw}
                              </button>
                            </span>
                          </span>
                        </div>
                        {headersMode === "kv" ? (
                          headerRows.length === 0 ? (
                            <div className="proxy-kv-editor-empty">
                              {t.proxyRuleHeadersEmpty}
                            </div>
                          ) : (
                            <div className="proxy-kv-editor-list">
                              {headerRows.map((row, idx) => (
                                <div key={idx} className="proxy-kv-editor-row">
                                  <input
                                    type="text"
                                    className="ij-input mono"
                                    placeholder={t.proxyRuleHeaderKeyPlaceholder}
                                    aria-label={t.proxyRuleHeaderKeyPlaceholder}
                                    value={row.name}
                                    onChange={(e) =>
                                      setHeaderRows((prev) =>
                                        prev.map((item, i) =>
                                          i === idx ? { ...item, name: e.target.value } : item
                                        )
                                      )
                                    }
                                  />
                                  <input
                                    type="text"
                                    className="ij-input mono"
                                    placeholder={t.proxyRuleHeaderValPlaceholder}
                                    aria-label={t.proxyRuleHeaderValPlaceholder}
                                    value={row.value}
                                    onChange={(e) =>
                                      setHeaderRows((prev) =>
                                        prev.map((item, i) =>
                                          i === idx ? { ...item, value: e.target.value } : item
                                        )
                                      )
                                    }
                                    onKeyDown={(e) => {
                                      if (
                                        e.key === "Enter" &&
                                        !e.nativeEvent.isComposing &&
                                        e.keyCode !== 229 &&
                                        idx === headerRows.length - 1
                                      ) {
                                        e.preventDefault();
                                        setHeaderRows((prev) => [...prev, { name: "", value: "" }]);
                                      }
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    style={{ width: 24, height: 24 }}
                                    aria-label={t.proxyRuleDeleteBtn}
                                    onClick={() =>
                                      setHeaderRows((prev) => prev.filter((_, i) => i !== idx))
                                    }
                                  >
                                    <Trash2 size={11} strokeWidth={1.5} aria-hidden="true" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )
                        ) : (
                          <textarea
                            className="ij-input mono proxy-textarea"
                            rows={4}
                            placeholder={"X-Mock-Header: 1\nCache-Control: no-cache"}
                            value={rwHeadersText}
                            onChange={(e) => setRwHeadersText(e.target.value)}
                          />
                        )}
                      </div>
                    </>
                  ) : (
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleRemoteTargetLabel}</span>
                      <input
                        type="text"
                        className="ij-input mono"
                        placeholder="http://127.0.0.1:3000"
                        value={editingRewrite.remoteTarget}
                        onChange={(e) =>
                          setEditingRewrite({
                            ...editingRewrite,
                            remoteTarget: e.target.value,
                          })
                        }
                      />
                      <span className="settings-field-hint">{t.proxyRuleRemoteHint}</span>
                    </label>
                  )}

                  <div className="proxy-rule-editor-actions">
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => setEditingRewrite(null)}
                    >
                      {t.close}
                    </button>
                    <button
                      type="button"
                      className="ij-btn primary"
                      disabled={
                        !editingRewrite.matchPattern.trim() ||
                        (editingRewrite.kind === "map_remote" &&
                          !editingRewrite.remoteTarget.trim()) ||
                        (editingRewrite.kind === "map_local" &&
                          editingRewrite.localBodySource === "file" &&
                          !editingRewrite.localFilePath.trim())
                      }
                      onClick={() => void handleSaveRewrite()}
                    >
                      {t.proxyRuleSaveBtn}
                    </button>
                  </div>
                </div>
              )}

              {debugConfig.rewriteRules.length === 0 ? (
                <div className="proxy-muted proxy-empty-small">{t.proxyRuleEmptyRewrite}</div>
              ) : (
                <div className="proxy-rule-list">
                  {debugConfig.rewriteRules.map((r) => (
                    <div key={r.id} className="proxy-rule-item">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        aria-label={r.name || r.matchPattern}
                        onChange={() => handleToggleRewrite(r.id)}
                      />
                      <span
                        className={`tw-badge mono ${
                          r.kind === "map_local" ? "ok" : "accent"
                        }`}
                      >
                        {r.kind === "map_local" ? t.proxyTagMock : t.proxyTagMap}
                      </span>
                      <button
                        type="button"
                        className="proxy-rule-item-main"
                        onClick={() => startEditingRewrite(r)}
                      >
                        <span className="proxy-rule-name">{r.name}</span>
                        <span className="proxy-muted mono proxy-rule-pat">
                          {r.method ? `${r.method} ` : ""}
                          {r.matchPattern}
                          {r.kind === "map_remote"
                            ? r.remoteTarget
                              ? ` → ${r.remoteTarget}`
                              : ""
                            : (() => {
                                const bodyDesc =
                                  r.localBodySource === "file"
                                    ? getFileBaseName(r.localFilePath) || t.proxyRuleBodySourceFile
                                    : formatBytes(new TextEncoder().encode(r.localBody).length);
                                const hdrDesc =
                                  r.localHeaders.length > 0
                                    ? ` · ${t.proxyRuleHeadersCount(r.localHeaders.length)}`
                                    : "";
                                return ` · ${r.localStatus} · ${bodyDesc}${hdrDesc}`;
                              })()}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t.proxyRuleDeleteBtn}
                        onClick={() => handleDeleteRewrite(r.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === "breakpoints" && (
            <>
              {editingBp && (
                <div className="proxy-rule-editor">
                  <div className="proxy-rule-grid">
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleNameLabel}</span>
                      <input
                        type="text"
                        className="ij-input"
                        value={editingBp.name}
                        onChange={(e) => setEditingBp({ ...editingBp, name: e.target.value })}
                      />
                    </label>
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleMethodLabel}</span>
                      <select
                        className="ij-input mono"
                        value={editingBp.method || "ALL"}
                        onChange={(e) =>
                          setEditingBp({
                            ...editingBp,
                            method: e.target.value === "ALL" ? null : e.target.value,
                          })
                        }
                      >
                        {METHODS.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <label className="proxy-field-label">
                    <span>{t.proxyRulePatternLabel}</span>
                    <input
                      type="text"
                      className="ij-input mono"
                      placeholder="*api.example.com/login*"
                      value={editingBp.matchPattern}
                      onChange={(e) =>
                        setEditingBp({ ...editingBp, matchPattern: e.target.value })
                      }
                    />
                  </label>

                  <div className="proxy-rule-checks">
                    <label className="proxy-check-label">
                      <input
                        type="checkbox"
                        checked={editingBp.breakRequest}
                        onChange={(e) =>
                          setEditingBp({ ...editingBp, breakRequest: e.target.checked })
                        }
                      />
                      <span>{t.proxyRuleBreakReqLabel}</span>
                    </label>
                    <label className="proxy-check-label">
                      <input
                        type="checkbox"
                        checked={editingBp.breakResponse}
                        onChange={(e) =>
                          setEditingBp({ ...editingBp, breakResponse: e.target.checked })
                        }
                      />
                      <span>{t.proxyRuleBreakResLabel}</span>
                    </label>
                  </div>

                  <div className="proxy-rule-editor-actions">
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => setEditingBp(null)}
                    >
                      {t.close}
                    </button>
                    <button
                      type="button"
                      className="ij-btn primary"
                      disabled={
                        !editingBp.matchPattern.trim() ||
                        (!editingBp.breakRequest && !editingBp.breakResponse)
                      }
                      onClick={() => void handleSaveBp()}
                    >
                      {t.proxyRuleSaveBtn}
                    </button>
                  </div>
                </div>
              )}

              {debugConfig.breakpointRules.length === 0 ? (
                <div className="proxy-muted proxy-empty-small">{t.proxyRuleEmptyBp}</div>
              ) : (
                <div className="proxy-rule-list">
                  {debugConfig.breakpointRules.map((r) => (
                    <div key={r.id} className="proxy-rule-item">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        aria-label={r.name || r.matchPattern}
                        onChange={() => handleToggleBp(r.id)}
                      />
                      <span className="tw-badge mono warn">{t.proxyTagBp}</span>
                      <button
                        type="button"
                        className="proxy-rule-item-main"
                        onClick={() => setEditingBp({ ...r })}
                      >
                        <span className="proxy-rule-name">{r.name}</span>
                        <span className="proxy-muted mono proxy-rule-pat">
                          {r.method ? `${r.method} ` : ""}
                          {r.matchPattern} · {r.breakRequest ? "REQ" : ""}
                          {r.breakRequest && r.breakResponse ? "+" : ""}
                          {r.breakResponse ? "RES" : ""}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t.proxyRuleDeleteBtn}
                        onClick={() => handleDeleteBp(r.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {tab === "decrypt" && (
            <>
              <div className="proxy-inline-note" style={{ marginBottom: 8 }}>
                <KeyRound size={13} strokeWidth={1.5} aria-hidden="true" />
                <span style={{ flex: 1 }}>{t.proxyDecryptHeaderNote}</span>
                <button
                  type="button"
                  className="ij-btn proxy-mini-toggle"
                  onClick={() => void handleImportDecryptExt()}
                >
                  <Upload size={10} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.proxyDecryptImportBtn}</span>
                </button>
                <button
                  type="button"
                  className="ij-btn proxy-mini-toggle"
                  disabled={debugConfig.decryptRules.length === 0}
                  onClick={() => void handleExportDecryptExt()}
                >
                  <Download size={10} strokeWidth={1.5} aria-hidden="true" />
                  <span>{t.proxyDecryptExportBtn}</span>
                </button>
              </div>

              {editingDecrypt && (
                <div className="proxy-rule-editor">
                  <div className="proxy-rule-grid">
                    <label className="proxy-field-label">
                      <span>{t.proxyRuleNameLabel}</span>
                      <input
                        type="text"
                        className="ij-input"
                        placeholder="API Decrypt"
                        value={editingDecrypt.name}
                        onChange={(e) =>
                          setEditingDecrypt({ ...editingDecrypt, name: e.target.value })
                        }
                      />
                    </label>
                    <label className="proxy-field-label">
                      <span>{t.proxyDecryptPresetLabel}</span>
                      <select
                        className="ij-input"
                        value={editingDecrypt.preset}
                        onChange={(e) => {
                          const nextPreset = e.target.value as ProxyDecryptRule["preset"];
                          setEditingDecrypt({
                            ...editingDecrypt,
                            preset: nextPreset,
                            envelope:
                              nextPreset === "envelope"
                                ? normalizeEnvelope(editingDecrypt.envelope)
                                : null,
                          });
                        }}
                      >
                        <option value="aes_gcm">{t.proxyDecryptPresetGcm}</option>
                        <option value="aes_ecb">{t.proxyDecryptPresetEcb}</option>
                        <option value="envelope">{t.proxyDecryptPresetEnvelope}</option>
                      </select>
                    </label>
                  </div>

                  <div className="proxy-rule-grid">
                    <label className="proxy-field-label">
                      <span>{t.proxyDecryptHostLabel}</span>
                      <input
                        type="text"
                        className="ij-input mono"
                        placeholder="*.example.com"
                        value={editingDecrypt.hostPattern}
                        onChange={(e) =>
                          setEditingDecrypt({ ...editingDecrypt, hostPattern: e.target.value })
                        }
                      />
                    </label>
                    <label className="proxy-field-label">
                      <span>{t.proxyDecryptPathLabel}</span>
                      <input
                        type="text"
                        className="ij-input mono"
                        placeholder="/api/v1"
                        value={editingDecrypt.pathPattern}
                        onChange={(e) =>
                          setEditingDecrypt({ ...editingDecrypt, pathPattern: e.target.value })
                        }
                      />
                    </label>
                  </div>

                  {editingDecrypt.preset === "envelope" && (() => {
                    const env = editingDecrypt.envelope ?? DEFAULT_ENVELOPE;
                    return (
                      <>
                        <div className="proxy-rule-grid">
                          <div className="proxy-field-label">
                            <span>{t.proxyDecryptReqFieldLabel}</span>
                            <div className="proxy-field-combo">
                              <select
                                className="ij-input"
                                aria-label={`${t.proxyDecryptReqFieldLabel} (source)`}
                                value={env.reqSource}
                                onChange={(e) =>
                                  patchEnvelope({
                                    reqSource: e.target.value as ProxyDecryptEnvelope["reqSource"],
                                  })
                                }
                              >
                                <option value="auto">auto</option>
                                <option value="form">form</option>
                                <option value="json">json</option>
                                <option value="body">body</option>
                              </select>
                              <input
                                type="text"
                                className="ij-input mono"
                                aria-label={t.proxyDecryptReqFieldLabel}
                                placeholder="postData, data"
                                disabled={env.reqSource === "body"}
                                value={env.reqField}
                                onChange={(e) => patchEnvelope({ reqField: e.target.value })}
                              />
                            </div>
                          </div>
                          <div className="proxy-field-label">
                            <span>{t.proxyDecryptResFieldLabel}</span>
                            <div className="proxy-field-combo">
                              <select
                                className="ij-input"
                                aria-label={`${t.proxyDecryptResFieldLabel} (source)`}
                                value={env.resSource}
                                onChange={(e) =>
                                  patchEnvelope({
                                    resSource: e.target.value as ProxyDecryptEnvelope["resSource"],
                                  })
                                }
                              >
                                <option value="json">json</option>
                                <option value="body">body</option>
                              </select>
                              <input
                                type="text"
                                className="ij-input mono"
                                aria-label={t.proxyDecryptResFieldLabel}
                                placeholder="result.payload, payload"
                                disabled={env.resSource === "body"}
                                value={env.resField}
                                onChange={(e) => patchEnvelope({ resField: e.target.value })}
                              />
                            </div>
                          </div>
                        </div>

                        <label className="proxy-field-label">
                          <span>{t.proxyDecryptAlgoLabel}</span>
                          <select
                            className="ij-input"
                            value={env.algorithm}
                            onChange={(e) =>
                              patchEnvelope({
                                algorithm: e.target.value as ProxyDecryptEnvelope["algorithm"],
                              })
                            }
                          >
                            <option value="aes_gcm">AES-GCM</option>
                            <option value="aes_ecb">AES-ECB</option>
                          </select>
                        </label>

                        <details className="proxy-advanced-details">
                          <summary>{t.proxyDecryptAdvancedTitle}</summary>
                          <div className="proxy-advanced-grid">
                            <div className="proxy-rule-grid">
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptAlgoFieldLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="ver"
                                  value={env.algorithmField}
                                  onChange={(e) =>
                                    patchEnvelope({ algorithmField: e.target.value })
                                  }
                                />
                              </label>
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptAlgoMapLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="3=aes_gcm, 2=aes_ecb"
                                  value={algoMapDraft}
                                  onChange={(e) => setAlgoMapDraft(e.target.value)}
                                />
                              </label>
                            </div>
                            <label className="proxy-field-label">
                              <span>{t.proxyDecryptCompressHdrLabel}</span>
                              <input
                                type="text"
                                className="ij-input mono"
                                placeholder="x-content-compress"
                                value={env.resCompressHeader}
                                onChange={(e) =>
                                  patchEnvelope({ resCompressHeader: e.target.value })
                                }
                              />
                            </label>
                            <div className="proxy-rule-grid">
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptSignFieldLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="sign"
                                  value={env.resSignField}
                                  onChange={(e) =>
                                    patchEnvelope({ resSignField: e.target.value })
                                  }
                                />
                              </label>
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptSignTplLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="payload={{payload}}||t={{t}}||{{key}}"
                                  value={env.resSignTemplate}
                                  onChange={(e) =>
                                    patchEnvelope({ resSignTemplate: e.target.value })
                                  }
                                />
                              </label>
                            </div>
                            <div className="proxy-rule-grid">
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptBatchArrayLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="items"
                                  value={env.batchArrayField}
                                  onChange={(e) =>
                                    patchEnvelope({ batchArrayField: e.target.value })
                                  }
                                />
                              </label>
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptBatchIdLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="id"
                                  value={env.batchIdField}
                                  onChange={(e) =>
                                    patchEnvelope({ batchIdField: e.target.value })
                                  }
                                />
                              </label>
                            </div>
                            <div className="proxy-rule-grid">
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptBatchCipherLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="params"
                                  value={env.batchCipherField}
                                  onChange={(e) =>
                                    patchEnvelope({ batchCipherField: e.target.value })
                                  }
                                />
                              </label>
                              <label className="proxy-field-label">
                                <span>{t.proxyDecryptBatchAlgoLabel}</span>
                                <input
                                  type="text"
                                  className="ij-input mono"
                                  placeholder="ver"
                                  value={env.batchAlgorithmField}
                                  onChange={(e) =>
                                    patchEnvelope({ batchAlgorithmField: e.target.value })
                                  }
                                />
                              </label>
                            </div>
                            <label className="proxy-field-label">
                              <span>{t.proxyDecryptLabelFieldsLabel}</span>
                              <input
                                type="text"
                                className="ij-input mono"
                                placeholder="api, a, v"
                                value={env.labelFields ?? ""}
                                onChange={(e) =>
                                  patchEnvelope({ labelFields: e.target.value })
                                }
                              />
                            </label>
                          </div>
                        </details>
                      </>
                    );
                  })()}

                  <label className="proxy-field-label">
                    <span>{t.proxyDecryptKeySourceLabel}</span>
                    <select
                      className="ij-input"
                      value={editingDecrypt.keySource}
                      onChange={(e) =>
                        setEditingDecrypt({
                          ...editingDecrypt,
                          keySource: e.target.value as ProxyDecryptRule["keySource"],
                        })
                      }
                    >
                      <option value="header">{t.proxyDecryptKeySourceHeader}</option>
                      <option value="static">{t.proxyDecryptKeySourceStatic}</option>
                    </select>
                  </label>

                  {editingDecrypt.keySource === "header" ? (
                    <>
                      <label className="proxy-field-label">
                        <span>{t.proxyDecryptHeaderNameLabel}</span>
                        <input
                          type="text"
                          className="ij-input mono"
                          value={editingDecrypt.headerName}
                          onChange={(e) =>
                            setEditingDecrypt({ ...editingDecrypt, headerName: e.target.value })
                          }
                        />
                      </label>
                      <div className="proxy-rule-checks">
                        <label className="proxy-check-label">
                          <input
                            type="checkbox"
                            checked={editingDecrypt.stripHeader}
                            onChange={(e) =>
                              setEditingDecrypt({
                                ...editingDecrypt,
                                stripHeader: e.target.checked,
                              })
                            }
                          />
                          <span>{t.proxyDecryptStripHeaderLabel}</span>
                        </label>
                      </div>
                    </>
                  ) : (
                    <div className="proxy-field-label">
                      <label htmlFor="proxy-decrypt-static-key">
                        {t.proxyDecryptStaticKeyLabel}
                      </label>
                      <div className="proxy-key-input-row">
                        <input
                          id="proxy-decrypt-static-key"
                          type={showStaticKey ? "text" : "password"}
                          className="ij-input mono"
                          style={{ flex: 1 }}
                          autoComplete="off"
                          value={editingDecrypt.staticKey}
                          onChange={(e) =>
                            setEditingDecrypt({ ...editingDecrypt, staticKey: e.target.value })
                          }
                        />
                        <button
                          type="button"
                          className="icon-btn"
                          title={
                            showStaticKey
                              ? t.proxyDecryptHideKeyTip
                              : t.proxyDecryptShowKeyTip
                          }
                          aria-label={
                            showStaticKey
                              ? t.proxyDecryptHideKeyTip
                              : t.proxyDecryptShowKeyTip
                          }
                          onClick={() => setShowStaticKey((v) => !v)}
                        >
                          {showStaticKey ? (
                            <EyeOff size={13} strokeWidth={1.5} aria-hidden="true" />
                          ) : (
                            <Eye size={13} strokeWidth={1.5} aria-hidden="true" />
                          )}
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="proxy-rule-editor-actions">
                    <button
                      type="button"
                      className="ij-btn"
                      onClick={() => {
                        setEditingDecrypt(null);
                        setShowStaticKey(false);
                      }}
                    >
                      {t.close}
                    </button>
                    <button
                      type="button"
                      className="ij-btn primary"
                      disabled={
                        !editingDecrypt.hostPattern.trim() ||
                        (editingDecrypt.keySource === "static" &&
                          !editingDecrypt.staticKey.trim()) ||
                        (editingDecrypt.preset === "envelope" &&
                          (() => {
                            const env = editingDecrypt.envelope ?? DEFAULT_ENVELOPE;
                            const noReq = env.reqSource !== "body" && !env.reqField.trim();
                            const noRes = env.resSource !== "body" && !env.resField.trim();
                            return noReq && noRes;
                          })())
                      }
                      onClick={() => void handleSaveDecrypt()}
                    >
                      {t.proxyRuleSaveBtn}
                    </button>
                  </div>
                </div>
              )}

              {debugConfig.decryptRules.length === 0 ? (
                <div className="proxy-muted proxy-empty-small">{t.proxyDecryptEmpty}</div>
              ) : (
                <div className="proxy-rule-list">
                  {debugConfig.decryptRules.map((r) => (
                    <div key={r.id} className="proxy-rule-item">
                      <input
                        type="checkbox"
                        checked={r.enabled}
                        aria-label={r.name || r.hostPattern}
                        onChange={() => handleToggleDecrypt(r.id)}
                      />
                      <span className="tw-badge mono accent">
                        {r.preset === "envelope"
                          ? "ENV"
                          : r.preset === "aes_gcm"
                            ? "GCM"
                            : "ECB"}
                      </span>
                      <button
                        type="button"
                        className="proxy-rule-item-main"
                        onClick={() => startEditingDecrypt(r)}
                      >
                        <span className="proxy-rule-name">{r.name || r.hostPattern}</span>
                        <span className="proxy-muted mono proxy-rule-pat">
                          {r.hostPattern}
                          {r.pathPattern ? r.pathPattern : ""} ·{" "}
                          {r.keySource === "header" ? r.headerName : "STATIC"}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={t.proxyRuleDeleteBtn}
                        onClick={() => handleDeleteDecrypt(r.id)}
                      >
                        <Trash2 size={12} strokeWidth={1.5} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={onClose}>
            {t.close}
          </button>
        </div>
      </div>
    </div>
  );
};
