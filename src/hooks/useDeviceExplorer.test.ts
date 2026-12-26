/**
 * @file useDeviceExplorer 核心路径边界与存储文件识别单测。
 */
import { describe, expect, it } from "vitest";
import { detectStorageFileKind, matchesPathOrChild } from "./useDeviceExplorer";

describe("detectStorageFileKind", () => {
  it("recognizes sqlite databases including extensionless Room DBs and skips sidecars", () => {
    expect(detectStorageFileKind("/data/data/com.demo/databases/app.db", "app.db")).toBe("sqlite");
    expect(detectStorageFileKind("/data/data/com.demo/databases/cache.sqlite3", "cache.sqlite3")).toBe(
      "sqlite"
    );
    expect(
      detectStorageFileKind("/data/data/com.demo/databases/app_database", "app_database")
    ).toBe("sqlite");
    expect(
      detectStorageFileKind("/data/data/com.demo/databases/app_database-wal", "app_database-wal")
    ).toBeNull();
    expect(
      detectStorageFileKind("/data/data/com.demo/databases/app_database-shm", "app_database-shm")
    ).toBeNull();
    expect(
      detectStorageFileKind(
        "/data/data/com.demo/databases/app_database-journal",
        "app_database-journal"
      )
    ).toBeNull();
  });

  it("recognizes SharedPreferences XML and Jetpack DataStore files", () => {
    expect(
      detectStorageFileKind("/data/data/com.demo/shared_prefs/settings.xml", "settings.xml")
    ).toBe("shared_prefs");
    expect(detectStorageFileKind("/sdcard/config.xml", "config.xml")).toBeNull();
    expect(
      detectStorageFileKind(
        "/data/data/com.demo/files/datastore/user.preferences_pb",
        "user.preferences_pb"
      )
    ).toBe("datastore");
    expect(
      detectStorageFileKind("/data/data/com.demo/files/datastore/proto.pb", "proto.pb")
    ).toBe("datastore");
    expect(detectStorageFileKind("/sdcard/proto.pb", "proto.pb")).toBeNull();
  });
});

describe("matchesPathOrChild", () => {
  it("respects path segment boundaries", () => {
    expect(matchesPathOrChild("/data/app", "/data/app")).toBe(true);
    expect(matchesPathOrChild("/data/app/com.demo", "/data/app")).toBe(true);
    expect(matchesPathOrChild("/data/app2", "/data/app")).toBe(false);
    expect(matchesPathOrChild("/data/app2/base.apk", "/data/app")).toBe(false);
    expect(matchesPathOrChild("/sdcard/test", "/")).toBe(true);
  });
});
