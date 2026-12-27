/**
 * @file `resources.arsc` 结构化交互浏览器组件（ApkArscExplorer）
 * 展示全局字符串池摘要、资源包切换、按类型（`string` / `drawable` / `color` 等）与配置限定符筛选、
 * 防抖关键字检索、颜色色块预览、点击复制（ID / `@type/name` / 值）与分页加载。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Search, X } from "lucide-react";
import { apkInspectArscEntries } from "../../api/tauri";
import type { I18nMessages } from "../../i18n";
import type {
  ApkArscEntryItem,
  ApkArscPackageSummary,
  ApkArscSummary,
} from "../../types";
import { formatBackendError } from "../../utils/errorMessages";
import { formatBytes } from "../../utils/formatters";

const PAGE_SIZE = 100;

/**
 * 将 Android 资源表颜色字面量（`#AARRGGBB` / `#ARGB`）转换为 CSS 颜色（`#RRGGBBAA` / `#RGBA`），
 * 避免不透明色（如 `#ffff0000`）因 Alpha 通道位置相反在浏览器中渲染为透明或错色。
 */
function androidHexToCssColor(hex: string): string {
  const s = hex.trim();
  if (/^#[0-9a-fA-F]{8}$/.test(s)) {
    return `#${s.slice(3)}${s.slice(1, 3)}`;
  }
  if (/^#[0-9a-fA-F]{4}$/.test(s)) {
    return `#${s.slice(2)}${s[1]}`;
  }
  return s;
}

export interface ApkArscExplorerProps {
  sessionId: string;
  entryPath: string;
  summary: ApkArscSummary;
  onCopy: (text: string) => void;
  t: I18nMessages;
}

