<div align="center">

<img src="src-tauri/icons/128x128.png" width="96" alt="Logcat Studio" />

# Logcat Studio

**A modern desktop Logcat viewer and analyzer for Android developers**

IntelliJ IDEA New UI look & feel · 1:1 Android Studio query syntax · Zero-config bundled ADB · Automatic Crash / ANR summary

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) [![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB?logo=tauri&logoColor=white)](https://tauri.app) [![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev) [![Rust](https://img.shields.io/badge/Rust-2024-000000?logo=rust&logoColor=white)](https://www.rust-lang.org) [![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-lightgrey)](#build--release)

**English** | [简体中文](README.zh-CN.md)

[Website & Download](https://yinshengpan.github.io/logcat-studio/) · [Features](#features) · [Query Syntax](#query-syntax) · [Shortcuts](#keyboard-shortcuts) · [Development](#development--testing) · [Build & Release](#build--release)

<br />

<img src="docs/images/screenshot.png" alt="Logcat Studio showing live Android logs from a connected Pixel 5" width="900" />

</div>

## Overview

**Logcat Studio** is a cross-platform desktop Android Logcat viewer and analyzer built with **Tauri v2 + React 19 + TypeScript + Vite + Rust**. Its UI and interactions follow **IntelliJ IDEA New UI**, and it provides 1:1 Android Studio Logcat query syntax, zero-config bundled ADB, a pure-Rust Mars Xlog decryptor, automatic crash / ANR de-duplication, and multi-pane split analysis.

| ⚡ Fast | 🔍 Powerful filtering | 🧰 Batteries included |
| --- | --- | --- |
| Virtual scrolling + incremental Rust-side filtering | Android Studio-compatible query syntax with semantic highlighting and auto-completion | Bundled ADB, Wi-Fi debugging, Xlog decryption, Retrace, App Storage Inspector |

---

## Installation

Download the latest installer from the [**Website**](https://yinshengpan.github.io/logcat-studio/) (auto-detects your OS and architecture) or the [**Releases**](https://github.com/yinshengpan/logcat-studio/releases) page (`website/` is deployed automatically via GitHub Pages on pushes to `main` and Release updates):

- **macOS**: `.dmg` (choose `arm64` for Apple Silicon, `x64` for Intel). Open it and drag **Logcat Studio** into **Applications**.
- **Windows**: `.exe` / `.msi` installer, or the portable `.zip`.
- **Linux**: `.deb` (Debian/Ubuntu) or `.AppImage` (cross-distro). On Ubuntu 22.04 / 24.04, running `.AppImage` requires FUSE 2 (`sudo apt install libfuse2` on 22.04, `sudo apt install libfuse2t64` on 24.04) or launching with `--appimage-extract-and-run`.

> [!IMPORTANT]
> **macOS: "Logcat Studio is damaged and can't be opened. You should move it to the Trash."**
>
> The app is not yet signed or notarized with an Apple Developer ID, so Gatekeeper shows this misleading message for apps downloaded from the internet. **The file is not damaged — do NOT click "Move to Trash".** Click **Cancel**, then run this in Terminal and open the app again:
>
> ```bash
> xattr -cr "/Applications/Logcat Studio.app"
> ```
>
> **Windows:** if SmartScreen shows "Windows protected your PC", click **More info → Run anyway**.

---

## Features

- **IntelliJ IDEA New UI, cold-start splash & two-column settings**: follows system / dark / light themes, Chinese / English UI, an IDE-style cold-start splash screen (**macOS** native AppKit `600×375` dark illustration card with transparent main-window prewarm and `0.22s` cross-fade; **Windows** borderless zero-script `splash.html` window; **Linux** smooth HTML overlay fade-out), optional **macOS top menu bar icon & Hide Dock mode** / **Windows system tray mode** (left-click toggles main window, right-click opens menu; defaults to normal mode, persisted locally for flicker-free startup), and a left-nav + right-form settings dialog (Appearance, Tools & ADB, Log Colors, Folding & Highlight Rules, Keymap, Media). Config can be imported / exported as JSON (local paths such as ADB / Source Root / Mapping and external editor command templates are stripped automatically on both export and import; Xlog private keys are stored locally only).
- **1:1 Android Studio Logcat query syntax**: a two-layer semantic-highlighting input, `Ctrl+Space` smart completion, full favorites retention, and automatic 20-item deduplicated recent filter history (with collapsible Favorites / Recent sections persisted and synced across split panes). Supports `package:`, `tag:`, `message:`, `line:`, `process:`, `level:`, `age:`, `from:` / `to:`, `is:`, `pid:`, `tid:`, `buffer:`, `name:"..."` and the operators `&` / `|` / `()` / `-` / `=:` / `~:`. Includes the built-in `package:mine` and custom package aliases (wildcards supported, `applicationId` auto-detected from `build.gradle(.kts)`). Clicking an alias chip or the foreground-app button replaces the previous positive `package:` condition and keeps your other filters.
- **Zero-config bundled ADB (macOS, Windows & Linux x86_64)**: reuses the `adb` from your Android SDK / `PATH` first, and falls back to the bundled official trimmed `platform-tools` (Linux `arm64` falls back to system `adb`). Shares port `5037` with Android Studio so they coexist. Also supports Wi-Fi ADB pairing (`adb pair` / `adb connect`), mDNS discovery, a docked right-side **Device Explorer** panel (toggle from the top bar, resizable, keeps tree state across open/close, quick-jump shortcuts for common paths, shows Modified time & Size with permissions on hover, multi-user `run-as` sandbox browsing, right-click context menu, preview, upload/download, and 1-click `.log`/`.xlog` open alongside live logs), and **ADB Tools (standalone window, also reachable from the tray/menu bar right-click menu)** featuring App Manager (fast package-name list with on-demand app label lookup and drag-and-drop `.apk` install), Debug & Proxy (device overview, developer toggles, Developer Options shortcut, live HTTP proxy status), Activity, Keys & Forwarding (auto-inspected top Activity, DeepLink launcher, full Unicode/Chinese/Emoji/multiline text push, hardware **quick key events** `Back` / `Home` / `Recents` / `Power` / `Vol+` / `Vol-`, and **`adb reverse` port forwarding** management with list/add/remove/clear-all), and background **Bugreport** `.zip` capture with live progress and cancellation.
- **Tabs, recursive split panes, bookmark notes & timeline sync**: middle-click to close tabs, double-click empty space to create one (Windows/Linux; macOS preserves native title-bar zoom), drag to reorder, double-click to rename, and press **`Cmd/Ctrl+Shift+T` to reopen closed tabs**. Unlimited horizontal / vertical recursive splits with draggable ratios, a bottom **Bookmarks drawer** (`Cmd/Ctrl+B`, showing Δ time intervals between bookmarks, inline notes, filter-hidden count, 1-click jump, and **Markdown / plain-text troubleshooting timeline export**), and **split timeline sync** (with loop guard and offset indicator badge) to align timestamps across devices or filtered views.
- **Pure-Rust Mars Xlog decryption (standalone window)**: native `secp256k1` ECDH + 16-round TEA decryption and `zlib` (raw deflate) / `zstd` decompression. Accessible from the top bar or tray/menu bar right-click menu, with single-file or directory batch decryption, per-app local private-key profiles (stored locally, never exported), sliding-window recovery of corrupted blocks, cancelable progress, and drag-and-drop of `.xlog` files / folders.
- **Crash / ANR summary drawer with auto de-duplication**: a bottom tool window summarizes **Java Crash**, **Native Crash** (tombstone, `Fatal signal`, Scudo ERROR, ART `Abort message`, … with fragments of the same crash merged) and **ANR** (duplicate `ActivityManager` / `AnrHelper` / `InputDispatcher` reports merged) from the current filtered stream. Filter by type, toggle sort order, expand stacks, copy and jump to the source line.
- **R8 / ProGuard Retrace**: switch `mapping.txt` directly from the left-sidebar Mapping button (with recent version history, reload, and unload) or Settings to restore obfuscated classes, methods, line ranges and inlined frames from the context menu or crash summary panel. Uses a streaming class-offset index with on-demand per-class parsing (up to **2 GiB** `mapping.txt`, low memory footprint, fast indexing, automatic stale-file detection).
- **Lightweight update check**: on startup (or via the toolbar button) the app queries the latest GitHub Release and, if a newer version exists, offers to open the download page. Nothing is downloaded or installed automatically.
- **App Storage Inspector (standalone window)**: **SQLite** read-only snapshot inspector (bundled `rusqlite`, automatically pulls sibling `-wal` and replays in an isolated temp snapshot without touching the original file, pagination/sorting/filtering, Schema DDL, read-only SQL with `Cmd/Ctrl+Enter`, 12s timeout interrupt & PRAGMA allowlist, UTF-8 BOM CSV / JSON export), plus **SharedPreferences XML** & **Jetpack Preferences DataStore (`.preferences_pb`)** transactional editor (force-stops the app before atomic write to prevent in-memory cache overwrites, supports add/edit/delete keys, optional auto-restart after saving, and unsaved-draft confirmation before switching/refreshing/closing; `EncryptedSharedPreferences`, `bytes` entries, and custom Proto `.pb` files stay safely read-only with generic wire decoding). Accessible from the top bar, Device Explorer, or local drag-and-drop.
- **Efficient reading & debugging**:
  - High-performance virtual scrolling, ring byte buffer (**20 MB per device by default**, adjustable `1–256 MB`), incremental `VecDeque` filtering on the backend, down-sampled error / warning ruler, and in-view search (`Cmd/Ctrl+F`, case-sensitive / regex, with **1-click "Convert to Filter"** preserving regex escapes).
  - **Soft clear, elapsed delta (`+Δt`) column & offline truncation banners**: view-only clear hides earlier entries without wiping the buffer and shows a **Show Earlier Logs** restore banner; enable the optional **`+Δt` elapsed time column** in View Formatting and right-click any line to set it as the base row; oversized offline files exceeding the buffer cap display a truncation notice banner.
  - **Smart `{JSON}` preview & inspection**: detects structurally meaningful JSON objects / arrays anywhere in a log message (pinned at the start of the message so it stays reachable without horizontal scrolling and never pollutes copy selection), automatically reassembles multi-part `ChunkedDebugTree` JSON payloads, and provides **syntax-highlighted JSON with in-JSON search navigation** in both Log Details and the JSON viewer modal; `[pid]`, empty containers and scalar noise are ignored.
  - **Floating "Back to bottom / N new logs" pill** appears when you scroll up or pause, jumping back to the latest log in one click.
  - Context menu actions: only this PID / Tag / package, time-boundary filters (after / before / ±5s), bind alias, folding rules, keyword highlight, process debugging (force stop / restart / clear data / permissions), and click blue `(File.kt:42)` stack frames to open your external editor.
  - **Process lifecycle dividers**: `▶ PROCESS STARTED` / `■ PROCESS ENDED` rows are inserted automatically and are never hidden by level filters.
  - **Bidirectional clipboard sync & media / offline files**: one-click **Device ↔ PC clipboard sync** via an embedded `app_process` DEX bridge (no helper APK, supports Android 6–17 and macOS/Windows/Linux; enable *USB debugging (Security settings)* on Xiaomi/OPPO ROMs if blocked), one-click screenshot (copy to clipboard or save PNG), hardened MP4 screen recording (exact PID `SIGINT` finalize, `/data/local/tmp/` primary with `/sdcard/` fallback, built-in MP4 integrity & duration validation), and import / export / drag-and-drop of `.logcat` (Android Studio JSON compatible), `.json`, `.txt`, `.log`, `.xlog`, `.apk` (opens ADB Tools App Manager), and `.db` / `.sqlite` / `.sqlite3` / `.db3` / `.xml` / `.preferences_pb` / `.pb` (opens in App Storage Inspector).
  - **scrcpy screen mirror (auto-detected, not bundled)**: installs are detected automatically from `PATH` and common package-manager directories (Homebrew / Scoop / WinGet / Chocolatey, preferring real directories over shims on Windows). Once installed, a mirror button appears in the left toolbar (next to Screenshot / Record) and launches scrcpy reusing the active `adb` with bidirectional clipboard copy/paste enabled by default, multi-device concurrent mirroring with per-device deduplication, automatic close on app exit, emulator/UHID silent-failure detection, and targeted fallback retries (`--no-audio`, `-m 1920`, or without UHID).
  - **One-click redacted diagnostics bundle**: export a sanitized JSON bundle from **Settings → Media & Backup** containing app version, OS, ADB/scrcpy status, masked device summaries, and redacted recent errors — credentials, private keys, and Vault files are never read.

---

## ADB Discovery Strategy

The backend (`src-tauri/src/adb.rs`) resolves a usable `adb` in this order:

1. **Custom path**: an `adb` executable (or its directory) explicitly set in Settings.
2. **Android SDK environment variables**: `platform-tools/adb(.exe)` under `ANDROID_HOME` / `ANDROID_SDK_ROOT`.
3. **Default SDK & package-manager locations**: e.g. macOS `~/Library/Android/sdk/platform-tools` / Homebrew, Windows `%LOCALAPPDATA%\Android\Sdk\platform-tools` / Scoop / Chocolatey, Linux `~/Android/Sdk/platform-tools`.
4. **System `PATH`**: any executable `adb` found on `PATH`.
5. **Portable fallback**: next to the app executable, or in a `platform-tools/` / `adb/` subdirectory.
6. **Bundled official trimmed `platform-tools`** (final fallback): read from Tauri's `resource_dir` (macOS: `adb`; Windows: `adb.exe`, `AdbWinApi.dll`, `AdbWinUsbApi.dll`; Linux x86_64: `adb`).

> [!NOTE]
> All modes share the standard ADB daemon port `5037` and prefer your local Android SDK's `adb`, avoiding port or daemon-version conflicts with Android Studio. On machines without an Android SDK it works out of the box with no configuration.

---

## Query Syntax

| Example | Description |
| --- | --- |
| `package:mine` / `pkg:com.demo` | Filter by package alias or package substring |
| `tag:OkHttp` / `tag=:MainActivity` | Tag substring match / `=:` exact match |
| `tag~:^Http.*` or `/regex/` | `~:` or `/.../` regex match |
| `message:timeout` / `line:error` / `process:app` | Match message body, whole line or process name |
| `-tag:Chatty` / `-package:eu` | `-` prefix negates the condition |
| `level:warn` / `level=:error` | Minimum level (`verbose`/`debug`/`info`/`warn`/`error`/`assert`); `=:` matches the exact level only |
| `age:5m` | Relative time window (`s` / `m` / `h` / `d`) |
| `from:12:00:00 to:12:05:00` | Absolute time bounds (`HH:MM:SS`, `YYYY-MM-DD_HH:MM:SS`, `YYYY-MM-DDTHH:MM:SS`, Unix seconds) |
| `is:crash` / `is:stacktrace` / `is:firebase` | Filter crashes, stack traces or Firebase logs |
| `pid:1234` / `tid:5` | Exact process ID / thread ID |
| `buffer:crash` / `buf:main` | Filter by log buffer (`main` / `system` / `crash` / `events` / `radio`) |
| `name:"Payment" (tag:Pay \| level:error)` | Name a filter, combined with `&` (AND), `\|` (OR) and `()` grouping |

---

## Keyboard Shortcuts

On macOS use `⌘ (Cmd)` (without hijacking standard `⌃` text-editing keys); on Windows / Linux use `Ctrl`. All common bindings can be customized or searched in **Settings → Keymap**:

| macOS | Windows / Linux | Action |
| --- | --- | --- |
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

## Architecture & Project Layout

- **Frontend (`src/`)**: React 19 + TypeScript + Vite 8 + `@tanstack/react-virtual` + `lucide-react`
- **Backend (`src-tauri/`)**: Tauri v2 + Rust (Edition 2024), built on `tokio`, `regex`, `chrono`, `rusqlite`, `quick-xml`, `k256`, `flate2`, `zstd`, `arboard`, `image`, `reqwest`

```text
├── splash.html                           # Zero-script static splash card entry for Windows
├── src/                                  # React 19 + TypeScript frontend
│   ├── api/
│   │   └── tauri.ts                      # Unified typed Tauri IPC layer (102 commands & 14 events, split by domain)
│   ├── hooks/                            # Extracted core hooks (useWorkspacePersistence, useWorkspaceTabs, useDeviceEvents,
│   │                                     # useDeviceExplorer, useGlobalShortcuts, usePaneStreamSync, usePaneRecording,
│   │                                     # usePaneMediaActions, usePaneSearch, useViewportSlices, useFocusTrap, useToolWindowEnv + tests)
│   ├── components/
│   │   ├── AppModals.tsx                 # Global lazy-loaded modals and error boundary container
│   │   ├── LogcatPane.tsx                # Pane orchestration, device binding, bookmark/crash coordination
│   │   ├── LogcatPaneToolbar.tsx         # Left vertical pane toolbar and anchored popup menus
│   │   ├── LogViewport.tsx               # Virtualized log viewport, selection, "new logs" pill, column resize
│   │   ├── LogRulerCanvas.tsx            # Right-edge error/warn/find/bookmark ruler canvas
│   │   ├── LogContextMenu.tsx            # Portal context menu with full keyboard navigation & A11y
│   │   ├── QueryBar.tsx                  # Semantic-highlighting query bar, validation, completion, favorites/history
│   │   ├── SplitView.tsx                 # Recursive binary-tree split layout with draggable dividers
│   │   ├── BottomToolWindow.tsx          # Bottom tool window (crash summary / log details / bookmarks)
│   │   ├── BookmarksDrawer.tsx           # Bookmarks list with Δ time intervals, filter-hidden count & jump
│   │   ├── CrashSummaryDrawer.tsx        # Java / Native / ANR crash summary panel (with tests)
│   │   ├── LogDetailDrawer.tsx           # Single-line details, ChunkedDebugTree reassembly & JSON search
│   │   ├── JsonCodeView.tsx              # Syntax-highlighted JSON renderer with search highlighting
│   │   ├── DeviceSelector.tsx            # Device and offline-file selector with keyboard navigation
│   │   ├── DeviceExplorerDock.tsx        # Docked right-side Device Explorer panel (keeps tree state across toggles)
│   │   ├── GlobalTooltip.tsx             # Global custom tooltip (with tests)
│   │   ├── window/                       # Shared standalone tool window shell (ToolWindowShell)
│   │   ├── storage/                      # Standalone App Storage Inspector window (StorageInspectorApp, StoragePackageCombobox)
│   │   └── modals/                       # Settings (+ settings/ 6 section components incl. Keymap), adb/ (standalone AdbToolsApp + 4 sections incl. Bugreport & shared AdbExplorerSection),
│   │                                     # PackageAliases, ModifyViews, WifiAdb, XlogDecode (standalone XlogDecodeApp), Screenshot, JsonViewer, Guide, Confirm
│   ├── utils/                            # querySyntax, keymap, foldRules, filterHistory, mappingHistory, formatters, bookmarkTimeline, diagnostics, aliases, splitTree, findHighlight, jsonHighlight,
│   │                                     # startupSplash, configBackup, xlogProfiles, updateCheck, clipboard, stackLink, evalResult, platform
│   ├── styles/                           # intellij-new-ui.css barrel importing tokens, layout, viewport, modals, guide-modal, adb-tools, tool-window, storage
│   ├── App.tsx                           # Tabs, modal orchestration, drag-and-drop open, topbar & status bar
│   ├── i18n.ts                           # Full Chinese / English localization (with i18n.test.ts parity checks)
│   └── types.ts                          # Shared data models and defaults
├── src-tauri/                            # Tauri v2 + Rust backend
│   ├── src/
│   │   ├── session/                      # Session state and command submodules
│   │   │   ├── mod.rs                    # AppState, ring-buffer StreamStore, global state
│   │   │   ├── stream.rs                 # Async adb logcat reading, backoff reconnect, process lifecycle tracking
│   │   │   ├── pane/                     # Incremental query evaluation, folding, source abstraction, ruler stats & crash/ANR de-dup submodules
│   │   │   ├── chunked.rs                # ChunkedDebugTree multi-part JSON reassembly
│   │   │   ├── device.rs                 # Device watching, Wi-Fi ADB, ADB path switching, alias commands
│   │   │   ├── io.rs                     # Log export and offline file import
│   │   │   ├── media.rs                  # Screenshot, clipboard, hardened MP4 screen recording (PID finalize & box validation)
│   │   │   ├── clipboard.rs              # Bidirectional Device ↔ PC clipboard sync via embedded ClipBridge DEX
│   │   │   ├── scrcpy.rs                 # System scrcpy auto-detection & compatible launch with fallback retries
│   │   │   ├── actions.rs                # Process debugging (force stop / restart / clear data / permissions)
│   │   │   ├── adb_tools.rs              # ADB Tools commands (APK/app manager, device overview, toggles, proxy, DeepLink, Unicode text push, quick keys & reverse forwarding)
│   │   │   ├── bugreport.rs              # Background adb bugreport .zip capture with streaming progress & cancellation
│   │   │   ├── device_explorer/          # Device Explorer submodules (path_parse/list_preview/transfer/mutation/tests)
│   │   │   ├── storage_inspector.rs      # Standalone App Storage Inspector commands (SQLite read-only / SP & Preferences DataStore transactional edit)
│   │   │   ├── tools.rs                  # R8 Retrace, Gradle package detection, external editor jump
│   │   │   └── pane_tests.rs             # Incremental consistency, reconnect and crash de-dup tests
│   │   ├── adb.rs                        # Cross-platform 6-level ADB discovery, process table, mDNS, device props
│   │   ├── apk_label.rs                  # On-device APK label extraction via AXML/ARSC parser
│   │   ├── storage/                      # SQLite read-only snapshots, SharedPreferences XML & DataStore codec submodules
│   │   ├── parser.rs                     # logcat -v epoch/-v long parsing and Crash/ANR state machine
│   │   ├── query.rs                      # Boolean query compiler and evaluator
│   │   ├── xlog.rs                       # Pure-Rust Tencent Mars Xlog scanning and ECDH+TEA+zlib/zstd decryption
│   │   ├── retrace.rs                    # Streaming class-offset R8/ProGuard mapping.txt index and on-demand stack restoration
│   │   ├── project.rs                    # Gradle applicationId detection
│   │   ├── logcat_io.rs                  # Android Studio .logcat JSON and plain-text codecs
│   │   ├── update.rs                     # Lightweight GitHub Releases update check (reqwest)
│   │   ├── models.rs                     # Serialized data structures shared with the frontend
│   │   ├── splash.rs                     # Cold-start splash card manager (macOS native AppKit / Windows splash.html)
│   │   ├── tray.rs                       # Optional macOS menu bar / hide Dock & Windows system tray manager
│   │   └── lib.rs                        # Tauri command registration, window creation, menu setup
│   ├── resources/
│   │   ├── clip-bridge/                  # Embedded ClipBridge.java & clip-bridge.dex (no-APK clipboard sync)
│   │   └── platform-tools/               # Bundled trimmed official adb (macos/, windows/, linux/)
│   ├── tauri.conf.json                   # Shared Tauri build and bundle config
│   ├── tauri.macos.conf.json             # macOS resource override (bundles macos platform-tools)
│   ├── tauri.windows.conf.json           # Windows resource override (bundles windows platform-tools)
│   └── tauri.linux.conf.json             # Linux resource override (bundles linux platform-tools)
└── releases/                             # Local archive of release artifacts (e.g. .dmg)
```

---

## Requirements

### Common

- **Node.js** (22.12+ recommended) and **pnpm** (dependencies are locked via `pnpm-lock.yaml`)
- **Rust toolchain** (MSRV **1.94**, Edition 2024, including `rustc`, `cargo`, `clippy`)
- **Android Platform Tools (`adb`)**: optional; the app falls back to the bundled `adb` when it is not installed

### Platform prerequisites

- **macOS**: Xcode Command Line Tools (`xcode-select --install`)
- **Windows**: Microsoft C++ Build Tools (select "Desktop development with C++") and WebView2 Runtime (usually preinstalled on Windows 10/11)
- **Linux (Ubuntu/Debian)**:
  ```bash
  sudo apt update && sudo apt install -y \
    build-essential curl wget file libxdo-dev \
    libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
    librsvg2-dev libssl-dev patchelf pkg-config
  ```

---

## Development & Testing

```bash
# 1. Install frontend dependencies
pnpm install

# 2. Run the desktop app in dev mode (starts Vite and the Tauri Rust backend)
pnpm tauri dev

# 3. Type-check and build the frontend
pnpm build

# 4. Run frontend unit tests (Vitest)
pnpm test

# 5. Run Rust backend unit tests
cargo test --manifest-path src-tauri/Cargo.toml

# 6. Run Rust Clippy (zero warnings)
cd src-tauri && cargo clippy --all-targets -- -D warnings

# Or run all checks in one command (version check + tests + build + cargo test + clippy)
pnpm check
```

---

## Build & Release

> [!NOTE]
> Tauri desktop bundling relies on native compilers and system SDKs, so **each platform's installer must be built on that OS**. `src-tauri/tauri.macos.conf.json`, `src-tauri/tauri.windows.conf.json`, and `src-tauri/tauri.linux.conf.json` are merged automatically by the Tauri CLI on the matching platform, bundling only the current platform's trimmed `platform-tools`.

### macOS

Use the one-click packaging script (cleans stale temporary DMG mounts, retries on occasional `hdiutil` busy errors, and archives into `releases/`):

```bash
# Build and archive the DMG into releases/
pnpm package:mac

# Build, archive and install over /Applications/Logcat Studio.app (verifies the bundled adb)
pnpm package:mac:install
```

To pick an architecture manually:

```bash
pnpm install
pnpm tauri build --target aarch64-apple-darwin   # Apple Silicon
pnpm tauri build --target x86_64-apple-darwin    # Intel
pnpm tauri build --target universal-apple-darwin # Universal Binary (install both targets first)
```

- Artifacts are located in `src-tauri/target/release/bundle/` (or `src-tauri/target/<target>/release/bundle/`):
  - `macos/Logcat Studio.app`
  - `dmg/Logcat Studio_<version>_<arch>.dmg`
- Locally archived installers live in `releases/` at the repo root (git-ignored).

### Windows

```bash
pnpm install
pnpm package:win      # One-click script (scripts/package-windows.ps1)
# or build directly:
pnpm tauri build
```

- `src-tauri/tauri.windows.conf.json` sets `"targets": ["nsis"]` and `tauri.conf.json` sets `installMode: "currentUser"`, so `pnpm tauri build` defaults to building the per-user NSIS installer (`%LOCALAPPDATA%\Logcat Studio\`, no UAC prompt). To also produce `.msi`, pass `pnpm tauri build --bundles msi` or `pnpm tauri build --bundles nsis,msi`.
- Artifacts are located in `src-tauri/target/release/bundle/`:
  - `nsis/Logcat Studio_<version>_x64-setup.exe`
  - `msi/Logcat Studio_<version>_x64_en-US.msi` (when built with `--bundles msi` / `nsis,msi`)
- **Portable mode**: `pnpm package:win` also archives a portable `.zip` (`Logcat-Studio-<version>-windows-<arch>-portable.zip`) wrapped in a top-level folder containing `logcat-studio.exe`, `platform-tools/`, and an empty `portable.flag` (or create a `data/` directory beforehand). The app then keeps its config and WebView data in `<exe_dir>/data/`.

### Linux

Ubuntu 22.04 (`x86_64`, glibc 2.35) is recommended as the build baseline for maximum `.AppImage` compatibility across distributions.

```bash
pnpm install
pnpm package:linux                                   # Default: .deb + .AppImage archived into releases/
# Optional targets:
bash scripts/package-linux.sh --bundles deb,appimage,rpm
bash scripts/package-linux.sh --portable             # Also archive .tar.gz with portable.flag + platform-tools/
bash scripts/package-linux.sh --bundles none --portable  # Build only the portable .tar.gz
```

- On Ubuntu 24.04 / Fedora 40+, the script sets `NO_STRIP="true"` automatically when building `.AppImage` to avoid `RELR` stripping issues with `linuxdeploy`.
- On Linux `arm64` hosts, Google's official `platform-tools` only ships `x86_64` `adb`, so the script automatically skips bundled resources and falls back to system `adb`.
- **Android USB debugging permissions**: if a physical device shows `no permissions`, install `android-sdk-platform-tools-common` (or configure `udev` rules) and replug the device.
- **NVIDIA + Wayland blank window / rendering issues**: launch with `WEBKIT_DISABLE_DMABUF_RENDERER=1`.

### First launch of unsigned builds

Without Apple Developer ID notarization or Windows code signing, the OS may block the first launch:

- **macOS**: if you see "cannot verify the developer" or "app is damaged", remove the quarantine attribute and retry:
  ```bash
  xattr -cr "/Applications/Logcat Studio.app"
  ```
- **Windows**: if SmartScreen shows "Windows protected your PC", click **More info → Run anyway**.

### GitHub Actions manual build & release (macOS / Windows / Linux)

[`.github/workflows/build.yml`](.github/workflows/build.yml) is **manual-only (`workflow_dispatch`)**; it never builds on `push` or tags:

1. Open the GitHub repo → **Actions → Manual Build & Release → Run workflow**.
2. Pick one or more targets (at least one):
   - **`build_dmg`**: macOS installers (`arm64` & `x64` `.dmg`)
   - **`build_exe`**: Windows installer (NSIS `.exe`)
   - **`build_portable`**: Windows portable `.zip` (contains `logcat-studio.exe`, `platform-tools/`, `portable.flag`)
   - **`build_msi`**: Windows installer (`.msi`)
   - **`build_deb`**: Linux installer (`.deb` / Ubuntu & Debian `x64`, built on `ubuntu-22.04`)
   - **`build_appimage`**: Linux cross-distro `.AppImage` (`x64`, built on `ubuntu-22.04`)
   - **`build_linux_portable`**: Linux portable `.tar.gz` (`x64`, contains `logcat-studio`, `platform-tools/`, `portable.flag`)
   - **`draft_release`**: create the Release as a draft
3. The `prepare` job runs `node scripts/sync-version.mjs --check` to verify all 4 manifest versions match, reads `version` from `src-tauri/tauri.conf.json`, and finds or creates the matching **`v<version>`** GitHub Release.
4. **One asset per type**: within a version's Release, each type (`arm64 DMG` / `x64 DMG` / `.exe` / `.msi` / `.zip` / Linux `x64 .deb` / `.AppImage` / `.tar.gz`) keeps only the latest file — older files of the same type are deleted before upload, and unselected types are left untouched.

### Pre-release checklist

1. Bump the version in one step with `pnpm version:bump <x.y.z>` (or edit `package.json` and run `pnpm version:sync`) so `package.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` and the `logcat-studio` entry in `src-tauri/Cargo.lock` stay aligned, then verify with `pnpm version:check`.
2. Make sure all of these pass with zero errors and zero warnings:
   - `pnpm build`
   - `pnpm test`
   - `cargo test --manifest-path src-tauri/Cargo.toml`
   - `cd src-tauri && cargo clippy --all-targets -- -D warnings`

---

## License

Released under the [MIT License](LICENSE).
