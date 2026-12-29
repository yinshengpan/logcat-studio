/**
 * @file 应用存储检查器 SQLite 只读 SQL 使用说明弹窗。
 * 展示与后端 `validate_readonly_sql` 严格对齐的只读约束、允许的 PRAGMA 列表，
 * 以及按当前选中表动态生成的 15 组分类语法高亮示例（支持一键复制与填入编辑器）。
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Check, Copy, CornerDownLeft, X } from "lucide-react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import type { I18nMessages } from "../../i18n";
import { copyText } from "../../utils/clipboard";
import {
  quoteSqlIdentifier,
  SQL_TOKEN_CLASS,
  tokenizeSqlForHighlight,
} from "../../utils/sqlHighlight";

export interface SqlGuideModalProps {
  open: boolean;
  activeTable: string;
  t: I18nMessages;
  onClose: () => void;
  onUseSql: (sql: string) => void;
}

type SqlGuideCategory = "all" | "query" | "aggregate" | "transform" | "meta";

interface SqlExampleItem {
  id: string;
  category: Exclude<SqlGuideCategory, "all">;
  title: string;
  desc: string;
  sql: string;
}

/** 渲染带语法高亮的只读 SQL 代码块 */
const HighlightedSqlCode: React.FC<{ sql: string }> = React.memo(({ sql }) => {
  const tokens = useMemo(() => tokenizeSqlForHighlight(sql), [sql]);
  return (
    <pre className="storage-sql-guide-code mono">
      {tokens.map((tok, idx) => {
        const cls = SQL_TOKEN_CLASS[tok.kind];
        return cls ? (
          <span key={idx} className={cls}>
            {tok.text}
          </span>
        ) : (
          tok.text
        );
      })}
    </pre>
  );
});

