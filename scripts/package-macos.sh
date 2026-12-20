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

rm -f "$DMG_DIR"/Logcat\ Studio_*.dmg

if ! pnpm tauri build; then
  if [[ -d "$APP_BUNDLE" ]]; then
    echo "Initial build failed during bundling; retrying DMG step once after detaching stale mounts..."
    detach_stale_volumes
    sleep 1
    pnpm tauri build -- --bundles dmg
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
  fi
  rm -rf "/Applications/Logcat Studio.app"
  ditto "$APP_BUNDLE" "/Applications/Logcat Studio.app"
  echo "Installed: /Applications/Logcat Studio.app"
  if [[ -x "/Applications/Logcat Studio.app/Contents/Resources/platform-tools/adb" ]]; then
    "/Applications/Logcat Studio.app/Contents/Resources/platform-tools/adb" version | head -n 2
  fi
fi
