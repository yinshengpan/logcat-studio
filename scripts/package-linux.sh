#!/usr/bin/env bash
set -euo pipefail
shopt -s nullglob

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

usage() {
  cat <<'EOF'
Usage: scripts/package-linux.sh [--bundles <list>] [--portable] [-h|--help]

Options:
  --bundles <list>  Comma-separated bundle targets (allowed: deb, appimage, rpm,
                    or 'none' when combined with --portable).
                    Default: deb,appimage
  --portable        Also archive a portable .tar.gz containing portable.flag
                    and (on x86_64) bundled platform-tools/. Can be used alone
                    with --bundles none.
  -h, --help        Show this help message and exit

Environment:
  NO_STRIP          Defaults to 'true' when building AppImage to work around
                    RELR stripping issues with linuxdeploy on Ubuntu 24.04 /
                    Fedora 40+. Set NO_STRIP=0 or NO_STRIP=false to re-enable
                    stripping.
EOF
}

BUNDLES_RAW="deb,appimage"
BUILD_PORTABLE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundles)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "Error: --bundles requires a non-empty comma-separated value." >&2
        exit 1
      fi
      BUNDLES_RAW="$2"
      shift 2
      ;;
    --bundles=*)
      BUNDLES_RAW="${1#*=}"
      if [[ -z "$BUNDLES_RAW" ]]; then
        echo "Error: --bundles requires a non-empty comma-separated value." >&2
        exit 1
      fi
      shift
      ;;
    --portable)
      BUILD_PORTABLE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# 显式拒绝末尾逗号（Bash IFS read 会静默丢弃尾空字段）
if [[ "$BUNDLES_RAW" == *, ]]; then
  echo "Error: Trailing comma / empty entry in --bundles list: '$BUNDLES_RAW'" >&2
  exit 1
fi

# 解析、校验并按原顺序去重 --bundles 参数
WANT_DEB=0
WANT_APPIMAGE=0
WANT_RPM=0
WANT_NONE=0
BUNDLE_LIST=()
IFS=',' read -r -a RAW_ITEMS <<< "$BUNDLES_RAW"
for item in "${RAW_ITEMS[@]}"; do
  if [[ -z "$item" ]]; then
    echo "Error: Empty entry in --bundles list: '$BUNDLES_RAW'" >&2
    exit 1
  fi
  case "$item" in
    deb)
      if [[ "$WANT_DEB" -eq 0 ]]; then
        WANT_DEB=1
        BUNDLE_LIST+=("deb")
      fi
      ;;
    appimage)
      if [[ "$WANT_APPIMAGE" -eq 0 ]]; then
        WANT_APPIMAGE=1
        BUNDLE_LIST+=("appimage")
      fi
      ;;
    rpm)
      if [[ "$WANT_RPM" -eq 0 ]]; then
        WANT_RPM=1
        BUNDLE_LIST+=("rpm")
      fi
      ;;
    none)
      WANT_NONE=1
      ;;
    *)
      echo "Error: Unsupported bundle target '$item' (allowed: deb, appimage, rpm, none)." >&2
      exit 1
      ;;
  esac
done

