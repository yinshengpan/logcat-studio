/**
 * @file 主窗口全局业务模态弹窗容器组件
 * 收敛懒加载错误边界（`ModalErrorBoundary`）及视图格式、包名别名、设置、Wi-Fi ADB、
 * 截图预览、JSON/R8 堆栈还原、使用指南与版本更新确认弹窗。
 */
import React, { Component, lazy, Suspense, type ReactNode } from "react";
import { formatBackendError } from "../utils/errorMessages";
import { openExternalUrl, type AdbSource, type IosBackendStatus } from "../api/tauri";
import type { I18nMessages } from "../i18n";
import type {
  AppSettings,
  DeviceInfo,
  FoldRule,
  FormattingOptions,
  HighlightRule,
  JadxStatus,
  PackageAliases,
  PaneState,
  ShortcutActionId,
} from "../types";
import type { UpdateCheckResult } from "../utils/updateCheck";
import { ConfirmModal } from "./modals/ConfirmModal";
import type { SettingsSectionId } from "./modals/SettingsModal";
import type { GuideToolWindowId } from "./modals/GuideModal";

const SettingsModal = lazy(() =>
  import("./modals/SettingsModal").then((m) => ({ default: m.SettingsModal }))
);
const GuideModal = lazy(() =>
  import("./modals/GuideModal").then((m) => ({ default: m.GuideModal }))
);
const PackageAliasesModal = lazy(() =>
  import("./modals/PackageAliasesModal").then((m) => ({ default: m.PackageAliasesModal }))
);
const WifiAdbModal = lazy(() =>
  import("./modals/WifiAdbModal").then((m) => ({ default: m.WifiAdbModal }))
);
const ModifyViewsModal = lazy(() =>
  import("./modals/ModifyViewsModal").then((m) => ({ default: m.ModifyViewsModal }))
);
const ScreenshotModal = lazy(() =>
  import("./modals/ScreenshotModal").then((m) => ({ default: m.ScreenshotModal }))
);
const JsonViewerModal = lazy(() =>
  import("./modals/JsonViewerModal").then((m) => ({ default: m.JsonViewerModal }))
);

/** 懒加载弹窗局部错误边界：任一弹窗 chunk 异常或渲染错误时安全收起并提示，避免击穿整站 */
export class ModalErrorBoundary extends Component<
  { children: ReactNode; onError: (msg: string) => void },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error.message || String(error));
    // 下一拍自动复位，确保用户下次仍可重新打开弹窗
    window.setTimeout(() => this.setState({ hasError: false }), 0);
  }
  render() {
    return this.state.hasError ? null : this.props.children;
  }
}

export interface AppModalsProps {
  t: I18nMessages;
  resolvedLang: "zh" | "en";
  resolvedKeymap: Record<ShortcutActionId, string>;
  modifyViewsPaneId: string | null;
  panes: Record<string, PaneState>;
  showAliasesModal: boolean;
  aliases: PackageAliases;
  aliasesActiveDevice: DeviceInfo | undefined;
  seenPackages: string[];
  showSettingsModal: boolean;
  settings: AppSettings;
  foldRules: FoldRule[];
  highlightRules: HighlightRule[];
  adbPathResolved: string | null;
  adbSourceResolved: AdbSource | null;
  iosBackendStatus?: IosBackendStatus | null;
  /** 当前宿主机是否具备使用 iOS 功能的平台权限（非管理员 Windows 为 false）。 */
  iosSupported?: boolean;
  jadxStatus: JadxStatus | null;
  onRedetectJadx?: () => void;
  configImportRevision: number;
  settingsInitialSection: SettingsSectionId;
  showWifiModal: boolean;
  devices: DeviceInfo[];
  screenshotData: { dataUrl: string; model: string } | null;
  jsonModal: { text: string; title?: string } | null;
  retraceModalText: string | null;
  showGuideModal: boolean;
  updateInfo: UpdateCheckResult | null;
  onModalBoundaryError: (msg: string) => void;
  onApplyModifyViews: (formatting: FormattingOptions) => void;
  onCloseModifyViews: () => void;
  onSaveAliases: (aliases: PackageAliases) => void;
  onApplyAliasFilter: (aliasKey: string) => void;
  onCloseAliases: () => void;
  onSaveSettings: React.Dispatch<React.SetStateAction<AppSettings>>;
  onSaveFoldRules: React.Dispatch<React.SetStateAction<FoldRule[]>>;
  onSaveHighlightRules: React.Dispatch<React.SetStateAction<HighlightRule[]>>;
  onExportConfig: () => Promise<void>;
  onImportConfig: () => Promise<void>;
  onExportDiagnostics: () => Promise<void>;
  onCloseSettings: () => void;
  onRefreshDevices: () => Promise<DeviceInfo[]> | void;
  onSelectWifiDevice: (serial: string) => void;
  onCloseWifi: () => void;
  onCloseScreenshot: () => void;
  onCloseJson: () => void;
  onCloseRetrace: () => void;
  onOpenKeymapFromGuide: () => void;
  onOpenSettingsFromGuide?: (section: SettingsSectionId) => void;
  onOpenAliasesFromGuide?: () => void;
  onApplyQueryFromGuide?: (expr: string) => void;
  onOpenToolWindowFromGuide?: (tool: GuideToolWindowId) => void;
  onCloseGuide: () => void;
  onClearUpdateInfo: () => void;
  showAppToast: (msg: string, ms?: number) => void;
}

