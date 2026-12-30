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
      "meta.title": "Logcat Studio | 更轻，更快，更顺手的 Android & iOS 日志调试套件",
      "meta.desc": "基于 Tauri v2 与 Rust 的跨平台移动调试套件：1:1 Android Studio Logcat 查询语法、iOS 真机日志/免管理员投屏与录屏、纯 Rust HTTP/HTTPS 抓包、APK 检查器（16 KB 对齐 / 反编译）、应用存储检查器（SQL 关键词高亮）与 Mars Xlog 解密。",
      "nav.skip": "跳转到主要内容",
      "nav.preview": "预览",
      "nav.specs": "架构",
      "nav.features": "能力",
      "nav.themes": "主题",
      "nav.download": "下载",
      "hero.title": "更轻，更快，更顺手的 Logcat",
      "hero.subtitle": "1:1 Android Studio 查询语法、iOS 真机日志/免管理员投屏、纯 Rust HTTP/HTTPS 抓包、APK 检查器（16 KB / 反编译）、SQL 高亮存储检视与 Mars Xlog 解密。",
      "hero.badgePlatforms": "macOS · Windows · Linux",
      "hero.badgeStack": "Tauri v2 + Rust",
      "hero.badgePrivacy": "100% 本机离线 · MIT 开源",
      "hero.downloadDefault": "下载最新版",
      "hero.downloadMac": "下载 macOS 版",
      "hero.downloadMacArm": "下载 macOS (Apple Silicon)",
      "hero.downloadMacX64": "下载 macOS (Intel)",
      "hero.downloadWindows": "下载 Windows 版",
      "hero.downloadLinux": "下载 Linux 版",
      "hero.allPlatforms": "全部平台",
      "hero.archHintMac": "支持 Apple Silicon 与 Intel",
      "hero.tipMac": "下载已开始。首次打开若提示「已损坏，无法打开」，请勿移到废纸篓；拖入应用程序目录后在终端执行：",
      "hero.tipWin": "下载已开始。若 SmartScreen 提示「Windows 已保护你的电脑」，点击「更多信息」→「仍要运行」即可。",
      "hero.tipLinux": "下载已开始。Ubuntu 24.04+ 运行 AppImage 需安装 libfuse2t64；USB 调试需安装 android-sdk-platform-tools-common。",
      "hero.tipGoDownload": "查看完整首次运行指引",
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
      "preview.colMsg": "日志正文（点击 {JSON} 展开，点击 +Δt 设为基准）",
      "preview.deltaHint": "点击任意行的耗时差可设为基准",
      "preview.empty": "没有匹配的日志行，试试清空筛选条件或点击上方快捷筛选。",
      "preview.resetFilter": "重置筛选",
      "preview.zoomHint": "点击放大",
      "preview.crashSummary": "已去重 Java Crash 与 ANR",
      "preview.crashSummaryXlog": "离线 Xlog 崩溃还原",
      "preview.anrNote": "已归并 ActivityManager 与 InputDispatcher 重复上报",
      "preview.xlogNote": "已从崩溃尾块完整恢复堆栈与上下文",
      "preview.xlogSummaryTag": "XLOG TAIL",
      "preview.xlogSummaryMsg": "Recovered 248 blocks (zstd)",
      "preview.sqliteSnapshot": "只读快照 · 含 -wal",
      "preview.sqliteHint": "自动重放 -wal 至临时快照，绝不修改原始数据库文件。",
      "preview.proxyMode": "USB 反向代理",
      "preview.proxyJumpLogcat": "关联 Logcat (±2s)",
      "preview.proxyHint": "停止抓包或退出应用自动还原设备代理，防止手机断网。",
      "preview.caption": "上方为模拟日志数据，支持实时筛选、点击 {JSON} 展开与切换 Retrace；点击「实机截图」查看真实桌面端界面。",
      "specs.kicker": "架构",
      "specs.title": "克制，且可靠",
      "specs.subtitle": "不虚构跑分数据，每一项参数均来自 Logcat Studio 实际实现的默认配置与边界。",
      "specs.bufferDesc": "每台设备默认环形字节缓冲，可在设置中调整为 1 至 256 MB；配合 Rust VecDeque 增量过滤与虚拟滚动。",
      "specs.proxyDesc": "基于 hyper + tokio-rustls 的零运行时 HTTP / HTTPS / WS / SSE 抓包；USB adb reverse 自动还原代理，支持断点、Mock 与弱网限速。",
      "specs.apkDesc": "纯 Rust 解析 APK / AAB 包体、Native .so 16 KB 对齐与 JNI 归因、ARSC 资源、Manifest 清单与 DEX 64K，按需联动 JADX 反编译。",
      "specs.retraceDesc": "流式类偏移索引与按需单类解析，最高支持 2 GiB 的 R8 / ProGuard mapping.txt 并自动感知文件外部变更。",
      "specs.xlogDesc": "纯 Rust 实现 secp256k1 ECDH（会话密钥缓存）与 16 轮 TEA 解密、zlib/zstd 解压、流式原子落盘及崩溃尾块挽救；Vault v2 AEAD 加密私钥仅保存在本机。",
      "specs.adbDesc": "6 级路径探测优先复用本机 Android SDK，未安装时回退随包官方精简 platform-tools，默认共享 5037 端口与 Android Studio 共存。",
      "features.kicker": "能力",
      "features.title": "好用，藏在细节里",
      "features.subtitle": "从语法高亮筛选、堆栈还原到设备沙盒与存储检查，围绕高频排障打磨的每一处交互。",
      "features.f1Title": "1:1 Android Studio 查询语法",
      "features.f1Desc": "双层语义高亮输入与 Ctrl+Space 补全，收藏全量保留与最近 20 条去重历史，自动探测 build.gradle 中的 applicationId。",
      "features.f2Title": "崩溃 / ANR 自动去重与 Retrace",
      "features.f2Desc": "覆盖 Java Crash、tombstone / Scudo / ART Abort 与重复 ANR 归并；右键或抽屉内一键还原，点击蓝色栈帧跳转外部编辑器。",
      "features.f3Title": "智能 {JSON} 预览与 +Δt 耗时差",
      "features.f3Desc": "自动拼装 ChunkedDebugTree 分片 JSON，标签固定行首且不污染复制；右键任意行设为基准查看相对耗时差。",
      "features.fIosTitle": "iOS 真机日志、沙盒与免管理员投屏",
      "features.fIosDesc": "macOS 原生 CoreMediaIO 60fps 录屏/投屏（免开发者模式/DDI）；Windows/Linux 免管理员零 WinTun 投屏与录屏，支持断线自动重连、投屏期间共享隧道同步剪贴板与截屏，内置双人群配置指南与一键脚本。",
      "features.fProxyTitle": "纯 Rust 网络抓包与主动调试",
      "features.fProxyDesc": "零外部运行时捕获 HTTP / HTTPS / WS / SSE；一键安装用户 CA 或 Root 系统 CA，支持 Map Local / Remote、编辑重放、请求响应断点、弱网限速丢包与关联 Logcat (±2s)。",
      "features.fApkTitle": "APK 检查器、16 KB 对齐与反编译",
      "features.fApkDesc": "可视化体积占比与双 APK 对比，检测 Native .so 16 KB 对齐并归因来源依赖；内置 ARSC 资源与精简 Manifest 浏览器、四态 R8 mapping 诊断及按需 JADX 导出。",
      "features.f4Title": "设备文件浏览器与 ADB 工具箱",
      "features.f4Desc": "虚拟滚动 TreeTable、Cmd/Ctrl+L 路径直跳、F2 行内重命名与多用户 run-as 沙盒浏览，右键直开 .log / .xlog；内置应用管理、设备调试、HTTP 代理同步、DeepLink、Bugreport .zip 与免 APK 双向剪贴板同步。",
      "features.f5Title": "应用存储检查器与 SQL 高亮",
      "features.f5Desc": "WAL 只读快照不改原库，内置双层 SQL 关键词高亮与 15 组分类 SQL 使用说明（自动代入当前表、一键填入），12 秒超时保护与 CSV/JSON 导出；XML 与 DataStore 强停三方合并写回。",
      "features.fXlogTitle": "纯 Rust Mars Xlog 流式解密",
      "features.fXlogDesc": "原生实现 secp256k1 ECDH + 16 轮 TEA 与 zlib/zstd 解压，支持批量目录模式、损坏块与崩溃尾块挽救；私钥档案经本机 Vault v2 AEAD 加密保存，拖入即可解密直开。",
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
      "download.macosNoteBody": "应用由 GitHub Actions 基于公开源码自动构建，暂未使用 Apple Developer ID 签名与公证，Gatekeeper 会显示误导性提示。文件并未损坏，请勿移到废纸篓；点击取消后将应用拖入应用程序目录，再在终端执行以下命令：",
      "download.winInstallerTitle": "Windows 安装包",
      "download.winInstallerDesc": "推荐安装方式，包含桌面快捷方式与内置 ADB",
      "download.winMsiTitle": "Windows MSI 安装包",
      "download.winMsiDesc": "适合企业批量部署与静默安装",
      "download.winPortableTitle": "Windows 便携版",
      "download.winPortableDesc": "免安装绿色压缩包，解压即用",
      "download.winNoteTitle": "首次运行提示 SmartScreen 拦截",
      "download.winNoteBody": "应用由 GitHub Actions 基于公开源码自动构建，暂未购买代码签名证书。若提示「Windows 已保护你的电脑」，点击「更多信息」然后选择「仍要运行」即可启动应用。",
      "download.linuxAppImageDesc": "跨发行版免安装包，含内置 x86_64 ADB",
      "download.linuxDebDesc": "适用于 Ubuntu、Debian 与 Linux Mint",
      "download.linuxRpmDesc": "适用于 Fedora 与 RHEL 系发行版",
      "download.linuxPortableTitle": "Linux 便携包",
      "download.linuxPortableDesc": "解压后直接运行二进制文件",
      "download.linuxNoteTitle": "Linux 运行与 USB 权限说明",
      "download.linuxNoteBody": "Ubuntu 24.04+ 直接运行 .AppImage 需要 FUSE 2（安装 libfuse2t64；Ubuntu 22.04 使用 libfuse2，或附加 --appimage-extract-and-run）。真机 USB 调试请安装 android-sdk-platform-tools-common 或配置 udev 规则；arm64 环境将回退使用系统 adb。",
      "download.allReleasesPrefix": "需要历史版本或校验和？",
      "download.allReleasesLink": "查看全部 GitHub Releases",
      "download.checksumsLink": "下载 SHA-256 校验和",
      "download.recommended": "推荐",
      "faq.kicker": "常见问题",
      "faq.title": "使用前你可能会关心",
      "faq.q1": "会和 Android Studio 抢 ADB 5037 端口吗？",
      "faq.a1": "不会。Logcat Studio 优先复用本机 Android SDK 的 adb，未安装时才回退内置官方精简 platform-tools，默认共享 5037 端口与 Android Studio 和 scrcpy 共存。",
      "faq.q2": "为什么安装包只有约 8–16 MB？",
      "faq.a2": "应用基于 Tauri v2 与 Rust 构建，复用系统原生 WebView 而不打包完整 Chromium 与 Node 运行时，因此下载体积更小、冷启动更快、常驻内存占用更低。",
      "faq.q3": "日志、mapping.txt 与 Xlog 私钥会上传到云端吗？",
      "faq.a3": "完全不会。所有日志解析、R8 Retrace、SQLite 快照读取与 Mars Xlog 解密均在本机离线完成，Vault v2 AEAD 加密的私钥也仅保存在本机。",
      "faq.q4": "非 debuggable（Release）应用在文件浏览器里能看到什么？",
      "faq.a4": "Android 系统安全策略限制 run-as 仅适用于 debuggable 应用或已 root 设备；对于 Release 包，仍可正常浏览 /sdcard 等公共目录、拉取共享日志文件并使用 Logcat、ADB 工具箱与本地拖入检视功能。",
      "faq.q5": "HTTPS 抓包证书安全吗？停止抓包会导致手机断网吗？",
      "faq.a5": "Root CA 证书仅在你的本机独立生成且永不上传；停止抓包、关闭窗口或退出应用时，Logcat Studio 会自动清理设备上的 http_proxy 与 adb reverse 映射，避免测试机断网。",
      "faq.q6": "Windows 上连接 iPhone 需要管理员权限或安装 Xcode / WinTun 吗？",
      "faq.a6": "不需要。仅看日志与浏览文件只需安装微软商店版「Apple 设备」并保持后台最小化；如需截屏、录屏、投屏或剪贴板同步，内置「使用指南 → Windows 连接 iPhone」提供免管理员一键配置脚本（零 WinTun，支持 iOS 17.4+ 与 iOS 16 以下）。",
      "common.copy": "复制",
      "common.copied": "已复制",
      "common.tryIt": "试一试",
      "common.previewTab": "预览交互",
      "common.close": "关闭",
    },
    en: {
      "meta.title": "Logcat Studio | Lighter, faster, sharper Android & iOS debugging",
      "meta.desc": "Cross-platform desktop Android and iOS debugging suite built with Tauri v2 and Rust. 1:1 Android Studio Logcat query syntax, driverless iOS live logs/mirror/recording, pure-Rust HTTP/HTTPS proxy, APK Inspector (16 KB ELF / JADX), App Storage Inspector (SQL syntax highlight), Mars Xlog decryption, and Retrace.",
      "nav.skip": "Skip to main content",
      "nav.preview": "Preview",
      "nav.specs": "Architecture",
      "nav.features": "Features",
      "nav.themes": "Themes",
      "nav.download": "Download",
      "hero.title": "Lighter, faster, sharper Logcat",
      "hero.subtitle": "1:1 Android Studio query syntax, driverless iOS live logs & mirror, pure-Rust HTTP/HTTPS proxy, APK Inspector (16 KB / JADX), SQL-highlighted Storage Inspector, and Mars Xlog decryption.",
      "hero.badgePlatforms": "macOS · Windows · Linux",
      "hero.badgeStack": "Tauri v2 + Rust",
      "hero.badgePrivacy": "100% Local · MIT Open Source",
      "hero.downloadDefault": "Download Latest",
      "hero.downloadMac": "Download for macOS",
      "hero.downloadMacArm": "Download for macOS (Apple Silicon)",
      "hero.downloadMacX64": "Download for macOS (Intel)",
      "hero.downloadWindows": "Download for Windows",
      "hero.downloadLinux": "Download for Linux",
      "hero.allPlatforms": "All platforms",
      "hero.archHintMac": "Apple Silicon & Intel",
      "hero.tipMac": "Download started. If macOS says the app is damaged on first launch, do not move it to Trash. Move it to Applications and run:",
      "hero.tipWin": "Download started. If SmartScreen shows 'Windows protected your PC', click 'More info' → 'Run anyway'.",
      "hero.tipLinux": "Download started. Ubuntu 24.04+ needs libfuse2t64 for AppImage; install android-sdk-platform-tools-common for USB access.",
      "hero.tipGoDownload": "View full first-run guide",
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
      "preview.colMsg": "Message (click {JSON} to expand, click +Δt to set base)",
      "preview.deltaHint": "Click any row delta to set it as the baseline",
      "preview.empty": "No matching log lines. Clear the query or pick a quick filter above.",
      "preview.resetFilter": "Reset filter",
      "preview.zoomHint": "Click to zoom",
      "preview.crashSummary": "Deduplicated Java Crash & ANR",
      "preview.crashSummaryXlog": "Offline Xlog Crash Retrace",
      "preview.anrNote": "Merged duplicate ActivityManager and InputDispatcher reports",
      "preview.xlogNote": "Stack trace recovered cleanly from the truncated crash tail",
      "preview.xlogSummaryTag": "XLOG TAIL",
      "preview.xlogSummaryMsg": "Recovered 248 blocks (zstd)",
      "preview.sqliteSnapshot": "Read-only snapshot · +WAL",
      "preview.sqliteHint": "Replays sibling -wal in a temporary snapshot without modifying the original file.",
      "preview.proxyMode": "USB reverse",
      "preview.proxyJumpLogcat": "View in Logcat (±2s)",
      "preview.proxyHint": "Auto-restores device proxy on stop or exit so your phone never loses connectivity.",
      "preview.caption": "Simulated log data above. Try live filtering, expanding {JSON}, or toggling Retrace. Switch to Real Screenshot to inspect the desktop app.",
      "specs.kicker": "Architecture",
      "specs.title": "Honest specs, built to last",
      "specs.subtitle": "No synthetic benchmarks. Every figure comes directly from Logcat Studio's real defaults and limits.",
      "specs.bufferDesc": "Default ring byte buffer per device, adjustable from 1 to 256 MB, paired with Rust VecDeque incremental filtering and virtual scroll.",
      "specs.proxyDesc": "Zero-runtime HTTP / HTTPS / WS / SSE capture via hyper + tokio-rustls, USB adb reverse auto-restore, Mock, breakpoints, and weak-network throttling.",
      "specs.apkDesc": "Pure-Rust APK / AAB analyzer for Native .so 16 KB ELF alignment, JNI attribution, ARSC resources, Manifest lists, DEX 64K, and JADX decompile.",
      "specs.retraceDesc": "Streaming class-offset indexing and on-demand per-class parsing for R8 / ProGuard mapping.txt files up to 2 GiB with stale-file detection.",
      "specs.xlogDesc": "Pure-Rust secp256k1 ECDH (session-key cached) + 16-round TEA decryption, zlib/zstd decompression, streaming atomic output, and truncated crash-tail recovery. Vault v2 AEAD keys stay local.",
      "specs.adbDesc": "6-level discovery reuses your local Android SDK first and falls back to bundled official platform-tools on port 5037 so it coexists with Android Studio.",
      "features.kicker": "Features",
      "features.title": "Thoughtful in every detail",
      "features.subtitle": "From semantic query filtering and Retrace to sandbox browsing and storage inspection, every action stays close at hand.",
      "features.f1Title": "1:1 Android Studio query syntax",
      "features.f1Desc": "Two-layer semantic highlighting with Ctrl+Space completion, full favorites retention, 20-item history, and Gradle applicationId detection.",
      "features.f2Title": "Crash / ANR dedup & Retrace",
      "features.f2Desc": "Merges Java Crash, tombstone / Scudo / ART aborts, and duplicate ANRs. Restore frames inline and click blue links to jump to your editor.",
      "features.f3Title": "Smart {JSON} preview & +Δt column",
      "features.f3Desc": "Reassembles multi-part ChunkedDebugTree payloads with pinned row-start badges that stay out of copy selection, plus baseline delta timing.",
      "features.fIosTitle": "iOS Live Logs, Sandbox & Driverless Mirror",
      "features.fIosDesc": "Native macOS CoreMediaIO 60fps record/mirror (no Developer Mode/DDI); driverless zero-WinTun mirror & recording on Windows/Linux with auto-reconnect, shared RSD clipboard/screenshot during mirror, and a built-in step-by-step guide.",
      "features.fProxyTitle": "Pure-Rust Network Proxy & Active Debug",
      "features.fProxyDesc": "Zero-runtime HTTP / HTTPS / WS / SSE capture with 1-click User CA or Root System CA overlay, Map Local / Remote, Edit & Replay, breakpoints, throttling, and View in Logcat (±2s).",
      "features.fApkTitle": "APK Inspector, 16 KB Check & Decompile",
      "features.fApkDesc": "Size breakdown and dual-APK diff, Native .so 16 KB alignment checks with source attribution, ARSC and Manifest browsers, 4-state R8 mapping diagnosis, and on-demand JADX export.",
      "features.f4Title": "Device Explorer & ADB Tools",
      "features.f4Desc": "Virtualized TreeTable, Cmd/Ctrl+L path jump, F2 inline rename, multi-user run-as sandbox browsing with 1-click .log / .xlog open, app manager, Device Debug, HTTP Proxy sync, DeepLinks, Bugreport .zip, and APK-free clipboard sync.",
      "features.f5Title": "App Storage Inspector & SQL Highlight",
      "features.f5Desc": "WAL-safe read-only snapshots without mutating originals, dual-layer SQL keyword highlighting with a 15-example categorized SQL Guide (auto-fills active table, 1-click insert), 12s guard, CSV/JSON export, and force-stop 3-way-merge XML/DataStore writes.",
      "features.fXlogTitle": "Pure-Rust Mars Xlog Decryptor",
      "features.fXlogDesc": "Native secp256k1 ECDH + 16-round TEA decryption and zlib/zstd decompression with batch folders, crash-tail recovery, and local Vault v2 AEAD key storage. Drag .xlog files in to decrypt and open directly.",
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
      "download.macosNoteBody": "Built transparently from public source via GitHub Actions, not yet signed or notarized with an Apple Developer ID, so Gatekeeper shows a misleading alert. The file is intact. Do not move it to Trash. Click Cancel, move it to Applications, and run:",
      "download.winInstallerTitle": "Windows Installer",
      "download.winInstallerDesc": "Recommended installer with shortcuts and bundled ADB",
      "download.winMsiTitle": "Windows MSI Installer",
      "download.winMsiDesc": "Enterprise-friendly package for silent deployment",
      "download.winPortableTitle": "Windows Portable",
      "download.winPortableDesc": "Standalone ZIP archive, extract and run",
      "download.winNoteTitle": "SmartScreen prompt on first launch",
      "download.winNoteBody": "Built transparently from public source via GitHub Actions without a commercial code-signing certificate yet. If Windows shows 'Windows protected your PC', click 'More info' and then choose 'Run anyway'.",
      "download.linuxAppImageDesc": "Cross-distro portable package with bundled x86_64 ADB",
      "download.linuxDebDesc": "For Ubuntu, Debian, and Linux Mint",
      "download.linuxRpmDesc": "For Fedora and RHEL-based distributions",
      "download.linuxPortableTitle": "Linux Portable",
      "download.linuxPortableDesc": "Extract archive and run the binary directly",
      "download.linuxNoteTitle": "Linux runtime and USB permission notes",
      "download.linuxNoteBody": "On Ubuntu 24.04+, running .AppImage requires FUSE 2 (install libfuse2t64; use libfuse2 on Ubuntu 22.04, or --appimage-extract-and-run). Install android-sdk-platform-tools-common or add udev rules for USB debugging. arm64 uses system adb.",
      "download.allReleasesPrefix": "Looking for older builds or checksums?",
      "download.allReleasesLink": "Browse all GitHub Releases",
      "download.checksumsLink": "Download SHA-256 checksums",
      "download.recommended": "Recommended",
      "faq.kicker": "FAQ",
      "faq.title": "Common questions",
      "faq.q1": "Will it conflict with Android Studio on ADB port 5037?",
      "faq.a1": "No. Logcat Studio reuses your local Android SDK adb first and only falls back to bundled official platform-tools when missing, sharing port 5037 with Android Studio and scrcpy.",
      "faq.q2": "Why are installers only ~8–16 MB?",
      "faq.a2": "Built with Tauri v2 and Rust, it uses the OS native WebView instead of bundling Chromium and Node.js—meaning smaller downloads, faster cold starts, and lower memory usage.",
      "faq.q3": "Are logs, mapping.txt, or Xlog keys ever uploaded?",
      "faq.a3": "Never. Log parsing, R8 Retrace, read-only SQLite snapshots, and Mars Xlog decryption all run locally offline. Vault v2 AEAD-encrypted keys stay on your machine.",
      "faq.q4": "What works for non-debuggable (Release) apps in Explorer?",
      "faq.a4": "Android restricts run-as to debuggable apps or rooted devices. For Release builds, you can still browse public storage like /sdcard, pull shared logs, use Logcat and ADB Tools, and drag local files in to inspect.",
      "faq.q5": "Is the HTTPS MITM CA safe, and can capture leave my phone offline?",
      "faq.a5": "The Root CA is generated locally on your machine and never uploaded. Stopping capture, closing the window, or quitting the app automatically restores http_proxy and removes adb reverse mappings so your test device stays online.",
      "faq.q6": "Does connecting an iPhone on Windows require admin rights, Xcode, or WinTun?",
      "faq.a6": "No. Logs and file browsing only need Microsoft Store Apple Devices kept minimized in the background. For screenshots, recording, mirror, or clipboard sync, the built-in Guide → Connect iPhone on Windows tab provides a no-admin 1-click setup script (zero WinTun; supports iOS 17.4+ and iOS 16 or earlier).",
      "common.copy": "Copy",
      "common.copied": "Copied",
      "common.tryIt": "Try it",
      "common.previewTab": "Preview",
      "common.close": "Close",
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
    pixel: [
      { type: "divider", text: "▶ PROCESS STARTED (14820) com.example.shop" },
      { id: "l1", ts: 0, time: "14:21:08.120", level: "I", pkg: "com.example.shop", tag: "ActivityTask", msg: "Displayed com.example.shop/.MainActivity: +142ms" },
      { id: "l2", ts: 18, time: "14:21:08.138", level: "V", pkg: "system_server", tag: "Choreographer", msg: "Skipped 1 frame on display 0" },
      { id: "l3", ts: 142, time: "14:21:08.262", level: "D", pkg: "com.example.shop", tag: "SessionStore", msg: "Hydrated cart items=3 from SQLite WAL snapshot" },
      {
        id: "l4",
        ts: 365,
        time: "14:21:08.485",
        level: "I",
        pkg: "com.example.shop",
        tag: "OkHttp",
        msg: "POST /v2/checkout 200 (118ms)",
        json: { orderId: "ORD-1042", status: "PAID", latencyMs: 118, items: 3, retry: false },
      },
      { id: "l5", ts: 490, time: "14:21:08.610", level: "W", pkg: "com.example.shop", tag: "ImageLoader", msg: "Cache miss for hero_banner_hd.webp, falling back to disk" },
      { id: "l6", ts: 624, time: "14:21:08.744", level: "D", pkg: "system_server", tag: "Choreographer", msg: "Frame budget nominal: 6.2ms" },
      {
        id: "l7",
        ts: 892,
        time: "14:21:09.012",
        level: "E",
        pkg: "com.example.shop",
        tag: "AndroidRuntime",
        msg: "FATAL EXCEPTION: main · NullPointerException: token is null",
        crash: true,
        stackLink: "(SessionManager.kt:142)",
      },
      { id: "l8", ts: 1085, time: "14:21:09.205", level: "W", pkg: "com.example.shop", tag: "InputDispatcher", msg: "Input dispatching timed out waiting for focus window (5000ms)", crash: true },
    ],
    xiaomi: [
      { type: "divider", text: "▶ WI-FI ATTACHED: Xiaomi 14 (192.168.1.42:5555)" },
      { id: "m1", ts: 0, time: "14:25:11.004", level: "I", pkg: "com.example.pay", tag: "PayBridge", msg: "Bound payment service on MIUI 15 / Android 15" },
      { id: "m2", ts: 64, time: "14:25:11.068", level: "W", pkg: "com.example.pay", tag: "Choreographer", msg: "Skipped 2 frames during sheet animation" },
      {
        id: "m3",
        ts: 196,
        time: "14:25:11.200",
        level: "W",
        pkg: "com.example.pay",
        tag: "OkHttp",
        msg: "Slow TLS handshake on /v2/prepay (412ms)",
        json: { host: "api.example.pay", tlsMs: 412, rssi: -64, retry: false },
      },
      { id: "m4", ts: 412, time: "14:25:11.416", level: "D", pkg: "com.example.shop", tag: "Router", msg: "Navigating to checkout://confirm?order=1042" },
      {
        id: "m5",
        ts: 720,
        time: "14:25:11.724",
        level: "E",
        pkg: "com.example.shop",
        tag: "AndroidRuntime",
        msg: "FATAL EXCEPTION: main · NullPointerException: token is null",
        crash: true,
        stackLink: "(SessionManager.kt:142)",
      },
      { id: "m6", ts: 940, time: "14:25:11.944", level: "I", pkg: "system_server", tag: "WifiService", msg: "Link speed nominal: 866 Mbps" },
    ],
    xlog: [
      { type: "divider", text: "▶ XLOG DECRYPTED: app_20261226.xlog (ECDH + TEA + zstd)" },
      { id: "x1", ts: 0, time: "09:14:02.041", level: "I", pkg: "com.example.shop", tag: "XlogHeader", msg: "Recovered 248 blocks, 0 corrupted slices dropped" },
      { id: "x2", ts: 78, time: "09:14:02.119", level: "D", pkg: "com.example.shop", tag: "AuthBridge", msg: "Refreshing session token via TLS 1.3" },
      {
        id: "x3",
        ts: 269,
        time: "09:14:02.310",
        level: "W",
        pkg: "com.example.shop",
        tag: "OkHttp",
        msg: "Retry #1 after socket timeout on /v2/sync",
        json: { endpoint: "/v2/sync", attempt: 1, timeoutMs: 5000, wifiRssi: -68 },
      },
      { id: "x4", ts: 414, time: "09:14:02.455", level: "V", pkg: "system_server", tag: "Choreographer", msg: "vsync skew 0.3ms" },
      {
        id: "x5",
        ts: 849,
        time: "09:14:02.890",
        level: "E",
        pkg: "com.example.shop",
        tag: "AndroidRuntime",
        msg: "IllegalStateException: Fragment detached during callback",
        crash: true,
        stackLink: "(PayActivity.kt:88)",
      },
      { id: "x6", ts: 1061, time: "09:14:03.102", level: "I", pkg: "com.example.shop", tag: "CrashGuard", msg: "Saved tombstone metadata for next launch" },
    ],
  };

  var LIVE_STREAM_TEMPLATES = {
    pixel: [
      { level: "D", pkg: "com.example.shop", tag: "OkHttp", msg: "GET /v2/cart 200 (42ms)" },
      { level: "V", pkg: "system_server", tag: "Choreographer", msg: "Frame rendered in 5.8ms" },
      { level: "I", pkg: "com.example.shop", tag: "Telemetry", msg: "Flushed 6 events batch via gzip" },
      { level: "W", pkg: "com.example.shop", tag: "ImageLoader", msg: "Retrying decode for product_thumb_09.webp" },
      { level: "D", pkg: "com.example.shop", tag: "SessionStore", msg: "WAL checkpoint skipped (pages=4)" },
    ],
    xiaomi: [
      { level: "I", pkg: "com.example.pay", tag: "PayBridge", msg: "Heartbeat ok (rtt=19ms)" },
      { level: "D", pkg: "com.example.shop", tag: "OkHttp", msg: "GET /v2/config 304 Not Modified" },
      { level: "W", pkg: "com.example.pay", tag: "Choreographer", msg: "Skipped 1 frame on display 0" },
      { level: "I", pkg: "system_server", tag: "WifiService", msg: "RSSI steady at -62 dBm" },
    ],
  };

  var DEVICE_LABELS = {
    pixel: "Pixel 8 Pro · Live",
    xiaomi: "Xiaomi 14 · Live",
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

  var RETRACE_XLOG_OBFUSCATED = [
    "at c.d.f.a(Unknown Source:17)",
    "at c.d.g.b(Unknown Source:63)",
    "at com.example.shop.ui.PayActivity.onResume",
  ].join("\n");

  var RETRACE_XLOG_RESTORED = [
    "at com.example.shop.ui.PayFragment.renderResult(PayFragment.kt:114)",
    "at com.example.shop.vm.PayViewModel.emit(PayViewModel.kt:79)",
    "at com.example.shop.ui.PayActivity.onResume(PayActivity.kt:88)",
  ].join("\n");

  var state = {
    lang: document.documentElement.lang === "zh-CN" ? "zh" : "en",
    theme: document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light",
    target: { os: "macos", slot: null, labelKey: "hero.downloadDefault", archCertain: false },
    manifest: {
      repo: REPO,
      version: "1.1.1",
      tagName: "v1.1.1",
      publishedAt: null,
      releaseUrl: FALLBACK_RELEASE_URL,
      releasesUrl: FALLBACK_RELEASES_URL,
      hasReleaseAssets: false,
      assets: {},
    },
    demo: {
      session: "live",
      device: "pixel",
      query: "",
      showDelta: !(window.matchMedia && window.matchMedia("(max-width: 720px)").matches),
      paused: false,
      previewVisible: true,
      previewInteracting: false,
      baselineId: null,
      streamIdx: 0,
      streamTimer: null,
      streamSeq: 0,
      expandedJson: {},
      retracedHero: false,
      retracedCard: false,
      sqliteFilter: "ALL",
      activePref: null,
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
    var winMsiFallback = null;
    var genericPortableZipFallback = null;
    for (var i = 0; i < assets.length; i += 1) {
      var item = assets[i];
      if (!item || typeof item.name !== "string" || !isSafeHttpsUrl(item.browser_download_url)) continue;
      var entry = { name: item.name, url: item.browser_download_url, size: Number(item.size) || 0 };
      if (/\.dmg$/i.test(entry.name)) {
        if (/(aarch64|arm64)/i.test(entry.name) && !out.macosArm64) out.macosArm64 = entry;
        else if (/(x64|x86_64|intel)/i.test(entry.name) && !out.macosX64) out.macosX64 = entry;
      } else if (/-setup\.exe$/i.test(entry.name) && !out.windowsInstaller) {
        out.windowsInstaller = entry;
      } else if (/\.msi$/i.test(entry.name)) {
        if (!out.windowsMsi) out.windowsMsi = entry;
        if (!winMsiFallback) winMsiFallback = entry;
      } else if (/windows.*portable.*\.zip$/i.test(entry.name) && !out.windowsPortable) {
        out.windowsPortable = entry;
      } else if (/portable.*\.zip$/i.test(entry.name) && !/(mac|darwin|linux)/i.test(entry.name) && !genericPortableZipFallback) {
        genericPortableZipFallback = entry;
      } else if (/\.AppImage$/i.test(entry.name) && !out.linuxAppImage) {
        out.linuxAppImage = entry;
      } else if (/\.deb$/i.test(entry.name) && !out.linuxDeb) {
        out.linuxDeb = entry;
      } else if (/\.rpm$/i.test(entry.name) && !out.linuxRpm) {
        out.linuxRpm = entry;
      } else if (/portable.*\.tar\.gz$/i.test(entry.name) && !out.linuxPortable) {
        out.linuxPortable = entry;
      } else if (/(sha256|checksum).*\.(txt|sha256)$/i.test(entry.name) && !out.checksums) {
        out.checksums = entry;
      }
    }
    if (!out.windowsInstaller && winMsiFallback) out.windowsInstaller = winMsiFallback;
    if (!out.windowsPortable && genericPortableZipFallback) out.windowsPortable = genericPortableZipFallback;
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
    var ogTitleMeta = document.querySelector('meta[property="og:title"]');
    if (ogTitleMeta) ogTitleMeta.setAttribute("content", t("meta.title"));
    var ogDescMeta = document.querySelector('meta[property="og:description"]');
    if (ogDescMeta) ogDescMeta.setAttribute("content", t("meta.desc"));

    var tipBox = document.getElementById("hero-download-tip");
    var tipText = document.getElementById("hero-download-tip-text");
    if (tipBox && !tipBox.hidden && tipText) {
      var tipOs = state.target.os || "macos";
      tipText.textContent =
        tipOs === "windows" ? t("hero.tipWin") : tipOs === "linux" ? t("hero.tipLinux") : t("hero.tipMac");
    }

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

    var titleNodes = document.querySelectorAll("[data-i18n-title]");
    for (var n = 0; n < titleNodes.length; n += 1) {
      var titleKey = titleNodes[n].getAttribute("data-i18n-title");
      if (titleKey) titleNodes[n].setAttribute("title", t(titleKey));
    }

    var ariaNodes = document.querySelectorAll("[data-i18n-aria-label]");
    for (var a = 0; a < ariaNodes.length; a += 1) {
      var ariaKey = ariaNodes[a].getAttribute("data-i18n-aria-label");
      if (ariaKey) ariaNodes[a].setAttribute("aria-label", t(ariaKey));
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
    updateInspectorView();
    document.documentElement.classList.remove("i18n-pending");
  }

  function renderHeroDownloadMeta(tag, preferredAsset) {
    var metaEl = document.getElementById("hero-download-meta");
    if (!metaEl) return;
    while (metaEl.firstChild) {
      metaEl.removeChild(metaEl.firstChild);
    }

    var parts = [tag];
    if (preferredAsset && state.target.archCertain !== false) {
      var sizeText = formatBytes(preferredAsset.size);
      if (sizeText) parts.push(sizeText);
    } else if (state.target.os === "macos" && state.target.archCertain === false) {
      parts.push(t("hero.archHintMac"));
    }

    metaEl.appendChild(document.createTextNode(parts.join(" · ") + " · "));
    var allLink = document.createElement("a");
    allLink.setAttribute("href", "#download");
    allLink.textContent = t("hero.allPlatforms");
    metaEl.appendChild(allLink);
  }

  function renderReleaseState() {
    var m = state.manifest;
    var releaseUrl = isSafeHttpsUrl(m.releaseUrl) ? m.releaseUrl : FALLBACK_RELEASE_URL;
    var releasesUrl = isSafeHttpsUrl(m.releasesUrl) ? m.releasesUrl : FALLBACK_RELEASES_URL;
    var tag = m.tagName || "v" + (m.version || "1.1.1");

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

    var checksumSlot = document.getElementById("checksums-slot");
    var checksumLink = document.getElementById("checksums-link");
    var checksumAsset = m.assets && m.assets.checksums ? m.assets.checksums : null;
    if (checksumSlot && checksumLink) {
      if (checksumAsset && isSafeHttpsUrl(checksumAsset.url)) {
        checksumLink.setAttribute("href", checksumAsset.url);
        checksumSlot.hidden = false;
      } else {
        checksumSlot.hidden = true;
      }
    }

    var slots = [
      "macosArm64",
      "macosX64",
      "windowsInstaller",
      "windowsMsi",
      "windowsPortable",
      "linuxAppImage",
      "linuxDeb",
      "linuxRpm",
      "linuxPortable",
    ];
    var installerAsset = m.assets && m.assets.windowsInstaller ? m.assets.windowsInstaller : null;

    var slotOsMap = {
      macosArm64: "macos",
      macosX64: "macos",
      windowsInstaller: "windows",
      windowsMsi: "windows",
      windowsPortable: "windows",
      linuxAppImage: "linux",
      linuxDeb: "linux",
      linuxRpm: "linux",
      linuxPortable: "linux",
    };
    var osHasAssets = { macos: false, windows: false, linux: false };
    if (m.assets) {
      for (var k = 0; k < slots.length; k += 1) {
        var sk = slots[k];
        var sa = m.assets[sk];
        if (sa && isSafeHttpsUrl(sa.url)) {
          osHasAssets[slotOsMap[sk]] = true;
        }
      }
    }
    var installerBadgeEl = document.querySelector('[data-asset-badge="windowsInstaller"]');
    if (installerBadgeEl) {
      var isMsiInstaller = Boolean(
        installerAsset &&
          typeof installerAsset.url === "string" &&
          /\.msi(?:[?#]|$)/i.test(installerAsset.url)
      );
      installerBadgeEl.textContent = isMsiInstaller ? "x64 · .msi" : "x64 · .exe";
    }

    for (var i = 0; i < slots.length; i += 1) {
      var slot = slots[i];
      var asset = m.assets && m.assets[slot] ? m.assets[slot] : null;
      var rowEl = document.querySelector('.asset-row[data-asset-slot="' + slot + '"]');
      var linkEl = document.querySelector('[data-asset-link="' + slot + '"]');
      var ctaEl = document.querySelector('[data-asset-cta="' + slot + '"]');
      var sizeEl = document.querySelector('[data-asset-size="' + slot + '"]');

      var isDuplicateMsi =
        slot === "windowsMsi" &&
        asset &&
        installerAsset &&
        asset.url === installerAsset.url;

      if (asset && isSafeHttpsUrl(asset.url) && !isDuplicateMsi) {
        if (rowEl) rowEl.hidden = false;
        if (linkEl) linkEl.setAttribute("href", asset.url);
        if (ctaEl) ctaEl.textContent = t("download.directBtn");
        if (sizeEl) sizeEl.textContent = formatBytes(asset.size);
      } else {
        if (rowEl) rowEl.hidden = Boolean(osHasAssets[slotOsMap[slot]]);
        if (linkEl) linkEl.setAttribute("href", releaseUrl);
        if (ctaEl) ctaEl.textContent = t("download.fallbackBtn");
        if (sizeEl) sizeEl.textContent = "";
      }

      if (rowEl) {
        var isRecommended =
          state.target.archCertain !== false && state.target.slot === slot && !rowEl.hidden;
        rowEl.classList.toggle("is-recommended", isRecommended);
        var existingRec = rowEl.querySelector(".asset-rec-badge");
        if (isRecommended) {
          if (!existingRec) {
            existingRec = document.createElement("span");
            existingRec.className = "asset-rec-badge mono";
            var nameRow = rowEl.querySelector(".asset-name-row");
            if (nameRow) nameRow.appendChild(existingRec);
          }
          existingRec.textContent = t("download.recommended");
        } else if (existingRec && existingRec.parentNode) {
          existingRec.parentNode.removeChild(existingRec);
        }
      }
    }

    var heroBtn = document.getElementById("hero-download-btn");
    var heroLabel = document.getElementById("hero-download-label");
    var preferredAsset =
      state.target.archCertain !== false && m.assets && state.target.slot
        ? m.assets[state.target.slot]
        : null;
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

    renderHeroDownloadMeta(tag, preferredAsset);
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

  function tokenizeQuery(rawQuery) {
    var tokens = [];
    var i = 0;
    var len = rawQuery.length;
    while (i < len) {
      var ch = rawQuery.charAt(i);
      if (/\s/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "(" || ch === ")" || ch === "|") {
        tokens.push({ type: ch, value: ch });
        i += 1;
        continue;
      }
      var start = i;
      var inQuote = "";
      while (i < len) {
        var c = rawQuery.charAt(i);
        if (inQuote) {
          if (c === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === inQuote) inQuote = "";
          i += 1;
        } else if (c === '"' || c === "'") {
          inQuote = c;
          i += 1;
        } else if (/\s/.test(c) || c === "(" || c === ")" || c === "|") {
          break;
        } else {
          i += 1;
        }
      }
      tokens.push({ type: "TERM", value: rawQuery.slice(start, i) });
    }
    return tokens;
  }

  function stripOuterQuotes(val) {
    if (val.length >= 2) {
      var first = val.charAt(0);
      var last = val.charAt(val.length - 1);
      if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
        return val.slice(1, -1);
      }
    }
    return val;
  }

  function matchesRegexOrText(haystack, pattern, isRegex) {
    if (isRegex) {
      try {
        return new RegExp(pattern, "i").test(haystack);
      } catch (_err) {
        return false;
      }
    }
    return haystack.toLowerCase().indexOf(pattern.toLowerCase()) >= 0;
  }

  function evalQueryTerm(row, rawTerm, refNowMs) {
    var term = rawTerm;
    var negate = false;
    if (term.charAt(0) === "-" && term.length > 1) {
      negate = true;
      term = term.slice(1);
    }

    var hit;
    var colonIdx = term.indexOf(":");
    if (colonIdx > 0) {
      var rawKey = term.slice(0, colonIdx).toLowerCase();
      var isRegex = rawKey.charAt(rawKey.length - 1) === "~";
      var key = isRegex ? rawKey.slice(0, -1) : rawKey;
      var val = stripOuterQuotes(term.slice(colonIdx + 1));
      var valLower = val.toLowerCase();

      if (key === "package") {
        if (!isRegex && valLower === "mine") {
          hit = row.pkg === "com.example.shop";
        } else {
          hit = matchesRegexOrText(row.pkg, val, isRegex);
        }
      } else if (key === "tag") {
        hit = matchesRegexOrText(row.tag, val, isRegex);
      } else if (key === "message") {
        hit = matchesRegexOrText(row.msg, val, isRegex);
      } else if (key === "level") {
        var minRank = Object.prototype.hasOwnProperty.call(LEVEL_WORD_MAP, valLower)
          ? LEVEL_WORD_MAP[valLower]
          : 0;
        hit = (LEVEL_RANK[row.level] || 0) >= minRank;
      } else if (key === "is" && valLower === "crash") {
        hit = Boolean(row.crash);
      } else if (key === "age") {
        var ageMatch = valLower.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
        if (ageMatch) {
          var num = Number(ageMatch[1]);
          var unit = ageMatch[2] || "s";
          var mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60000 : unit === "h" ? 3600000 : 86400000;
          var rowTs = typeof row.ts === "number" ? row.ts : refNowMs;
          hit = refNowMs - rowTs <= num * mult;
        } else {
          hit = false;
        }
      } else {
        hit = matchesRegexOrText(row.pkg + " " + row.tag + " " + row.msg, term, false);
      }
    } else {
      var clean = stripOuterQuotes(term);
      hit = matchesRegexOrText(row.pkg + " " + row.tag + " " + row.msg, clean, false);
    }

    return negate ? !hit : hit;
  }

  function compileDemoQuery(rawQuery) {
    var trimmed = rawQuery.trim();
    if (!trimmed) {
      return function () {
        return true;
      };
    }
    var tokens = tokenizeQuery(trimmed);
    if (!tokens.length) {
      return function () {
        return true;
      };
    }

    var pos = 0;

    function peek() {
      return pos < tokens.length ? tokens[pos] : null;
    }

    function parseOr() {
      var branches = [parseAnd()];
      while (peek() && peek().type === "|") {
        pos += 1;
        branches.push(parseAnd());
      }
      if (branches.length === 1) return branches[0];
      return function (row, refNowMs) {
        for (var i = 0; i < branches.length; i += 1) {
          if (branches[i](row, refNowMs)) return true;
        }
        return false;
      };
    }

    function parseAnd() {
      var factors = [];
      while (peek() && peek().type !== ")" && peek().type !== "|") {
        var factor = parsePrimary();
        if (factor) factors.push(factor);
      }
      if (!factors.length) {
        return function () {
          return true;
        };
      }
      if (factors.length === 1) return factors[0];
      return function (row, refNowMs) {
        for (var i = 0; i < factors.length; i += 1) {
          if (!factors[i](row, refNowMs)) return false;
        }
        return true;
      };
    }

    function parsePrimary() {
      var tok = peek();
      if (!tok) return null;
      if (tok.type === "(") {
        pos += 1;
        var inner = parseOr();
        if (peek() && peek().type === ")") pos += 1;
        return inner;
      }
      if (tok.type === "TERM") {
        pos += 1;
        var termVal = tok.value;
        return function (row, refNowMs) {
          return evalQueryTerm(row, termVal, refNowMs);
        };
      }
      pos += 1;
      return null;
    }

    var root = parseOr();
    return function (row, refNowMs) {
      if (row.type === "divider") return true;
      return root(row, refNowMs);
    };
  }

  function formatDeltaMs(diffMs) {
    if (diffMs === 0) return "BASE";
    var sign = diffMs > 0 ? "+" : "-";
    var abs = Math.abs(diffMs);
    if (abs >= 1000) return sign + (abs / 1000).toFixed(2) + "s";
    return sign + abs + "ms";
  }

  function formatClockFromTs(baseClock, baseTs, currentTs) {
    var parts = baseClock.split(":");
    var h = Number(parts[0]) || 0;
    var m = Number(parts[1]) || 0;
    var secParts = (parts[2] || "0").split(".");
    var s = Number(secParts[0]) || 0;
    var ms = Number(secParts[1]) || 0;
    var totalMs = (((h * 60 + m) * 60 + s) * 1000 + ms + (currentTs - baseTs)) % 86400000;
    var hh = String(Math.floor(totalMs / 3600000)).padStart(2, "0");
    var mm = String(Math.floor((totalMs % 3600000) / 60000)).padStart(2, "0");
    var ss = String(Math.floor((totalMs % 60000) / 1000)).padStart(2, "0");
    var mmm = String(totalMs % 1000).padStart(3, "0");
    return hh + ":" + mm + ":" + ss + "." + mmm;
  }

  function getActiveDatasetKey() {
    return state.demo.session === "xlog" ? "xlog" : state.demo.device;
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

  function getHighlightSegments(raw) {
    var segments = [];
    if (!raw) return segments;
    var i = 0;
    var len = raw.length;
    while (i < len) {
      var ch = raw.charAt(i);
      if (/\s/.test(ch)) {
        var wsStart = i;
        while (i < len && /\s/.test(raw.charAt(i))) i += 1;
        segments.push({ cls: "", text: raw.slice(wsStart, i) });
        continue;
      }
      if (ch === "(" || ch === ")" || ch === "|") {
        segments.push({ cls: "syn-op", text: ch });
        i += 1;
        continue;
      }
      var start = i;
      var inQuote = "";
      while (i < len) {
        var c = raw.charAt(i);
        if (inQuote) {
          if (c === "\\" && i + 1 < len) {
            i += 2;
            continue;
          }
          if (c === inQuote) inQuote = "";
          i += 1;
        } else if (c === '"' || c === "'") {
          inQuote = c;
          i += 1;
        } else if (/\s/.test(c) || c === "(" || c === ")" || c === "|") {
          break;
        } else {
          i += 1;
        }
      }
      var tok = raw.slice(start, i);
      if (tok.charAt(0) === "-" && tok.length > 1) {
        segments.push({ cls: "syn-op", text: "-" });
        tok = tok.slice(1);
      }
      var colonIdx = tok.indexOf(":");
      if (colonIdx > 0) {
        var keyPart = tok.slice(0, colonIdx + 1);
        var valPart = tok.slice(colonIdx + 1);
        var lowerKey = keyPart.toLowerCase();
        segments.push({ cls: "syn-key", text: keyPart });
        if (valPart) {
          var valCls = "syn-val";
          if (lowerKey.indexOf("~:") >= 0) valCls = "syn-regex";
          else if (lowerKey === "age:") valCls = "syn-name";
          else if (valPart.toLowerCase() === "mine" || valPart.toLowerCase() === "crash") valCls = "syn-alias";
          segments.push({ cls: valCls, text: valPart });
        }
      } else {
        segments.push({ cls: "", text: tok });
      }
    }
    return segments;
  }

  function renderQueryHighlight(raw) {
    var layer = document.getElementById("demo-query-highlight");
    var kbd = document.getElementById("demo-query-kbd");
    if (kbd) kbd.hidden = raw.length > 0;
    if (!layer) return;
    while (layer.firstChild) {
      layer.removeChild(layer.firstChild);
    }
    var segments = getHighlightSegments(raw);
    for (var i = 0; i < segments.length; i += 1) {
      var seg = segments[i];
      if (!seg.cls) {
        layer.appendChild(document.createTextNode(seg.text));
      } else {
        var span = document.createElement("span");
        span.className = seg.cls;
        span.textContent = seg.text;
        layer.appendChild(span);
      }
    }
  }

  function renderDemoLogs(fromStream) {
    var listEl = document.getElementById("demo-log-list");
    var emptyEl = document.getElementById("demo-empty-state");
    var countEl = document.getElementById("demo-match-count");
    var clearBtn = document.getElementById("demo-query-clear");
    var paneEl = document.querySelector(".studio-log-pane");
    var liveLabel = document.getElementById("demo-live-tab-label");
    var liveDot = document.getElementById("demo-live-dot");
    var pauseBtn = document.getElementById("demo-pause-toggle");
    if (!listEl) return;

    if (paneEl) paneEl.classList.toggle("hide-delta", !state.demo.showDelta);
    if (clearBtn) clearBtn.hidden = state.demo.query.length === 0;
    if (liveLabel) liveLabel.textContent = DEVICE_LABELS[state.demo.device] || DEVICE_LABELS.pixel;
    if (liveDot) liveDot.classList.toggle("is-paused", state.demo.paused || state.demo.session === "xlog");
    if (pauseBtn) pauseBtn.hidden = state.demo.session === "xlog";

    var datasetKey = getActiveDatasetKey();
    var dataset = DEMO_DATASETS[datasetKey] || DEMO_DATASETS.pixel;
    var matcher = compileDemoQuery(state.demo.query);
    var refNowMs = 0;
    var firstRow = null;
    var baselineRow = null;
    for (var rIdx = 0; rIdx < dataset.length; rIdx += 1) {
      var candidate = dataset[rIdx];
      if (candidate.type === "divider") continue;
      if (!firstRow) firstRow = candidate;
      if (candidate.id === state.demo.baselineId) baselineRow = candidate;
      if (typeof candidate.ts === "number" && candidate.ts > refNowMs) refNowMs = candidate.ts;
    }
    if (!baselineRow) baselineRow = firstRow;
    var baselineTs = baselineRow && typeof baselineRow.ts === "number" ? baselineRow.ts : 0;

    var wasNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 28;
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
      if (!matcher(row, refNowMs)) continue;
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
        var isBase = baselineRow && row.id === baselineRow.id;
        var diffMs = isBase ? 0 : (typeof row.ts === "number" ? row.ts : 0) - baselineTs;
        var deltaBtn = document.createElement("button");
        deltaBtn.type = "button";
        deltaBtn.className = "log-delta" + (isBase ? " is-base" : "");
        deltaBtn.setAttribute("title", t("preview.deltaHint"));
        deltaBtn.setAttribute("aria-pressed", isBase ? "true" : "false");
        deltaBtn.textContent = isBase ? "BASE" : formatDeltaMs(diffMs);
        (function (rowId) {
          deltaBtn.addEventListener("click", function () {
            state.demo.baselineId = rowId;
            renderDemoLogs();
          });
        })(row.id);
        el.appendChild(deltaBtn);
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
          if (window.matchMedia && window.matchMedia("(max-width: 980px)").matches) {
            var inspEl = document.getElementById("demo-inspector");
            if (inspEl && typeof inspEl.scrollIntoView === "function") {
              inspEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
            }
          }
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
    if (fromStream && wasNearBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  function updatePresetActiveState() {
    var chips = document.querySelectorAll("[data-demo-preset]");
    var current = state.demo.query.trim();
    for (var i = 0; i < chips.length; i += 1) {
      var preset = (chips[i].getAttribute("data-demo-preset") || "").trim();
      chips[i].classList.toggle("is-active", preset === current);
    }
  }

  function updateInspectorView() {
    var panel = document.getElementById("insp-panel-crash");
    if (!panel) return;
    var isXlog = state.demo.session === "xlog";
    var titleEl = panel.querySelector(".inspector-title");
    var badgeEl = panel.querySelector(".inspector-badge");
    var items = panel.querySelectorAll(".crash-item");
    if (titleEl) titleEl.textContent = t(isXlog ? "preview.crashSummaryXlog" : "preview.crashSummary");
    if (badgeEl) badgeEl.textContent = isXlog ? "1" : "2";
    if (items[0]) {
      var c0Count = items[0].querySelector(".crash-count");
      var c0Msg = items[0].querySelector(".crash-msg");
      if (c0Count) c0Count.textContent = isXlog ? "×1" : "×3";
      if (c0Msg) c0Msg.textContent = isXlog ? "IllegalStateException: Fragment detached" : "NullPointerException: token is null";
    }
    if (items[1]) {
      var c1Type = items[1].querySelector(".crash-type");
      var c1Count = items[1].querySelector(".crash-count");
      var c1Msg = items[1].querySelector(".crash-msg");
      var c1Sub = items[1].querySelector(".crash-sub");
      if (c1Type) c1Type.textContent = isXlog ? t("preview.xlogSummaryTag") : "ANR";
      if (c1Count) c1Count.textContent = isXlog ? "OK" : "×2";
      if (c1Msg) c1Msg.textContent = isXlog ? t("preview.xlogSummaryMsg") : "Input dispatching timed out (5000ms)";
      if (c1Sub) c1Sub.textContent = t(isXlog ? "preview.xlogNote" : "preview.anrNote");
    }
    updateRetraceViews();
  }

  function updateRetraceViews() {
    var isXlog = state.demo.session === "xlog";
    var heroStack = document.getElementById("hero-retrace-stack");
    var heroBtn = document.querySelector('[data-retrace-toggle="hero"]');
    if (heroStack) {
      var obf = isXlog ? RETRACE_XLOG_OBFUSCATED : RETRACE_OBFUSCATED;
      var res = isXlog ? RETRACE_XLOG_RESTORED : RETRACE_RESTORED;
      heroStack.textContent = state.demo.retracedHero ? res : obf;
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

  function appendSimulatedLogTick() {
    if (
      state.demo.session === "xlog" ||
      state.demo.paused ||
      !state.demo.previewVisible ||
      state.demo.previewInteracting ||
      document.hidden
    ) {
      return;
    }
    var key = state.demo.device;
    var list = DEMO_DATASETS[key];
    var templates = LIVE_STREAM_TEMPLATES[key];
    if (!list || !templates || !templates.length) return;

    var lastRow = list[list.length - 1];
    var baseTs = lastRow && typeof lastRow.ts === "number" ? lastRow.ts : 0;
    var baseClock = lastRow && lastRow.time ? lastRow.time : "14:21:09.205";
    var tpl = templates[state.demo.streamIdx % templates.length];
    var deltaStep = 420 + (state.demo.streamIdx % 4) * 190;
    var nextTs = baseTs + deltaStep;
    state.demo.streamIdx += 1;
    state.demo.streamSeq += 1;

    list.push({
      id: "s" + key + "-" + state.demo.streamSeq,
      ts: nextTs,
      time: formatClockFromTs(baseClock, baseTs, nextTs),
      level: tpl.level,
      pkg: tpl.pkg,
      tag: tpl.tag,
      msg: tpl.msg,
      streamed: true,
    });

    // Never evict curated initial demo rows ({JSON} / Crash / ANR); rotate only streamed rows.
    var streamedCount = 0;
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].streamed) streamedCount += 1;
    }
    while (streamedCount > 6) {
      var dropIdx = -1;
      for (var j = 0; j < list.length; j += 1) {
        if (list[j].streamed) {
          dropIdx = j;
          break;
        }
      }
      if (dropIdx < 0) break;
      list.splice(dropIdx, 1);
      streamedCount -= 1;
    }

    renderDemoLogs(true);
  }

  function syncLiveStreamTimer() {
    if (state.demo.streamTimer) {
      window.clearInterval(state.demo.streamTimer);
      state.demo.streamTimer = null;
    }
    var reduced =
      window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || state.demo.paused || state.demo.session === "xlog") return;
    state.demo.streamTimer = window.setInterval(appendSimulatedLogTick, 3500);
  }

  function initDemoPreview() {
    var queryInput = document.getElementById("demo-query-input");
    var queryHighlight = document.getElementById("demo-query-highlight");
    var clearBtn = document.getElementById("demo-query-clear");
    var emptyResetBtn = document.getElementById("demo-empty-reset");
    var deltaBtn = document.getElementById("demo-delta-toggle");
    var pauseBtn = document.getElementById("demo-pause-toggle");
    var deviceSelect = document.getElementById("demo-device-select");
    var studioWindow = document.getElementById("stage-interactive");
    var sessionTabs = Array.prototype.slice.call(document.querySelectorAll("[data-demo-session]"));
    var presetChips = document.querySelectorAll("[data-demo-preset]");
    var retraceBtns = document.querySelectorAll("[data-retrace-toggle]");
    var treeToggles = document.querySelectorAll("[data-tree-toggle]");
    var explorerActions = document.querySelectorAll("[data-explorer-action]");
    var prefPreview = document.getElementById("explorer-pref-preview");
    var sqliteChips = document.querySelectorAll("[data-sqlite-filter]");
    var tryBtns = document.querySelectorAll("[data-try-query]");

    if (deltaBtn) {
      deltaBtn.setAttribute("aria-pressed", state.demo.showDelta ? "true" : "false");
    }

    function applyQueryValue(nextVal) {
      state.demo.query = nextVal;
      if (queryInput && queryInput.value !== nextVal) queryInput.value = nextVal;
      renderQueryHighlight(nextVal);
      if (queryHighlight && queryInput) queryHighlight.scrollLeft = queryInput.scrollLeft;
      updatePresetActiveState();
      renderDemoLogs(false);
    }

    function setSession(targetKey, shouldFocus) {
      if (targetKey === "xlog") {
        state.demo.session = "xlog";
      } else {
        state.demo.session = "live";
        if (targetKey === "pixel" || targetKey === "xiaomi") {
          state.demo.device = targetKey;
        }
      }
      state.demo.baselineId = null;
      if (deviceSelect) {
        deviceSelect.value = state.demo.session === "xlog" ? "xlog" : state.demo.device;
      }
      for (var i = 0; i < sessionTabs.length; i += 1) {
        var tab = sessionTabs[i];
        var active = tab.getAttribute("data-demo-session") === state.demo.session;
        tab.classList.toggle("is-active", active);
        tab.setAttribute("aria-selected", active ? "true" : "false");
        tab.setAttribute("tabindex", active ? "0" : "-1");
        if (active && shouldFocus) tab.focus();
      }
      syncLiveStreamTimer();
      renderDemoLogs();
      updateInspectorView();
    }

    for (var i = 0; i < sessionTabs.length; i += 1) {
      (function (index) {
        var tab = sessionTabs[index];
        tab.addEventListener("click", function () {
          setSession(tab.getAttribute("data-demo-session"), false);
        });
        tab.addEventListener("keydown", function (event) {
          var nextIndex = -1;
          if (event.key === "ArrowRight") nextIndex = (index + 1) % sessionTabs.length;
          else if (event.key === "ArrowLeft") nextIndex = (index - 1 + sessionTabs.length) % sessionTabs.length;
          else if (event.key === "Home") nextIndex = 0;
          else if (event.key === "End") nextIndex = sessionTabs.length - 1;
          if (nextIndex >= 0) {
            event.preventDefault();
            setSession(sessionTabs[nextIndex].getAttribute("data-demo-session"), true);
          }
        });
      })(i);
    }

    if (deviceSelect) {
      deviceSelect.addEventListener("change", function () {
        setSession(deviceSelect.value, false);
      });
    }

    if (queryInput) {
      queryInput.addEventListener("input", function () {
        applyQueryValue(queryInput.value);
      });
      queryInput.addEventListener("scroll", function () {
        if (queryHighlight) queryHighlight.scrollLeft = queryInput.scrollLeft;
      });
      queryInput.addEventListener("keydown", function (event) {
        if (event.key === "Escape") {
          if (queryInput.value) {
            event.preventDefault();
            applyQueryValue("");
          } else {
            queryInput.blur();
          }
        }
      });
    }

    document.addEventListener("keydown", function (event) {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      var active = document.activeElement;
      if (
        active &&
        (active.tagName === "INPUT" ||
          active.tagName === "TEXTAREA" ||
          active.tagName === "SELECT" ||
          active.isContentEditable)
      ) {
        return;
      }
      if (queryInput && studioWindow && !studioWindow.hidden) {
        event.preventDefault();
        queryInput.focus();
        queryInput.select();
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        applyQueryValue("");
        if (queryInput) queryInput.focus();
      });
    }

    if (emptyResetBtn) {
      emptyResetBtn.addEventListener("click", function () {
        applyQueryValue("");
        if (queryInput) queryInput.focus();
      });
    }

    for (var p = 0; p < presetChips.length; p += 1) {
      presetChips[p].addEventListener("click", function () {
        applyQueryValue(this.getAttribute("data-demo-preset") || "");
      });
    }

    for (var tb = 0; tb < tryBtns.length; tb += 1) {
      tryBtns[tb].addEventListener("click", function () {
        var sampleQuery = this.getAttribute("data-try-query") || "";
        var interactiveTab = document.getElementById("stage-tab-interactive");
        if (interactiveTab) interactiveTab.click();
        applyQueryValue(sampleQuery);
        var previewSection = document.getElementById("preview");
        if (previewSection && typeof previewSection.scrollIntoView === "function") {
          previewSection.scrollIntoView({ behavior: "smooth", block: "start" });
        }
        window.setTimeout(function () {
          if (queryInput) queryInput.focus({ preventScroll: true });
        }, 280);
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
        syncLiveStreamTimer();
        renderDemoLogs();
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

    for (var ea = 0; ea < explorerActions.length; ea += 1) {
      explorerActions[ea].addEventListener("click", function () {
        var action = this.getAttribute("data-explorer-action");
        if (action === "open-xlog") {
          setSession("xlog", false);
        } else if (action === "open-live") {
          setSession(state.demo.device, false);
        } else if (action === "open-sqlite") {
          var sqliteTab = document.getElementById("insp-tab-sqlite");
          if (sqliteTab) sqliteTab.click();
        } else if (action === "preview-pref" && prefPreview) {
          var prefName = this.getAttribute("data-pref-name") || "user_cfg.xml";
          if (state.demo.activePref === prefName && !prefPreview.hidden) {
            prefPreview.hidden = true;
            state.demo.activePref = null;
          } else {
            state.demo.activePref = prefName;
            prefPreview.textContent =
              prefName === "flags.preferences_pb"
                ? "/* DataStore (proto, read-only preview) */\ndark_mode = true\nlast_sync_ms = 1798292898"
                : '<map>\n  <boolean name="onboarding_done" value="true" />\n  <string name="env">staging</string>\n</map>';
            prefPreview.hidden = false;
          }
        }
      });
    }

    function applySqliteFilter(status) {
      state.demo.sqliteFilter = status;
      for (var sc = 0; sc < sqliteChips.length; sc += 1) {
        var chipStatus = sqliteChips[sc].getAttribute("data-sqlite-filter");
        sqliteChips[sc].classList.toggle("is-active", chipStatus === status);
      }
      var rows = document.querySelectorAll("#demo-sqlite-tbody tr");
      for (var sr = 0; sr < rows.length; sr += 1) {
        var rowStatus = rows[sr].getAttribute("data-status");
        rows[sr].hidden = status !== "ALL" && rowStatus !== status;
      }
    }

    for (var sIdx = 0; sIdx < sqliteChips.length; sIdx += 1) {
      sqliteChips[sIdx].addEventListener("click", function () {
        applySqliteFilter(this.getAttribute("data-sqlite-filter") || "ALL");
      });
    }

    var proxyJumpBtns = document.querySelectorAll("[data-proxy-jump]");
    for (var pj = 0; pj < proxyJumpBtns.length; pj += 1) {
      proxyJumpBtns[pj].addEventListener("click", function () {
        var qExpr = this.getAttribute("data-proxy-jump") || "tag:OkHttp";
        setSession(state.demo.device, false);
        applyQueryValue(qExpr);
        if (queryInput) queryInput.focus({ preventScroll: true });
      });
    }

    var openInspBtns = document.querySelectorAll("[data-open-inspector]");
    for (var oi = 0; oi < openInspBtns.length; oi += 1) {
      openInspBtns[oi].addEventListener("click", function () {
        var targetTab = this.getAttribute("data-open-inspector");
        var interactiveTab = document.getElementById("stage-tab-interactive");
        if (interactiveTab) interactiveTab.click();
        var inspBtn = targetTab ? document.getElementById("insp-tab-" + targetTab) : null;
        if (inspBtn) inspBtn.click();
        var previewSection = document.getElementById("preview");
        if (previewSection && typeof previewSection.scrollIntoView === "function") {
          previewSection.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      });
    }

    if (studioWindow) {
      studioWindow.addEventListener("mouseenter", function () {
        state.demo.previewInteracting = true;
      });
      studioWindow.addEventListener("mouseleave", function () {
        state.demo.previewInteracting = false;
      });
      studioWindow.addEventListener("focusin", function () {
        state.demo.previewInteracting = true;
      });
      studioWindow.addEventListener("focusout", function () {
        window.setTimeout(function () {
          state.demo.previewInteracting = studioWindow.contains(document.activeElement);
        }, 0);
      });
      if (typeof window.IntersectionObserver === "function") {
        var previewObs = new window.IntersectionObserver(
          function (entries) {
            if (entries[0]) state.demo.previewVisible = entries[0].isIntersecting;
          },
          { threshold: 0.05 }
        );
        previewObs.observe(studioWindow);
      }
    }

    renderQueryHighlight(state.demo.query);
    renderDemoLogs(false);
    updateInspectorView();
    syncLiveStreamTimer();
  }

  function detectMacArchFromWebGL() {
    try {
      var canvas = document.createElement("canvas");
      var gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
      if (!gl) return "unknown";
      var ext = gl.getExtension("WEBGL_debug_renderer_info");
      if (!ext) return "unknown";
      var renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "").toLowerCase();
      if (!renderer) return "unknown";
      if (renderer.indexOf("intel") >= 0 || renderer.indexOf("amd") >= 0 || renderer.indexOf("radeon") >= 0) {
        return "x64";
      }
      if (renderer.indexOf("apple m") >= 0) {
        return "arm64";
      }
      return "unknown";
    } catch (_err) {
      return "unknown";
    }
  }

  function detectVisitorPlatform(onDetected) {
    var ua = (navigator.userAgent || "").toLowerCase();
    var platform = (navigator.platform || "").toLowerCase();

    function finish(os, slot, labelKey, archCertain) {
      state.target = {
        os: os,
        slot: slot,
        labelKey: labelKey,
        archCertain: archCertain !== false,
      };
      onDetected(os);
      renderReleaseState();
    }

    function fallbackDetect() {
      if (platform.indexOf("win") >= 0 || ua.indexOf("windows") >= 0) {
        finish("windows", "windowsInstaller", "hero.downloadWindows", true);
      } else if (
        ua.indexOf("android") < 0 &&
        (platform.indexOf("linux") >= 0 || ua.indexOf("linux") >= 0)
      ) {
        finish("linux", "linuxAppImage", "hero.downloadLinux", true);
      } else if (platform.indexOf("mac") >= 0 || ua.indexOf("macintosh") >= 0) {
        var macArch = detectMacArchFromWebGL();
        if (macArch === "x64") {
          finish("macos", "macosX64", "hero.downloadMacX64", true);
        } else if (macArch === "arm64") {
          finish("macos", "macosArm64", "hero.downloadMacArm", true);
        } else {
          finish("macos", null, "hero.downloadMac", false);
        }
      }
    }

    if (navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
      navigator.userAgentData
        .getHighEntropyValues(["platform", "architecture"])
        .then(function (hints) {
          var p = String(hints.platform || "").toLowerCase();
          var arch = String(hints.architecture || "").toLowerCase();
          if (!p) {
            fallbackDetect();
            return;
          }
          if (p.indexOf("win") >= 0) {
            finish("windows", "windowsInstaller", "hero.downloadWindows", true);
          } else if (p.indexOf("linux") >= 0) {
            finish("linux", "linuxAppImage", "hero.downloadLinux", true);
          } else if (p.indexOf("mac") >= 0) {
            if (arch === "x86" || arch === "x86_64") {
              finish("macos", "macosX64", "hero.downloadMacX64", true);
            } else if (arch === "arm" || arch === "arm64") {
              finish("macos", "macosArm64", "hero.downloadMacArm", true);
            } else {
              finish("macos", null, "hero.downloadMac", false);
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
      .fetch("./release-manifest.json")
      .then(function (res) {
        if (!res.ok) return null;
        return res.json();
      })
      .then(function (data) {
        if (!data || typeof data !== "object") {
          tryLiveApiFallback();
          return;
        }
        // 未发布资产的占位清单（hasReleaseAssets: false）不覆盖当前兜底版本，防止本地/离线展示降级
        if (data.hasReleaseAssets) {
          state.manifest = data;
          renderReleaseState();
        } else {
          tryLiveApiFallback();
        }
      })
      .catch(function () {
        tryLiveApiFallback();
      });
  }

  function initScrollspy() {
    var navLinks = Array.prototype.slice.call(document.querySelectorAll('.site-nav a[href^="#"]'));
    if (!navLinks.length) return;

    var sections = [];
    var linkById = {};
    for (var i = 0; i < navLinks.length; i += 1) {
      var id = navLinks[i].getAttribute("href").slice(1);
      var el = id ? document.getElementById(id) : null;
      if (el) {
        sections.push(el);
        linkById[id] = navLinks[i];
      }
    }
    if (!sections.length) return;

    var lastActive = null;
    var rafPending = false;

    function setActive(activeId) {
      if (activeId === lastActive) return;
      lastActive = activeId;
      for (var j = 0; j < navLinks.length; j += 1) {
        var isCurrent = Boolean(activeId) && navLinks[j] === linkById[activeId];
        navLinks[j].classList.toggle("is-current", isCurrent);
        if (isCurrent) navLinks[j].setAttribute("aria-current", "location");
        else navLinks[j].removeAttribute("aria-current");
      }
    }

    function updateActive() {
      rafPending = false;
      var scrollY = window.scrollY || window.pageYOffset || 0;
      if (scrollY < 180) {
        setActive("");
        return;
      }
      var docHeight = document.documentElement.scrollHeight;
      if (scrollY + window.innerHeight >= docHeight - 40) {
        setActive(sections[sections.length - 1].id);
        return;
      }
      var activeId = "";
      for (var s = 0; s < sections.length; s += 1) {
        var rect = sections[s].getBoundingClientRect();
        if (rect.top <= 140) {
          activeId = sections[s].id;
        }
      }
      setActive(activeId);
    }

    function onScroll() {
      if (rafPending) return;
      rafPending = true;
      window.requestAnimationFrame(updateActive);
    }

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    updateActive();
  }

  function setupHeroDownloadTip() {
    var heroBtn = document.getElementById("hero-download-btn");
    var tipBox = document.getElementById("hero-download-tip");
    var tipText = document.getElementById("hero-download-tip-text");
    var tipCmd = document.getElementById("hero-download-tip-cmd");
    var tipClose = document.getElementById("hero-download-tip-close");
    if (!heroBtn || !tipBox) return;

    heroBtn.addEventListener("click", function () {
      var href = heroBtn.getAttribute("href") || "";
      if (href.indexOf("https://") !== 0) return;
      var os = state.target.os || "macos";
      if (tipText) {
        tipText.textContent =
          os === "windows" ? t("hero.tipWin") : os === "linux" ? t("hero.tipLinux") : t("hero.tipMac");
      }
      if (tipCmd) tipCmd.hidden = os !== "macos";
      tipBox.hidden = false;
    });

    if (tipClose) {
      tipClose.addEventListener("click", function () {
        tipBox.hidden = true;
      });
    }
  }

  function setupScreenshotLightbox() {
    var zoomBtn = document.getElementById("screenshot-zoom-btn");
    var dialog = document.getElementById("screenshot-lightbox");
    var closeBtn = document.getElementById("lightbox-close");
    if (!zoomBtn || !dialog || typeof dialog.showModal !== "function") return;

    zoomBtn.addEventListener("click", function () {
      dialog.showModal();
    });

    if (closeBtn) {
      closeBtn.addEventListener("click", function () {
        dialog.close();
      });
    }

    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) dialog.close();
    });
  }

  function init() {
    var langToggle = document.getElementById("lang-toggle");
    if (langToggle) {
      langToggle.addEventListener("click", function () {
        state.lang = state.lang === "zh" ? "en" : "zh";
        try {
          localStorage.setItem(STORAGE_LANG, state.lang);
          if (window.history && typeof window.history.replaceState === "function" && window.location.search) {
            var params = new URLSearchParams(window.location.search);
            if (params.has("lang")) {
              params.delete("lang");
              var qs = params.toString();
              var nextUrl = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
              window.history.replaceState(null, "", nextUrl);
            }
          }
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
    setupHeroDownloadTip();
    setupScreenshotLightbox();
    applyTheme(state.theme);
    applyTranslations();
    initDemoPreview();
    initScrollspy();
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