if [[ "$WANT_NONE" -eq 1 ]]; then
  if [[ ${#BUNDLE_LIST[@]} -gt 0 ]]; then
    echo "Error: '--bundles none' cannot be combined with other bundle targets: '$BUNDLES_RAW'" >&2
    exit 1
  fi
  if [[ "$BUILD_PORTABLE" -ne 1 ]]; then
    echo "Error: '--bundles none' must be used together with --portable." >&2
    exit 1
  fi
  BUNDLES="none"
else
  if [[ ${#BUNDLE_LIST[@]} -eq 0 ]]; then
    echo "Error: At least one bundle target must be specified." >&2
    exit 1
  fi
  BUNDLES="$(IFS=','; echo "${BUNDLE_LIST[*]}")"
fi

# 仅允许在 Linux 宿主机或容器内构建 Tauri Linux 产物
HOST_OS="$(uname -s)"
if [[ "$HOST_OS" != "Linux" ]]; then
  echo "Error: Linux packaging must run on a Linux host or container (detected: $HOST_OS)." >&2
  echo "Tauri v2 links against system libwebkit2gtk-4.1 and libgtk-3 and cannot cross-bundle from $HOST_OS." >&2
  exit 1
fi

# 构建前先校对 6 处清单与官网兜底版本号一致性（fail-fast）
pnpm version:check

# 探测系统构建与打包依赖（cc 用于 rusqlite bundled / zstd 编译）
MISSING_DEPS=()
if ! command -v cc >/dev/null 2>&1; then
  MISSING_DEPS+=("cc")
fi
if ! command -v pkg-config >/dev/null 2>&1; then
  MISSING_DEPS+=("pkg-config")
else
  if ! pkg-config --exists webkit2gtk-4.1; then
    MISSING_DEPS+=("webkit2gtk-4.1")
  fi
  if ! pkg-config --exists gtk+-3.0; then
    MISSING_DEPS+=("gtk+-3.0")
  fi
fi

if [[ "$BUNDLES" != "none" ]]; then
  if [[ "$WANT_DEB" -eq 1 ]] && ! command -v dpkg-deb >/dev/null 2>&1; then
    MISSING_DEPS+=("dpkg-deb")
  fi
  if [[ "$WANT_APPIMAGE" -eq 1 ]]; then
    if ! command -v patchelf >/dev/null 2>&1; then
      MISSING_DEPS+=("patchelf")
    fi
    if ! command -v file >/dev/null 2>&1; then
      MISSING_DEPS+=("file")
    fi
  fi
  if [[ "$WANT_RPM" -eq 1 ]] && ! command -v rpmbuild >/dev/null 2>&1; then
    MISSING_DEPS+=("rpmbuild")
  fi
fi

if [[ ${#MISSING_DEPS[@]} -gt 0 ]]; then
  echo "Error: Missing required build/packaging dependencies: ${MISSING_DEPS[*]}" >&2
  cat >&2 <<'EOF'

Install dependencies on your distribution:
  Ubuntu / Debian:
    sudo apt update && sudo apt install -y \
      build-essential curl wget file libxdo-dev \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
      librsvg2-dev libssl-dev patchelf pkg-config
    # Optional (only needed for --bundles rpm):
    sudo apt install -y rpm
  Fedora:
    sudo dnf install -y \
      gcc curl wget file webkit2gtk4.1-devel gtk3-devel \
      libappindicator-gtk3-devel librsvg2-devel openssl-devel \
      patchelf pkgconf-pkg-config rpm-build
  Arch Linux:
    sudo pacman -S --needed \
      base-devel curl wget file webkit2gtk-4.1 gtk3 \
      libayatana-appindicator librsvg openssl patchelf pkgconf rpm-tools
EOF
  exit 1
fi

# 校验架构与内置官方精简 adb（Google 官方 Linux platform-tools 仅提供 x86_64）
ARCH="$(uname -m)"
BUNDLED_PT_DIR="$ROOT_DIR/src-tauri/resources/platform-tools/linux"
BUNDLED_ADB="$BUNDLED_PT_DIR/adb"
BUNDLED_NOTICE="$BUNDLED_PT_DIR/NOTICE.txt"
TAURI_BUILD_ARGS=()
INCLUDE_BUNDLED_PT=0

if [[ "$ARCH" == "x86_64" ]]; then
  if [[ ! -f "$BUNDLED_ADB" ]]; then
    echo "Error: Bundled Linux adb is missing: $BUNDLED_ADB" >&2
    exit 1
  fi
  if [[ ! -x "$BUNDLED_ADB" ]]; then
    echo "Error: Bundled Linux adb is not executable: $BUNDLED_ADB" >&2
    echo "Fix with: chmod +x \"$BUNDLED_ADB\"" >&2
    exit 1
  fi
  if [[ ! -f "$BUNDLED_NOTICE" ]]; then
    echo "Error: Bundled Linux NOTICE.txt is missing: $BUNDLED_NOTICE" >&2
    exit 1
  fi

  # 校验 ELF 64-bit little-endian x86-64 文件头，防止误塞其他架构二进制
  ELF_HDR="$(od -An -tx1 -N 20 "$BUNDLED_ADB" | tr -d '[:space:]')"
  if [[ ${#ELF_HDR} -lt 40 \
    || "${ELF_HDR:0:8}" != "7f454c46" \
    || "${ELF_HDR:8:2}" != "02" \
    || "${ELF_HDR:10:2}" != "01" \
    || "${ELF_HDR:36:4}" != "3e00" ]]; then
    echo "Error: Bundled Linux adb is not a valid ELF 64-bit little-endian x86-64 binary: $BUNDLED_ADB" >&2
    exit 1
  fi
  INCLUDE_BUNDLED_PT=1
else
  echo "Warning: Host architecture is '$ARCH'. Google official Linux platform-tools only ships x86_64 adb." >&2
  echo "Warning: Skipping bundled adb via --config override; runtime will fall back to system adb." >&2
  # 必须使用空数组 [] 而不是 {}：Tauri v2 采用 RFC 7396 JSON Merge Patch，{} 会保留原对象键
  TAURI_BUILD_ARGS+=(--config '{"bundle":{"resources":[]}}')
  INCLUDE_BUNDLED_PT=0
fi

RELEASE_OUT="$ROOT_DIR/src-tauri/target/release"
BUNDLE_DIR="$RELEASE_OUT/bundle"
DEB_DIR="$BUNDLE_DIR/deb"
APPIMAGE_DIR="$BUNDLE_DIR/appimage"
RPM_DIR="$BUNDLE_DIR/rpm"
RELEASES_DIR="$ROOT_DIR/releases"

# 仅清理本次启用目标的旧产物，避免归档过期文件
if [[ "$WANT_DEB" -eq 1 ]]; then
  rm -f "$DEB_DIR"/*.deb
fi
if [[ "$WANT_APPIMAGE" -eq 1 ]]; then
  rm -f "$APPIMAGE_DIR"/*.AppImage
  # 规避 Ubuntu 24.04 / Fedora 40+ 新版 strip 与 linuxdeploy 的 RELR 兼容问题；
  # 显式传入 NO_STRIP=0 / false 时 unset，避免 linuxdeploy 将非空字符串当作真值
  if [[ -z "${NO_STRIP+x}" ]]; then
    export NO_STRIP="true"
  elif [[ "${NO_STRIP}" == "0" || "${NO_STRIP}" == "false" ]]; then
    unset NO_STRIP
  fi
fi
if [[ "$WANT_RPM" -eq 1 ]]; then
  rm -f "$RPM_DIR"/*.rpm
fi

echo "Building Logcat Studio for Linux ($ARCH) with bundles: $BUNDLES"
if [[ "$BUNDLES" == "none" ]]; then
  pnpm tauri build --no-bundle "${TAURI_BUILD_ARGS[@]}"
else
  pnpm tauri build --bundles "$BUNDLES" "${TAURI_BUILD_ARGS[@]}"
fi

mkdir -p "$RELEASES_DIR"

archive_matches() {
  local label="$1"
  local dir="$2"
  shift 2
  local files=("$@")
  if [[ ${#files[@]} -eq 0 ]]; then
    echo "Error: No $label found under $dir" >&2
    exit 1
  fi
  for f in "${files[@]}"; do
    local dest="$RELEASES_DIR/$(basename "$f")"
    cp -f "$f" "$dest"
    echo "Archived $label: $dest ($(du -h "$dest" | cut -f1))"
  done
}

if [[ "$WANT_DEB" -eq 1 ]]; then
  debs=("$DEB_DIR"/*.deb)
  archive_matches "DEB" "$DEB_DIR" "${debs[@]}"
fi
if [[ "$WANT_APPIMAGE" -eq 1 ]]; then
  appimages=("$APPIMAGE_DIR"/*.AppImage)
  archive_matches "AppImage" "$APPIMAGE_DIR" "${appimages[@]}"
fi
if [[ "$WANT_RPM" -eq 1 ]]; then
  rpms=("$RPM_DIR"/*.rpm)
  archive_matches "RPM" "$RPM_DIR" "${rpms[@]}"
fi

if [[ "$BUILD_PORTABLE" -eq 1 ]]; then
  VERSION="$(node -p "JSON.parse(require('fs').readFileSync('package.json','utf8')).version")"
  case "$ARCH" in
    x86_64) PORTABLE_ARCH="amd64" ;;
    aarch64) PORTABLE_ARCH="arm64" ;;
    *) PORTABLE_ARCH="$ARCH" ;;
  esac

  BIN_PATH="$RELEASE_OUT/logcat-studio"
  if [[ ! -f "$BIN_PATH" ]]; then
    echo "Error: Compiled binary not found: $BIN_PATH" >&2
    exit 1
  fi

  PORTABLE_STAGE="$RELEASE_OUT/portable-stage"
  PORTABLE_NAME="logcat-studio_${VERSION}_${PORTABLE_ARCH}_portable"
  PORTABLE_DIR="$PORTABLE_STAGE/$PORTABLE_NAME"
  PORTABLE_ARCHIVE="$RELEASES_DIR/${PORTABLE_NAME}.tar.gz"

  rm -rf "$PORTABLE_STAGE"
  trap 'rm -rf "$PORTABLE_STAGE"' EXIT
  mkdir -p "$PORTABLE_DIR"

  cp -p "$BIN_PATH" "$PORTABLE_DIR/logcat-studio"
  : > "$PORTABLE_DIR/portable.flag"
  if [[ "$INCLUDE_BUNDLED_PT" -eq 1 ]]; then
    mkdir -p "$PORTABLE_DIR/platform-tools"
    cp -p "$BUNDLED_ADB" "$PORTABLE_DIR/platform-tools/adb"
    cp -p "$BUNDLED_NOTICE" "$PORTABLE_DIR/platform-tools/NOTICE.txt"
  fi

  tar -C "$PORTABLE_STAGE" -czf "$PORTABLE_ARCHIVE" "$PORTABLE_NAME"
  echo "Archived Portable tar.gz: $PORTABLE_ARCHIVE ($(du -h "$PORTABLE_ARCHIVE" | cut -f1))"
fi
