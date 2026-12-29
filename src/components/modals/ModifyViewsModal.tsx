/**
 * @file 日志视图列格式自定义弹窗组件。
 * 允许用户切换 Standard/Compact 预设，或自定义时间戳、PID/TID、Tag、包名列的显示状态、列宽与重复折叠行为，并提供实时单行预览。
 */
import React, { useCallback, useId, useRef, useState } from "react";
import { X } from "lucide-react";
import { FormattingOptions, STANDARD_FORMATTING, COMPACT_FORMATTING } from "../../types";
import { I18nMessages } from "../../i18n";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { IS_MAC } from "../../utils/hostPlatform";
import { ConfirmModal } from "./ConfirmModal";

/** ModifyViewsModal 组件的入参定义。 */
interface ModifyViewsModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 当前窗格生效的格式化配置选项。 */
  formatting: FormattingOptions;
  /** 点击确认后回传更新后的格式化配置。 */
  onApply: (fmt: FormattingOptions) => void;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 自定义日志列显示与格式化视图弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.formatting 当前格式化配置
 * @param props.onApply 应用配置的回调
 * @param props.onClose 关闭弹窗的回调
 */
export const ModifyViewsModal: React.FC<ModifyViewsModalProps> = React.memo(({
  t,
  formatting,
  onApply,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  // 在本地维护一份草稿副本，避免未点确定前直接污染主视图状态
  const [draft, setDraft] = useState<FormattingOptions>({ ...formatting });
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

  // 手动调整任意细项时自动将 preset 标记为 custom，使顶部预设按钮取消高亮
  const update = (patch: Partial<FormattingOptions>) => {
    setDraft((prev) => ({ ...prev, ...patch, preset: "custom" }));
  };

  const commitAndClose = () => {
    onApply({
      ...draft,
      tagWidth: Math.max(8, Math.min(60, Number(draft.tagWidth) || 23)),
      packageWidth: Math.max(10, Math.min(80, Number(draft.packageWidth) || 32)),
    });
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
          if (mod && e.key === "Enter") {
            e.preventDefault();
            commitAndClose();
          }
        }}
      >
        <div className="modal-header">
          <span id={titleId}>{t.modifyViewsTitle}</span>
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

        <div className="modal-body">
          {/* 预设模式快速切换（切换时保留用户当前的 softWrap 自动换行设置） */}
          <div style={{ display: "flex", gap: 8 }}>
            <button
              type="button"
              className={`ij-btn ${draft.preset === "standard" ? "primary" : ""}`}
              onClick={() =>
                setDraft({
                  ...STANDARD_FORMATTING,
                  softWrap: draft.softWrap,
                })
              }
            >
              {t.standardView}
            </button>
            <button
              type="button"
              className={`ij-btn ${draft.preset === "compact" ? "primary" : ""}`}
              onClick={() =>
                setDraft({
                  ...COMPACT_FORMATTING,
                  softWrap: draft.softWrap,
                })
              }
            >
              {t.compactView}
            </button>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: 12,
              padding: 12,
              border: "1px solid var(--border-subtle)",
              borderRadius: 6,
            }}
          >
            {/* 时间戳列配置 */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showTimestamp}
                  onChange={(e) => update({ showTimestamp: e.target.checked })}
                />
                {t.timestamp}
              </label>
              <select
                className="ij-select"
                disabled={!draft.showTimestamp}
                value={draft.timestampFormat}
                onChange={(e) =>
                  update({ timestampFormat: e.target.value as "datetime" | "time" })
                }
              >
                <option value="datetime">{t.tsDateTime}</option>
                <option value="time">{t.tsTimeOnly}</option>
              </select>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  checked={Boolean(draft.showDeltaTime)}
                  onChange={(e) => update({ showDeltaTime: e.target.checked })}
                />
                {t.showDeltaTimeLabel}
              </label>
            </div>

            {/* 进程与线程 ID 列配置 */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showPid}
                  onChange={(e) => update({ showPid: e.target.checked })}
                />
                {t.processIds}
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showPid}
                  checked={draft.showTid}
                  onChange={(e) => update({ showTid: e.target.checked })}
                />
                {t.showTid}
              </label>
            </div>

            {/* Tag 列配置（含字符列宽限制与连续重复 Tag 隐藏） */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showTag}
                  onChange={(e) => update({ showTag: e.target.checked })}
                />
                {t.tagsLabel}
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 18 }}>
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>{t.widthLabel}</span>
                <input
                  type="number"
                  min={8}
                  max={60}
                  className="ij-input"
                  style={{ width: 70 }}
                  disabled={!draft.showTag}
                  value={draft.tagWidth || ""}
                  onChange={(e) =>
                    update({ tagWidth: e.target.value === "" ? 0 : Number(e.target.value) })
                  }
                  onBlur={(e) =>
                    update({ tagWidth: Math.max(8, Math.min(60, Number(e.target.value) || 23)) })
                  }
                />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showTag}
                  checked={draft.showRepeatedTags}
                  onChange={(e) => update({ showRepeatedTags: e.target.checked })}
                />
                {t.showRepeatedTags}
              </label>
            </div>

            {/* 包名列配置（含字符列宽限制与连续重复包名隐藏） */}
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={draft.showPackage}
                  onChange={(e) => update({ showPackage: e.target.checked })}
                />
                {t.pkgNameLabel}
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: 8, paddingLeft: 18 }}>
                <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>{t.widthLabel}</span>
                <input
                  type="number"
                  min={10}
                  max={80}
                  className="ij-input"
                  style={{ width: 70 }}
                  disabled={!draft.showPackage}
                  value={draft.packageWidth || ""}
                  onChange={(e) =>
                    update({
                      packageWidth: e.target.value === "" ? 0 : Number(e.target.value),
                    })
                  }
                  onBlur={(e) =>
                    update({
                      packageWidth: Math.max(10, Math.min(80, Number(e.target.value) || 32)),
                    })
                  }
                />
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 18 }}>
                <input
                  type="checkbox"
                  disabled={!draft.showPackage}
                  checked={draft.showRepeatedPackages}
                  onChange={(e) => update({ showRepeatedPackages: e.target.checked })}
                />
                {t.showRepeatedPkgs}
              </label>
            </div>
          </div>

          {/* 实时格式预览区 */}
          <div>
            <div style={{ fontSize: 11.5, color: "var(--text-secondary)", marginBottom: 4 }}>
              {t.previewLabel}
            </div>
            <div
              className="mono"
              style={{
                padding: "8px 10px",
                background: "var(--bg-editor)",
                border: "1px solid var(--border-subtle)",
                borderRadius: 6,
                fontSize: 12,
                overflowX: "auto",
                whiteSpace: "pre",
                lineHeight: 1.55,
              }}
            >
              {(() => {
                const tagW = Math.max(8, Math.min(60, Number(draft.tagWidth) || 23));
                const pkgW = Math.max(10, Math.min(80, Number(draft.packageWidth) || 32));
                const samples = [
                  {
                    dt: "2026-12-18 14:20:05.128",
                    tm: "14:20:05.128",
                    delta: "        —",
                    tag: "MainActivity",
                    pkg: "com.example.app.eu",
                    lvl: "I",
                    msg: "User signed in successfully",
                    sameTag: false,
                    samePkg: false,
                  },
                  {
                    dt: "2026-12-18 14:20:05.140",
                    tm: "14:20:05.140",
                    delta: "   +12 ms",
                    tag: "MainActivity",
                    pkg: "com.example.app.eu",
                    lvl: "D",
                    msg: "Loading dashboard preferences",
                    sameTag: true,
                    samePkg: true,
                  },
                  {
                    dt: "2026-12-18 14:20:05.188",
                    tm: "14:20:05.188",
                    delta: "   +48 ms",
                    tag: "OkHttp",
                    pkg: "com.example.app.eu",
                    lvl: "I",
                    msg: "GET /api/v1/profile 200 OK",
                    sameTag: false,
                    samePkg: true,
                  },
                ];
                return samples
                  .map((s) =>
                    [
                      draft.showTimestamp ? (draft.timestampFormat === "datetime" ? s.dt : s.tm) : null,
                      draft.showDeltaTime ? s.delta : null,
                      draft.showPid ? (draft.showTid ? "14820-14820" : "14820") : null,
                      draft.showTag
                        ? (s.sameTag && !draft.showRepeatedTags ? "" : s.tag)
                            .padEnd(tagW)
                            .slice(0, tagW)
                        : null,
                      draft.showPackage
                        ? (s.samePkg && !draft.showRepeatedPackages ? "" : s.pkg)
                            .padEnd(pkgW)
                            .slice(0, pkgW)
                        : null,
                      s.lvl,
                      s.msg,
                    ]
                      .filter((part) => part !== null)
                      .join("  ")
                  )
                  .join("\n");
              })()}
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
            onClick={commitAndClose}
          >
            {t.ok}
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

ModifyViewsModal.displayName = "ModifyViewsModal";
