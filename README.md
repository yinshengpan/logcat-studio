<div align="center">

<img src="src-tauri/icons/128x128.png" width="88" alt="Logcat Studio" />

# Logcat Studio

**A modern desktop Android / iOS Logcat & Mars Xlog analyzer**

[![Release](https://img.shields.io/github/v/release/yinshengpan/logcat-studio?color=3574f0)](https://github.com/yinshengpan/logcat-studio/releases/latest) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev) [![Rust](https://img.shields.io/badge/Rust-2024-000000?logo=rust&logoColor=white)](https://www.rust-lang.org) [![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#installation)

**English** | [简体中文](README.zh-CN.md)

[Live Preview & Website](https://logcat.pc.ci) · [Installation](#installation) · [Features](#features) · [Query Syntax](#query-syntax) · [Shortcuts](#keyboard-shortcuts) · [Architecture & Development](#architecture--development)

<br />

<img src="docs/images/screenshot.png" alt="Logcat Studio showing live Android logs from a connected Pixel 5" width="900" />

<br />

| `20 MB` | `2 GiB` | `Rust` | `:5037` |
| :---: | :---: | :---: | :---: |
| Ring buffer (`1–256 MB` adjustable) | Streaming R8 `mapping.txt` index | Native Mars Xlog decryption | Shared ADB port with AS |

</div>

---

## Installation

Visit [**logcat.pc.ci**](https://logcat.pc.ci) (interactive online preview with OS auto-detection) or [**GitHub Releases**](https://github.com/yinshengpan/logcat-studio/releases) to download the latest build:

| Platform | Packages | Notes |
| :--- | :--- | :--- |
| **macOS** | `.dmg` (`arm64` for Apple Silicon, `x64` for Intel) | Open and drag **Logcat Studio** into **Applications** |
| **Windows** | NSIS `.exe`, `.msi`, or portable `.zip` | Per-user NSIS install by default (no UAC prompt); portable ZIP runs anywhere |
| **Linux** | `.AppImage`, `.deb`, `.rpm`, or portable `.tar.gz` | Ubuntu 22.04/24.04 `.AppImage` needs `libfuse2` / `libfuse2t64` or `--appimage-extract-and-run`; `arm64` uses system `adb` |

> [!IMPORTANT]
> **First launch of unsigned builds**
>
> Builds are not yet signed or notarized with an Apple Developer ID or Windows code-signing certificate:
> - **macOS**: if Gatekeeper says *"Logcat Studio is damaged and can't be opened"*, **do NOT click "Move to Trash"**. Click **Cancel**, then run:
>   ```bash
>   xattr -cr "/Applications/Logcat Studio.app"
>   ```
> - **Windows**: if SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.

---

## Features

- **IntelliJ IDEA New UI & native desktop feel**: system / dark / light themes, English / Chinese UI, native cold-start splash cards, optional menu bar / system tray mode, and JSON config import/export that strips local paths and private keys.
- **1:1 Android Studio query syntax**: two-layer semantic highlighting, `Ctrl+Space` completion, full favorites retention, 20-item deduplicated history, `package:mine`, and `applicationId` auto-detection from `build.gradle(.kts)`.
- **Zero-config bundled ADB & device tools**: reuses your local SDK first and falls back to bundled official `platform-tools` on port `:5037`, plus Wi-Fi pairing / mDNS, docked Device Explorer, standalone ADB Tools, and `scrcpy` auto-detection.
- **iOS live logs, pairing, CoreDevice controls & Device Explorer (pure-Rust `idevice` / `usbmuxd`)**: discovers USB/Wi-Fi iOS devices without Xcode (no elevation on macOS/Linux/Windows; on Windows it connects to local AMDS `127.0.0.1:27015` via pure user-space `jktcp` with zero WinTun—standard non-admin accounts can install Microsoft Store **Apple Devices** and keep it **open/minimized in the background**, with userspace CoreDevice support on **iOS 17.4+ (including iOS 27+ Cryptex1)** and automatic reuse of `%USERPROFILE%\.pymobiledevice3` DDI caches; the built-in User Guide can export the 1-click no-admin setup & 7-point check script `scripts/windows-ios-setup.cmd`), offers 1-click **Trust & Pair** (crucial on Windows), streams structured `os_trace_relay` logs (with automatic `syslog_relay` fallback), resolves executable names to Bundle IDs, defaults to the **App** (`-buffer:system`) noise filter (filtering `com.apple.*` and bare Apple framework noise) with Darwin crash recognition, and exposes `/CrashReports` (`.ips`/`.crash` with `flush_reports`), `/Apps/<bundle_id>` (Debuggable container / File Sharing sandbox with automatic binary `.plist` → XML preview and read-only SQLite opening), and `/Media` directly in the docked Device Explorer. On **macOS**, USB-connected iOS devices also get native `CoreMediaIO` + `AVFoundation` **60fps MP4 Screen Recording** (optional audio capture requesting Microphone permission on demand) and **Live Read-Only Screen Preview** with zero Developer Mode or DDI required (first use prompts for macOS Camera permission), plus automatic `CoreMediaIO` screenshot fallback when Developer Mode/DDI is unavailable (and non-preempting reuse during active `stdout` capture when Camera permission is already granted). On **Windows / Linux**, USB-connected devices exposing `com.apple.coredevice.displayservice` (e.g., iOS 26/27+) get driverless, zero-WinTun, no-admin **HEVC MP4 Screen Recording** and **WebCodecs Live Read-Only Screen Preview** over the pure-Rust `idevice display_stream` + `jktcp` userspace tunnel (requires Developer Mode + DDI), featuring aspect-matched auto-sizing, silent non-focus-stealing auto-reconnect, theme-aware background, clean device name (`model`) window titles with live OS version header, and **shared RSD tunnel multiplexing** so bidirectional clipboard sync and screenshots keep working during mirroring or recording. The built-in User Guide includes a dedicated **Connect iPhone on Windows** tab split into non-technical 2-tier steps plus collapsible CLI references. Over a pure user-space `CoreDeviceProxy` + `jktcp` RSD tunnel (zero WinTun), it also supports **Screenshot** (iOS 17+ `screencaptureservice` / DVT fallback; iOS ≤16 `screenshotr`), **Bidirectional Clipboard Sync** (iOS 17+ `pasteboardservice`), and **App Force Stop & Restart** (iOS 17+ `appservice`, attaching `openstdiosocket` on restart to capture plaintext `stdout`/`stderr` console output). Developer Mode and a local DDI (Xcode numbered `iOS_DDI/Restore` manifests on macOS, or **Settings → Tools → iOS DDI Directory** / `%LOCALAPPDATA%\LogcatStudio\ios-ddi` / `~/.logcat-studio/ios-ddi` / `LOGCAT_STUDIO_IOS_DDI_DIR`) are checked and auto-mounted on demand when required. Initial personalization calls `http://gs.apple.com` directly (system HTTP proxies are not applied by `idevice` TSS).
- **Multi-pane splits & timeline analysis**: recursive horizontal/vertical splits with loop-guarded timeline sync, `+Δt` elapsed delta column, Bookmarks drawer with Markdown export, and smart `{JSON}` preview with `ChunkedDebugTree` reassembly.
- **Crash / ANR de-duplication & R8 Retrace**: merges Java Crash, Native Crash (tombstone / Scudo / ART Abort), and duplicate ANRs; streams `mapping.txt` up to `2 GiB` with clickable stack links to your external editor.
- **Pure-Rust Mars Xlog decryptor**: standalone window with native `secp256k1` ECDH (session-key cached) + 16-round TEA decryption, `zlib` / `zstd` decompression, streaming `BufWriter` atomic output, truncated crash-tail recovery, batch directory mode, and local-only key profiles.
- **App Storage Inspector**: standalone SQLite read-only snapshot viewer (replays `-wal`, dual-layer **SQL keyword syntax highlighting** with a built-in **15-example categorized SQL Guide** that injects the active table and supports 1-click insert/copy, 12s-guarded read-only SQL, CSV/JSON export), plus force-stop transactional editing for SharedPreferences XML and Jetpack DataStore (`.preferences_pb`).
- **APK Inspector, Analyzer & Decompiler (16 KB Check, R8 & JADX)**: standalone dual-mode window (**APK Analyzer** / **Code Decompile**). Analyzer runs pure-Rust ZIP/ZIP64 scanning for package size breakdown, virtualized files tree, largest files, Native `.so` **16 KB page-size alignment** (ELF `PT_LOAD` + ZIP offset + `extractNativeLibs`), DEX 64K limits & package size estimates, CRC-32 duplicate detection, core `AndroidManifest.xml` declarations (`uses-permission`, `queries`, `meta-data`, features/libraries) & signing schemes (v1/v2/v3/v3.1), interactive `resources.arsc` explorer, inline previews (images, XML, text, hex), and dual-APK diff. Decompiler combines fast DEX symbol indexing, 4-state R8/ProGuard `mapping.txt` diagnosis with copyable `-keep` rules, on-demand background full-APK `jadx` workspace caching, Save APK copy, and full-source folder export reusing the ready cache.
- **Pure-Rust Android Network Capture (HTTP / HTTPS MITM / WebSocket / SSE)**: standalone window with zero external runtime (`hyper` + `tokio-rustls` + `rcgen`). Features 1-click USB `adb reverse` capture (auto-restores device proxy on stop/exit), optional Wi-Fi LAN mode, upstream proxy chaining, smart CA status check with 1-click User CA push / Root `tmpfs` system CA overlay & `http://logcat.proxy/ca.crt`, domain decrypt/passthrough SSL rules, transparent RFC 6455 WebSocket frame capture, streaming SSE, auto-decompressed body preview (`gzip`/`deflate`/`zstd`/`br`), **Map Local / Map Remote**, **Request Repeat & Edit-and-Replay**, **Request/Response Breakpoints**, **Weak-Network Throttling** (latency/bandwidth/packet loss), Copy cURL, Export HAR 1.2, and 1-click **View in Logcat (±2s)**.
- **Clipboard bridge, media & diagnostics**: APK-free bidirectional `app_process` clipboard sync for Android plus iOS 17+ USB `pasteboardservice` sync (pulling phone clipboard **text or images** straight into the PC clipboard on both platforms—with EXIF orientation correction, Android `BitmapFactory` transcoding fallback, and macOS CoreImage / iOS JPEG fallback for HEIC/HEIF/AVIF), screenshot & hardened MP4 recording, drag-and-drop for `.logcat` / `.xlog` / `.apk` / `.db` / `.xml` / `.preferences_pb`, and one-click redacted diagnostics export.

<details>
<summary>Full feature details & 6-level ADB discovery strategy</summary>

### Detailed capabilities

- **Cold-start splash & tray**: macOS uses a native AppKit `600×375` dark illustration card with transparent main-window prewarm and `0.22s` cross-fade; Windows uses a borderless zero-script `splash.html` window; Linux uses a smooth in-window fade-out overlay. Optional macOS menu bar / Hide Dock and Windows system tray modes persist locally to avoid startup flicker (left-click toggles window, right-click opens menu).
- **Query ergonomics & viewport interactions**: clicking an alias chip or foreground-app button replaces the previous positive `package:` filter while keeping other conditions. Tabs support a `+` button right beside the tab strip, middle-click close, double-click to create (Windows/Linux; macOS preserves native title-bar zoom), drag reorder, and `Cmd/Ctrl+Shift+T` reopen, while buffer usage lives in the fixed bottom status bar without jitter. In-view search (`Cmd/Ctrl+F`) offers 1-click "Convert to Filter" preserving regex escapes. Soft clear keeps earlier logs restorable via a banner; oversized offline files show a truncation notice; `▶ PROCESS STARTED` / `■ PROCESS ENDED` dividers ignore level filters; scrolling up displays a floating "Back to bottom / N new logs" pill.
- **Device Explorer & ADB Tools**: the docked right-side Explorer is resizable, skips ADB polling while hidden, preserves tree state across toggles, renders via virtualized TreeTable, provides quick-jump shortcuts, editable path jumping (`Cmd/Ctrl+L`), inline rename (`F2`), Modified time & Size (permissions on hover), multi-user `run-as` sandboxes, and opens `.log`/`.xlog` directly. Standalone ADB Tools lazily loads tabs and refreshes top Activity on switch, covering App Manager (virtualized list with viewport batch label resolution, first-install / last-update timestamps with sorting, drag-and-drop `.apk` install with `-t` testOnly option, `Debuggable`/installer badges, keep-data uninstall, clear-data + restart, and batched permission count feedback), Device Debug (overview, Wi-Fi SSID, layout bounds, dark mode, font scale), standalone HTTP Proxy (global proxy, recent history, computer system proxy auto-detection with one-click LAN sync, host LAN IP quick ports, and direct Network Proxy launcher), DeepLink / Unicode text push, and background **Bugreport** `.zip` capture with progress & cancel. The built-in User Guide footer also links directly to the official website (`logcat.pc.ci`).
- **App Storage safety guards**: SQLite uses bundled `rusqlite`, read-only SQL features live keyword highlighting, a 15-example categorized SQL Guide modal, `Cmd/Ctrl+Enter` execution, and a PRAGMA allowlist, exporting UTF-8 BOM CSV/JSON. XML and `.preferences_pb` force-stop the app before atomic writes (with optional auto-restart) and guard unsaved drafts before switching, refreshing, or closing. `EncryptedSharedPreferences`, `bytes` entries, and custom Proto `.pb` files stay read-only with generic Proto Wire decoding.
- **Clipboard bridge & `scrcpy`**: the embedded DEX bridge supports Android 6–17 across macOS/Windows/Linux (enable *USB debugging (Security settings)* on Xiaomi/OPPO ROMs if blocked). `scrcpy` is auto-detected from `PATH` and Homebrew / Scoop / WinGet / Chocolatey (preferring real directories over shims on Windows), reuses the active `adb` with clipboard sync enabled by default, supports multi-device concurrent sessions with deduplication, closes on app exit, skips UHID on emulators, and applies targeted fallback retries (`--no-audio`, `-m 1920`, disable UHID).
- **Config backup, update check & diagnostics**: JSON config import/export strips local paths (ADB, Source Root, Mapping, `jadx`) and editor command templates. Update checks query the latest GitHub Release and only offer to open the download page. **Settings → Media & Backup** exports a sanitized JSON diagnostics bundle without ever reading credentials, private keys, or Vault files.
- **Smart `{JSON}` preview**: detects structured objects/arrays anywhere in a line, pins the `{JSON}` badge at the start (never scrolls away or pollutes copy selection), ignores `[pid]`, empty containers, and scalar noise, and provides syntax highlighting with in-JSON search navigation.

### 6-level ADB discovery priority (`src-tauri/src/adb.rs`)

1. **Custom path**: explicit `adb` executable or directory configured in Settings.
2. **SDK environment variables**: `platform-tools/adb(.exe)` under `ANDROID_HOME` or `ANDROID_SDK_ROOT`.
3. **Default SDK & package managers**: macOS `~/Library/Android/sdk/platform-tools` / Homebrew, Windows `%LOCALAPPDATA%\Android\Sdk\platform-tools` / Scoop / Chocolatey, Linux `~/Android/Sdk/platform-tools`.
4. **System `PATH`**: any executable `adb` discovered on `PATH`.
5. **Portable directory fallback**: next to the app binary, or under `platform-tools/` / `adb/`.
6. **Bundled trimmed official `platform-tools`**: loaded from Tauri `resource_dir` (macOS: `adb`; Windows: `adb.exe`, `AdbWinApi.dll`, `AdbWinUsbApi.dll`; Linux x86_64: `adb`).

All modes share standard port `5037` and prefer your local Android SDK `adb` to avoid version conflicts with Android Studio; machines without an SDK work out of the box.

</details>

---

## Query Syntax

| Example | Description |
| :--- | :--- |
| `package:mine` / `pkg:com.demo` | Filter by package alias or package substring |
| `tag:OkHttp` / `tag=:MainActivity` | Tag substring match / `=:` exact match |
| `tag~:^Http.*` or `/regex/` | `~:` or `/.../` regex match |
| `message:timeout` / `line:error` / `process:app` | Match message body, whole line or process name |
| `-tag:Chatty` / `-package:eu` | `-` prefix negates the condition |
| `level:warn` / `level=:error` | Minimum level (`verbose`/`debug`/`info`/`warn`/`error`/`assert`); `=:` exact match |
| `age:5m` | Relative time window (`s` / `m` / `h` / `d`) |
| `from:12:00:00 to:12:05:00` | Absolute time bounds (`HH:MM:SS`, `YYYY-MM-DD_HH:MM:SS`, `YYYY-MM-DDTHH:MM:SS`, Unix seconds) |
| `is:crash` / `is:stacktrace` / `is:firebase` | Filter crashes, stack traces or Firebase logs |
| `pid:1234` / `tid:5` | Exact process ID / thread ID |
| `buffer:crash` / `buf:main` | Filter by log buffer (`main` / `system` / `crash` / `events` / `radio`) |
| `name:"Payment" (tag:Pay \| level:error)` | Name a filter, combined with `&` (AND), `\|` (OR) and `()` grouping |

---

## Keyboard Shortcuts

On macOS use `⌘ (Cmd)` (without hijacking standard `⌃` text-editing keys); on Windows / Linux use `Ctrl`. Common bindings can be searched and customized in **Settings → Keymap**:

| macOS | Windows / Linux | Action |
| :--- | :--- | :--- |
| `⌘ T` / `⌘ W` | `Ctrl + T` / `Ctrl + W` | New tab / close current split, tab, or standalone tool window |
| `⌘ ⇧ T` | `Ctrl + Shift + T` | Reopen last closed tab |
| `⌘ D` / `⌘ ⇧ D` | `Ctrl + D` / `Ctrl + Shift + D` | Split right / split down |
| `⌘ 1–9` | `Ctrl + 1–9` | Switch to tab N |
| `⌘ L` | `Ctrl + L` | Focus filter bar |
| `⌃ Space` / `⌥ /` | `Ctrl + Space` / `Alt + /` | Trigger filter bar auto-completion |
| `⌘ F` | `Ctrl + F` | Find in view (case-sensitive / regex, seeds selection) |
| `Enter` / `⇧ Enter` | `Enter` / `Shift + Enter` | Next / previous match |
| `⌘ K` | `Ctrl + K` | Clear the log view (optionally clears the device buffer per setting) |
| `↑` / `↓` | `↑` / `↓` | Move active row |
| `⇧ ↑/↓` / `⇧ Click` | `Shift + ↑/↓` / `Shift + Click` | Extend range selection |
| `⌘ C` | `Ctrl + C` | Copy selected rows (formatted) |
| `⌘ B` | `Ctrl + B` | Toggle bookmark on current row |
| `⌘ +` / `⌘ -` / `⌘ 0` | `Ctrl + +` / `Ctrl + -` / `Ctrl + 0` | Increase / decrease / reset font size (12px) |
| `⌘ ,` | `Ctrl + ,` | Open Settings |
| `⌘ Enter` | `Ctrl + Enter` | Save Settings / Start Xlog decrypt / Run read-only SQL in Storage Inspector |
| `Esc` | `Esc` | Close modal, dropdown, or context menu |

---

## Architecture & Development

- **Frontend (`src/`)**: React 19 + TypeScript + Vite 8 + `@tanstack/react-virtual` + `lucide-react`
- **Backend (`src-tauri/`)**: Tauri v2 + Rust (Edition 2024), built on `tokio`, `regex`, `chrono`, `rusqlite`, `quick-xml`, `k256`, `flate2`, `zstd`, `arboard`, `image`, `reqwest`

```text
Android (ADB :5037) / iOS (usbmuxd / CoreDevice) / Offline Files (.logcat, .xlog, .db, .xml, .preferences_pb)
            │
            ▼
Rust Backend (src-tauri/)
  ├─ stream / parser / query     (VecDeque incremental filter · ring buffer · crash/ANR dedup)
  ├─ ios                         (usbmuxd · os_trace · AFC · CoreDevice / display_stream)
  ├─ retrace / xlog / storage    (2 GiB streaming index · ECDH+TEA decrypt · SQLite WAL snapshot)
  ├─ apk_analyzer / dex_index    (ZIP/ZIP64 · ELF 16 KB check · AXML & ARSC explorer · DEX 64K)
  ├─ proxy                       (hyper + rustls MITM · WS/SSE tap · CA setup · HAR 1.2)
  └─ adb / explorer / bugreport  (6-level discovery · ClipBridge DEX · scrcpy auto-detect)
            │  Tauri IPC (163 commands · 25 events)
            ▼
React 19 UI (src/)
  └─ Virtual Viewport · QueryBar · SplitView · Crash/Bookmarks · Standalone Tool Windows
```

```bash
pnpm install     # Install frontend dependencies
pnpm tauri dev   # Start desktop dev mode (Vite + Rust backend)
pnpm check       # Full check: version:check + lint + test + build + fmt:check + cargo test + clippy
```

<details>
<summary>Repository layout</summary>

```text
├── splash.html                  # Zero-script static splash card entry for Windows
├── src/                         # React 19 + TypeScript frontend
│   ├── api/                     # Unified typed Tauri IPC layer (split by domain, re-exported by tauri.ts)
│   ├── hooks/                   # Core hooks (persistence, tabs, search, Device Explorer, shortcuts, etc.)
│   ├── components/              # Viewport, QueryBar, SplitView, drawers, Device Explorer, tool-window shell & modals
│   ├── utils/                   # Query syntax, keymap, folding, bookmarks, diagnostics, backup utils + tests
│   ├── styles/                  # Theme tokens and domain stylesheets (tokens/layout/viewport/modals/storage...)
│   └── i18n/ / types/           # Full EN/ZH localization (with parity tests) and domain-split shared models
├── src-tauri/                   # Tauri v2 + Rust backend
│   ├── src/
│   │   ├── session/             # Session state, streaming, driver.rs, pane/, device_explorer/, adb_tools/, storage_inspector/ & media
│   │   ├── host/                # Host OS abstraction (macOS / Windows / Linux)
│   │   ├── ios/                 # Pure-Rust iOS discovery, os_trace/syslog streaming, AFC explorer & CoreDevice/RSD tunnel
│   │   ├── apk_analyzer/        # Pure-Rust APK/AAB analyzer (AXML, ARSC, ELF 16 KB, diff)
│   │   ├── proxy/               # Pure-Rust HTTP/HTTPS MITM proxy, WS/SSE tap, CA, rules & HAR 1.2
│   │   ├── storage/             # SQLite read-only snapshots, SharedPreferences XML & DataStore codecs
│   │   ├── models/ / dex_index/ / xlog/  # Domain-split IPC models, DEX symbol index & Mars Xlog decoder
│   │   ├── adb.rs / parser.rs / query.rs / xlog_vault.rs / retrace.rs / logcat_io.rs / apk_label.rs
│   │   ├── portable.rs / tool_windows.rs / project.rs / update.rs / splash/ / tray/ / lib.rs
│   ├── resources/               # Embedded clip-bridge.dex and trimmed official platform-tools
│   └── tauri.*.conf.json        # Shared and per-OS resource override configs
├── scripts/                     # Version sync, OS packaging scripts, and release-manifest generator
├── website/                     # Static landing & interactive preview site (deployed via GitHub Pages)
└── releases/                    # Local archive of built installers (git-ignored)
```

</details>

<details>
<summary>Requirements & platform dependencies</summary>

- **Common**: Node.js **22.12+** and `pnpm` (`pnpm-lock.yaml`); Rust toolchain (MSRV **1.94**, Edition 2024, incl. `clippy`); `adb` optional (falls back to bundled binary).
- **macOS**: Xcode Command Line Tools (`xcode-select --install`).
- **Windows**: Microsoft C++ Build Tools ("Desktop development with C++") and WebView2 Runtime (usually preinstalled on Windows 10/11).
- **Linux (Ubuntu/Debian)**:
  ```bash
  sudo apt update && sudo apt install -y \
    build-essential curl wget file libxdo-dev \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
    librsvg2-dev libssl-dev patchelf pkg-config
  ```

</details>

<details>
<summary>Local packaging & GitHub Actions release</summary>

> Tauri bundling requires native compilers and system SDKs, so **each platform installer must be built on that OS**. Each `tauri.<os>.conf.json` merges automatically and bundles only that platform's trimmed `platform-tools`.

#### macOS

```bash
pnpm package:mac          # Build and archive DMG into releases/
pnpm package:mac:install  # Build, archive and install to /Applications (verifies bundled adb)
# Target selection via packaging script (applies local/ad-hoc signing + hdiutil DMG):
bash scripts/package-macos.sh --target aarch64-apple-darwin   # Apple Silicon
bash scripts/package-macos.sh --target x86_64-apple-darwin    # Intel
bash scripts/package-macos.sh --target universal-apple-darwin # Universal Binary
```

> Local macOS packaging automatically detects a self-signed code-signing certificate named `Logcat Studio Local` (or `LOGCAT_MACOS_SIGN_IDENTITY`) so macOS TCC Camera permissions persist across rebuilds; otherwise it falls back to standard ad-hoc signing with `Entitlements.plist` bound (set `APPLE_SIGNING_IDENTITY` for official release signing).

#### Windows

```bash
pnpm package:win   # Build NSIS installer + portable .zip (scripts/package-windows.ps1)
pnpm tauri build   # Defaults to per-user currentUser NSIS; pass --bundles msi for MSI
```

The portable `.zip` bundles `logcat-studio.exe`, `platform-tools/`, and `portable.flag` (or create a `data/` directory beforehand) so config and WebView data stay in `<exe_dir>/data/`.

#### Linux

Ubuntu 22.04 (`x86_64`, glibc 2.35) is recommended as the build baseline:

```bash
pnpm package:linux                                       # Default: .deb + .AppImage into releases/
bash scripts/package-linux.sh --bundles deb,appimage,rpm # Optionally add .rpm
bash scripts/package-linux.sh --portable                 # Also archive portable .tar.gz with portable.flag
```

- On Ubuntu 24.04 / Fedora 40+, `NO_STRIP="true"` is set automatically to avoid `RELR` stripping issues with `linuxdeploy`.
- On Linux `arm64`, Google's official `platform-tools` only ships `x86_64` `adb`, so bundling is skipped in favor of system `adb`.
- For USB `no permissions`, install `android-sdk-platform-tools-common` or add `udev` rules; for NVIDIA + Wayland rendering glitches, launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1`.

#### GitHub Actions workflows

- **Manual build & release** ([`.github/workflows/build.yml`](.github/workflows/build.yml), `workflow_dispatch` only): open **Actions → Manual Build & Release → Run workflow** and select `build_dmg` / `build_exe` / `build_portable` / `build_msi` / `build_deb` / `build_appimage` / `build_linux_portable` / `draft_release`. The `prepare` job verifies version alignment across all 6 synced targets (`package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `website/index.html`, `website/app.js`) and finds or creates the `v<version>` Release; each asset type keeps only the latest file (older same-type files are replaced before upload). The macOS job builds both `arm64` and `x64` DMGs serially on a single `macos-latest` runner via `scripts/package-macos.sh --target <triple>`. Optional repository Secrets `MACOS_LOCAL_CERT_BASE64`, `MACOS_LOCAL_CERT_PASSWORD`, and `MACOS_LOCAL_SIGN_IDENTITY` import a local self-signed certificate into a temporary keychain for consistent TCC permissions (or set `APPLE_SIGNING_IDENTITY` for official release signing); when omitted (e.g. forks), signing automatically falls back to standard ad-hoc mode.
- **Website auto-deploy** ([`.github/workflows/deploy-site.yml`](.github/workflows/deploy-site.yml)): automatically refreshes `release-manifest.json` and deploys `website/` to GitHub Pages (`https://logcat.pc.ci`) on pushes to `main` touching site files, successful `Manual Build & Release` runs (`workflow_run`), manual Release updates, or `workflow_dispatch`.

#### Pre-release checklist

1. Run `pnpm version:bump <x.y.z>` to sync `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `website/index.html`, and `website/app.js` (verify with `pnpm version:check`).
2. Ensure `pnpm check` passes with zero errors and zero warnings.

</details>

---

## License

Released under the [MIT License](LICENSE).
