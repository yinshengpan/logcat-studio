/**
 * @file APK `AndroidManifest.xml` 主从式检查器视图（ApkManifestTab）
 * 采用 IntelliJ IDEA New UI Master-Detail 布局：
 * - 顶部单条统一工具栏：全局跨分区搜索（支持 `Esc` 清空）、上下文快捷筛选药丸、复制当前列表/摘要与「查看原始 XML」；
 * - 左侧固定导航栏（基础概览 / 声明权限 / 包可见性 / 元数据 / 特性与依赖库）与底部关键标记摘要；
 * - 右侧单一滚动视口展示粘性表头数据表，消除嵌套滚动条与反复展开/收起；支持行选中、双击与键盘导航复制。
 */
import React, { useMemo, useState } from "react";
import {
  ChevronRight,
  Copy,
  Cpu,
  FileCode2,
  Info,
  Link2,
  Search,
  ShieldAlert,
  Tag,
  X,
} from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkManifestSummary, ApkSigningInfo } from "../../types";
import { IS_MAC } from "../../utils/hostPlatform";

type ManifestSection = "overview" | "permissions" | "queries" | "metadata" | "features";
type QueryKindFilter = "all" | "package" | "intent" | "provider";
type MetaScopeFilter = "all" | "application" | "component";
type FeatureKindFilter = "all" | "feature" | "library";

/** 将元数据作用域（如 `provider: androidx.startup.InitializationProvider`）拆分为短标签与简短组件名。 */
function parseMetaScope(raw: string): { kind: string; shortTarget: string | null } {
  const trimmed = raw.trim();
  const sepIdx = trimmed.indexOf(":");
  if (sepIdx <= 0) {
    return { kind: trimmed || "application", shortTarget: null };
  }
  const kind = trimmed.slice(0, sepIdx).trim();
  const target = trimmed.slice(sepIdx + 1).trim();
  if (!target) {
    return { kind: kind || "application", shortTarget: null };
  }
  const shortTarget = target.split(/[./]/).filter(Boolean).pop() || target;
  return { kind: kind || "application", shortTarget };
}

interface FeatureOrLibRow {
  key: string;
  kindGroup: "feature" | "library";
  kindLabel: string;
  name: string;
  required: boolean;
}

/** 常见危险权限与特殊授权权限集合（仅做直观风险标识，不影响权限实际声明）。 */
const SENSITIVE_PERMISSIONS = new Set<string>([
  "android.permission.CAMERA",
  "android.permission.RECORD_AUDIO",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_COARSE_LOCATION",
  "android.permission.ACCESS_BACKGROUND_LOCATION",
  "android.permission.READ_CONTACTS",
  "android.permission.WRITE_CONTACTS",
  "android.permission.READ_CALL_LOG",
  "android.permission.READ_SMS",
  "android.permission.SEND_SMS",
  "android.permission.RECEIVE_SMS",
  "android.permission.READ_PHONE_STATE",
  "android.permission.CALL_PHONE",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.MANAGE_EXTERNAL_STORAGE",
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.SYSTEM_ALERT_WINDOW",
  "android.permission.REQUEST_INSTALL_PACKAGES",
  "android.permission.QUERY_ALL_PACKAGES",
  "android.permission.BODY_SENSORS",
  "android.permission.ACTIVITY_RECOGNITION",
]);

export interface ApkManifestTabProps {
  manifest: ApkManifestSummary | null;
  signing: ApkSigningInfo;
  isArchive: boolean;
  onOpenRawManifest?: () => void;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** IDEA New UI 主从式 Manifest 检查器组件。 */
export const ApkManifestTab: React.FC<ApkManifestTabProps> = ({
  manifest,
  signing,
  isArchive,
  onOpenRawManifest,
  onCopy,
  t,
}) => {
  const [section, setSection] = useState<ManifestSection>("overview");
  const [search, setSearch] = useState("");
  const [permSensitiveOnly, setPermSensitiveOnly] = useState(false);
  const [queryKind, setQueryKind] = useState<QueryKindFilter>("all");
  const [metaScope, setMetaScope] = useState<MetaScopeFilter>("all");
  const [featureKind, setFeatureKind] = useState<FeatureKindFilter>("all");
  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);

