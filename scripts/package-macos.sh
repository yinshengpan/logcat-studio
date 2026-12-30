#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

INSTALL_APP=0
BUILD_TARGET=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --install)
      INSTALL_APP=1
      shift
      ;;
    --target)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Error: --target requires a non-empty target triple." >&2
        exit 1
      fi
      BUILD_TARGET="$2"
      shift 2
      ;;
    --target=*)
      BUILD_TARGET="${1#*=}"
      if [[ -z "$BUILD_TARGET" ]]; then
        echo "Error: --target requires a non-empty target triple." >&2
        exit 1
      fi
      shift
      ;;
    -h|--help)
      cat <<EOF
Usage: $0 [--install] [--target <triple>]
  --install           Also install the built Logcat Studio.app into /Applications
  --target <triple>   Rust target triple (aarch64-apple-darwin, x86_64-apple-darwin,
                      or universal-apple-darwin)

Environment variables:
  APPLE_SIGNING_IDENTITY      Official Apple signing identity (uses Tauri native signing & bundling)
  LOGCAT_MACOS_SIGN_IDENTITY  Local self-signed code-signing identity name (auto-detects
                              "Logcat Studio Local"; falls back to standard ad-hoc signing;
                              set to "-" to force ad-hoc signing)
EOF
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -n "$BUILD_TARGET" ]]; then
  case "$BUILD_TARGET" in
    aarch64-apple-darwin|x86_64-apple-darwin|universal-apple-darwin)
      ;;
    *)
      echo "Error: Unsupported --target '$BUILD_TARGET' (allowed: aarch64-apple-darwin, x86_64-apple-darwin, universal-apple-darwin)." >&2
      exit 1
      ;;
  esac
fi

run_tauri_build() {
  if [[ -n "$BUILD_TARGET" ]]; then
    pnpm tauri build ${1+"$@"} --target "$BUILD_TARGET"
  else
    pnpm tauri build ${1+"$@"}
  fi
}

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

ENTITLEMENTS_PLIST="$ROOT_DIR/src-tauri/Entitlements.plist"
if [[ ! -f "$ENTITLEMENTS_PLIST" ]]; then
  echo "Error: macOS entitlements plist is missing: $ENTITLEMENTS_PLIST" >&2
  exit 1
fi

read -r APP_VERSION BUNDLE_IDENTIFIER < <(
  node -e '
    const fs = require("fs");
    const cfg = JSON.parse(fs.readFileSync("src-tauri/tauri.conf.json", "utf8"));
    if (!cfg.version || !cfg.identifier) process.exit(1);
    console.log(`${cfg.version} ${cfg.identifier}`);
  '
) || {
  echo "Error: Failed to read version/identifier from src-tauri/tauri.conf.json" >&2
  exit 1
}

