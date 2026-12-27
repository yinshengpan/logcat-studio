/**
 * @file 独立工具窗口冷启动单飞缓存与热投递防竞态守卫单元测试
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getOrStartSingleFlight,
  resetSingleFlightLaunchCacheForTest,
  shouldApplyColdLaunch,
} from "./useSingleFlightLaunch";

describe("useSingleFlightLaunch", () => {
  beforeEach(() => {
    resetSingleFlightLaunchCacheForTest();
  });

  it("shares a single pending promise across StrictMode double mounts per window key", async () => {
    const takePending = vi.fn(async () => ({ serial: "dev-1" }));
    const p1 = getOrStartSingleFlight("network-proxy", takePending);
    const p2 = getOrStartSingleFlight("network-proxy", takePending);

    expect(p1).toBe(p2);
    expect(takePending).toHaveBeenCalledTimes(1);
    expect(await p1).toEqual({ serial: "dev-1" });
    expect(await p2).toEqual({ serial: "dev-1" });

    // 不同窗口键彼此独立
    const takeOther = vi.fn(async () => ({ serial: "dev-2" }));
    expect(await getOrStartSingleFlight("apk-inspector", takeOther)).toEqual({ serial: "dev-2" });
    expect(takeOther).toHaveBeenCalledTimes(1);
  });

  it("swallows rejected cold launch promises and caches null safely", async () => {
    const takePending = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await getOrStartSingleFlight("xlog", takePending)).toBeNull();
    expect(takePending).toHaveBeenCalledTimes(1);
  });

  it("drops stale cold launch payloads after unmount, hot launch, or empty payload", () => {
    const payload = { serial: "dev-1" };
    expect(shouldApplyColdLaunch(false, false, payload)).toBe(true);
    expect(shouldApplyColdLaunch(true, false, payload)).toBe(false);
    expect(shouldApplyColdLaunch(false, true, payload)).toBe(false);
    expect(shouldApplyColdLaunch(false, false, null)).toBe(false);
  });
});
