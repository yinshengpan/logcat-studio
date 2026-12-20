import { describe, expect, it } from "vitest";
import { I18N } from "./i18n";

describe("I18N dictionary parity", () => {
  it("keeps en and zh keys, types, function arities, and nested objects in sync", () => {
    const en = I18N.en as Record<string, unknown>;
    const zh = I18N.zh as Record<string, unknown>;
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zh).sort();

    expect(enKeys).toEqual(zhKeys);

    for (const key of enKeys) {
      const ev = en[key];
      const zv = zh[key];
      expect(typeof zv, `type mismatch for key "${key}"`).toBe(typeof ev);

      if (typeof ev === "string" && typeof zv === "string") {
        expect(ev.trim().length, `empty en string for "${key}"`).toBeGreaterThan(0);
        expect(zv.trim().length, `empty zh string for "${key}"`).toBeGreaterThan(0);
      } else if (typeof ev === "function" && typeof zv === "function") {
        expect(zv.length, `arity mismatch for "${key}"`).toBe(ev.length);
      } else if (ev && typeof ev === "object" && zv && typeof zv === "object") {
        const eNested = Object.keys(ev as Record<string, unknown>).sort();
        const zNested = Object.keys(zv as Record<string, unknown>).sort();
        expect(eNested, `nested key mismatch for "${key}"`).toEqual(zNested);
        for (const nk of eNested) {
          const nev = (ev as Record<string, unknown>)[nk];
          const nzv = (zv as Record<string, unknown>)[nk];
          expect(typeof nev, `nested en type for "${key}.${nk}"`).toBe("string");
          expect(typeof nzv, `nested zh type for "${key}.${nk}"`).toBe("string");
          expect((nev as string).trim().length, `empty en "${key}.${nk}"`).toBeGreaterThan(0);
          expect((nzv as string).trim().length, `empty zh "${key}.${nk}"`).toBeGreaterThan(0);
        }
      }
    }
  });
});
