/**
 * @file 应用存储检查器包名自动补全 Combobox 组件。
 * 替代原生 `<datalist>`，规避 Windows WebView2 在独立副窗口点击原生下拉弹窗时的崩溃问题，
 * 并统一暗/亮主题视觉风格与键盘导航/IME 安全处理。
 */
import React, { useEffect, useId, useMemo, useRef, useState } from "react";

/** 海量已安装包名场景下最多展示的候选数量，防止弹窗DOM膨胀卡顿。 */
const MAX_VISIBLE_CANDIDATES = 80;

/**
 * {@link StoragePackageCombobox} 组件属性。
 */
export interface StoragePackageComboboxProps {
  /** 当前输入的应用包名。 */
  value: string;
  /** 候选包名列表（来自已安装应用与别名配置）。 */
  candidates: string[];
  /** 输入框占位文案。 */
  placeholder: string;
  /** 是否禁用输入。 */
  disabled?: boolean;
  /** 输入值变化回调。 */
  onChange: (value: string) => void;
  /** 用户回车或点击候选包名确认扫描时触发。 */
  onSubmit: (packageName: string) => void;
}

/**
 * 过滤并排序包名候选列表：前缀匹配优先，子串包含次之，过滤空串并限制上限。
 */
function filterCandidates(candidates: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<string>();
  const prefixMatches: string[] = [];
  const substrMatches: string[] = [];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    if (!q) {
      prefixMatches.push(item);
      if (prefixMatches.length >= MAX_VISIBLE_CANDIDATES) break;
      continue;
    }
    const lower = item.toLowerCase();
    if (lower.startsWith(q)) {
      prefixMatches.push(item);
    } else if (lower.includes(q)) {
      substrMatches.push(item);
    }
  }
  return prefixMatches.concat(substrMatches).slice(0, MAX_VISIBLE_CANDIDATES);
}

/**
 * 带自绘下拉菜单的包名输入组合框。
 * 支持点击外部收起、键盘上下切换、`Enter` 选中并扫描、`Escape` 收起及 IME 拼词守卫。
 */
export const StoragePackageCombobox: React.FC<StoragePackageComboboxProps> = ({
  value,
  candidates,
  placeholder,
  disabled = false,
  onChange,
  onSubmit,
}) => {
  const listboxId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const visibleItems = useMemo(
    () => filterCandidates(candidates, value),
    [candidates, value]
  );
  const isDropdownVisible = open && !disabled && visibleItems.length > 0;

  useEffect(() => {
    if (!isDropdownVisible) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setActiveIndex(-1);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [isDropdownVisible]);

  useEffect(() => {
    if (isDropdownVisible && activeIndex >= 0) {
      itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [isDropdownVisible, activeIndex]);

  // 候选集合变化导致高亮索引越界时重置，避免 aria-activedescendant 指向不存在节点
  useEffect(() => {
    if (activeIndex >= visibleItems.length) {
      setActiveIndex(-1);
    }
  }, [activeIndex, visibleItems.length]);

  const selectCandidate = (pkg: string) => {
    onChange(pkg);
    setOpen(false);
    setActiveIndex(-1);
    onSubmit(pkg);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // 忽略中文等输入法拼词态，防止确认拼词时误选中或误触发扫描
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;

    if (e.key === "ArrowDown") {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(0);
      } else {
        setActiveIndex((prev) => (prev + 1) % visibleItems.length);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      if (visibleItems.length === 0) return;
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setActiveIndex(visibleItems.length - 1);
      } else {
        setActiveIndex((prev) => (prev <= 0 ? visibleItems.length - 1 : prev - 1));
      }
      return;
    }

    if (e.key === "Enter") {
      if (isDropdownVisible && activeIndex >= 0 && activeIndex < visibleItems.length) {
        e.preventDefault();
        selectCandidate(visibleItems[activeIndex]);
      } else {
        setOpen(false);
        setActiveIndex(-1);
        onSubmit(value);
      }
      return;
    }

    if (e.key === "Escape" && isDropdownVisible) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActiveIndex(-1);
      return;
    }

    if (e.key === "Tab") {
      setOpen(false);
      setActiveIndex(-1);
    }
  };

  const activeDescendant =
    isDropdownVisible && activeIndex >= 0 && activeIndex < visibleItems.length
      ? `${listboxId}-opt-${activeIndex}`
      : undefined;

  return (
    <div
      ref={rootRef}
      className="storage-pkg-combobox"
      onBlur={(e) => {
        if (!rootRef.current?.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
          setActiveIndex(-1);
        }
      }}
    >
      <input
        className="ij-input mono storage-pkg-input"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={isDropdownVisible}
        aria-controls={isDropdownVisible ? listboxId : undefined}
        aria-activedescendant={activeDescendant}
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onFocus={() => setOpen(true)}
        onClick={() => {
          if (!open) setOpen(true);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActiveIndex(-1);
        }}
        onKeyDown={handleKeyDown}
      />

      {isDropdownVisible && (
        <div
          id={listboxId}
          role="listbox"
          aria-label={placeholder}
          className="storage-pkg-dropdown"
        >
          {visibleItems.map((pkg, idx) => {
            const isActive = idx === activeIndex;
            return (
              <button
                key={pkg}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                id={`${listboxId}-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={isActive}
                title={pkg}
                className={`storage-pkg-option mono ${isActive ? "active" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => selectCandidate(pkg)}
              >
                {pkg}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