/** 渲染 `resources.arsc` 的交互式结构化资源浏览器。 */
export const ApkArscExplorer: React.FC<ApkArscExplorerProps> = ({
  sessionId,
  entryPath,
  summary,
  onCopy,
  t,
}) => {
  const initialPkgId = summary.packages[0]?.packageId ?? 0x7f;
  const [selectedPkgId, setSelectedPkgId] = useState<number>(initialPkgId);
  const activePkg = useMemo(
    () =>
      summary.packages.find((p) => p.packageId === selectedPkgId) ??
      summary.packages[0] ??
      null,
    [selectedPkgId, summary.packages]
  );

  const pickDefaultTypeId = useCallback(
    (pkg: ApkArscPackageSummary | null): number | null => {
      if (!pkg || pkg.types.length === 0) return null;
      return pkg.types.find((tp) => tp.typeName === "string")?.typeId ?? pkg.types[0].typeId;
    },
    []
  );

  const [selectedTypeId, setSelectedTypeId] = useState<number | null>(() =>
    pickDefaultTypeId(activePkg)
  );
  const activeType = useMemo(
    () => activePkg?.types.find((tp) => tp.typeId === selectedTypeId) ?? activePkg?.types[0] ?? null,
    [activePkg, selectedTypeId]
  );

  const [configFilter, setConfigFilter] = useState("");
  const [queryInput, setQueryInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  const [items, setItems] = useState<ApkArscEntryItem[]>([]);
  const [totalMatched, setTotalMatched] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  // 切换会话或 ARSC 文件路径时重置选择与筛选
  useEffect(() => {
    const pkg = summary.packages[0] ?? null;
    setSelectedPkgId(pkg?.packageId ?? 0x7f);
    setSelectedTypeId(pickDefaultTypeId(pkg));
    setConfigFilter("");
    setQueryInput("");
    setDebouncedQuery("");
  }, [entryPath, pickDefaultTypeId, sessionId, summary.packages]);

  // 搜索框防抖，避免快速输入反复触发后端解析扫描
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(queryInput.trim());
    }, 150);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  const fetchEntries = useCallback(
    async (offset: number, append: boolean) => {
      if (!activePkg || !activeType) {
        setItems([]);
        setTotalMatched(0);
        setHasMore(false);
        return;
      }
      const seq = ++reqSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await apkInspectArscEntries({
          sessionId,
          entryPath,
          packageId: activePkg.packageId,
          typeId: activeType.typeId,
          configFilter: configFilter || null,
          query: debouncedQuery || null,
          offset,
          limit: PAGE_SIZE,
        });
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setItems((prev) => (append ? [...prev, ...res.items] : res.items));
        setTotalMatched(res.totalMatched);
        setHasMore(res.hasMore);
      } catch (e) {
        if (!mountedRef.current || seq !== reqSeqRef.current) return;
        setError(formatBackendError(e, t));
        if (!append) {
          setItems([]);
          setTotalMatched(0);
          setHasMore(false);
        }
      } finally {
        if (mountedRef.current && seq === reqSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [activePkg, activeType, configFilter, debouncedQuery, entryPath, sessionId, t]
  );

  useEffect(() => {
    void fetchEntries(0, false);
  }, [fetchEntries]);

  const handleSelectPackage = (pkgId: number) => {
    setSelectedPkgId(pkgId);
    const pkg = summary.packages.find((p) => p.packageId === pkgId) ?? null;
    setSelectedTypeId(pickDefaultTypeId(pkg));
    setConfigFilter("");
  };

  const handleSelectType = (typeId: number) => {
    setSelectedTypeId(typeId);
    setConfigFilter("");
  };

  const remaining = Math.max(0, totalMatched - items.length);

  return (
    <div className="apka-arsc-root">
      {/* 顶层统计摘要 */}
      <div className="apka-arsc-stats">
        {summary.packages.length > 1 ? (
          <label className="apka-arsc-pkg-select-wrap">
            <span className="apka-meta-k">{t.apkArscPackageLabel}</span>
            <select
              className="ij-input apka-arsc-select"
              value={activePkg?.packageId ?? ""}
              onChange={(e) => handleSelectPackage(Number(e.target.value))}
            >
              {summary.packages.map((p) => (
                <option key={p.packageId} value={p.packageId}>
                  {`${p.packageName || "pkg"} (0x${p.packageId.toString(16)})`}
                </option>
              ))}
            </select>
          </label>
        ) : (
          activePkg && (
            <span className="apka-arsc-stat-pill mono" title={activePkg.packageName}>
              {activePkg.packageName || `0x${activePkg.packageId.toString(16)}`}
            </span>
          )
        )}
        <span className="apka-arsc-stat-pill">
          <span className="apka-muted">{t.apkArscGlobalPoolLabel}</span>
          <strong className="mono">
            {summary.globalStringCount.toLocaleString()} (
            {formatBytes(summary.globalStringPoolBytes)})
          </strong>
        </span>
        <span className="apka-arsc-stat-pill">
          <span className="apka-muted">{t.apkArscEntriesLabel}</span>
          <strong className="mono">{summary.totalEntries.toLocaleString()}</strong>
        </span>
        <span className="apka-arsc-stat-pill">
          <span className="apka-muted">{t.apkArscConfigsLabel}</span>
          <strong className="mono">{summary.totalConfigs.toLocaleString()}</strong>
        </span>
      </div>

      {/* 资源类型快捷标签 */}
      {activePkg && activePkg.types.length > 0 && (
        <div className="apka-arsc-types" role="tablist" aria-label={t.apkArscEntriesLabel}>
          {activePkg.types.map((tp) => {
            const active = activeType?.typeId === tp.typeId;
            return (
              <button
                key={tp.typeId}
                type="button"
                role="tab"
                aria-selected={active}
                className={`apka-arsc-type-pill ${active ? "active" : ""}`}
                onClick={() => handleSelectType(tp.typeId)}
              >
                <span className="mono">{tp.typeName}</span>
                <span className="apka-arsc-type-count mono">
                  {tp.entryCount.toLocaleString()}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 配置限定符筛选与搜索栏 */}
      <div className="apka-arsc-toolbar">
        {activeType && activeType.configs.length > 1 && (
          <select
            className="ij-input apka-arsc-select"
            aria-label={t.apkArscColConfig}
            value={configFilter}
            onChange={(e) => setConfigFilter(e.target.value)}
          >
            <option value="">{t.apkArscAllConfigs}</option>
            {activeType.configs.map((cfg) => (
              <option key={cfg} value={cfg}>
                {cfg}
              </option>
            ))}
          </select>
        )}
        <div className="tw-search-wrap" style={{ flex: "1 1 160px", minWidth: 120 }}>
          <Search size={12} className="tw-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="ij-input tw-search-input"
            style={{ height: 24, fontSize: 11.5 }}
            placeholder={t.apkArscSearchPlaceholder}
            aria-label={t.apkArscSearchPlaceholder}
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
          />
          {queryInput && (
            <button
              type="button"
              className="tw-search-clear"
              aria-label={t.close}
              onClick={() => setQueryInput("")}
            >
              <X size={11} aria-hidden="true" />
            </button>
          )}
        </div>
        <span className="apka-arsc-matched mono">{t.apkItemCountLabel(totalMatched)}</span>
      </div>

      {/* 资源条目明细表 */}
      <div className="apka-arsc-table-wrap">
        {loading ? (
          <div className="apka-preview-empty">
            <Loader2 size={16} className="spin-icon" aria-hidden="true" />
            <span>{t.apkArscLoadingEntries}</span>
          </div>
        ) : error ? (
          <div className="apka-preview-empty is-error">{error}</div>
        ) : items.length === 0 ? (
          <div className="apka-preview-empty">{t.apkArscEmpty}</div>
        ) : (
          <>
            <table className="apka-table is-compact apka-arsc-table">
              <thead>
                <tr>
                  <th>{t.apkArscColId}</th>
                  <th>{t.apkArscColName}</th>
                  <th>{t.apkArscColConfig}</th>
                  <th>{t.apkArscColValue}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, idx) => (
                  <tr key={`${item.resId}-${item.config}-${idx}`}>
                    <td className="mono">
                      <button
                        type="button"
                        className="apka-inline-copy-btn mono"
                        title={t.apkArscCopyId}
                        onClick={() => onCopy(item.resId)}
                      >
                        {item.resId}
                      </button>
                    </td>
                    <td className="mono">
                      <button
                        type="button"
                        className="apka-inline-copy-btn mono apka-arsc-name"
                        title={t.apkArscCopyRef}
                        onClick={() =>
                          onCopy(`@${activeType?.typeName ?? "res"}/${item.name}`)
                        }
                      >
                        {item.name}
                      </button>
                    </td>
                    <td>
                      <span className="tw-badge muted mono apka-arsc-cfg-badge">
                        {item.config}
                      </span>
                    </td>
                    <td className="apka-arsc-val-cell">
                      <button
                        type="button"
                        className="apka-inline-copy-btn apka-arsc-val-btn"
                        title={t.apkArscCopyValue}
                        onClick={() => onCopy(item.value)}
                      >
                        {item.valueType === "color" && (
                          <span
                            className="apka-color-swatch"
                            style={{ backgroundColor: androidHexToCssColor(item.value) }}
                            aria-hidden="true"
                          />
                        )}
                        <span className="mono apka-arsc-val-text">{item.value}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {hasMore && (
              <div className="apka-arsc-load-more">
                <button
                  type="button"
                  className="ij-btn"
                  style={{ height: 24, fontSize: 11 }}
                  disabled={loadingMore}
                  onClick={() => void fetchEntries(items.length, true)}
                >
                  {loadingMore && <Loader2 size={12} className="spin-icon" aria-hidden="true" />}
                  <span>{t.apkArscLoadMore(remaining)}</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