  const q = search.trim().toLowerCase();

  const totalSensitiveCount = useMemo(
    () => (manifest?.permissions ?? []).filter((p) => SENSITIVE_PERMISSIONS.has(p)).length,
    [manifest?.permissions]
  );

  const matchedPermissions = useMemo(() => {
    const all = manifest?.permissions ?? [];
    if (!q) return all;
    return all.filter((p) => p.toLowerCase().includes(q));
  }, [manifest?.permissions, q]);

  const visiblePermissions = useMemo(
    () =>
      permSensitiveOnly
        ? matchedPermissions.filter((p) => SENSITIVE_PERMISSIONS.has(p))
        : matchedPermissions,
    [matchedPermissions, permSensitiveOnly]
  );

  const queryKindsPresent = useMemo(() => {
    const set = new Set<string>();
    for (const item of manifest?.queries ?? []) set.add(item.kind);
    return set;
  }, [manifest?.queries]);

  const matchedQueries = useMemo(() => {
    const all = manifest?.queries ?? [];
    if (!q) return all;
    return all.filter(
      (item) =>
        item.kind.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        (item.detail?.toLowerCase().includes(q) ?? false)
    );
  }, [manifest?.queries, q]);

  const visibleQueries = useMemo(
    () =>
      queryKind === "all"
        ? matchedQueries
        : matchedQueries.filter((item) => item.kind === queryKind),
    [matchedQueries, queryKind]
  );

  const hasComponentMeta = useMemo(
    () => (manifest?.metaData ?? []).some((m) => m.scope !== "application"),
    [manifest?.metaData]
  );

