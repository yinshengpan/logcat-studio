#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

INSTALL_APP=0
for arg in "$@"; do
  case "$arg" in
    --install)
      INSTALL_APP=1
      ;;
    -h|--help)
      echo "Usage: $0 [--install]"
      echo "  --install  Also install the built Logcat Studio.app into /Applications"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

# 构建前先校对 6 处清单与官网兜底版本号与内置 adb 可执行性（fail-fast）
pnpm version:check

BUNDLED_ADB="$ROOT_DIR/src-tauri/resources/platform-tools/macos/adb"
if [[ ! -x "$BUNDLED_ADB" ]]; then
  echo "Error: Bundled macOS adb is missing or not executable: $BUNDLED_ADB" >&2
  exit 1
fi
BUNDLED_NOTICE="$ROOT_DIR/src-tauri/resources/platform-tools/macos/NOTICE.txt"
if [[ ! -f "$BUNDLED_NOTICE" ]]; then
  echo "Error: Bundled macOS platform-tools NOTICE.txt is missing: $BUNDLED_NOTICE" >&2
  exit 1
fi

detach_stale_volumes() {
  for vol in "/Volumes/Logcat Studio"*; do
    if [[ -d "$vol" ]]; then
      echo "Detaching stale volume: $vol"
      hdiutil detach -force "$vol" >/dev/null 2>&1 || true
    fi
  done
}

detach_stale_volumes

APP_BUNDLE="$ROOT_DIR/src-tauri/target/release/bundle/macos/Logcat Studio.app"
DMG_DIR="$ROOT_DIR/src-tauri/target/release/bundle/dmg"
RELEASES_DIR="$ROOT_DIR/releases"

# 清理旧 .app 与 DMG，防止前端/Rust 编译失败时误判为 DMG 阶段失败而触发重复重试
rm -rf "$APP_BUNDLE"
rm -f "$DMG_DIR"/Logcat\ Studio_*.dmg

if ! pnpm tauri build; then
  if [[ -d "$APP_BUNDLE" ]]; then
    echo "Initial build failed during bundling; retrying DMG step once after detaching stale mounts..."
    detach_stale_volumes
    sleep 1
    pnpm tauri build --bundles dmg
  else
    exit 1
  fi
fi

dmgs=("$DMG_DIR"/Logcat\ Studio_*.dmg)
if [[ ${#dmgs[@]} -eq 0 ]]; then
  echo "Error: No DMG found under $DMG_DIR" >&2
  exit 1
fi

mkdir -p "$RELEASES_DIR"
for dmg in "${dmgs[@]}"; do
  cp -f "$dmg" "$RELEASES_DIR/$(basename "$dmg")"
  echo "Archived DMG: $RELEASES_DIR/$(basename "$dmg") ($(du -h "$RELEASES_DIR/$(basename "$dmg")" | cut -f1))"
done

if [[ "$INSTALL_APP" -eq 1 ]]; then
  if pgrep -x "logcat-studio" >/dev/null 2>&1; then
    echo "Quitting running Logcat Studio..."
    osascript -e 'tell application "Logcat Studio" to quit' >/dev/null 2>&1 || true
    for _ in $(seq 1 10); do
      if ! pgrep -x "logcat-studio" >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
    done
    if pgrep -x "logcat-studio" >/dev/null 2>&1; then
      echo "Error: Logcat Studio did not exit in time; aborting install to avoid corrupting the running app." >&2
      exit 1
    fi
  fi

  DEST_APP="/Applications/Logcat Studio.app"
  STAGE_APP="/Applications/Logcat Studio.app.new"
  BACKUP_APP="/Applications/Logcat Studio.app.old"
  cleanup_stage_app() {
    rm -rf "$STAGE_APP"
  }
  trap cleanup_stage_app EXIT
  rm -rf "$STAGE_APP" "$BACKUP_APP"
  ditto "$APP_BUNDLE" "$STAGE_APP"
  if [[ -d "$DEST_APP" ]]; then
    mv "$DEST_APP" "$BACKUP_APP"
  fi
  if mv "$STAGE_APP" "$DEST_APP"; then
    rm -rf "$BACKUP_APP"
  else
    if [[ -d "$BACKUP_APP" ]]; then
      mv "$BACKUP_APP" "$DEST_APP"
    fi
    rm -rf "$STAGE_APP"
    echo "Error: Failed to replace $DEST_APP" >&2
    exit 1
  fi

  echo "Installed: $DEST_APP"
  if [[ -x "$DEST_APP/Contents/Resources/platform-tools/adb" ]]; then
    "$DEST_APP/Contents/Resources/platform-tools/adb" version | head -n 2
  else
    echo "Error: Installed app is missing executable platform-tools/adb" >&2
    exit 1
  fi
fi
