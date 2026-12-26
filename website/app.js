/**
 * @file Logcat Studio 官网与交互式预览页脚本。
 * 负责中英双语切换、深浅主题同步、交互式日志预览器（筛选/+Δt/{JSON}/Retrace/文件树）、系统架构识别与下载清单加载。
 */
(function () {
  "use strict";

  var REPO = "yinshengpan/logcat-studio";
  var FALLBACK_RELEASE_URL = "https://github.com/" + REPO + "/releases/latest";
  var FALLBACK_RELEASES_URL = "https://github.com/" + REPO + "/releases";
  var API_LATEST_URL = "https://api.github.com/repos/" + REPO + "/releases/latest";

  var STORAGE_LANG = "logcat-site-lang";
  var STORAGE_THEME = "logcat-site-theme";

  var I18N = {
    zh: {
      "meta.title": "Logcat Studio | 更轻，更快，更顺手的 Android Logcat",
      "meta.desc": "基于 Tauri v2 与 Rust 的跨平台 Android Logcat 桌面分析工具：1:1 Android Studio 查询语法、内置 ADB、纯 Rust Mars Xlog 解密与 Retrace 堆栈还原。",
      "nav.skip": "跳转到主要内容",
      "nav.preview": "预览",
      "nav.specs": "架构",
      "nav.features": "能力",
      "nav.themes": "主题",
      "nav.download": "下载",
      "hero.title": "更轻，更快，更顺手的 Logcat",
      "hero.subtitle": "IntelliJ New UI 体验、1:1 Android Studio 查询语法、内置 ADB 与纯 Rust Mars Xlog 解密。",
      "hero.downloadDefault": "下载最新版",
      "hero.downloadMacArm": "下载 macOS (Apple Silicon)",
      "hero.downloadMacX64": "下载 macOS (Intel)",
      "hero.downloadWindows": "下载 Windows 版",
      "hero.downloadLinux": "下载 Linux 版",
      "hero.github": "GitHub 仓库",
      "hero.screenshotAlt": "Logcat Studio 显示已连接 Android 设备的实时日志界面",
      "preview.modeInteractive": "交互体验",
      "preview.modeScreenshot": "实机截图",
      "preview.deviceLabel": "切换设备",
      "preview.queryPlaceholder": "package:mine level:warn -tag:Choreographer",
      "preview.pause": "暂停",
      "preview.resume": "继续",
      "preview.quickFilter": "快捷筛选",
      "preview.presetAll": "全部",
      "preview.colTime": "时间",
      "preview.colMsg": "日志正文（点击 {JSON} 可展开）",
      "preview.empty": "没有匹配的日志行，试试清空筛选条件或点击上方快捷筛选。",
      "preview.crashSummary": "已去重 Java Crash 与 ANR",
      "preview.anrNote": "已归并 ActivityManager 与 InputDispatcher 重复上报",
      "preview.sqliteSnapshot": "只读快照 · 含 -wal",
      "preview.sqliteHint": "自动重放 -wal 至临时快照，绝不修改原始数据库文件。",
      "preview.caption": "上方为模拟日志数据，支持实时筛选、点击 {JSON} 展开与切换 Retrace；点击「实机截图」查看真实桌面端界面。",
      "specs.kicker": "架构",
      "specs.title": "克制，且可靠",
      "specs.subtitle": "不虚构跑分数据，每一项参数均来自 Logcat Studio 实际实现的默认配置与边界。",
      "specs.bufferDesc": "每台设备默认环形字节缓冲，可在设置中调整为 1 至 256 MB；配合 Rust VecDeque 增量过滤与虚拟滚动。",
      "specs.retraceDesc": "流式类偏移索引与按需单类解析，最高支持 2 GiB 的 R8 / ProGuard mapping.txt 并自动感知文件外部变更。",
      "specs.xlogDesc": "纯 Rust 实现 secp256k1 ECDH（会话密钥缓存）与 16 轮 TEA 解密、zlib/zstd 解压、流式原子落盘及崩溃尾块挽救；Vault v2 AEAD 加密私钥仅保存在本机。",
      "specs.adbDesc": "优先复用本机 Android SDK，未安装时回退随包官方精简 platform-tools，默认共享 5037 端口与 Android Studio 共存。",
      "features.kicker": "能力",
      "features.title": "好用，藏在细节里",
      "features.subtitle": "从语法高亮筛选、堆栈还原到设备沙盒与存储检查，围绕高频排障打磨的每一处交互。",
      "features.f1Title": "1:1 Android Studio 查询语法",
      "features.f1Desc": "双层语义高亮输入与 Ctrl+Space 补全，收藏全量保留与最近 20 条去重历史，自动探测 build.gradle 中的 applicationId。",
      "features.f2Title": "崩溃 / ANR 自动去重与 Retrace",
      "features.f2Desc": "覆盖 Java Crash、tombstone / Scudo / ART Abort 与重复 ANR 归并；右键或抽屉内一键还原，点击蓝色栈帧跳转外部编辑器。",
      "features.f3Title": "智能 {JSON} 预览与 +Δt 耗时差",
      "features.f3Desc": "自动拼装 ChunkedDebugTree 分片 JSON，标签固定行首且不污染复制；右键任意行设为基准查看相对耗时差。",
      "features.f4Title": "设备文件浏览器与 ADB 工具箱",
      "features.f4Desc": "虚拟滚动 TreeTable、Cmd/Ctrl+L 路径直跳、F2 行内重命名与多用户 run-as 沙盒浏览，右键直开 .log / .xlog；内置应用管理、DeepLink、端口转发、Bugreport .zip 与免 APK 双向剪贴板同步。",
      "features.f5Title": "应用存储检查器与 Xlog 解密",
      "features.f5Desc": "支持拖入本地文件检视（WAL 只读快照不改原库）；12 秒超时只读 SQL、Preferences XML 与 DataStore 强停三方合并写回，以及 Xlog 流式解密与崩溃尾块挽救。",
      "features.f6Title": "递归分屏、时间轴同步与双语体验",
      "features.f6Desc": "横纵无限递归分屏与防循环时间轴对齐，书签抽屉支持备注与导出 Markdown 时间线；支持系统托盘与脱敏诊断包导出。",
      "themes.kicker": "主题",
      "themes.title": "深浅两套，各有其时",
      "themes.subtitle": "对齐 IntelliJ IDEA New UI 的深色与浅色语义令牌，点击下方任意预览卡片即可切换当前页面主题。",
      "themes.darkTitle": "深色 · Dark",
      "themes.lightTitle": "浅色 · Light",
      "download.kicker": "下载",
      "download.title": "开始使用 Logcat Studio",
      "download.releaseNotes": "查看发布说明",
      "download.publishedPrefix": "发布于 ",
      "download.directBtn": "立即下载",
      "download.fallbackBtn": "前往 Releases 下载",
      "download.macosArmDesc": "适用于 M1 / M2 / M3 / M4 系列芯片 Mac",
      "download.macosX64Desc": "适用于 Intel 处理器 Mac",
      "download.macosNoteTitle": "首次打开提示「已损坏，无法打开」",
      "download.macosNoteBody": "应用暂未使用 Apple Developer ID 签名与公证，Gatekeeper 会显示误导性提示。文件并未损坏，请勿移到废纸篓；点击取消后将应用拖入应用程序目录，再在终端执行以下命令：",
      "download.winInstallerTitle": "Windows 安装包",
      "download.winInstallerDesc": "推荐安装方式，包含桌面快捷方式与内置 ADB",
      "download.winPortableTitle": "Windows 便携版",
      "download.winPortableDesc": "免安装绿色压缩包，解压即用",
      "download.winNoteTitle": "首次运行提示 SmartScreen 拦截",
      "download.winNoteBody": "若提示「Windows 已保护你的电脑」，点击「更多信息」然后选择「仍要运行」即可启动应用。",
      "download.linuxAppImageDesc": "跨发行版免安装包，含内置 x86_64 ADB",
      "download.linuxDebDesc": "适用于 Ubuntu、Debian 与 Linux Mint",
      "download.linuxRpmDesc": "适用于 Fedora 与 RHEL 系发行版",
      "download.linuxPortableTitle": "Linux 便携包",
      "download.linuxPortableDesc": "解压后直接运行二进制文件",
      "download.linuxNoteTitle": "Linux 运行与 USB 权限说明",
      "download.linuxNoteBody": "Ubuntu 24.04+ 直接运行 .AppImage 需要 FUSE 2（安装 libfuse2t64；Ubuntu 22.04 使用 libfuse2，或附加 --appimage-extract-and-run）。真机 USB 调试请安装 android-sdk-platform-tools-common 或配置 udev 规则；arm64 环境将回退使用系统 adb。",
      "download.allReleasesPrefix": "需要历史版本或校验和？",
      "download.allReleasesLink": "查看全部 GitHub Releases",
      "common.copy": "复制",
      "common.copied": "已复制",
    },
    en: {
      "meta.title": "Logcat Studio | Lighter, faster, sharper Android Logcat",
      "meta.desc": "Cross-platform desktop Android Logcat viewer and Mars Xlog analyzer built with Tauri v2 and Rust. 1:1 Android Studio query syntax, bundled ADB, and Retrace.",
      "nav.skip": "Skip to main content",
      "nav.preview": "Preview",
      "nav.specs": "Architecture",
      "nav.features": "Features",
      "nav.themes": "Themes",
      "nav.download": "Download",
      "hero.title": "Lighter, faster, sharper Logcat",
      "hero.subtitle": "IntelliJ New UI feel, 1:1 Android Studio query syntax, bundled ADB, and native Rust Mars Xlog decryption.",
      "hero.downloadDefault": "Download Latest",
      "hero.downloadMacArm": "Download for macOS (Apple Silicon)",
      "hero.downloadMacX64": "Download for macOS (Intel)",
      "hero.downloadWindows": "Download for Windows",
      "hero.downloadLinux": "Download for Linux",
      "hero.github": "View on GitHub",
      "hero.screenshotAlt": "Logcat Studio showing live Android logs from a connected device",
      "preview.modeInteractive": "Interactive Preview",
      "preview.modeScreenshot": "Real Screenshot",
      "preview.deviceLabel": "Switch device",
      "preview.queryPlaceholder": "package:mine level:warn -tag:Choreographer",
      "preview.pause": "Pause",
      "preview.resume": "Resume",
      "preview.quickFilter": "Quick filters",
      "preview.presetAll": "All",
      "preview.colTime": "Time",
      "preview.colMsg": "Message (click {JSON} to expand)",
      "preview.empty": "No matching log lines. Clear the query or pick a quick filter above.",
      "preview.crashSummary": "Deduplicated Java Crash & ANR",
      "preview.anrNote": "Merged duplicate ActivityManager and InputDispatcher reports",
      "preview.sqliteSnapshot": "Read-only snapshot · +WAL",
      "preview.sqliteHint": "Replays sibling -wal in a temporary snapshot without modifying the original file.",
      "preview.caption": "Simulated log data above. Try live filtering, expanding {JSON}, or toggling Retrace. Switch to Real Screenshot to inspect the desktop app.",
      "specs.kicker": "Architecture",
      "specs.title": "Honest specs, built to last",
      "specs.subtitle": "No synthetic benchmarks. Every figure comes directly from Logcat Studio's real defaults and limits.",
      "specs.bufferDesc": "Default ring byte buffer per device, adjustable from 1 to 256 MB, paired with Rust VecDeque incremental filtering and virtual scroll.",
      "specs.retraceDesc": "Streaming class-offset indexing and on-demand per-class parsing for R8 / ProGuard mapping.txt files up to 2 GiB with stale-file detection.",
      "specs.xlogDesc": "Pure-Rust secp256k1 ECDH (session-key cached) + 16-round TEA decryption, zlib/zstd decompression, streaming atomic output, and truncated crash-tail recovery. Vault v2 AEAD keys stay local.",
      "specs.adbDesc": "Reuses your local Android SDK first and falls back to bundled official platform-tools on port 5037 so it coexists with Android Studio.",
      "features.kicker": "Features",
      "features.title": "Thoughtful in every detail",
      "features.subtitle": "From semantic query filtering and Retrace to sandbox browsing and storage inspection, every action stays close at hand.",
      "features.f1Title": "1:1 Android Studio query syntax",
      "features.f1Desc": "Two-layer semantic highlighting with Ctrl+Space completion, full favorites retention, 20-item history, and Gradle applicationId detection.",
      "features.f2Title": "Crash / ANR dedup & Retrace",
      "features.f2Desc": "Merges Java Crash, tombstone / Scudo / ART aborts, and duplicate ANRs. Restore frames inline and click blue links to jump to your editor.",
      "features.f3Title": "Smart {JSON} preview & +Δt column",
      "features.f3Desc": "Reassembles multi-part ChunkedDebugTree payloads with pinned row-start badges that stay out of copy selection, plus baseline delta timing.",
      "features.f4Title": "Device Explorer & ADB Tools",
      "features.f4Desc": "Virtualized TreeTable, Cmd/Ctrl+L path jump, F2 inline rename, multi-user run-as sandbox browsing with 1-click .log / .xlog open, app manager, DeepLinks, reverse ports, Bugreport .zip, and APK-free clipboard sync.",
      "features.f5Title": "App Storage Inspector & Xlog",
      "features.f5Desc": "Drag local files in (WAL-safe read-only without mutating originals). 12s-guarded read-only SQL, force-stop 3-way-merge XML/DataStore edits, streaming Xlog decryption, and crash-tail recovery.",
      "features.f6Title": "Split panes, timeline sync & bilingual UI",
      "features.f6Desc": "Unlimited recursive splits with loop-guarded timeline sync, Markdown bookmark timeline export, system tray mode, and redacted diagnostics.",
      "themes.kicker": "Themes",
      "themes.title": "Two palettes, ready anytime",
      "themes.subtitle": "Matched to IntelliJ IDEA New UI dark and light tokens. Click either card below to switch this page's theme.",
      "themes.darkTitle": "Dark",
      "themes.lightTitle": "Light",
      "download.kicker": "Download",
      "download.title": "Get started with Logcat Studio",
      "download.releaseNotes": "Release notes",
      "download.publishedPrefix": "Published ",
      "download.directBtn": "Download",
      "download.fallbackBtn": "Get on Releases",
      "download.macosArmDesc": "For Macs with M1, M2, M3, or M4 chips",
      "download.macosX64Desc": "For Intel-based Macs",
      "download.macosNoteTitle": "First launch says the app is damaged",
      "download.macosNoteBody": "The app is not yet signed or notarized with an Apple Developer ID, so Gatekeeper shows a misleading alert. The file is intact. Do not move it to Trash. Click Cancel, move it to Applications, and run:",
      "download.winInstallerTitle": "Windows Installer",
      "download.winInstallerDesc": "Recommended installer with shortcuts and bundled ADB",
      "download.winPortableTitle": "Windows Portable",
      "download.winPortableDesc": "Standalone ZIP archive, extract and run",
      "download.winNoteTitle": "SmartScreen prompt on first launch",
      "download.winNoteBody": "If Windows shows 'Windows protected your PC', click 'More info' and then choose 'Run anyway'.",
      "download.linuxAppImageDesc": "Cross-distro portable package with bundled x86_64 ADB",
      "download.linuxDebDesc": "For Ubuntu, Debian, and Linux Mint",
      "download.linuxRpmDesc": "For Fedora and RHEL-based distributions",
      "download.linuxPortableTitle": "Linux Portable",
      "download.linuxPortableDesc": "Extract archive and run the binary directly",
      "download.linuxNoteTitle": "Linux runtime and USB permission notes",
      "download.linuxNoteBody": "On Ubuntu 24.04+, running .AppImage requires FUSE 2 (install libfuse2t64; use libfuse2 on Ubuntu 22.04, or --appimage-extract-and-run). Install android-sdk-platform-tools-common or add udev rules for USB debugging. arm64 uses system adb.",
      "download.allReleasesPrefix": "Looking for older builds or checksums?",
      "download.allReleasesLink": "Browse all GitHub Releases",
      "common.copy": "Copy",
      "common.copied": "Copied",
    },
  };

  var LEVEL_RANK = { V: 0, D: 1, I: 2, W: 3, E: 4 };
  var LEVEL_WORD_MAP = {
    v: 0,
    verbose: 0,
    d: 1,
    debug: 1,
    i: 2,
    info: 2,
    w: 3,
    warn: 3,
    warning: 3,
    e: 4,
    error: 4,
  };

  var DEMO_DATASETS = {
    live: [
      { type: "divider", text: "▶ PROCESS STARTED (14820) com.example.shop" },
      { id: "l1", time: "14:21:08.120", delta: "BASE", level: "I", pkg: "com.example.shop", tag: "ActivityTask", msg: "Displayed com.example.shop/.MainActivity: +142ms" },
      { id: "l2", time: "14:21:08.138", delta: "+18ms", level: "V", pkg: "system_server", tag: "Choreographer", msg: "Skipped 1 frame on display 0" },
      { id: "l3", time: "14:21:08.262", delta: "+142ms", level: "D", pkg: "com.example.shop", tag: "SessionStore", msg: "Hydrated cart items=3 from SQLite WAL snapshot" },
      {
        id: "l4",
        time: "14:21:08.485",
        delta: "+365ms",
        level: "I",
        pkg: "com.example.shop",
        tag: "OkHttp",
        msg: "POST /v2/checkout 200 (118ms)",
        json: { orderId: "ORD-1042", status: "PAID", latencyMs: 118, items: 3, retry: false },
      },
      { id: "l5", time: "14:21:08.610", delta: "+490ms", level: "W", pkg: "com.example.shop", tag: "ImageLoader", msg: "Cache miss for hero_banner_hd.webp, falling back to disk" },
      { id: "l6", time: "14:21:08.744", delta: "+624ms", level: "D", pkg: "system_server", tag: "Choreographer", msg: "Frame budget nominal: 6.2ms" },
      {
        id: "l7",
        time: "14:21:09.012",
        delta: "+892ms",
        level: "E",
        pkg: "com.example.shop",
        tag: "AndroidRuntime",
        msg: "FATAL EXCEPTION: main · NullPointerException: token is null",
        crash: true,
        stackLink: "(SessionManager.kt:142)",
      },
      { id: "l8", time: "14:21:09.205", delta: "+1.08s", level: "W", pkg: "com.example.shop", tag: "InputDispatcher", msg: "Input dispatching timed out waiting for focus window (5000ms)", crash: true },
    ],
    xlog: [
      { type: "divider", text: "▶ XLOG DECRYPTED: app_20261226.xlog (ECDH + TEA + zstd)" },
      { id: "x1", time: "09:14:02.041", delta: "BASE", level: "I", pkg: "com.example.shop", tag: "XlogHeader", msg: "Recovered 248 blocks, 0 corrupted slices dropped" },
      { id: "x2", time: "09:14:02.119", delta: "+78ms", level: "D", pkg: "com.example.shop", tag: "AuthBridge", msg: "Refreshing session token via TLS 1.3" },
      {
        id: "x3",
        time: "09:14:02.310",
        delta: "+269ms",
        level: "W",
        pkg: "com.example.shop",
        tag: "OkHttp",
        msg: "Retry #1 after socket timeout on /v2/sync",
        json: { endpoint: "/v2/sync", attempt: 1, timeoutMs: 5000, wifiRssi: -68 },
      },
      { id: "x4", time: "09:14:02.455", delta: "+414ms", level: "V", pkg: "system_server", tag: "Choreographer", msg: "vsync skew 0.3ms" },
      {
        id: "x5",
        time: "09:14:02.890",
        delta: "+849ms",
        level: "E",
        pkg: "com.example.shop",
        tag: "AndroidRuntime",
        msg: "IllegalStateException: Fragment detached during callback",
        crash: true,
        stackLink: "(PayActivity.kt:88)",
      },
      { id: "x6", time: "09:14:03.102", delta: "+1.06s", level: "I", pkg: "com.example.shop", tag: "CrashGuard", msg: "Saved tombstone metadata for next launch" },
    ],
  };

  var RETRACE_OBFUSCATED = [
    "at a.b.c.d(Unknown Source:42)",
    "at a.b.e.f(Unknown Source:19)",
    "at com.example.shop.ui.PayActivity.onClick",
  ].join("\n");

  var RETRACE_RESTORED = [
    "at com.example.auth.SessionManager.refreshToken(SessionManager.kt:142)",
    "at com.example.net.AuthInterceptor.intercept(AuthInterceptor.kt:58)",
    "at com.example.shop.ui.PayActivity.onClick(PayActivity.kt:88)",
  ].join("\n");

  var state = {
    lang: document.documentElement.lang === "zh-CN" ? "zh" : "en",
    theme: document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light",
    target: { os: "macos", slot: "macosArm64", labelKey: "hero.downloadDefault" },
    manifest: {
      repo: REPO,
      version: "0.9.0",
      tagName: "v0.9.0",
      publishedAt: null,
      releaseUrl: FALLBACK_RELEASE_URL,
      releasesUrl: FALLBACK_RELEASES_URL,
      hasReleaseAssets: false,
      assets: {},
    },
    demo: {
      session: "live",
      query: "",
      showDelta: true,
      paused: false,
      expandedJson: {},
      retracedHero: false,
      retracedCard: false,
    },
  };

  function t(key) {
    var dict = I18N[state.lang] || I18N.en;
    return dict[key] || I18N.en[key] || key;
  }

  function isSafeHttpsUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return false;
    try {
      return new URL(raw).protocol === "https:";
    } catch (_err) {
      return false;
    }
  }

  function formatBytes(bytes) {
    if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
    var mb = bytes / (1024 * 1024);
    if (mb >= 1) return mb.toFixed(1) + " MB";
    return Math.max(1, Math.round(bytes / 1024)) + " KB";
  }

  function formatDate(isoString) {
    if (typeof isoString !== "string" || !isoString.trim()) return "";
    var date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return "";
    try {
      return date.toISOString().slice(0, 10);
    } catch (_err) {
      return "";
    }
  }

  function classifyApiAssets(assets) {
    var out = {};
    if (!Array.isArray(assets)) return out;
    var winMsi = null;
    for (var i = 0; i < assets.length; i += 1) {
      var item = assets[i];
      if (!item || typeof item.name !== "string" || !isSafeHttpsUrl(item.browser_download_url)) continue;
      var entry = { name: item.name, url: item.browser_download_url, size: Number(item.size) || 0 };
      if (/\.dmg$/i.test(entry.name)) {
        if (/(aarch64|arm64)/i.test(entry.name) && !out.macosArm64) out.macosArm64 = entry;
        else if (/(x64|x86_64|intel)/i.test(entry.name) && !out.macosX64) out.macosX64 = entry;
      } else if (/-setup\.exe$/i.test(entry.name) && !out.windowsInstaller) {
        out.windowsInstaller = entry;
      } else if (/\.msi$/i.test(entry.name) && !winMsi) {
        winMsi = entry;
      } else if (/windows.*portable.*\.zip$/i.test(entry.name) && !out.windowsPortable) {
        out.windowsPortable = entry;
      } else if (/\.AppImage$/i.test(entry.name) && !out.linuxAppImage) {
        out.linuxAppImage = entry;
      } else if (/\.deb$/i.test(entry.name) && !out.linuxDeb) {
        out.linuxDeb = entry;
      } else if (/\.rpm$/i.test(entry.name) && !out.linuxRpm) {
        out.linuxRpm = entry;
      } else if (/portable.*\.tar\.gz$/i.test(entry.name) && !out.linuxPortable) {
        out.linuxPortable = entry;
      }
    }
    if (!out.windowsInstaller && winMsi) out.windowsInstaller = winMsi;
    return out;
  }

  function applyTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    var metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.content = state.theme === "dark" ? "#0b0c0e" : "#f7f6f1";
    try {
      localStorage.setItem(STORAGE_THEME, state.theme);
    } catch (_err) {
      /* ignore */
    }
    var cards = document.querySelectorAll("[data-select-theme]");
    for (var i = 0; i < cards.length; i += 1) {
      var target = cards[i].getAttribute("data-select-theme");
      cards[i].setAttribute("aria-pressed", target === state.theme ? "true" : "false");
    }
  }

  function applyTranslations() {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.title = t("meta.title");

    var descMeta = document.querySelector('meta[name="description"]');
    if (descMeta) descMeta.setAttribute("content", t("meta.desc"));

    var nodes = document.querySelectorAll("[data-i18n]");
    for (var i = 0; i < nodes.length; i += 1) {
      var key = nodes[i].getAttribute("data-i18n");
      if (key) nodes[i].textContent = t(key);
    }

    var altNodes = document.querySelectorAll("[data-i18n-alt]");
    for (var j = 0; j < altNodes.length; j += 1) {
      var altKey = altNodes[j].getAttribute("data-i18n-alt");
      if (altKey) altNodes[j].setAttribute("alt", t(altKey));
    }

    var phNodes = document.querySelectorAll("[data-i18n-placeholder]");
    for (var k = 0; k < phNodes.length; k += 1) {
      var phKey = phNodes[k].getAttribute("data-i18n-placeholder");
      if (phKey) phNodes[k].setAttribute("placeholder", t(phKey));
    }

    var langBtn = document.getElementById("lang-toggle");
    if (langBtn) {
      langBtn.textContent = state.lang === "zh" ? "EN" : "中文";
      langBtn.setAttribute("aria-label", state.lang === "zh" ? "Switch to English" : "切换到中文");
    }

    var pauseBtn = document.getElementById("demo-pause-toggle");
    if (pauseBtn) {
      pauseBtn.textContent = t(state.demo.paused ? "preview.resume" : "preview.pause");
    }

    renderReleaseState();
  }

  function renderReleaseState() {
    var m = state.manifest;
    var releaseUrl = isSafeHttpsUrl(m.releaseUrl) ? m.releaseUrl : FALLBACK_RELEASE_URL;
    var releasesUrl = isSafeHttpsUrl(m.releasesUrl) ? m.releasesUrl : FALLBACK_RELEASES_URL;
    var tag = m.tagName || "v" + (m.version || "0.9.0");

    var versionEl = document.getElementById("release-version-label");
    if (versionEl) versionEl.textContent = tag;
    var heroVersionEl = document.getElementById("hero-version-label");
    if (heroVersionEl) heroVersionEl.textContent = tag;

    var dateEl = document.getElementById("release-date-label");
    if (dateEl) {
      var dateText = formatDate(m.publishedAt);
      dateEl.textContent = dateText ? t("download.publishedPrefix") + dateText : "";
    }

    var notesEl = document.getElementById("release-notes-link");
    if (notesEl) notesEl.setAttribute("href", releaseUrl);

    var allEl = document.getElementById("all-releases-link");
    if (allEl) allEl.setAttribute("href", releasesUrl);

    var slots = [
      "macosArm64",
      "macosX64",
      "windowsInstaller",
      "windowsPortable",
      "linuxAppImage",
      "linuxDeb",
      "linuxRpm",
      "linuxPortable",
    ];

    for (var i = 0; i < slots.length; i += 1) {
      var slot = slots[i];
      var asset = m.assets && m.assets[slot] ? m.assets[slot] : null;
      var linkEl = document.querySelector('[data-asset-link="' + slot + '"]');
      var ctaEl = document.querySelector('[data-asset-cta="' + slot + '"]');
      var sizeEl = document.querySelector('[data-asset-size="' + slot + '"]');

      if (asset && isSafeHttpsUrl(asset.url)) {
        if (linkEl) linkEl.setAttribute("href", asset.url);
        if (ctaEl) ctaEl.textContent = t("download.directBtn");
        if (sizeEl) sizeEl.textContent = formatBytes(asset.size);
      } else {
        if (linkEl) linkEl.setAttribute("href", releaseUrl);
        if (ctaEl) ctaEl.textContent = t("download.fallbackBtn");
        if (sizeEl) sizeEl.textContent = "";
      }
    }

    var heroBtn = document.getElementById("hero-download-btn");
    var heroLabel = document.getElementById("hero-download-label");
    var preferredAsset = m.assets && state.target.slot ? m.assets[state.target.slot] : null;
    if (heroLabel) heroLabel.textContent = t(state.target.labelKey);
    if (heroBtn) {
      if (preferredAsset && isSafeHttpsUrl(preferredAsset.url)) {
        heroBtn.setAttribute("href", preferredAsset.url);
        heroBtn.setAttribute("rel", "noopener noreferrer");
      } else {
        heroBtn.setAttribute("href", "#download");
        heroBtn.removeAttribute("rel");
      }
    }
  }

  function setupTabGroup(tabSelector, panelSelector, dataAttr, panelAttr) {
    var tabs = Array.prototype.slice.call(document.querySelectorAll(tabSelector));
    var panels = Array.prototype.slice.call(document.querySelectorAll(panelSelector));
    if (!tabs.length || !panels.length) return function () {};

    function activate(targetKey, shouldFocus) {
      for (var i = 0; i < tabs.length; i += 1) {
        var tab = tabs[i];
        var active = tab.getAttribute(dataAttr) === targetKey;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", active ? "true" : "false");
        tab.setAttribute("tabindex", active ? "0" : "-1");
        if (active && shouldFocus) tab.focus();
      }
      for (var j = 0; j < panels.length; j += 1) {
        var panel = panels[j];
        var panelKey = panel.getAttribute(panelAttr);
        panel.hidden = panelKey !== targetKey;
      }
    }

    for (var i = 0; i < tabs.length; i += 1) {
      (function (index) {
        var tab = tabs[index];
        tab.addEventListener("click", function () {
          activate(tab.getAttribute(dataAttr), false);
        });
        tab.addEventListener("keydown", function (event) {
          var nextIndex = -1;
          if (event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
          else if (event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
          else if (event.key === "Home") nextIndex = 0;
          else if (event.key === "End") nextIndex = tabs.length - 1;
          if (nextIndex >= 0) {
            event.preventDefault();
            activate(tabs[nextIndex].getAttribute(dataAttr), true);
          }
        });
      })(i);
    }

    return activate;
  }

  function matchesDemoQuery(row, rawQuery) {
    if (row.type === "divider") return true;
    var trimmed = rawQuery.trim();
    if (!trimmed) return true;
    var tokens = trimmed.split(/\s+/);
    for (var i = 0; i < tokens.length; i += 1) {
      var token = tokens[i];
      var negate = false;
      if (token.charAt(0) === "-" && token.length > 1) {
        negate = true;
        token = token.slice(1);
      }
      var lower = token.toLowerCase();
      var hit = true;
      if (lower.indexOf("package:") === 0) {
        var pkgVal = lower.slice(8);
        if (pkgVal === "mine") hit = row.pkg === "com.example.shop";
        else hit = row.pkg.toLowerCase().indexOf(pkgVal) >= 0;
      } else if (lower.indexOf("tag:") === 0) {
        var tagVal = lower.slice(4);
        hit = row.tag.toLowerCase().indexOf(tagVal) >= 0;
      } else if (lower.indexOf("level:") === 0) {
        var lvlVal = lower.slice(6);
        var minRank = Object.prototype.hasOwnProperty.call(LEVEL_WORD_MAP, lvlVal)
          ? LEVEL_WORD_MAP[lvlVal]
          : 0;
        hit = (LEVEL_RANK[row.level] || 0) >= minRank;
      } else if (lower === "is:crash") {
        hit = Boolean(row.crash);
      } else {
        var haystack = (row.pkg + " " + row.tag + " " + row.msg).toLowerCase();
        hit = haystack.indexOf(lower) >= 0;
      }
      if (negate ? hit : !hit) return false;
    }
    return true;
  }

  function renderHighlightedJsonPre(obj) {
    var box = document.createElement("div");
    box.className = "json-expand-box mono";
    var keys = Object.keys(obj);
    box.appendChild(document.createTextNode("{\n"));
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      var val = obj[key];
      box.appendChild(document.createTextNode("  "));
      var kSpan = document.createElement("span");
      kSpan.className = "syn-key";
      kSpan.textContent = '"' + key + '"';
      box.appendChild(kSpan);
      box.appendChild(document.createTextNode(": "));

      var vSpan = document.createElement("span");
      if (typeof val === "string") {
        vSpan.className = "syn-val";
        vSpan.textContent = '"' + val + '"';
      } else if (typeof val === "number") {
        vSpan.className = "syn-name";
        vSpan.textContent = String(val);
      } else {
        vSpan.className = "syn-alias";
        vSpan.textContent = String(val);
      }
      box.appendChild(vSpan);
      if (i < keys.length - 1) box.appendChild(document.createTextNode(","));
      box.appendChild(document.createTextNode("\n"));
    }
    box.appendChild(document.createTextNode("}"));
    return box;
  }

  function renderDemoLogs() {
    var listEl = document.getElementById("demo-log-list");
    var emptyEl = document.getElementById("demo-empty-state");
    var countEl = document.getElementById("demo-match-count");
    var clearBtn = document.getElementById("demo-query-clear");
    var paneEl = document.querySelector(".studio-log-pane");
    if (!listEl) return;

    if (paneEl) paneEl.classList.toggle("hide-delta", !state.demo.showDelta);
    if (clearBtn) clearBtn.hidden = state.demo.query.length === 0;

    var dataset = DEMO_DATASETS[state.demo.session] || DEMO_DATASETS.live;
    var totalLines = 0;
    var matchedLines = 0;

    while (listEl.firstChild) {
      listEl.removeChild(listEl.firstChild);
    }

    for (var i = 0; i < dataset.length; i += 1) {
      var row = dataset[i];
      if (row.type === "divider") {
        var divRow = document.createElement("div");
        divRow.className = "log-row row-divider";
        divRow.textContent = row.text;
        listEl.appendChild(divRow);
        continue;
      }

      totalLines += 1;
      if (!matchesDemoQuery(row, state.demo.query)) continue;
      matchedLines += 1;

      var wrap = document.createElement("div");
      wrap.className = "log-row-wrap";

      var el = document.createElement("div");
      el.className = "log-row" + (row.level === "E" ? " row-err" : "");

      var timeSpan = document.createElement("span");
      timeSpan.className = "log-time";
      timeSpan.textContent = row.time;
      el.appendChild(timeSpan);

      if (state.demo.showDelta) {
        var deltaSpan = document.createElement("span");
        deltaSpan.className = "log-delta" + (row.delta === "BASE" ? " is-base" : "");
        deltaSpan.textContent = row.delta;
        el.appendChild(deltaSpan);
      }

      var lvlSpan = document.createElement("span");
      lvlSpan.className = "log-lvl lvl-" + row.level;
      lvlSpan.textContent = row.level;
      el.appendChild(lvlSpan);

      var tagSpan = document.createElement("span");
      tagSpan.className = "log-tag";
      tagSpan.textContent = row.tag;
      el.appendChild(tagSpan);

      var msgSpan = document.createElement("span");
      msgSpan.className = "log-msg";

      if (row.json) {
        var jsonBtn = document.createElement("button");
        jsonBtn.type = "button";
        jsonBtn.className = "json-toggle-btn";
        var isExpanded = Boolean(state.demo.expandedJson[row.id]);
        jsonBtn.setAttribute("aria-expanded", isExpanded ? "true" : "false");
        jsonBtn.textContent = isExpanded ? "{-}" : "{JSON}";
        (function (rowId) {
          jsonBtn.addEventListener("click", function () {
            state.demo.expandedJson[rowId] = !state.demo.expandedJson[rowId];
            renderDemoLogs();
          });
        })(row.id);
        msgSpan.appendChild(jsonBtn);
      }

      msgSpan.appendChild(document.createTextNode(row.msg));

      if (row.stackLink) {
        msgSpan.appendChild(document.createTextNode(" "));
        var linkBtn = document.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "stack-link-btn";
        linkBtn.textContent = row.stackLink;
        linkBtn.addEventListener("click", function () {
          var crashTab = document.getElementById("insp-tab-crash");
          if (crashTab) crashTab.click();
          state.demo.retracedHero = true;
          updateRetraceViews();
        });
        msgSpan.appendChild(linkBtn);
      }

      el.appendChild(msgSpan);
      wrap.appendChild(el);

      if (row.json && state.demo.expandedJson[row.id]) {
        wrap.appendChild(renderHighlightedJsonPre(row.json));
      }

      listEl.appendChild(wrap);
    }

    if (emptyEl) emptyEl.hidden = matchedLines > 0;
    if (countEl) countEl.textContent = matchedLines + " / " + totalLines;
  }

  function updatePresetActiveState() {
    var chips = document.querySelectorAll("[data-demo-preset]");
    var current = state.demo.query.trim();
    for (var i = 0; i < chips.length; i += 1) {
      var preset = (chips[i].getAttribute("data-demo-preset") || "").trim();
      chips[i].classList.toggle("is-active", preset === current);
    }
  }

  function updateRetraceViews() {
    var heroStack = document.getElementById("hero-retrace-stack");
    var heroBtn = document.querySelector('[data-retrace-toggle="hero"]');
    if (heroStack) {
      heroStack.textContent = state.demo.retracedHero ? RETRACE_RESTORED : RETRACE_OBFUSCATED;
      heroStack.classList.toggle("is-retraced", state.demo.retracedHero);
    }
    if (heroBtn) {
      heroBtn.setAttribute("aria-pressed", state.demo.retracedHero ? "true" : "false");
    }

    var cardStack = document.getElementById("card-retrace-stack");
    var cardBtn = document.querySelector('[data-retrace-toggle="card"]');
    if (cardStack) {
      cardStack.textContent = state.demo.retracedCard ? RETRACE_RESTORED : RETRACE_OBFUSCATED;
      cardStack.classList.toggle("is-retraced", state.demo.retracedCard);
    }
    if (cardBtn) {
      cardBtn.setAttribute("aria-pressed", state.demo.retracedCard ? "true" : "false");
    }
  }

  function initDemoPreview() {
    var queryInput = document.getElementById("demo-query-input");
    var clearBtn = document.getElementById("demo-query-clear");
    var deltaBtn = document.getElementById("demo-delta-toggle");
    var pauseBtn = document.getElementById("demo-pause-toggle");
    var deviceSelect = document.getElementById("demo-device-select");
    var sessionTabs = document.querySelectorAll("[data-demo-session]");
    var presetChips = document.querySelectorAll("[data-demo-preset]");
    var retraceBtns = document.querySelectorAll("[data-retrace-toggle]");
    var treeToggles = document.querySelectorAll("[data-tree-toggle]");

    function setSession(sessionKey) {
      state.demo.session = sessionKey === "xlog" ? "xlog" : "live";
      if (deviceSelect) deviceSelect.value = state.demo.session;
      for (var i = 0; i < sessionTabs.length; i += 1) {
        var active = sessionTabs[i].getAttribute("data-demo-session") === state.demo.session;
        sessionTabs[i].classList.toggle("is-active", active);
        sessionTabs[i].setAttribute("aria-selected", active ? "true" : "false");
      }
      renderDemoLogs();
    }

    for (var i = 0; i < sessionTabs.length; i += 1) {
      sessionTabs[i].addEventListener("click", function () {
        setSession(this.getAttribute("data-demo-session"));
      });
    }

    if (deviceSelect) {
      deviceSelect.addEventListener("change", function () {
        setSession(deviceSelect.value);
      });
    }

    if (queryInput) {
      queryInput.addEventListener("input", function () {
        state.demo.query = queryInput.value;
        updatePresetActiveState();
        renderDemoLogs();
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        state.demo.query = "";
        if (queryInput) {
          queryInput.value = "";
          queryInput.focus();
        }
        updatePresetActiveState();
        renderDemoLogs();
      });
    }

    for (var p = 0; p < presetChips.length; p += 1) {
      presetChips[p].addEventListener("click", function () {
        var preset = this.getAttribute("data-demo-preset") || "";
        state.demo.query = preset;
        if (queryInput) queryInput.value = preset;
        updatePresetActiveState();
        renderDemoLogs();
      });
    }

    if (deltaBtn) {
      deltaBtn.addEventListener("click", function () {
        state.demo.showDelta = !state.demo.showDelta;
        deltaBtn.setAttribute("aria-pressed", state.demo.showDelta ? "true" : "false");
        renderDemoLogs();
      });
    }

    if (pauseBtn) {
      pauseBtn.addEventListener("click", function () {
        state.demo.paused = !state.demo.paused;
        pauseBtn.setAttribute("aria-pressed", state.demo.paused ? "true" : "false");
        pauseBtn.textContent = t(state.demo.paused ? "preview.resume" : "preview.pause");
      });
    }

    for (var r = 0; r < retraceBtns.length; r += 1) {
      retraceBtns[r].addEventListener("click", function () {
        var target = this.getAttribute("data-retrace-toggle");
        if (target === "hero") state.demo.retracedHero = !state.demo.retracedHero;
        else if (target === "card") state.demo.retracedCard = !state.demo.retracedCard;
        updateRetraceViews();
      });
    }

    for (var tr = 0; tr < treeToggles.length; tr += 1) {
      treeToggles[tr].addEventListener("click", function () {
        var key = this.getAttribute("data-tree-toggle");
        var group = document.querySelector('[data-tree-group="' + key + '"]');
        var caret = this.querySelector(".tree-caret");
        var expanded = this.getAttribute("aria-expanded") === "true";
        this.setAttribute("aria-expanded", expanded ? "false" : "true");
        if (group) group.hidden = expanded;
        if (caret) caret.textContent = expanded ? "▸" : "▾";
      });
    }

    renderDemoLogs();
    updateRetraceViews();
  }

  function detectVisitorPlatform(onDetected) {
    var ua = (navigator.userAgent || "").toLowerCase();
    var platform = (navigator.platform || "").toLowerCase();

    function finish(os, slot, labelKey) {
      state.target = { os: os, slot: slot, labelKey: labelKey };
      onDetected(os);
      renderReleaseState();
    }

    function fallbackDetect() {
      if (platform.indexOf("win") >= 0 || ua.indexOf("windows") >= 0) {
        finish("windows", "windowsInstaller", "hero.downloadWindows");
      } else if (platform.indexOf("linux") >= 0 || (ua.indexOf("linux") >= 0 && ua.indexOf("android") < 0)) {
        finish("linux", "linuxAppImage", "hero.downloadLinux");
      } else if (platform.indexOf("mac") >= 0 || ua.indexOf("macintosh") >= 0) {
        finish("macos", "macosArm64", "hero.downloadMacArm");
      }
    }

    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
      navigator.userAgentData
        .getHighEntropyValues(["platform", "architecture"])
        .then(function (hints) {
          var p = String(hints.platform || "").toLowerCase();
          var arch = String(hints.architecture || "").toLowerCase();
          if (p.indexOf("win") >= 0) {
            finish("windows", "windowsInstaller", "hero.downloadWindows");
          } else if (p.indexOf("linux") >= 0) {
            finish("linux", "linuxAppImage", "hero.downloadLinux");
          } else if (p.indexOf("mac") >= 0) {
            if (arch === "x86" || arch === "x86_64") {
              finish("macos", "macosX64", "hero.downloadMacX64");
            } else {
              finish("macos", "macosArm64", "hero.downloadMacArm");
            }
          }
        })
        .catch(fallbackDetect);
      return;
    }

    fallbackDetect();
  }

  function setupCopyButtons() {
    var buttons = document.querySelectorAll(".copy-btn");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].addEventListener("click", function () {
        var btn = this;
        var text = btn.getAttribute("data-copy-text") || "";
        var label = btn.querySelector("span");
        if (!text) return;

        function markCopied() {
          btn.classList.add("is-copied");
          if (label) label.textContent = t("common.copied");
          window.setTimeout(function () {
            btn.classList.remove("is-copied");
            if (label) label.textContent = t("common.copy");
          }, 1600);
        }

        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(text).then(markCopied).catch(function () {
            fallbackCopy(text, markCopied);
          });
        } else {
          fallbackCopy(text, markCopied);
        }
      });
    }
  }

  function fallbackCopy(text, onDone) {
    try {
      var area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "readonly");
      area.style.position = "fixed";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
      onDone();
    } catch (_err) {
      /* ignore clipboard fallback errors */
    }
  }

  function tryLiveApiFallback() {
    if (typeof window.fetch !== "function") return;
    window
      .fetch(API_LATEST_URL, { headers: { Accept: "application/vnd.github+json" } })
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        if (!data || typeof data !== "object") return;
        var assets = classifyApiAssets(data.assets);
        var hasAny = Object.keys(assets).length > 0;
        state.manifest = {
          repo: state.manifest.repo || REPO,
          version: String(data.tag_name || state.manifest.version).replace(/^[vV]+/, ""),
          tagName: typeof data.tag_name === "string" && data.tag_name.trim() ? data.tag_name.trim() : state.manifest.tagName,
          publishedAt: typeof data.published_at === "string" ? data.published_at : state.manifest.publishedAt,
          releaseUrl: isSafeHttpsUrl(data.html_url) ? data.html_url : state.manifest.releaseUrl,
          releasesUrl: state.manifest.releasesUrl || FALLBACK_RELEASES_URL,
          hasReleaseAssets: hasAny,
          assets: assets,
        };
        renderReleaseState();
      })
      .catch(function () {
        /* silently keep static fallback */
      });
  }

  function loadReleaseManifest() {
    if (typeof window.fetch !== "function") return;
    window
      .fetch("./release-manifest.json", { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        if (!data || typeof data !== "object") {
          tryLiveApiFallback();
          return;
        }
        state.manifest = data;
        renderReleaseState();
        if (!data.hasReleaseAssets) {
          tryLiveApiFallback();
        }
      })
      .catch(function () {
        tryLiveApiFallback();
      });
  }

  function init() {
    var langToggle = document.getElementById("lang-toggle");
    if (langToggle) {
      langToggle.addEventListener("click", function () {
        state.lang = state.lang === "zh" ? "en" : "zh";
        try {
          localStorage.setItem(STORAGE_LANG, state.lang);
        } catch (_err) {
          /* ignore */
        }
        applyTranslations();
      });
    }

    var themeToggle = document.getElementById("theme-toggle");
    if (themeToggle) {
      themeToggle.addEventListener("click", function () {
        applyTheme(state.theme === "dark" ? "light" : "dark");
      });
    }

    var themeCards = document.querySelectorAll("[data-select-theme]");
    for (var i = 0; i < themeCards.length; i += 1) {
      themeCards[i].addEventListener("click", function () {
        applyTheme(this.getAttribute("data-select-theme"));
      });
    }

    var stageTabs = Array.prototype.slice.call(document.querySelectorAll("[data-stage-mode]"));
    var interactiveEl = document.getElementById("stage-interactive");
    var screenshotEl = document.getElementById("stage-screenshot");
    function setStageMode(mode, shouldFocus) {
      for (var s = 0; s < stageTabs.length; s += 1) {
        var tab = stageTabs[s];
        var isActive = tab.getAttribute("data-stage-mode") === mode;
        tab.classList.toggle("is-active", isActive);
        tab.setAttribute("aria-selected", isActive ? "true" : "false");
        tab.setAttribute("tabindex", isActive ? "0" : "-1");
        if (isActive && shouldFocus) tab.focus();
      }
      if (interactiveEl) interactiveEl.hidden = mode !== "interactive";
      if (screenshotEl) screenshotEl.hidden = mode !== "screenshot";
    }
    for (var st = 0; st < stageTabs.length; st += 1) {
      (function (index) {
        var tab = stageTabs[index];
        tab.addEventListener("click", function () {
          setStageMode(tab.getAttribute("data-stage-mode"), false);
        });
        tab.addEventListener("keydown", function (event) {
          var nextIndex = -1;
          if (event.key === "ArrowRight") nextIndex = (index + 1) % stageTabs.length;
          else if (event.key === "ArrowLeft") nextIndex = (index - 1 + stageTabs.length) % stageTabs.length;
          else if (event.key === "Home") nextIndex = 0;
          else if (event.key === "End") nextIndex = stageTabs.length - 1;
          if (nextIndex >= 0) {
            event.preventDefault();
            setStageMode(stageTabs[nextIndex].getAttribute("data-stage-mode"), true);
          }
        });
      })(st);
    }
    setStageMode("interactive", false);

    setupTabGroup("[data-inspector-tab]", "[data-inspector-panel]", "data-inspector-tab", "data-inspector-panel");
    var activateOsTab = setupTabGroup("[data-os-tab]", "[data-os-panel]", "data-os-tab", "data-os-panel");

    setupCopyButtons();
    applyTheme(state.theme);
    applyTranslations();
    initDemoPreview();
    detectVisitorPlatform(function (os) {
      activateOsTab(os, false);
    });
    loadReleaseManifest();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