const SqlGuideModalInner: React.FC<Omit<SqlGuideModalProps, "open">> = ({
  activeTable,
  t,
  onClose,
  onUseSql,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const backdropPressRef = useRef(false);
  const [activeCategory, setActiveCategory] = useState<SqlGuideCategory>("all");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useFocusTrap(cardRef, true, { onEscape: onClose });

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const rawTable = activeTable.trim() || "your_table";
  const safeTable = quoteSqlIdentifier(rawTable);
  const safePragmaArg = rawTable.replace(/'/g, "''");

  const examples: SqlExampleItem[] = useMemo(
    () => [
      {
        id: "basic",
        category: "query",
        title: t.storageSqlExBasicTitle,
        desc: t.storageSqlExBasicDesc,
        sql: `SELECT *\nFROM ${safeTable}\nORDER BY rowid DESC\nLIMIT 100 OFFSET 0;`,
      },
      {
        id: "filter",
        category: "query",
        title: t.storageSqlExFilterTitle,
        desc: t.storageSqlExFilterDesc,
        sql: `SELECT DISTINCT col\nFROM ${safeTable}\nWHERE col LIKE '%keyword%'\n  AND col GLOB '*Case*'\n  AND num BETWEEN 10 AND 100\n  AND col IS NOT NULL\nLIMIT 100;`,
      },
      {
        id: "join",
        category: "query",
        title: t.storageSqlExJoinTitle,
        desc: t.storageSqlExJoinDesc,
        sql: `SELECT a.*, b.name\nFROM ${safeTable} AS a\nLEFT JOIN other_table AS b ON a.id = b.ref_id\nWHERE EXISTS (\n  SELECT 1\n  FROM other_table AS c\n  WHERE c.ref_id = a.id\n)\nLIMIT 100;`,
      },
      {
        id: "union",
        category: "query",
        title: t.storageSqlExUnionTitle,
        desc: t.storageSqlExUnionDesc,
        sql: `SELECT id, 'recent' AS src\nFROM ${safeTable}\nWHERE rowid > 100\nUNION ALL\nSELECT id, 'earlier' AS src\nFROM ${safeTable}\nWHERE rowid <= 100\nLIMIT 100;`,
      },
      {
        id: "agg",
        category: "aggregate",
        title: t.storageSqlExAggTitle,
        desc: t.storageSqlExAggDesc,
        sql: `SELECT col, COUNT(*) AS cnt, GROUP_CONCAT(sub_col, ', ') AS items\nFROM ${safeTable}\nGROUP BY col\nHAVING cnt > 1\nORDER BY cnt DESC\nLIMIT 50;`,
      },
      {
        id: "window",
        category: "aggregate",
        title: t.storageSqlExWindowTitle,
        desc: t.storageSqlExWindowDesc,
        sql: `WITH ranked AS (\n  SELECT *,\n    ROW_NUMBER() OVER (PARTITION BY group_col ORDER BY rowid DESC) AS rn\n  FROM ${safeTable}\n)\nSELECT *\nFROM ranked\nWHERE rn = 1\nLIMIT 100;`,
      },
      {
        id: "cte",
        category: "aggregate",
        title: t.storageSqlExCteTitle,
        desc: t.storageSqlExCteDesc,
        sql: `WITH recent AS (\n  SELECT *\n  FROM ${safeTable}\n  ORDER BY rowid DESC\n  LIMIT 200\n)\nSELECT COUNT(*) AS total\nFROM recent;`,
      },
      {
        id: "case",
        category: "transform",
        title: t.storageSqlExCaseTitle,
        desc: t.storageSqlExCaseDesc,
        sql: `SELECT rowid,\n  COALESCE(NULLIF(name, ''), '(empty)') AS display_name,\n  CASE WHEN status = 1 THEN 'OK' ELSE 'OTHER' END AS status_label\nFROM ${safeTable}\nLIMIT 100;`,
      },
      {
        id: "time",
        category: "transform",
        title: t.storageSqlExTimeTitle,
        desc: t.storageSqlExTimeDesc,
        sql: `SELECT rowid,\n  datetime(ts / 1000, 'unixepoch', 'localtime') AS local_time,\n  strftime('%Y-%m-%d %H', ts / 1000, 'unixepoch', 'localtime') AS hour_bucket\nFROM ${safeTable}\nWHERE ts IS NOT NULL\nORDER BY ts DESC\nLIMIT 100;`,
      },
      {
        id: "json",
        category: "transform",
        title: t.storageSqlExJsonTitle,
        desc: t.storageSqlExJsonDesc,
        sql: `SELECT rowid,\n  json_extract(payload, '$.key') AS val,\n  payload ->> '$.nested.id' AS nested_id\nFROM ${safeTable}\nWHERE json_valid(payload)\nLIMIT 100;`,
      },
      {
        id: "json_each",
        category: "transform",
        title: t.storageSqlExJsonEachTitle,
        desc: t.storageSqlExJsonEachDesc,
        sql: `SELECT t.rowid, j.key AS idx, j.value AS item\nFROM ${safeTable} AS t,\n  json_each(t.payload, '$.items') AS j\nWHERE json_valid(t.payload)\nLIMIT 100;`,
      },
      {
        id: "blob",
        category: "transform",
        title: t.storageSqlExBlobTitle,
        desc: t.storageSqlExBlobDesc,
        sql: `SELECT rowid,\n  typeof(data) AS col_type,\n  length(data) AS byte_len,\n  substr(hex(data), 1, 64) AS hex_head\nFROM ${safeTable}\nLIMIT 50;`,
      },
      {
        id: "meta",
        category: "meta",
        title: t.storageSqlExMetaTitle,
        desc: t.storageSqlExMetaDesc,
        sql: `SELECT name, type, sql\nFROM sqlite_master\nWHERE type IN ('table', 'index')\nORDER BY type, name;`,
      },
      {
        id: "pragma",
        category: "meta",
        title: t.storageSqlExPragmaTitle,
        desc: t.storageSqlExPragmaDesc,
        sql: `-- PRAGMA index_list('${safePragmaArg}') / foreign_key_list('${safePragmaArg}') / user_version\nPRAGMA table_info('${safePragmaArg}');`,
      },
      {
        id: "explain",
        category: "meta",
        title: t.storageSqlExExplainTitle,
        desc: t.storageSqlExExplainDesc,
        sql: `EXPLAIN QUERY PLAN\nSELECT *\nFROM ${safeTable}\nORDER BY rowid DESC\nLIMIT 100;`,
      },
    ],
    [safePragmaArg, safeTable, t]
  );

  const categories = useMemo(
    () =>
      [
        { id: "all", label: t.storageSqlCatAll, count: examples.length },
        {
          id: "query",
          label: t.storageSqlCatQuery,
          count: examples.filter((e) => e.category === "query").length,
        },
        {
          id: "aggregate",
          label: t.storageSqlCatAgg,
          count: examples.filter((e) => e.category === "aggregate").length,
        },
        {
          id: "transform",
          label: t.storageSqlCatTransform,
          count: examples.filter((e) => e.category === "transform").length,
        },
        {
          id: "meta",
          label: t.storageSqlCatMeta,
          count: examples.filter((e) => e.category === "meta").length,
        },
      ] as const,
    [examples, t]
  );

  const visibleExamples = useMemo(
    () =>
      activeCategory === "all"
        ? examples
        : examples.filter((item) => item.category === activeCategory),
    [activeCategory, examples]
  );

  const handleCopy = (id: string, sql: string) => {
    void copyText(sql)
      .then(() => {
        setCopiedId(id);
        if (copiedTimerRef.current !== null) {
          window.clearTimeout(copiedTimerRef.current);
        }
        copiedTimerRef.current = window.setTimeout(() => {
          setCopiedId((cur) => (cur === id ? null : cur));
          copiedTimerRef.current = null;
        }, 1400);
      })
      .catch(() => {});
  };

  return createPortal(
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
        className="modal-card wide storage-sql-guide-card"
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="storage-sql-guide-title"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
            <BookOpen size={15} strokeWidth={1.6} aria-hidden="true" />
            <span id="storage-sql-guide-title">{t.storageSqlGuideTitle}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t.close}
            title={t.close}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body storage-sql-guide-body">
          <div className="storage-sql-guide-rules">
            <div className="storage-sql-guide-rules-title">{t.storageSqlGuideRulesTitle}</div>
            <ul className="storage-sql-guide-rules-list">
              <li>{t.storageSqlGuideRuleReadonly}</li>
              <li>{t.storageSqlGuideRulePragma}</li>
            </ul>
          </div>

          <div className="storage-sql-guide-tabs" role="tablist">
            {categories.map((cat) => {
              const isActive = activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`storage-sql-guide-tab${isActive ? " active" : ""}`}
                  onClick={() => setActiveCategory(cat.id)}
                >
                  <span>{cat.label}</span>
                  <span className="storage-sql-guide-tab-count mono">{cat.count}</span>
                </button>
              );
            })}
          </div>

          <div className="storage-sql-guide-list">
            {visibleExamples.map((item) => {
              const isCopied = copiedId === item.id;
              return (
                <section key={item.id} className="storage-sql-guide-item">
                  <div className="storage-sql-guide-item-head">
                    <div className="storage-sql-guide-item-meta">
                      <span className="storage-sql-guide-item-title">{item.title}</span>
                      <span className="storage-sql-guide-item-desc">{item.desc}</span>
                    </div>
                    <div className="storage-sql-guide-item-actions">
                      <button
                        type="button"
                        className={`ij-btn${isCopied ? " is-copied" : ""}`}
                        onClick={() => handleCopy(item.id, item.sql)}
                      >
                        {isCopied ? (
                          <Check size={12} strokeWidth={1.8} aria-hidden="true" />
                        ) : (
                          <Copy size={12} strokeWidth={1.5} aria-hidden="true" />
                        )}
                        <span>{isCopied ? t.storageSqlGuideCopied : t.copyContent}</span>
                      </button>
                      <button
                        type="button"
                        className="ij-btn primary"
                        onClick={() => onUseSql(item.sql)}
                      >
                        <CornerDownLeft size={12} strokeWidth={1.6} aria-hidden="true" />
                        <span>{t.storageSqlGuideUseBtn}</span>
                      </button>
                    </div>
                  </div>
                  <HighlightedSqlCode sql={item.sql} />
                </section>
              );
            })}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};

/**
 * SQLite 只读 SQL 使用说明弹窗封装：仅在 `open` 时挂载内部组件，
 * 确保 `useFocusTrap` 的打开前焦点捕获与关闭归还严格成对执行。
 */
export const SqlGuideModal: React.FC<SqlGuideModalProps> = ({ open, ...rest }) => {
  if (!open) return null;
  return <SqlGuideModalInner {...rest} />;
};