/**
 * 渲染主窗口所有业务模态弹窗与版本更新确认对话框。
 */
export const AppModals: React.FC<AppModalsProps> = ({
  t,
  resolvedLang,
  resolvedKeymap,
  modifyViewsPaneId,
  panes,
  showAliasesModal,
  aliases,
  aliasesActiveDevice,
  seenPackages,
  showSettingsModal,
  settings,
  foldRules,
  highlightRules,
  adbPathResolved,
  adbSourceResolved,
  iosBackendStatus = null,
  iosSupported = true,
  jadxStatus,
  onRedetectJadx,
  configImportRevision,
  settingsInitialSection,
  showWifiModal,
  devices,
  screenshotData,
  jsonModal,
  retraceModalText,
  showGuideModal,
  updateInfo,
  onModalBoundaryError,
  onApplyModifyViews,
  onCloseModifyViews,
  onSaveAliases,
  onApplyAliasFilter,
  onCloseAliases,
  onSaveSettings,
  onSaveFoldRules,
  onSaveHighlightRules,
  onExportConfig,
  onImportConfig,
  onExportDiagnostics,
  onCloseSettings,
  onRefreshDevices,
  onSelectWifiDevice,
  onCloseWifi,
  onCloseScreenshot,
  onCloseJson,
  onCloseRetrace,
  onOpenKeymapFromGuide,
  onOpenSettingsFromGuide,
  onOpenAliasesFromGuide,
  onApplyQueryFromGuide,
  onOpenToolWindowFromGuide,
  onCloseGuide,
  onClearUpdateInfo,
  showAppToast,
}) => (
  <>
    <ModalErrorBoundary onError={onModalBoundaryError}>
      <Suspense fallback={null}>
        {modifyViewsPaneId && panes[modifyViewsPaneId] && (
          <ModifyViewsModal
            t={t}
            formatting={panes[modifyViewsPaneId].formatting}
            onApply={onApplyModifyViews}
            onClose={onCloseModifyViews}
          />
        )}

        {showAliasesModal && (
          <PackageAliasesModal
            t={t}
            aliases={aliases}
            activeDevice={aliasesActiveDevice}
            seenPackages={seenPackages}
            onSave={onSaveAliases}
            onApplyAliasFilter={onApplyAliasFilter}
            onClose={onCloseAliases}
          />
        )}

        {showSettingsModal && (
          <SettingsModal
            t={t}
            settings={settings}
            foldRules={foldRules}
            highlightRules={highlightRules}
            adbPathResolved={adbPathResolved}
            adbSourceResolved={adbSourceResolved}
            iosBackendStatus={iosBackendStatus}
            iosSupported={iosSupported}
            jadxStatus={jadxStatus}
            onRedetectJadx={onRedetectJadx}
            importRevision={configImportRevision}
            onSaveSettings={onSaveSettings}
            onSaveFoldRules={onSaveFoldRules}
            onSaveHighlightRules={onSaveHighlightRules}
            onExportConfig={onExportConfig}
            onImportConfig={onImportConfig}
            onExportDiagnostics={onExportDiagnostics}
            initialSection={settingsInitialSection}
            onClose={onCloseSettings}
          />
        )}

        {showWifiModal && (
          <WifiAdbModal
            t={t}
            devices={devices}
            onRefreshDevices={onRefreshDevices}
            onSelectDevice={onSelectWifiDevice}
            onClose={onCloseWifi}
          />
        )}

        {screenshotData && (
          <ScreenshotModal
            t={t}
            dataUrl={screenshotData.dataUrl}
            deviceModel={screenshotData.model}
            onClose={onCloseScreenshot}
          />
        )}

        {jsonModal && (
          <JsonViewerModal
            t={t}
            jsonText={jsonModal.text}
            title={jsonModal.title}
            onClose={onCloseJson}
          />
        )}

        {retraceModalText !== null && (
          <JsonViewerModal
            t={t}
            jsonText={retraceModalText}
            title={t.retraceModalTitle}
            enableStackLinks
            externalEditorCmd={settings.externalEditorCmd}
            projectRoot={settings.projectRoot || ""}
            onToast={showAppToast}
            onClose={onCloseRetrace}
          />
        )}

        {showGuideModal && (
          <GuideModal
            t={t}
            lang={resolvedLang}
            keymap={resolvedKeymap}
            iosSupported={iosSupported}
            onOpenKeymapSettings={onOpenKeymapFromGuide}
            onOpenSettingsSection={onOpenSettingsFromGuide}
            onOpenAliases={onOpenAliasesFromGuide}
            onApplyQuery={onApplyQueryFromGuide}
            onOpenToolWindow={onOpenToolWindowFromGuide}
            onClose={onCloseGuide}
          />
        )}
      </Suspense>
    </ModalErrorBoundary>

    {updateInfo && (
      <ConfirmModal
        title={t.updateAvailableTitle}
        message={t.updateAvailableMessage(updateInfo.latest, updateInfo.current)}
        confirmLabel={t.updateOpenPage}
        cancelLabel={t.updateLater}
        onConfirm={() => {
          void openExternalUrl(updateInfo.url).catch((e) =>
            showAppToast(t.toastActionFailed(formatBackendError(e, t)), 4000)
          );
          onClearUpdateInfo();
        }}
        onCancel={onClearUpdateInfo}
      />
    )}
  </>
);
