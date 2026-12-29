/**
 * @file 包名别名映射管理弹窗组件。
 * 用于创建、删除自定义包名别名（默认仅预置 `mine`），并绑定具体的包名或通配符表达式；
 * 支持从在线设备实时拉取已安装应用包名，并与当前日志中出现过的包名合并去重后供快捷勾选。
 */
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { getInstalledPackages } from "../../api/tauri";
import { Plus, RefreshCw, Trash2, X } from "lucide-react";
import { DeviceInfo, PackageAliases } from "../../types";
import { I18nMessages } from "../../i18n";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { isValidAliasName } from "../../utils/aliases";
import { IS_MAC } from "../../utils/hostPlatform";
import { ConfirmModal } from "./ConfirmModal";

/** PackageAliasesModal 组件的入参定义。 */
interface PackageAliasesModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前全局保存的包名别名映射表。 */
  aliases: PackageAliases;
  /** 当前活动窗格关联的设备信息（用于判断是否可查询已安装包名）。 */
  activeDevice?: DeviceInfo;
  /** 当前日志缓冲区中已观测到出现过的所有包名列表。 */
  seenPackages: string[];
  /** 保存别名映射表的回调函数。 */
  onSave: (next: PackageAliases) => void;
  /** 保存并立即将指定别名填入当前窗格筛选框的回调函数。 */
  onApplyAliasFilter: (aliasKey: string) => void;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 包名别名配置与管理弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.aliases 当前别名映射配置
 * @param props.activeDevice 当前选中设备
 * @param props.seenPackages 日志中出现过的包名列表
 * @param props.onSave 保存配置回调
 * @param props.onApplyAliasFilter 保存并应用别名筛选回调
 * @param props.onClose 关闭弹窗回调
 */
