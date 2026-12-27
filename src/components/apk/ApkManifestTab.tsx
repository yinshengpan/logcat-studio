/**
 * @file APK `AndroidManifest.xml` 核心声明视图（ApkManifestTab）
 * 展示：
 * - 完整无截断的元数据卡片（含四大组件独立药丸计数、`extractNativeLibs`、签名方案与 `debuggable`）；
 * - 按需点击「查看原始 XML」在右侧可调宽抽屉中打开完整解码后的 `AndroidManifest.xml`；
 * - 聚焦核心信息的单列可筛选/可复制清单：`uses-permission`、`queries`、`meta-data`、`uses-feature` / `uses-library`。
 */
import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Copy, FileCode2, Search, X } from "lucide-react";
import type { I18nMessages } from "../../i18n";
import type { ApkManifestSummary, ApkSigningInfo } from "../../types";

const COLLAPSED_PERM_LIMIT = 10;
const COLLAPSED_QUERIES_LIMIT = 10;
const COLLAPSED_META_LIMIT = 12;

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

/** Manifest 摘要与核心声明清单组件。 */
export const ApkManifestTab: React.FC<ApkManifestTabProps> = ({
  manifest,
  signing,
  isArchive,
  onOpenRawManifest,
  onCopy,
  t,
}) => {
  const [permQuery, setPermQuery] = useState("");
  const [permsExpanded, setPermsExpanded] = useState(false);

  const [queryFilter, setQueryFilter] = useState("");
  const [queriesExpanded, setQueriesExpanded] = useState(false);

  const [metaFilter, setMetaFilter] = useState("");
  const [metaExpanded, setMetaExpanded] = useState(false);

  const filteredPermissions = useMemo(() => {
    const perms = manifest?.permissions ?? [];
    const q = permQuery.trim().toLowerCase();
    if (!q) return perms;
    return perms.filter((p) => p.toLowerCase().includes(q));
  }, [manifest?.permissions, permQuery]);

  const filteredQueries = useMemo(() => {
    const list = manifest?.queries ?? [];
    const q = queryFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (item) =>
        item.kind.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        (item.detail?.toLowerCase().includes(q) ?? false)
    );
  }, [manifest?.queries, queryFilter]);

  const filteredMeta = useMemo(() => {
    const list = manifest?.metaData ?? [];
    const q = metaFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (item) =>
        item.name.toLowerCase().includes(q) ||
        item.value.toLowerCase().includes(q) ||
        item.scope.toLowerCase().includes(q)
    );
  }, [manifest?.metaData, metaFilter]);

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
  ].filter(Boolean) as string[];

  const canTogglePermExpand = filteredPermissions.length > COLLAPSED_PERM_LIMIT;
  const canToggleQueryExpand = filteredQueries.length > COLLAPSED_QUERIES_LIMIT;
  const canToggleMetaExpand = filteredMeta.length > COLLAPSED_META_LIMIT;
  const featureLibCount = manifest.usesFeatures.length + manifest.usesLibraries.length;

  return (
    <div className="apka-tab-scroll">
      {/* 顶部按需查看原始 XML 入口 */}
      {onOpenRawManifest && (
        <div className="apka-manifest-top-bar">
          <button
            type="button"
            className="ij-btn"
            style={{ height: 24, fontSize: 11 }}
            onClick={onOpenRawManifest}
          >
            <FileCode2 size={12} aria-hidden="true" />
            <span>{t.apkManifestOpenRawXml}</span>
          </button>
        </div>
      )}

      {/* 元数据卡片网格（所有字段支持完整换行，避免截断） */}
      <div className="apka-manifest-grid">
        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestAppLabel}</span>
          <span className="apka-meta-v is-wrap">{manifest.applicationLabel || "—"}</span>
        </div>

        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestPackage}</span>
          <div className="apka-meta-v-row">
            <span className="apka-meta-v is-wrap mono">{manifest.packageName || "—"}</span>
            {manifest.packageName && (
              <button
                type="button"
                className="icon-btn"
                style={{ width: 18, height: 18, flexShrink: 0 }}
                aria-label={t.apkCopyCodeBtn}
                title={t.apkCopyCodeBtn}
                onClick={() => onCopy(manifest.packageName!)}
              >
                <Copy size={11} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestVersion}</span>
          <span className="apka-meta-v is-wrap mono">
            {manifest.versionName ?? "—"} ({manifest.versionCode ?? "—"})
          </span>
        </div>

        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestSdk}</span>
          <span className="apka-meta-v is-wrap mono">
            {manifest.minSdk ?? "—"} / {manifest.targetSdk ?? "—"} / {manifest.compileSdk ?? "—"}
          </span>
        </div>

        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestComponents}</span>
          <div className="apka-manifest-chip-row">
            <span className="tw-badge muted mono">Activity {manifest.activityCount}</span>
            <span className="tw-badge muted mono">Service {manifest.serviceCount}</span>
            <span className="tw-badge muted mono">Receiver {manifest.receiverCount}</span>
            <span className="tw-badge muted mono">Provider {manifest.providerCount}</span>
          </div>
        </div>

        <div className="apka-meta-item">
          <span className="apka-meta-k">{t.apkManifestFlagsLabel}</span>
          <div className="apka-manifest-chip-row">
            <span
              className={`tw-badge mono ${
                manifest.extractNativeLibs === false ? "ok" : "muted"
              }`}
            >
              extractNativeLibs:{" "}
              {manifest.extractNativeLibs === null
                ? t.apkManifestDefault
                : String(manifest.extractNativeLibs)}
            </span>
            {isArchive && (
              <span className="tw-badge muted mono">
                {t.apkManifestSigning}:{" "}
                {sigLabels.length > 0 ? sigLabels.join(" + ") : t.apkSigningUnsigned}
              </span>
            )}
            {manifest.debuggable && <span className="tw-badge warn mono">debuggable</span>}
          </div>
        </div>
      </div>

      {/* 声明权限卡片（一行一条垂直列表） */}
      <section className="apka-perm-card">
        <div className="apka-perm-card-head">
          <div className="apka-perm-title-group">
            <span className="apka-section-label">
              {t.apkManifestPermissions(manifest.permissions.length)}
            </span>
            {permQuery.trim() && (
              <span className="tw-badge muted mono">
                {t.apkManifestPermFilteredCount(
                  filteredPermissions.length,
                  manifest.permissions.length
                )}
              </span>
            )}
          </div>
          <div className="apka-manifest-xml-actions">
            <div className="tw-search-wrap" style={{ width: 200 }}>
              <Search size={12} className="tw-search-icon" aria-hidden="true" />
              <input
                type="text"
                className="ij-input tw-search-input"
                style={{ height: 22, fontSize: 11 }}
                placeholder={t.apkManifestPermSearch}
                aria-label={t.apkManifestPermSearch}
                value={permQuery}
                onChange={(e) => setPermQuery(e.target.value)}
              />
              {permQuery && (
                <button
                  type="button"
                  className="tw-search-clear"
                  aria-label={t.close}
                  onClick={() => setPermQuery("")}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </div>
            {filteredPermissions.length > 0 && (
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() => onCopy(filteredPermissions.join("\n"))}
              >
                <Copy size={11} aria-hidden="true" />
                <span>{t.apkManifestPermCopyAll}</span>
              </button>
            )}
            {canTogglePermExpand && (
              <button
                type="button"
                className="ij-btn"
                style={{ height: 22, fontSize: 11 }}
                onClick={() => setPermsExpanded((prev) => !prev)}
              >
                {permsExpanded ? (
                  <>
                    <ChevronUp size={12} aria-hidden="true" />
                    <span>{t.apkManifestPermCollapse}</span>
                  </>
                ) : (
                  <>
                    <ChevronDown size={12} aria-hidden="true" />
                    <span>{t.apkManifestPermExpandAll(filteredPermissions.length)}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {filteredPermissions.length === 0 ? (
          <div className="apka-perm-empty">{t.apkManifestPermEmpty}</div>
        ) : (
          <ul className={`apka-perm-list ${permsExpanded ? "is-expanded" : ""}`}>
            {filteredPermissions.map((perm, idx) => {
              const isStdPrefix = perm.startsWith("android.permission.");
              const prefix = isStdPrefix ? "android.permission." : "";
              const shortName = isStdPrefix ? perm.slice(prefix.length) : perm;
              const isSensitive = SENSITIVE_PERMISSIONS.has(perm);
              return (
                <li key={perm} className="apka-perm-row">
                  <span className="apka-perm-idx mono">{idx + 1}</span>
                  <span className="apka-perm-name mono">
                    {prefix && <span className="apka-perm-prefix">{prefix}</span>}
                    <span>{shortName}</span>
                  </span>
                  {isSensitive && (
                    <span className="tw-badge warn apka-perm-sensitive">
                      {t.apkManifestPermSensitive}
                    </span>
                  )}
                  <button
                    type="button"
                    className="icon-btn apka-perm-copy-btn"
                    title={t.apkManifestPermCopyOne}
                    aria-label={t.apkManifestPermCopyOne}
                    onClick={() => onCopy(perm)}
                  >
                    <Copy size={11} aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 包可见性声明 <queries> */}
      {manifest.queries.length > 0 && (
        <section className="apka-perm-card">
          <div className="apka-perm-card-head">
            <div className="apka-perm-title-group">
              <span className="apka-section-label">
                {t.apkManifestQueries(manifest.queries.length)}
              </span>
              {queryFilter.trim() && (
                <span className="tw-badge muted mono">
                  {t.apkManifestPermFilteredCount(
                    filteredQueries.length,
                    manifest.queries.length
                  )}
                </span>
              )}
            </div>
            <div className="apka-manifest-xml-actions">
              <div className="tw-search-wrap" style={{ width: 200 }}>
                <Search size={12} className="tw-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="ij-input tw-search-input"
                  style={{ height: 22, fontSize: 11 }}
                  placeholder={t.apkManifestQueriesSearch}
                  aria-label={t.apkManifestQueriesSearch}
                  value={queryFilter}
                  onChange={(e) => setQueryFilter(e.target.value)}
                />
                {queryFilter && (
                  <button
                    type="button"
                    className="tw-search-clear"
                    aria-label={t.close}
                    onClick={() => setQueryFilter("")}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
              {filteredQueries.length > 0 && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() =>
                    onCopy(
                      filteredQueries
                        .map((q) => (q.detail ? `${q.kind}: ${q.value} (${q.detail})` : `${q.kind}: ${q.value}`))
                        .join("\n")
                    )
                  }
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{t.apkManifestPermCopyAll}</span>
                </button>
              )}
              {canToggleQueryExpand && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => setQueriesExpanded((prev) => !prev)}
                >
                  {queriesExpanded ? (
                    <>
                      <ChevronUp size={12} aria-hidden="true" />
                      <span>{t.apkManifestPermCollapse}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={12} aria-hidden="true" />
                      <span>{t.apkManifestPermExpandAll(filteredQueries.length)}</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {filteredQueries.length === 0 ? (
            <div className="apka-perm-empty">{t.apkManifestQueriesEmpty}</div>
          ) : (
            <ul className={`apka-perm-list ${queriesExpanded ? "is-expanded" : ""}`}>
              {filteredQueries.map((item, idx) => {
                const copyStr = item.detail
                  ? `${item.kind}: ${item.value} (${item.detail})`
                  : item.value;
                return (
                  <li key={`${item.kind}-${item.value}-${idx}`} className="apka-query-row">
                    <span className="apka-perm-idx mono">{idx + 1}</span>
                    <span className="tw-badge muted mono apka-query-kind">{item.kind}</span>
                    <span className="apka-query-main">
                      <span className="mono apka-query-val">{item.value}</span>
                      {item.detail && (
                        <span className="mono apka-query-detail">{item.detail}</span>
                      )}
                    </span>
                    <button
                      type="button"
                      className="icon-btn apka-perm-copy-btn"
                      title={t.apkManifestQueryCopyOne}
                      aria-label={t.apkManifestQueryCopyOne}
                      onClick={() => onCopy(copyStr)}
                    >
                      <Copy size={11} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {/* 元数据 <meta-data> */}
      {manifest.metaData.length > 0 && (
        <section className="apka-perm-card">
          <div className="apka-perm-card-head">
            <div className="apka-perm-title-group">
              <span className="apka-section-label">
                {t.apkManifestMetaData(manifest.metaData.length)}
              </span>
              {metaFilter.trim() && (
                <span className="tw-badge muted mono">
                  {t.apkManifestPermFilteredCount(
                    filteredMeta.length,
                    manifest.metaData.length
                  )}
                </span>
              )}
            </div>
            <div className="apka-manifest-xml-actions">
              <div className="tw-search-wrap" style={{ width: 220 }}>
                <Search size={12} className="tw-search-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="ij-input tw-search-input"
                  style={{ height: 22, fontSize: 11 }}
                  placeholder={t.apkManifestMetaDataSearch}
                  aria-label={t.apkManifestMetaDataSearch}
                  value={metaFilter}
                  onChange={(e) => setMetaFilter(e.target.value)}
                />
                {metaFilter && (
                  <button
                    type="button"
                    className="tw-search-clear"
                    aria-label={t.close}
                    onClick={() => setMetaFilter("")}
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
              {filteredMeta.length > 0 && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() =>
                    onCopy(filteredMeta.map((m) => `${m.name}=${m.value}`).join("\n"))
                  }
                >
                  <Copy size={11} aria-hidden="true" />
                  <span>{t.apkManifestPermCopyAll}</span>
                </button>
              )}
              {canToggleMetaExpand && (
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => setMetaExpanded((prev) => !prev)}
                >
                  {metaExpanded ? (
                    <>
                      <ChevronUp size={12} aria-hidden="true" />
                      <span>{t.apkManifestPermCollapse}</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown size={12} aria-hidden="true" />
                      <span>{t.apkManifestPermExpandAll(filteredMeta.length)}</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {filteredMeta.length === 0 ? (
            <div className="apka-perm-empty">{t.apkManifestMetaDataEmpty}</div>
          ) : (
            <ul className={`apka-perm-list ${metaExpanded ? "is-expanded" : ""}`}>
              {filteredMeta.map((item, idx) => (
                <li key={`${item.scope}-${item.name}-${idx}`} className="apka-meta-kv-row">
                  <span className="apka-perm-idx mono">{idx + 1}</span>
                  <div className="apka-meta-kv-body">
                    <div className="apka-meta-kv-head">
                      <span className="mono apka-meta-kv-key">{item.name}</span>
                      {item.scope !== "application" && (
                        <span className="tw-badge muted mono apka-meta-scope">
                          {item.scope}
                        </span>
                      )}
                    </div>
                    <span className="mono apka-meta-kv-val">{item.value || "—"}</span>
                  </div>
                  <button
                    type="button"
                    className="icon-btn apka-perm-copy-btn"
                    title={t.apkManifestMetaCopyOne}
                    aria-label={t.apkManifestMetaCopyOne}
                    onClick={() => onCopy(`${item.name}=${item.value}`)}
                  >
                    <Copy size={11} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* 特性与依赖库 (<uses-feature> / <uses-library>) */}
      {featureLibCount > 0 && (
        <section className="apka-perm-card">
          <div className="apka-perm-card-head">
            <span className="apka-section-label">
              {t.apkManifestFeaturesLibs(featureLibCount)}
            </span>
          </div>
          <ul className="apka-perm-list is-expanded">
            {manifest.usesFeatures.map((feat, idx) => (
              <li key={`feat-${feat.name}-${idx}`} className="apka-perm-row">
                <span className="apka-perm-idx mono">{idx + 1}</span>
                <span className="tw-badge muted mono apka-query-kind">feature</span>
                <span className="apka-perm-name mono">{feat.name}</span>
                <span
                  className={`tw-badge mono ${feat.required === false ? "muted" : "ok"}`}
                >
                  {feat.required === false
                    ? t.apkManifestFeatOptional
                    : t.apkManifestFeatRequired}
                </span>
                <button
                  type="button"
                  className="icon-btn apka-perm-copy-btn"
                  title={t.apkCopyCodeBtn}
                  aria-label={t.apkCopyCodeBtn}
                  onClick={() => onCopy(feat.name)}
                >
                  <Copy size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
            {manifest.usesLibraries.map((lib, idx) => (
              <li key={`lib-${lib.name}-${idx}`} className="apka-perm-row">
                <span className="apka-perm-idx mono">
                  {manifest.usesFeatures.length + idx + 1}
                </span>
                <span className="tw-badge muted mono apka-query-kind">
                  {lib.native ? t.apkManifestLibNative : t.apkManifestLibJava}
                </span>
                <span className="apka-perm-name mono">{lib.name}</span>
                <span
                  className={`tw-badge mono ${lib.required === false ? "muted" : "ok"}`}
                >
                  {lib.required === false
                    ? t.apkManifestFeatOptional
                    : t.apkManifestFeatRequired}
                </span>
                <button
                  type="button"
                  className="icon-btn apka-perm-copy-btn"
                  title={t.apkCopyCodeBtn}
                  aria-label={t.apkCopyCodeBtn}
                  onClick={() => onCopy(lib.name)}
                >
                  <Copy size={11} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
};