CLEANUP_PATHS=()
cleanup_temp_paths() {
  if [[ ${#CLEANUP_PATHS[@]} -gt 0 ]]; then
    local p
    for p in "${CLEANUP_PATHS[@]}"; do
      if [[ -n "$p" && -e "$p" ]]; then
        rm -rf "$p"
      fi
    done
  fi
}
trap cleanup_temp_paths EXIT

detach_stale_volumes() {
  for vol in "/Volumes/Logcat Studio"*; do
    if [[ -d "$vol" ]]; then
      echo "Detaching stale volume: $vol"
      hdiutil detach -force "$vol" >/dev/null 2>&1 || true
    fi
  done
}

has_codesign_identity() {
  local target="$1"
  security find-identity -v -p codesigning 2>/dev/null | grep -Fq "\"$target\""
}

# 未指定正式 APPLE_SIGNING_IDENTITY 时接管签名：
# 优先使用本地自签代码签名证书（免 --timestamp），未找到则回退标准 ad-hoc（绑定 identifier 与 entitlements）。
# 不传 --deep，避免覆写内置 Google 签名的 platform-tools/adb。
sign_app_bundle() {
  local default_local_identity="Logcat Studio Local"
  local sign_identity="-"

  if [[ -n "${LOGCAT_MACOS_SIGN_IDENTITY:-}" ]]; then
    if [[ "$LOGCAT_MACOS_SIGN_IDENTITY" == "-" ]]; then
      sign_identity="-"
    elif has_codesign_identity "$LOGCAT_MACOS_SIGN_IDENTITY"; then
      sign_identity="$LOGCAT_MACOS_SIGN_IDENTITY"
    else
      echo "Error: Requested signing identity not found in keychain: $LOGCAT_MACOS_SIGN_IDENTITY" >&2
      exit 1
    fi
  elif has_codesign_identity "$default_local_identity"; then
    sign_identity="$default_local_identity"
  else
    sign_identity="-"
    echo "Notice: Local certificate \"$default_local_identity\" not found; falling back to standard ad-hoc signing."
    echo "        Same-version Camera permission will persist, but rebuilding may re-prompt."
    echo "        Tip: Create a self-signed code-signing certificate named \"$default_local_identity\" in Keychain Access"
    echo "             (or set LOGCAT_MACOS_SIGN_IDENTITY) to persist macOS TCC permissions across rebuilds."
  fi

  echo "Signing $APP_BUNDLE with identity: $sign_identity"
  codesign --force --sign "$sign_identity" \
    --identifier "$BUNDLE_IDENTIFIER" \
    --entitlements "$ENTITLEMENTS_PLIST" \
    "$APP_BUNDLE"
  codesign --verify --strict "$APP_BUNDLE"
  codesign -dvv "$APP_BUNDLE" 2>&1 | grep -E '^(Identifier|Signature|Authority|Info\.plist)=' || true
}

create_dmg_from_app() {
  local machine_arch dmg_arch dmg_output dmg_stage attempt max_attempts hdiutil_ok
  case "$BUILD_TARGET" in
    aarch64-apple-darwin) dmg_arch="aarch64" ;;
    x86_64-apple-darwin) dmg_arch="x64" ;;
    universal-apple-darwin) dmg_arch="universal" ;;
    "")
      machine_arch="$(uname -m)"
      case "$machine_arch" in
        arm64) dmg_arch="aarch64" ;;
        x86_64) dmg_arch="x64" ;;
        *) dmg_arch="$machine_arch" ;;
      esac
      ;;
    *) dmg_arch="$BUILD_TARGET" ;;
  esac

  mkdir -p "$DMG_DIR"
  dmg_output="$DMG_DIR/Logcat Studio_${APP_VERSION}_${dmg_arch}.dmg"
  dmg_stage="$(mktemp -d "${TMPDIR:-/tmp}/logcat-studio-dmg.XXXXXX")"
  CLEANUP_PATHS+=("$dmg_stage")

  # 使用 ditto 复制以完整保留代码签名与扩展属性
  ditto "$APP_BUNDLE" "$dmg_stage/Logcat Studio.app"
  ln -s /Applications "$dmg_stage/Applications"

  max_attempts=3
  hdiutil_ok=0
  for attempt in $(seq 1 "$max_attempts"); do
    detach_stale_volumes
    if hdiutil create -volname "Logcat Studio" -srcfolder "$dmg_stage" -ov -format UDZO "$dmg_output"; then
      hdiutil_ok=1
      break
    fi
    rm -f "$dmg_output"
    if [[ "$attempt" -lt "$max_attempts" ]]; then
      echo "hdiutil create failed (attempt ${attempt}/${max_attempts}); retrying after detaching stale mounts..." >&2
      sleep 2
    fi
  done
  if [[ "$hdiutil_ok" -ne 1 ]]; then
    echo "Error: hdiutil create failed after ${max_attempts} attempts: $dmg_output" >&2
    exit 1
  fi
  rm -rf "$dmg_stage"
}

detach_stale_volumes

if [[ -n "$BUILD_TARGET" ]]; then
  TARGET_RELEASE_DIR="$ROOT_DIR/src-tauri/target/$BUILD_TARGET/release"
else
  TARGET_RELEASE_DIR="$ROOT_DIR/src-tauri/target/release"
fi
APP_BUNDLE="$TARGET_RELEASE_DIR/bundle/macos/Logcat Studio.app"
DMG_DIR="$TARGET_RELEASE_DIR/bundle/dmg"
RELEASES_DIR="$ROOT_DIR/releases"

# 清理旧 .app 与 DMG，防止前端/Rust 编译失败时误判为 DMG 阶段失败而触发重复重试
rm -rf "$APP_BUNDLE"
rm -f "$DMG_DIR"/Logcat\ Studio_*.dmg

# GitHub Actions 等环境会将未配置的 secret 导出为空字符串 APPLE_SIGNING_IDENTITY=""；
# Tauri bundler 检测到该环境变量存在（即便为空字符串）仍会调用 `codesign --sign ""` 并失败，
# 因此在为空或仅含空白时显式 unset，确保走本地证书或标准 ad-hoc 签名分支。
_apple_signing_identity="${APPLE_SIGNING_IDENTITY:-}"
if [[ -z "${_apple_signing_identity//[[:space:]]/}" ]]; then
  unset APPLE_SIGNING_IDENTITY
fi
unset _apple_signing_identity

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  if ! run_tauri_build; then
    if [[ -d "$APP_BUNDLE" ]]; then
      echo "Initial build failed during bundling; retrying DMG step once after detaching stale mounts..."
      detach_stale_volumes
      sleep 1
      run_tauri_build --bundles dmg
    else
      exit 1
    fi
  fi
else
  run_tauri_build --bundles app
  sign_app_bundle
  create_dmg_from_app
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
  CLEANUP_PATHS+=("$STAGE_APP")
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