  const matchedMeta = useMemo(() => {
    const all = manifest?.metaData ?? [];
    if (!q) return all;
    return all.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        item.scope.toLowerCase().includes(q)
    );
  }, [manifest?.metaData, q]);

  const visibleMeta = useMemo(() => {
    if (metaScope === "all") return matchedMeta;
    if (metaScope === "application") {
      return matchedMeta.filter((m) => m.scope === "application");
    }
    return matchedMeta.filter((m) => m.scope !== "application");
  }, [matchedMeta, metaScope]);

  const allFeatureRows = useMemo<FeatureOrLibRow[]>(() => {
    if (!manifest) return [];
    const feats = manifest.usesFeatures.map((f, idx) => ({
      key: `feat-${f.name}-${idx}`,
      kindGroup: "feature" as const,
      kindLabel: "feature",
      name: f.name,
      required: f.required !== false,
    }));
    const libs = manifest.usesLibraries.map((l, idx) => ({
      key: `lib-${l.name}-${idx}`,
      kindGroup: "library" as const,
      kindLabel: l.native ? t.apkManifestLibNative : t.apkManifestLibJava,
      name: l.name,
      required: l.required !== false,
    }));
    return [...feats, ...libs];
  }, [manifest, t.apkManifestLibJava, t.apkManifestLibNative]);

  const matchedFeatures = useMemo(() => {
    if (!q) return allFeatureRows;
    return allFeatureRows.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.kindLabel.toLowerCase().includes(q)
    );
  }, [allFeatureRows, q]);

  const visibleFeatures = useMemo(
    () =>
      featureKind === "all"
        ? matchedFeatures
        : matchedFeatures.filter((r) => r.kindGroup === featureKind),
    [matchedFeatures, featureKind]
  );

  if (!manifest) {
    return (
      <div className="apka-tab-scroll">
        <div className="apka-empty-inline">{t.apkManifestMissing}</div>
      </div>
    );
  }

  const sigLabels = [
    signing.v1 ? "v1" : null,
    signing.v2 ? "v2" : null,
    signing.v3 ? "v3" : null,
    signing.v31 ? "v3.1" : null,
    signing.v4 ? "v4" : null,
  ].filter(Boolean) as string[];
  const sigText = sigLabels.length > 0 ? sigLabels.join(" + ") : t.apkSigningUnsigned;

  const extractLibsText =
    manifest.extractNativeLibs === null
      ? t.apkManifestDefault
      : String(manifest.extractNativeLibs);

  const switchSection = (next: ManifestSection) => {
    setSection(next);
    setSelectedRowKey(null);
  };

  // 在「基础概览」下输入全局搜索时，自动跳到首个有命中的声明分区
  const handleSearchChange = (value: string) => {
    setSearch(value);
    setSelectedRowKey(null);
    const trimmed = value.trim().toLowerCase();
    if (!trimmed || section !== "overview") return;
    if (manifest.permissions.some((p) => p.toLowerCase().includes(trimmed))) {
      setSection("permissions");
    } else if (
      manifest.queries.some(
        (item) =>
          item.kind.toLowerCase().includes(trimmed) ||
          item.value.toLowerCase().includes(trimmed) ||
          (item.detail?.toLowerCase().includes(trimmed) ?? false)
      )
    ) {
      setSection("queries");
    } else if (
      manifest.metaData.some(
        (m) =>
          m.name.toLowerCase().includes(trimmed) ||
          m.value.toLowerCase().includes(trimmed) ||
          m.scope.toLowerCase().includes(trimmed)
      )
    ) {
      setSection("metadata");
    } else if (
      allFeatureRows.some(
        (r) =>
          r.name.toLowerCase().includes(trimmed) ||
          r.kindLabel.toLowerCase().includes(trimmed)
      )
    ) {
      setSection("features");
    }
  };

  const handleCopyAction = () => {
    if (section === "overview") {
      const lines = [
        `app=${manifest.applicationLabel ?? "—"}`,
        `package=${manifest.packageName ?? "—"}`,
        `version=${manifest.versionName ?? "—"} (${manifest.versionCode ?? "—"})`,
        `sdk=${manifest.minSdk ?? "—"} / ${manifest.targetSdk ?? "—"} / ${manifest.compileSdk ?? "—"}`,
        `components=Activity:${manifest.activityCount} Service:${manifest.serviceCount} Receiver:${manifest.receiverCount} Provider:${manifest.providerCount}`,
        `extractNativeLibs=${extractLibsText}`,
        `debuggable=${String(Boolean(manifest.debuggable))}`,
        ...(isArchive ? [`signing=${sigText}`] : []),
      ];
      onCopy(lines.join("\n"));
      return;
    }
    if (section === "permissions") {
      onCopy(visiblePermissions.join("\n"));
      return;
    }
    if (section === "queries") {
      onCopy(
        visibleQueries
          .map((item) =>
            item.detail ? `${item.kind}: ${item.value} (${item.detail})` : `${item.kind}: ${item.value}`
          )
          .join("\n")
      );
      return;
    }
    if (section === "metadata") {
      onCopy(visibleMeta.map((m) => `${m.name}=${m.value}`).join("\n"));
      return;
    }
    onCopy(visibleFeatures.map((r) => `${r.kindLabel}: ${r.name}`).join("\n"));
  };

  const canCopyCurrent =
    section === "overview" ||
    (section === "permissions" && visiblePermissions.length > 0) ||
    (section === "queries" && visibleQueries.length > 0) ||
    (section === "metadata" && visibleMeta.length > 0) ||
    (section === "features" && visibleFeatures.length > 0);

  const handleTableKeyDown = (
    e: React.KeyboardEvent<HTMLDivElement>,
    rows: Array<{ key: string; copyText: string }>
  ) => {
    if (rows.length === 0) return;
    const curIdx = rows.findIndex((r) => r.key === selectedRowKey);
    const scrollToKey = (key: string) => {
      const container = e.currentTarget;
      requestAnimationFrame(() => {
        const el = container.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`);
        el?.scrollIntoView({ block: "nearest" });
      });
    };
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const nextIdx = curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + 1);
      const nextKey = rows[nextIdx].key;
      setSelectedRowKey(nextKey);
      scrollToKey(nextKey);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prevIdx = curIdx < 0 ? 0 : Math.max(0, curIdx - 1);
      const prevKey = rows[prevIdx].key;
      setSelectedRowKey(prevKey);
      scrollToKey(prevKey);
    } else if (
      (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
      !e.altKey &&
      e.key.toLowerCase() === "c" &&
      curIdx >= 0
    ) {
      const sel = window.getSelection()?.toString();
      if (!sel) {
        e.preventDefault();
        onCopy(rows[curIdx].copyText);
      }
    }
  };

  const formatCount = (matched: number, total: number) =>
    q ? `${matched}/${total}` : String(total);

  const navItems: Array<{
    id: ManifestSection;
    label: string;
    icon: React.ReactNode;
    count?: string;
    subCount?: string;
    subWarn?: boolean;
  }> = [
    {
      id: "overview",
      label: t.apkManifestNavOverview,
      icon: <Info size={13} strokeWidth={1.6} aria-hidden="true" />,
    },
    {
      id: "permissions",
      label: t.apkManifestNavPerms,
      icon: <ShieldAlert size={13} strokeWidth={1.6} aria-hidden="true" />,
      count: formatCount(matchedPermissions.length, manifest.permissions.length),
      subCount: totalSensitiveCount > 0 ? `${totalSensitiveCount}!` : undefined,
      subWarn: totalSensitiveCount > 0,
    },
    {
      id: "queries",
      label: t.apkManifestNavQueries,
      icon: <Link2 size={13} strokeWidth={1.6} aria-hidden="true" />,
      count: formatCount(matchedQueries.length, manifest.queries.length),
    },
    {
      id: "metadata",
      label: t.apkManifestNavMeta,
      icon: <Tag size={13} strokeWidth={1.6} aria-hidden="true" />,
      count: formatCount(matchedMeta.length, manifest.metaData.length),
    },
    {
      id: "features",
      label: t.apkManifestNavFeatures,
      icon: <Cpu size={13} strokeWidth={1.6} aria-hidden="true" />,
      count: formatCount(matchedFeatures.length, allFeatureRows.length),
    },
  ];

  const permKeyRows = visiblePermissions.map((p) => ({ key: p, copyText: p }));
  const queryKeyRows = visibleQueries.map((item, idx) => ({
    key: `${item.kind}-${item.value}-${idx}`,
    copyText: item.detail ? `${item.kind}: ${item.value} (${item.detail})` : item.value,
  }));
  const metaKeyRows = visibleMeta.map((item, idx) => ({
    key: `${item.scope}-${item.name}-${idx}`,
    copyText: `${item.name}=${item.value}`,
  }));
  const featKeyRows = visibleFeatures.map((r) => ({ key: r.key, copyText: r.name }));

  const hasBothFeatAndLib =
    manifest.usesFeatures.length > 0 && manifest.usesLibraries.length > 0;

  return (
    <div className="apka-mf-root">
      {/* 顶部统一 IDEA 工具栏 */}
      <div className="apka-subtoolbar apka-mf-toolbar">
        <div className="tw-search-wrap" style={{ width: 280 }}>
          <Search size={12} className="tw-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="ij-input tw-search-input"
            style={{ height: 24, fontSize: 11.5 }}
            placeholder={t.apkManifestSearchAll}
            aria-label={t.apkManifestSearchAll}
            value={search}
            onChange={(e) => handleSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape" && search) {
                e.stopPropagation();
                setSearch("");
              }
            }}
          />
          {search && (
            <button
              type="button"
              className="tw-search-clear"
              aria-label={t.close}
              onClick={() => setSearch("")}
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>

        {/* 当前分区上下文快捷筛选药丸 */}
        {section === "permissions" && totalSensitiveCount > 0 && (
          <div className="apka-pill-group">
            <button
              type="button"
              className={`crash-filter-tab ${!permSensitiveOnly ? "active" : ""}`}
              onClick={() => {
                setPermSensitiveOnly(false);
                setSelectedRowKey(null);
              }}
            >
              {t.apkManifestFilterAll}
            </button>
            <button
              type="button"
              className={`crash-filter-tab ${permSensitiveOnly ? "active" : ""}`}
              onClick={() => {
                setPermSensitiveOnly(true);
                setSelectedRowKey(null);
              }}
            >
              {t.apkManifestFilterSensitiveOnly(totalSensitiveCount)}
            </button>
          </div>
        )}

        {section === "queries" && queryKindsPresent.size > 1 && (
          <div className="apka-pill-group">
            {(["all", "package", "intent", "provider"] as QueryKindFilter[])
              .filter((k) => k === "all" || queryKindsPresent.has(k))
              .map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`crash-filter-tab ${queryKind === k ? "active" : ""}`}
                  onClick={() => {
                    setQueryKind(k);
                    setSelectedRowKey(null);
                  }}
                >
                  {k === "all" ? t.apkManifestFilterAll : k}
                </button>
              ))}
          </div>
        )}

        {section === "metadata" && hasComponentMeta && (
          <div className="apka-pill-group">
            {(
              [
                ["all", t.apkManifestFilterAll],
                ["application", t.apkManifestFilterScopeApp],
                ["component", t.apkManifestFilterScopeComp],
              ] as Array<[MetaScopeFilter, string]>
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`crash-filter-tab ${metaScope === k ? "active" : ""}`}
                onClick={() => {
                  setMetaScope(k);
                  setSelectedRowKey(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {section === "features" && hasBothFeatAndLib && (
          <div className="apka-pill-group">
            {(
              [
                ["all", t.apkManifestFilterAll],
                ["feature", t.apkManifestFilterFeatOnly],
                ["library", t.apkManifestFilterLibOnly],
              ] as Array<[FeatureKindFilter, string]>
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`crash-filter-tab ${featureKind === k ? "active" : ""}`}
                onClick={() => {
                  setFeatureKind(k);
                  setSelectedRowKey(null);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        <div className="apka-mf-toolbar-right">
          {canCopyCurrent && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 24, fontSize: 11 }}
              onClick={handleCopyAction}
            >
              <Copy size={11} aria-hidden="true" />
              <span>
                {section === "overview" ? t.apkManifestCopySummary : t.apkManifestCopyVisible}
              </span>
            </button>
          )}
          {onOpenRawManifest && (
            <button
              type="button"
              className="ij-btn"
              style={{ height: 24, fontSize: 11 }}
              onClick={onOpenRawManifest}
            >
              <FileCode2 size={12} aria-hidden="true" />
              <span>{t.apkManifestOpenRawXml}</span>
            </button>
          )}
        </div>
      </div>

      {/* 主从分栏 */}
      <div className="apka-mf-split">
        <aside className="apka-mf-nav">
          <div
            className="apka-mf-tablist"
            role="tablist"
            aria-orientation="vertical"
            aria-label={t.apkTabManifest}
          >
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={section === item.id}
                className={`apka-mf-nav-item ${section === item.id ? "is-active" : ""}`}
                onClick={() => switchSection(item.id)}
              >
                {item.icon}
                <span className="apka-mf-nav-label">{item.label}</span>
                {item.subCount && (
                  <span className={`apka-mf-nav-count mono ${item.subWarn ? "is-warn" : ""}`}>
                    {item.subCount}
                  </span>
                )}
                {item.count !== undefined && (
                  <span className="apka-mf-nav-count mono">{item.count}</span>
                )}
              </button>
            ))}
          </div>

          <div className="apka-mf-nav-footer mono">
            <div className="apka-mf-nav-kv">
              <span>SDK</span>
              <span>
                {manifest.minSdk ?? "—"} / {manifest.targetSdk ?? "—"}
              </span>
            </div>
            {isArchive && (
              <div className="apka-mf-nav-kv">
                <span>{t.apkManifestSigning}</span>
                <span>{sigText}</span>
              </div>
            )}
            <div className="apka-mf-nav-kv">
              <span>extractLibs</span>
              <span
                className={
                  manifest.extractNativeLibs === false ? "apka-color-ok" : undefined
                }
              >
                {extractLibsText}
              </span>
            </div>
            {manifest.debuggable && (
              <div className="apka-mf-nav-kv">
                <span>debuggable</span>
                <span className="tw-badge warn mono">true</span>
              </div>
            )}
          </div>
        </aside>

        {/* 右侧单一滚动内容面 */}
        <div className="apka-mf-content" role="tabpanel">
          {section === "overview" && (
            <div className="apka-mf-overview">
              <div className="apka-mf-overview-head">
                <div className="apka-mf-identity">
                  <div className="apka-mf-app-name">{manifest.applicationLabel || "—"}</div>
                  <div className="apka-mf-pkg-row mono">
                    <span>{manifest.packageName || "—"}</span>
                    {manifest.packageName && (
                      <button
                        type="button"
                        className="icon-btn"
                        style={{ width: 18, height: 18 }}
                        aria-label={t.apkCopyCodeBtn}
                        title={t.apkCopyCodeBtn}
                        onClick={() => onCopy(manifest.packageName!)}
                      >
                        <Copy size={11} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
                <span className="apka-mf-version-pill mono">
                  {manifest.versionName ?? "—"} ({manifest.versionCode ?? "—"})
                </span>
              </div>

              <section className="apka-mf-section">
                <div className="apka-mf-sec-title">{t.apkManifestSecIdentity}</div>
                <table className="apka-mf-prop-table">
                  <tbody>
                    <tr>
                      <th>{t.apkManifestSdk}</th>
                      <td className="mono">
                        {manifest.minSdk ?? "—"} / {manifest.targetSdk ?? "—"} /{" "}
                        {manifest.compileSdk ?? "—"}
                      </td>
                    </tr>
                    <tr>
                      <th>extractNativeLibs</th>
                      <td>
                        <span
                          className={`tw-badge mono ${
                            manifest.extractNativeLibs === false ? "ok" : "muted"
                          }`}
                        >
                          {extractLibsText}
                        </span>
                      </td>
                    </tr>
                    <tr>
                      <th>debuggable</th>
                      <td>
                        <span
                          className={`tw-badge mono ${manifest.debuggable ? "warn" : "muted"}`}
                        >
                          {manifest.debuggable === null
                            ? t.apkManifestDefault
                            : String(manifest.debuggable)}
                        </span>
                      </td>
                    </tr>
                    {isArchive && (
                      <tr>
                        <th>{t.apkManifestSigning}</th>
                        <td>
                          <div className="apka-mf-inline-chips">
                            <span className="tw-badge muted mono">{sigText}</span>
                          </div>
                        </td>
                      </tr>
                    )}
                    {isArchive && signing.certFiles.length > 0 && (
                      <tr>
                        <th>{t.apkManifestCerts}</th>
                        <td className="mono">{signing.certFiles.join(", ")}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </section>

              <section className="apka-mf-section">
                <div className="apka-mf-sec-title">{t.apkManifestComponents}</div>
                <div className="apka-mf-comp-strip">
                  <div className="apka-mf-comp-cell">
                    <span className="apka-mf-comp-label">Activity</span>
                    <span className="apka-mf-comp-val mono">{manifest.activityCount}</span>
                  </div>
                  <div className="apka-mf-comp-cell">
                    <span className="apka-mf-comp-label">Service</span>
                    <span className="apka-mf-comp-val mono">{manifest.serviceCount}</span>
                  </div>
                  <div className="apka-mf-comp-cell">
                    <span className="apka-mf-comp-label">Receiver</span>
                    <span className="apka-mf-comp-val mono">{manifest.receiverCount}</span>
                  </div>
                  <div className="apka-mf-comp-cell">
                    <span className="apka-mf-comp-label">Provider</span>
                    <span className="apka-mf-comp-val mono">{manifest.providerCount}</span>
                  </div>
                </div>
              </section>

              <section className="apka-mf-section">
                <div className="apka-mf-sec-title">{t.apkManifestSecDeclarations}</div>
                <div className="apka-mf-jump-list">
                  <button
                    type="button"
                    className="apka-mf-jump-row"
                    onClick={() => switchSection("permissions")}
                  >
                    <ShieldAlert size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span className="apka-mf-jump-title">{t.apkManifestNavPerms}</span>
                    {totalSensitiveCount > 0 && (
                      <span className="tw-badge warn mono">
                        {t.apkManifestSensitiveCount(totalSensitiveCount)}
                      </span>
                    )}
                    <span className="tw-badge muted mono">{manifest.permissions.length}</span>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="apka-mf-jump-row"
                    onClick={() => switchSection("queries")}
                  >
                    <Link2 size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span className="apka-mf-jump-title">{t.apkManifestNavQueries}</span>
                    <span className="tw-badge muted mono">{manifest.queries.length}</span>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="apka-mf-jump-row"
                    onClick={() => switchSection("metadata")}
                  >
                    <Tag size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span className="apka-mf-jump-title">{t.apkManifestNavMeta}</span>
                    <span className="tw-badge muted mono">{manifest.metaData.length}</span>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="apka-mf-jump-row"
                    onClick={() => switchSection("features")}
                  >
                    <Cpu size={13} strokeWidth={1.6} aria-hidden="true" />
                    <span className="apka-mf-jump-title">{t.apkManifestNavFeatures}</span>
                    <span className="tw-badge muted mono">{allFeatureRows.length}</span>
                    <ChevronRight size={13} aria-hidden="true" />
                  </button>
                </div>
              </section>
            </div>
          )}

          {section === "permissions" && (
            <div
              className="apka-mf-table"
              tabIndex={0}
              onKeyDown={(e) => handleTableKeyDown(e, permKeyRows)}
            >
              <div className="apka-mf-thead apka-mf-grid-perm mono">
                <span className="apka-mf-idx">#</span>
                <span>{t.apkManifestColPermission}</span>
                <span>{t.apkManifestColLevel}</span>
                <span />
              </div>
              {visiblePermissions.length === 0 ? (
                <div className="apka-mf-empty">{t.apkManifestPermEmpty}</div>
              ) : (
                visiblePermissions.map((perm, idx) => {
                  const isStd = perm.startsWith("android.permission.");
                  const prefix = isStd ? "android.permission." : "";
                  const shortName = isStd ? perm.slice(prefix.length) : perm;
                  const isSensitive = SENSITIVE_PERMISSIONS.has(perm);
                  return (
                    <div
                      key={perm}
                      data-row-key={perm}
                      className={`apka-mf-row apka-mf-grid-perm mono ${
                        selectedRowKey === perm ? "is-selected" : ""
                      }`}
                      onClick={() => setSelectedRowKey(perm)}
                      onDoubleClick={() => onCopy(perm)}
                    >
                      <span className="apka-mf-idx">{idx + 1}</span>
                      <span className="apka-mf-cell">
                        {prefix && <span className="apka-mf-prefix">{prefix}</span>}
                        <span>{shortName}</span>
                      </span>
                      <span>
                        {isSensitive ? (
                          <span className="tw-badge warn">{t.apkManifestPermSensitive}</span>
                        ) : (
                          <span className="apka-mf-prefix">—</span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="icon-btn apka-mf-copy-btn"
                        title={t.apkManifestPermCopyOne}
                        aria-label={t.apkManifestPermCopyOne}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCopy(perm);
                        }}
                      >
                        <Copy size={11} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {section === "queries" && (
            <div
              className="apka-mf-table"
              tabIndex={0}
              onKeyDown={(e) => handleTableKeyDown(e, queryKeyRows)}
            >
              <div className="apka-mf-thead apka-mf-grid-query mono">
                <span className="apka-mf-idx">#</span>
                <span>{t.apkManifestColKind}</span>
                <span>{t.apkManifestColTarget}</span>
                <span>{t.apkManifestColDetail}</span>
                <span />
              </div>
              {visibleQueries.length === 0 ? (
                <div className="apka-mf-empty">{t.apkManifestQueriesEmpty}</div>
              ) : (
                visibleQueries.map((item, idx) => {
                  const rowKey = `${item.kind}-${item.value}-${idx}`;
                  const copyStr = item.detail
                    ? `${item.kind}: ${item.value} (${item.detail})`
                    : item.value;
                  return (
                    <div
                      key={rowKey}
                      data-row-key={rowKey}
                      className={`apka-mf-row apka-mf-grid-query mono ${
                        selectedRowKey === rowKey ? "is-selected" : ""
                      }`}
                      onClick={() => setSelectedRowKey(rowKey)}
                      onDoubleClick={() => onCopy(copyStr)}
                    >
                      <span className="apka-mf-idx">{idx + 1}</span>
                      <span>
                        <span className="tw-badge muted mono">{item.kind}</span>
                      </span>
                      <span className="apka-mf-cell">{item.value}</span>
                      <span className="apka-mf-cell is-muted">{item.detail || "—"}</span>
                      <button
                        type="button"
                        className="icon-btn apka-mf-copy-btn"
                        title={t.apkManifestQueryCopyOne}
                        aria-label={t.apkManifestQueryCopyOne}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCopy(copyStr);
                        }}
                      >
                        <Copy size={11} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {section === "metadata" && (
            <div
              className="apka-mf-table"
              tabIndex={0}
              onKeyDown={(e) => handleTableKeyDown(e, metaKeyRows)}
            >
              <div className="apka-mf-thead apka-mf-grid-meta mono">
                <span className="apka-mf-idx">#</span>
                <span>{t.apkManifestColName}</span>
                <span>{t.apkManifestColScope}</span>
                <span>{t.apkManifestColValue}</span>
                <span />
              </div>
              {visibleMeta.length === 0 ? (
                <div className="apka-mf-empty">{t.apkManifestMetaDataEmpty}</div>
              ) : (
                visibleMeta.map((item, idx) => {
                  const rowKey = `${item.scope}-${item.name}-${idx}`;
                  const copyStr = `${item.name}=${item.value}`;
                  const scopeInfo = parseMetaScope(item.scope);
                  return (
                    <div
                      key={rowKey}
                      data-row-key={rowKey}
                      className={`apka-mf-row apka-mf-grid-meta mono ${
                        selectedRowKey === rowKey ? "is-selected" : ""
                      }`}
                      onClick={() => setSelectedRowKey(rowKey)}
                      onDoubleClick={() => onCopy(copyStr)}
                    >
                      <span className="apka-mf-idx">{idx + 1}</span>
                      <span className="apka-mf-cell is-key">{item.name}</span>
                      <span
                        className="apka-mf-cell apka-mf-cell-scope is-muted"
                        title={scopeInfo.shortTarget ? item.scope : undefined}
                      >
                        <span className="tw-badge muted mono apka-mf-scope-badge">
                          {scopeInfo.kind}
                        </span>
                        {scopeInfo.shortTarget && (
                          <span className="apka-mf-scope-target">{scopeInfo.shortTarget}</span>
                        )}
                      </span>
                      <span className="apka-mf-cell">{item.value || "—"}</span>
                      <button
                        type="button"
                        className="icon-btn apka-mf-copy-btn"
                        title={t.apkManifestMetaCopyOne}
                        aria-label={t.apkManifestMetaCopyOne}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCopy(copyStr);
                        }}
                      >
                        <Copy size={11} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {section === "features" && (
            <div
              className="apka-mf-table"
              tabIndex={0}
              onKeyDown={(e) => handleTableKeyDown(e, featKeyRows)}
            >
              <div className="apka-mf-thead apka-mf-grid-feat mono">
                <span className="apka-mf-idx">#</span>
                <span>{t.apkManifestColKind}</span>
                <span>{t.apkManifestColName}</span>
                <span>{t.apkManifestColRequirement}</span>
                <span />
              </div>
              {visibleFeatures.length === 0 ? (
                <div className="apka-mf-empty">{t.apkManifestFeaturesEmpty}</div>
              ) : (
                visibleFeatures.map((row, idx) => (
                  <div
                    key={row.key}
                    data-row-key={row.key}
                    className={`apka-mf-row apka-mf-grid-feat mono ${
                      selectedRowKey === row.key ? "is-selected" : ""
                    }`}
                    onClick={() => setSelectedRowKey(row.key)}
                    onDoubleClick={() => onCopy(row.name)}
                  >
                    <span className="apka-mf-idx">{idx + 1}</span>
                    <span>
                      <span className="tw-badge muted mono">{row.kindLabel}</span>
                    </span>
                    <span className="apka-mf-cell">{row.name}</span>
                    <span>
                      <span className={`tw-badge mono ${row.required ? "ok" : "muted"}`}>
                        {row.required ? t.apkManifestFeatRequired : t.apkManifestFeatOptional}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="icon-btn apka-mf-copy-btn"
                      title={t.apkCopyCodeBtn}
                      aria-label={t.apkCopyCodeBtn}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCopy(row.name);
                      }}
                    >
                      <Copy size={11} aria-hidden="true" />
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