export const PackageAliasesModal: React.FC<PackageAliasesModalProps> = React.memo(({
  t,
  aliases,
  activeDevice,
  seenPackages,
  onSave,
  onApplyAliasFilter,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  // 深拷贝别名配置作为本地草稿，并确保内置保留别名 `mine` 始终存在
  const [draft, setDraft] = useState<PackageAliases>(() => {
    const copy: PackageAliases = { mine: [], ...aliases };
    return Object.fromEntries(Object.entries(copy).map(([k, v]) => [k, [...v]]));
  });
  const baselineJson = useRef(JSON.stringify(draft));
  const isDirty = JSON.stringify(draft) !== baselineJson.current;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const requestClose = useCallback(() => {
    if (isDirtyRef.current) {
      setConfirmDiscardOpen(true);
    } else {
      onClose();
    }
  }, [onClose]);
  useFocusTrap(cardRef, true, { onEscape: requestClose });
  // 当前正在编辑的别名键名
  const [selectedAlias, setSelectedAlias] = useState<string>(
    Object.keys(aliases)[0] || "mine"
  );
  // 新增别名输入框文本
  const [newAliasName, setNewAliasName] = useState("");
  // 新增别名保留键/非法名提示
  const [aliasError, setAliasError] = useState<string | null>(null);
  // 手动添加包名/通配符输入框文本
  const [manualPkgInput, setManualPkgInput] = useState("");
  // 通过 ADB 从在线设备获取的已安装包名列表
  const [devicePackages, setDevicePackages] = useState<string[]>([]);
  // 候选包名列表搜索关键字与分页上限
  const [pkgSearch, setPkgSearch] = useState("");
  const [visiblePkgLimit, setVisiblePkgLimit] = useState(120);
  // 是否正在请求设备已安装包名列表
  const [loadingPkgs, setLoadingPkgs] = useState(false);
  const manualPkgInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    manualPkgInputRef.current?.focus();
  }, []);

  useEffect(() => {
    setVisiblePkgLimit(120);
  }, [pkgSearch]);

  // 仅当设备在线且非离线导入文件时，调用 Rust 后端 `pm list packages` 获取完整包名列表
  const pkgReqSeqRef = useRef(0);
  const loadDevicePackages = useCallback(async () => {
    const seq = ++pkgReqSeqRef.current;
    if (!activeDevice || activeDevice.isOfflineFile || activeDevice.state !== "device") {
      setDevicePackages([]);
      setLoadingPkgs(false);
      return;
    }
    setLoadingPkgs(true);
    try {
      const pkgs = await getInstalledPackages(activeDevice.serial);
      if (seq === pkgReqSeqRef.current) setDevicePackages(pkgs);
    } catch {
      // 获取失败时静默回退，仅展示日志中已出现过的包名列表 (seenPackages)
      if (seq === pkgReqSeqRef.current) setDevicePackages([]);
    } finally {
      if (seq === pkgReqSeqRef.current) setLoadingPkgs(false);
    }
  }, [activeDevice]);

  useEffect(() => {
    loadDevicePackages();
    return () => {
      pkgReqSeqRef.current += 1;
    };
  }, [loadDevicePackages]);

  // 合并日志观测包名与设备已安装包名并按字典序去重排序
  const allKnownPackages = Array.from(
    new Set([...seenPackages, ...devicePackages])
  ).sort();
  const filteredPackages = allKnownPackages.filter((p) =>
    p.toLowerCase().includes(pkgSearch.trim().toLowerCase())
  );

  const currentTargets =
    Object.prototype.hasOwnProperty.call(draft, selectedAlias) &&
    Array.isArray(draft[selectedAlias])
      ? draft[selectedAlias]
      : [];

  // 在当前选中别名的目标列表中添加或移除指定包名
  const togglePackageInSelected = (pkg: string) => {
    setDraft((prev) => {
      const list =
        Object.prototype.hasOwnProperty.call(prev, selectedAlias) &&
        Array.isArray(prev[selectedAlias])
          ? prev[selectedAlias]
          : [];
      const exists = list.includes(pkg);
      return {
        ...prev,
        [selectedAlias]: exists ? list.filter((x) => x !== pkg) : [...list, pkg],
      };
    });
  };

  // 清洗别名标识并拒绝原型保留键（避免 `draft["toString"]` 命中函数对象导致渲染崩溃）
  const addNewAlias = () => {
    const clean = newAliasName.trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!clean) return;
    if (!isValidAliasName(clean)) {
      setAliasError(t.aliasErrReserved(clean));
      return;
    }
    setAliasError(null);
    const existingKey = Object.keys(draft).find(
      (k) => k.toLowerCase() === clean.toLowerCase()
    );
    if (existingKey) {
      setSelectedAlias(existingKey);
      setNewAliasName("");
      return;
    }
    setDraft((prev) => ({ ...prev, [clean]: [] }));
    setSelectedAlias(clean);
    setNewAliasName("");
  };

  const buildCommitDraft = (): PackageAliases => {
    const pending = manualPkgInput.trim();
    if (!pending) return draft;
    const list =
      Object.prototype.hasOwnProperty.call(draft, selectedAlias) &&
      Array.isArray(draft[selectedAlias])
        ? draft[selectedAlias]
        : [];
    if (list.includes(pending)) return draft;
    return {
      ...draft,
      [selectedAlias]: [...list, pending],
    };
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card wide"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
          if (mod && e.key === "Enter") {
            e.preventDefault();
            onSave(buildCommitDraft());
            onClose();
          }
        }}
      >
        <div className="modal-header">
          <span id={titleId}>{t.aliasesModalTitle}</span>
          <button
            type="button"
            className="icon-btn"
            title={t.close}
            aria-label={t.close}
            onClick={requestClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body" style={{ gap: 10 }}>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            {t.aliasesModalDesc}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "210px minmax(0, 1fr)", gap: 12, minHeight: 330 }}>
            {/* 左侧别名列表面板 */}
            <div
              style={{
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
                minWidth: 0,
              }}
            >
              <div
                style={{
                  padding: "6px 8px",
                  borderBottom: "1px solid var(--border-subtle)",
                  display: "flex",
                  gap: 4,
                }}
              >
                <input
                  className="ij-input"
                  style={{ flex: 1, minWidth: 0, height: 24 }}
                  placeholder={t.newAliasPlaceholder}
                  value={newAliasName}
                  onChange={(e) => {
                    setNewAliasName(e.target.value);
                    if (aliasError) setAliasError(null);
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229
                    ) {
                      addNewAlias();
                    }
                  }}
                />
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 24, padding: "0 8px" }}
                  aria-label={t.add}
                  onClick={addNewAlias}
                >
                  <Plus size={13} />
                </button>
              </div>
              {aliasError && (
                <div
                  role="alert"
                  style={{
                    padding: "4px 8px",
                    fontSize: 11,
                    color: "var(--marker-error)",
                    borderBottom: "1px solid var(--border-subtle)",
                  }}
                >
                  {aliasError}
                </div>
              )}

              <div role="listbox" style={{ flex: 1, overflowY: "auto", padding: 4 }}>
                {Object.entries(draft).map(([key, targets]) => (
                  <div
                    key={key}
                    className={`popup-item ${selectedAlias === key ? "highlighted" : ""}`}
                    style={{ padding: 0 }}
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={selectedAlias === key}
                      onClick={() => setSelectedAlias(key)}
                      style={{
                        flex: 1,
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        background: "transparent",
                        border: "none",
                        color: "inherit",
                        padding: "5px 8px",
                        cursor: "pointer",
                        textAlign: "left",
                        font: "inherit",
                      }}
                    >
                      <span className="mono" style={{ fontWeight: 600 }}>
                        package:{key}
                      </span>
                      <span style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                        {targets.length === 0 ? t.unbound : t.pkgCount(targets.length)}
                      </span>
                    </button>
                    {key !== "mine" && (
                      <button
                        type="button"
                        className="icon-btn"
                        title={t.removeTip}
                        aria-label={t.removeTip}
                        onClick={(e) => {
                          e.stopPropagation();
                          setDraft((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                          });
                          if (selectedAlias === key) setSelectedAlias("mine");
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            {/* 右侧包名映射配置面板 */}
            <div
              style={{
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                padding: 10,
                display: "flex",
                flexDirection: "column",
                gap: 8,
                overflow: "hidden",
                minWidth: 0,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontWeight: 600 }}>
                  {t.mappedPkgsFor} <code className="mono">package:{selectedAlias}</code>
                </span>
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 24, fontSize: 11.5 }}
                  onClick={() => {
                    onSave(buildCommitDraft());
                    onApplyAliasFilter(selectedAlias);
                    onClose();
                  }}
                >
                  {t.saveAndApply}
                </button>
              </div>

              {/* 手动输入包名或通配符 */}
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  ref={manualPkgInputRef}
                  className="ij-input mono"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder={t.addPkgPlaceholder}
                  value={manualPkgInput}
                  onChange={(e) => setManualPkgInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "Enter" &&
                      !e.nativeEvent.isComposing &&
                      e.keyCode !== 229 &&
                      manualPkgInput.trim()
                    ) {
                      const val = manualPkgInput.trim();
                      if (!currentTargets.includes(val)) togglePackageInSelected(val);
                      setManualPkgInput("");
                    }
                  }}
                />
                <button
                  type="button"
                  className="ij-btn"
                  onClick={() => {
                    const val = manualPkgInput.trim();
                    if (val && !currentTargets.includes(val)) {
                      togglePackageInSelected(val);
                    }
                    setManualPkgInput("");
                  }}
                >
                  {t.add}
                </button>
              </div>

              {/* 当前别名已绑定的包名标签（点击 X 可解绑） */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {currentTargets.length === 0 ? (
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {t.noPkgBoundYet}
                  </span>
                ) : (
                  currentTargets.map((pkg) => (
                    <span
                      key={pkg}
                      className="mono"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "2px 8px",
                        borderRadius: 4,
                        background: "var(--accent-soft)",
                        color: "var(--accent)",
                        fontSize: 11.5,
                        maxWidth: "100%",
                      }}
                    >
                      <span
                        title={pkg}
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          minWidth: 0,
                        }}
                      >
                        {pkg}
                      </span>
                      <button
                        type="button"
                        className="alias-unbind-btn"
                        title={t.removeTip}
                        aria-label={`${t.removeTip} ${pkg}`}
                        onClick={() => togglePackageInSelected(pkg)}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    </span>
                  ))
                )}
              </div>

              <div className="popup-divider" />

              {/* 搜索并勾选设备已安装或日志中出现过的包名 */}
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  className="ij-input"
                  style={{ flex: 1, minWidth: 0, height: 24 }}
                  placeholder={t.searchDevicePkgs}
                  value={pkgSearch}
                  onChange={(e) => setPkgSearch(e.target.value)}
                />
                <button
                  className="ij-btn"
                  style={{ height: 24 }}
                  disabled={
                    loadingPkgs ||
                    !activeDevice ||
                    activeDevice.isOfflineFile ||
                    activeDevice.state !== "device"
                  }
                  onClick={loadDevicePackages}
                >
                  <RefreshCw size={12} />
                  {loadingPkgs ? t.loading : t.refresh}
                </button>
              </div>

              <div style={{ flex: 1, overflowY: "auto", maxHeight: 170 }}>
                {filteredPackages.slice(0, visiblePkgLimit).map((pkg) => {
                  const checked = currentTargets.includes(pkg);
                  return (
                    <label
                      key={pkg}
                      className="popup-item"
                      style={{ justifyContent: "flex-start", gap: 8, minWidth: 0 }}
                    >
                      <input
                        type="checkbox"
                        style={{ flexShrink: 0 }}
                        checked={checked}
                        onChange={() => togglePackageInSelected(pkg)}
                      />
                      <span
                        className="mono"
                        title={pkg}
                        style={{
                          fontSize: 11.5,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        {pkg}
                      </span>
                    </label>
                  );
                })}
                {filteredPackages.length > visiblePkgLimit && (
                  <button
                    type="button"
                    className="ij-btn"
                    style={{ width: "100%", height: 24, marginTop: 4, fontSize: 11 }}
                    onClick={() => setVisiblePkgLimit((n) => n + 200)}
                  >
                    {t.aliasesShowMore(filteredPackages.length - visiblePkgLimit)}
                  </button>
                )}
                {filteredPackages.length === 0 && (
                  <div style={{ padding: 8, color: "var(--text-muted)", fontSize: 12 }}>
                    {t.noMatchingPkgs}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="ij-btn" onClick={requestClose}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="ij-btn primary"
            onClick={() => {
              onSave(buildCommitDraft());
              onClose();
            }}
          >
            {t.saveAliases}
          </button>
        </div>
      </div>
      {confirmDiscardOpen && (
        <ConfirmModal
          danger
          title={t.unsavedDiscardTitle}
          message={t.unsavedDiscardMsg}
          confirmLabel={t.unsavedDiscardConfirm}
          cancelLabel={t.unsavedStayBtn}
          onConfirm={() => {
            setConfirmDiscardOpen(false);
            onClose();
          }}
          onCancel={() => setConfirmDiscardOpen(false)}
        />
      )}
    </div>
  );
});

PackageAliasesModal.displayName = "PackageAliasesModal";
