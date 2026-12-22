/**
 * @file 包名别名工具单元测试
 * 验证 `mergeMineAlias` 的合并去重及不可变性与 `shouldDetectMine` 的触发条件边界。
 */

import { describe, expect, it } from "vitest";
import { FORBIDDEN_ALIAS_KEYS, isValidAliasName, mergeMineAlias, shouldDetectMine } from "./aliases";

// 测试 mine 别名合并逻辑：空集合写入、保留用户配置并去重、空结果透传及原对象不可变
describe("mergeMineAlias", () => {
  // 意图：验证初始为空别名时能正确创建并写入 mine 列表
  it("adds detected ids to an empty mine alias", () => {
    expect(mergeMineAlias({}, ["com.demo.app"])).toEqual({ mine: ["com.demo.app"] });
  });

  // 意图：验证合并时保留用户自定义项、其他别名不受影响且重复包名会被去重
  it("keeps user entries and de-duplicates", () => {
    const prev = { mine: ["com.custom"], eu: ["com.demo.eu"] };
    const out = mergeMineAlias(prev, ["com.demo.app", "com.custom"]);
    expect(out.mine).toEqual(["com.custom", "com.demo.app"]);
    expect(out.eu).toEqual(["com.demo.eu"]);
  });

  // 意图：验证未探测到包名时直接返回原对象引用，避免无意义的状态重渲染
  it("returns the same object when nothing was detected", () => {
    const prev = { mine: ["x"] };
    expect(mergeMineAlias(prev, [])).toBe(prev);
  });

  // 意图：验证合并过程遵循不可变原则，不修改传入的原始别名对象
  it("does not mutate the previous aliases", () => {
    const prev = { mine: ["a"] };
    mergeMineAlias(prev, ["b"]);
    expect(prev.mine).toEqual(["a"]);
  });
});

// 测试项目根目录自动探测的防重复触发逻辑
describe("shouldDetectMine", () => {
  // 意图：验证空路径、纯空白路径以及与上次相同路径均跳过探测
  it("skips empty roots and already detected roots", () => {
    expect(shouldDetectMine("", null)).toBe(false);
    expect(shouldDetectMine("   ", null)).toBe(false);
    expect(shouldDetectMine("/p", "/p")).toBe(false);
  });

  // 意图：验证首次配置有效路径或更换新项目路径时会触发探测
  it("runs for a new or changed root", () => {
    expect(shouldDetectMine("/p", null)).toBe(true);
    expect(shouldDetectMine("/q", "/p")).toBe(true);
  });
});

describe("isValidAliasName", () => {
  it("rejects all prototype-reserved keys and invalid characters", () => {
    for (const bad of FORBIDDEN_ALIAS_KEYS) {
      expect(isValidAliasName(bad)).toBe(false);
    }
    expect(isValidAliasName("")).toBe(false);
    expect(isValidAliasName("bad alias")).toBe(false);
    expect(isValidAliasName("a.b")).toBe(false);
  });

  it("accepts normal alias identifiers", () => {
    expect(isValidAliasName("mine")).toBe(true);
    expect(isValidAliasName("dev_team-2")).toBe(true);
  });
});
