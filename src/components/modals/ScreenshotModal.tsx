/**
 * @file 设备截屏预览与导出弹窗组件。
 * 展示通过 ADB 抓取的设备屏幕 PNG（Base64 Data URL），支持一键复制到系统剪贴板或另存为 PNG 文件。
 */
import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { copyBase64PngToClipboard, saveBase64Png } from "../../api/tauri";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Copy, Download, X } from "lucide-react";
import { I18nMessages } from "../../i18n";
import { isTopMostModal, useFocusTrap } from "../../hooks/useFocusTrap";
import { IS_MAC } from "../../utils/hostPlatform";

/** ScreenshotModal 组件的入参定义。 */
interface ScreenshotModalProps {
  /** 国际化文案字典对象。 */
  t: I18nMessages;
  /** 设备截屏的 Base64 PNG Data URL 字符串。 */
  dataUrl: string;
  /** 当前截屏来源设备的型号名称，用于标题展示。 */
  deviceModel: string;
  /** 关闭弹窗的回调函数。 */
  onClose: () => void;
}

/**
 * 设备截屏预览与保存弹窗组件。
 * @param props 组件属性
 * @param props.t 国际化文案对象
 * @param props.dataUrl 截屏图片的 Base64 Data URL
 * @param props.deviceModel 设备型号显示名称
 * @param props.onClose 关闭弹窗回调
 */
export const ScreenshotModal: React.FC<ScreenshotModalProps> = ({
  t,
  dataUrl,
  deviceModel,
  onClose,
}) => {
  const titleId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const backdropPressRef = useRef(false);
  useFocusTrap(cardRef, true, { onEscape: onClose });
  // 操作结果提示文本与错误标识（区分强调色成功与错误色失败）
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null);

  // 调用 Rust 后端将 Base64 PNG 解码并写入系统原生剪贴板，绕过 WebView 剪贴板权限与图片格式限制
  const copyImage = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await copyBase64PngToClipboard(dataUrl);
      setNotice({ text: t.copiedImageNotice, isError: false });
    } catch (e) {
      setNotice({ text: String(e), isError: true });
    } finally {
      setBusy(false);
    }
  }, [busy, dataUrl, t.copiedImageNotice]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!isTopMostModal(cardRef.current)) return;
      const mod = IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
        if (window.getSelection()?.toString()) return;
        e.preventDefault();
        void copyImage();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [copyImage]);

  // 打开系统原生保存对话框并由后端写入 PNG 文件
  const savePng = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const path = await saveDialog({
        defaultPath: `screenshot-${Date.now()}.png`,
        filters: [{ name: "PNG Image", extensions: ["png"] }],
      });
      if (path) {
        await saveBase64Png(dataUrl, path);
        setNotice({ text: t.savedPngNotice, isError: false });
      }
    } catch (e) {
      setNotice({ text: String(e), isError: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        backdropPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (backdropPressRef.current && e.target === e.currentTarget) onClose();
        backdropPressRef.current = false;
      }}
    >
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal-card"
        style={{ width: 520 }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* 弹窗标题栏 */}
        <div className="modal-header">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span id={titleId}>{t.screenshotTitle(deviceModel)}</span>
            {imgDims && (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)", fontWeight: 400 }}>
                {imgDims.w}×{imgDims.h}
              </span>
            )}
          </div>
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
        {/* 截屏预览画布与操作状态提示 */}
        <div className="modal-body" style={{ alignItems: "center" }}>
          <img
            src={dataUrl}
            alt={t.screenshotAlt}
            onLoad={(e) => {
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
              if (w > 0 && h > 0) setImgDims({ w, h });
            }}
            style={{
              maxHeight: "62vh",
              maxWidth: "100%",
              borderRadius: 6,
              border: "1px solid var(--border-subtle)",
            }}
          />
          {notice && (
            <span
              role={notice.isError ? "alert" : "status"}
              style={{
                color: notice.isError ? "var(--marker-error)" : "var(--accent)",
                fontSize: 12,
              }}
            >
              {notice.text}
            </span>
          )}
        </div>
        {/* 底部操作区：复制到剪贴板、保存 PNG */}
        <div className="modal-footer">
          <button type="button" className="ij-btn" disabled={busy} onClick={copyImage}>
            <Copy size={13} aria-hidden="true" /> {t.copyClipboard}
          </button>
          <button type="button" className="ij-btn primary" disabled={busy} onClick={savePng}>
            <Download size={13} aria-hidden="true" /> {t.savePng}
          </button>
        </div>
      </div>
    </div>
  );
};
