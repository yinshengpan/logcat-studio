import { describe, expect, it } from "vitest";
import type { FilterHistoryItem } from "../types";
import {
  isRecordableFilterQuery,
  MAX_RECENT_FILTER_HISTORY,
  mergeImportedFavorites,
  normalizeFilterHistory,
  toggleStarFilterHistory,
  upsertFilterHistory,
} from "./filterHistory";

function makeItem(
  id: string,
  query: string,
  lastUsedAt: number,
  starred = false,
  name?: string
): FilterHistoryItem {
  return { id, query, lastUsedAt, starred, name };
}

describe("filterHistory", () => {
  it("normalizes by deduplicating trimmed queries, keeping all favorites, and capping recent to 20", () => {
    const favorites = Array.from({ length: 5 }, (_, i) =>
      makeItem(`fav-${i}`, `fav:${i}`, 100 + i, true)
    );
    const recents = Array.from({ length: 25 }, (_, i) =>
      makeItem(`rec-${i}`, `tag:T${i}`, 1000 + i, false)
    );
    const duplicates = [
      makeItem("dup-1", "  tag:T24  ", 5000, false, "Latest"),
      makeItem("dup-2", "fav:0", 200, false),
      makeItem("dup-blank", "   ", 9999, false),
    ];

    const out = normalizeFilterHistory([...favorites, ...recents, ...duplicates]);
    const outFavs = out.filter((h) => h.starred);
    const outRecents = out.filter((h) => !h.starred);

    expect(outFavs).toHaveLength(5);
    expect(outFavs.find((h) => h.query === "fav:0")?.lastUsedAt).toBe(200);
    expect(outRecents).toHaveLength(MAX_RECENT_FILTER_HISTORY);
    expect(outRecents[0].query).toBe("tag:T24");
    expect(outRecents[0].lastUsedAt).toBe(5000);
    expect(outRecents[0].name).toBe("Latest");
    expect(outRecents.some((h) => h.query === "tag:T0")).toBe(false);
    expect(new Set(out.map((h) => h.query)).size).toBe(out.length);
    expect(new Set(out.map((h) => h.id)).size).toBe(out.length);
  });

  it("upserts recent queries, deduplicates repeated queries, extracts name, and never evicts favorites", () => {
    let seq = 0;
    const createId = () => `id-${++seq}`;
    let list: FilterHistoryItem[] = [makeItem("fav-old", "package:mine level:error", 10, true)];

    for (let i = 0; i < 21; i++) {
      list = upsertFilterHistory(list, {
        query: `tag:Item${i}`,
        now: 100 + i,
        createId,
      });
    }

    expect(list.filter((h) => h.starred)).toHaveLength(1);
    expect(list.filter((h) => !h.starred)).toHaveLength(20);
    expect(list.some((h) => h.query === "tag:Item0")).toBe(false);

    // 重复操作较早的查询应原位去重并置顶
    list = upsertFilterHistory(list, {
      query: "  tag:Item5  ",
      now: 500,
      createId,
    });
    expect(list.filter((h) => !h.starred)).toHaveLength(20);
    expect(list.filter((h) => !h.starred)[0].query).toBe("tag:Item5");

    // 重复操作已收藏的查询只更新时间戳，不产生非收藏重复项
    list = upsertFilterHistory(list, {
      query: "package:mine level:error",
      now: 600,
      createId,
    });
    const matches = list.filter((h) => h.query === "package:mine level:error");
    expect(matches).toHaveLength(1);
    expect(matches[0].starred).toBe(true);
    expect(matches[0].lastUsedAt).toBe(600);

    // 支持提取 name: 展示名
    list = upsertFilterHistory(list, {
      query: 'name:"Crash Only" level:error',
      now: 700,
      createId,
    });
    expect(list.find((h) => h.query.includes("Crash Only"))?.name).toBe("Crash Only");
  });

  it("refreshes lastUsedAt when unstarring an older favorite so it stays at the top of recent", () => {
    const oldFav = makeItem("fav-1", "tag:OldFav", 10, true);
    const recents = Array.from({ length: 20 }, (_, i) =>
      makeItem(`rec-${i}`, `tag:R${i}`, 1000 + i, false)
    );
    const unstarred = toggleStarFilterHistory([oldFav, ...recents], "fav-1", 5000);
    const outRecents = unstarred.filter((h) => !h.starred);

    expect(unstarred.filter((h) => h.starred)).toHaveLength(0);
    expect(outRecents).toHaveLength(20);
    expect(outRecents[0].query).toBe("tag:OldFav");
    expect(outRecents[0].lastUsedAt).toBe(5000);
  });

  it("merges imported favorites while preserving existing favorites and capping recent items", () => {
    const prev = [
      makeItem("f1", "level:error", 100, true),
      ...Array.from({ length: 22 }, (_, i) => makeItem(`r${i}`, `tag:R${i}`, 200 + i, false)),
    ];
    const imported = [
      makeItem("imp-1", "tag:R2", 50, true),
      makeItem("imp-2", "package:mine", 300, true),
    ];

    const merged = mergeImportedFavorites(prev, imported, 999);
    const favs = merged.filter((h) => h.starred);
    const recents = merged.filter((h) => !h.starred);

    expect(favs.map((h) => h.query).sort()).toEqual(["level:error", "package:mine", "tag:R2"]);
    expect(recents).toHaveLength(20);
    expect(recents.some((h) => h.query === "tag:R2")).toBe(false);
  });

  it("validates recordable filter queries accurately", () => {
    expect(isRecordableFilterQuery("")).toBe(false);
    expect(isRecordableFilterQuery("   ")).toBe(false);
    expect(isRecordableFilterQuery("tag:OkHttp", "Invalid regex")).toBe(false);
    expect(isRecordableFilterQuery("tag:")).toBe(false);
    expect(isRecordableFilterQuery("-package:")).toBe(false);
    expect(isRecordableFilterQuery("tag~:")).toBe(false);
    expect(isRecordableFilterQuery("tag:A &")).toBe(false);
    expect(isRecordableFilterQuery("tag:A |")).toBe(false);
    expect(isRecordableFilterQuery("tag:A -")).toBe(false);
    expect(isRecordableFilterQuery("tag:A (")).toBe(false);
    expect(isRecordableFilterQuery('message:"unclosed')).toBe(false);

    expect(isRecordableFilterQuery("level:error")).toBe(true);
    expect(isRecordableFilterQuery('name:"支付日志" tag:Pay')).toBe(true);
    expect(isRecordableFilterQuery("tag~:^OkHttp\\d+$")).toBe(true);
    expect(isRecordableFilterQuery("网络超时")).toBe(true);
  });
});
