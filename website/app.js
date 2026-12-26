/**
 * @file Logcat Studio 静态介绍与下载站点交互脚本。
 * 负责中英双语切换、深浅主题持久化、访客系统架构识别、下载清单加载与剪贴板复制。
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
      "meta.title": "Logcat Studio | 现代 Android Logcat 与 Mars Xlog 桌面工具",
      "meta.desc": "基于 Tauri v2 与 Rust 的跨平台 Android Logcat 桌面分析工具，支持 1:1 Android Studio 查询语法、内置 ADB、Mars Xlog 解密与 Retrace。",
      "nav.skip": "跳转到主要内容",
      "nav.features": "核心能力",
      "nav.workbench": "工作流",
      "nav.download": "下载",
      "hero.title": "面向 Android 开发者的现代 Logcat 桌面工具",
      "hero.subtitle": "IntelliJ New UI 体验、1:1 Android Studio 查询语法、内置 ADB 与纯 Rust Xlog 解密。",
      "hero.downloadDefault": "下载最新版",
      "hero.downloadMacArm": "下载 macOS (Apple Silicon)",
      "hero.downloadMacX64": "下载 macOS (Intel)",
      "hero.downloadWindows": "下载 Windows 版",
      "hero.downloadLinux": "下载 Linux 版",
      "hero.github": "GitHub 仓库",
      "hero.screenshotAlt": "Logcat Studio 显示已连接 Android 设备的实时日志界面",
      "features.title": "为高频排障而设计的核心能力",
      "features.subtitle": "从实时抓日志、语义筛选到崩溃还原与数据库检视，一站式完成桌面端分析。",
      "features.query.title": "1:1 Android Studio 查询语法",
      "features.query.desc": "双层语义高亮输入与 Ctrl+Space 智能补全，支持收藏与最近 20 条去重历史，内置 package:mine 与 Gradle applicationId 自动探测。",
      "features.adb.title": "零配置内置 ADB 与设备工具",
      "features.adb.desc": "优先复用本机 SDK 并回退随包 platform-tools，共享 5037 端口；内置 Wi-Fi 无线配对、设备文件浏览器、ADB 工具箱与 scrcpy 自动探测。",
      "features.xlog.title": "纯 Rust Mars Xlog 与 Retrace",
      "features.xlog.desc": "原生实现 secp256k1 ECDH + TEA 解密与 zlib/zstd 解压，流式索引最高支持 2 GiB R8/ProGuard mapping.txt。",
      "features.workspace.title": "多窗格分屏、崩溃汇总与存储检查器",
      "features.workspace.desc": "支持递归分屏与时间轴联动、+Δt 耗时差列、书签 Markdown 时间线导出、Crash/ANR 自动去重，以及 SQLite、SharedPreferences 与 DataStore 检视。",
      "workbench.title": "贴近日常排障的工作流",
      "workbench.subtitle": "切换场景查看查询语法、崩溃还原、设备工具与存储检视的常用操作。",
      "workbench.tabs.query": "查询语法",
      "workbench.tabs.crash": "崩溃与 Retrace",
      "workbench.tabs.adb": "设备与 ADB",
      "workbench.tabs.storage": "存储与 Xlog",
      "workbench.query.title": "精准筛选，保留排障上下文",
      "workbench.query.desc": "支持逻辑组合、否定条件、正则匹配、时间范围与自定义包名别名。点击别名芯片或前台应用按钮时自动替换旧的正向 package: 条件。",
      "workbench.query.k1": "补全键名与历史值",
      "workbench.query.k2": "视图内查找并可一键转为筛选条件",
      "workbench.query.k3": "打开书签抽屉并导出 Markdown 时间线",
      "workbench.crash.title": "自动合并碎片崩溃，按需秒级还原",
      "workbench.crash.desc": "底部抽屉实时归并 Java Crash、Native Crash 与重复 ANR 上报；左侧 Mapping 按钮管理多版本 mapping.txt，流式偏移索引不占多余内存。",
      "workbench.crash.k1": "自动识别 tombstone、Scudo 与 ART Abort",
      "workbench.crash.k2": "mapping.txt 按需单类解析与变更重载",
      "workbench.crash.k3": "点击堆栈蓝色文件名行号直达外部编辑器",
      "workbench.adb.title": "不离开窗口完成日常设备操作",
      "workbench.adb.desc": "右侧停靠式设备文件浏览器支持 run-as 多用户沙盒浏览与右键打开 .log/.xlog；独立 ADB 工具箱集成应用管理、DeepLink、按键、端口转发与 Bugreport。",
      "workbench.adb.k1": "共享 ADB 服务端口，与 Android Studio 共存",
      "workbench.adb.k2": "免装辅助 APK 的设备与电脑双向剪贴板同步",
      "workbench.adb.k3": "自动探测本机 scrcpy 并复用当前 ADB 投屏",
      "workbench.storage.title": "安全检查应用存储与离线 Xlog 日志",
      "workbench.storage.desc": "SQLite 自动连带 -wal 重放于独立临时快照且绝不修改原文件；Preferences XML 与 DataStore 写入前强停应用防内存覆写，Xlog 私钥仅存本机。",
      "workbench.storage.k1": "只读 SQL（12s 超时保护）、Schema DDL 与 CSV/JSON 导出",
      "workbench.storage.k2": "支持 .preferences_pb 强停事务编辑与通用 Proto 解码",
      "workbench.storage.k3": "单文件/目录批量解密、损坏块滑窗恢复与进度取消",
      "download.title": "下载 Logcat Studio",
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
      "download.linuxNoteBody": "Ubuntu 22.04 / 24.04 直接运行 .AppImage 需要 FUSE 2（或使用 --appimage-extract-and-run）。真机 USB 调试请安装 android-sdk-platform-tools-common 或配置 udev 规则；arm64 环境将回退使用系统 adb。",
      "download.allReleasesPrefix": "需要历史版本或校验和？",
      "download.allReleasesLink": "查看全部 GitHub Releases",
      "common.copy": "复制",
      "common.copied": "已复制",
    },
    en: {
      "meta.title": "Logcat Studio | Modern Android Logcat & Mars Xlog Desktop Viewer",
      "meta.desc": "Cross-platform desktop Android Logcat viewer and Mars Xlog analyzer built with Tauri v2 and Rust. 1:1 Android Studio query syntax, bundled ADB, and Retrace.",
      "nav.skip": "Skip to main content",
      "nav.features": "Features",
      "nav.workbench": "Workflow",
      "nav.download": "Download",
      "hero.title": "Modern desktop Logcat for Android engineers",
      "hero.subtitle": "IntelliJ New UI feel, 1:1 Android Studio query syntax, bundled ADB, and native Rust Xlog decryption.",
      "hero.downloadDefault": "Download Latest",
      "hero.downloadMacArm": "Download for macOS (Apple Silicon)",
      "hero.downloadMacX64": "Download for macOS (Intel)",
      "hero.downloadWindows": "Download for Windows",
      "hero.downloadLinux": "Download for Linux",
      "hero.github": "View on GitHub",
      "hero.screenshotAlt": "Logcat Studio showing live Android logs from a connected device",
      "features.title": "Core capabilities built for fast debugging",
      "features.subtitle": "Live log streaming, semantic filtering, crash deobfuscation, and storage inspection in one desktop workspace.",
      "features.query.title": "1:1 Android Studio query syntax",
      "features.query.desc": "Two-layer semantic highlighting with Ctrl+Space completion, favorites, 20-item history, package:mine, and Gradle applicationId auto-detection.",
      "features.adb.title": "Zero-config bundled ADB & device tools",
      "features.adb.desc": "Reuses your local SDK or falls back to bundled platform-tools on port 5037. Includes Wi-Fi pairing, Device Explorer, ADB Tools, and scrcpy auto-detect.",
      "features.xlog.title": "Pure-Rust Mars Xlog & Retrace",
      "features.xlog.desc": "Native secp256k1 ECDH + TEA decryption with zlib/zstd decompression and streaming offset indexing for R8/ProGuard mapping.txt files up to 2 GiB.",
      "features.workspace.title": "Split panes, crash summary & storage inspector",
      "features.workspace.desc": "Recursive splits with timeline sync, +Δt elapsed column, Markdown bookmark export, Crash/ANR dedup, and SQLite, SharedPreferences, and DataStore inspection.",
      "workbench.title": "Workflows that match daily debugging",
      "workbench.subtitle": "Switch scenarios to inspect common query syntax, Retrace, ADB tools, and storage actions.",
      "workbench.tabs.query": "Query Syntax",
      "workbench.tabs.crash": "Crash & Retrace",
      "workbench.tabs.adb": "Device & ADB",
      "workbench.tabs.storage": "Storage & Xlog",
      "workbench.query.title": "Filter precisely without losing context",
      "workbench.query.desc": "Combine logical groups, negations, regex, time windows, and custom package aliases. Clicking an alias chip replaces the previous positive package: filter.",
      "workbench.query.k1": "Complete filter keys and recent values",
      "workbench.query.k2": "Search inside view and convert to a filter in one click",
      "workbench.query.k3": "Open bookmarks drawer and export Markdown timeline",
      "workbench.crash.title": "Deduplicated crashes with on-demand Retrace",
      "workbench.crash.desc": "The bottom drawer merges Java Crash, Native Crash, and duplicate ANR reports. Switch mapping.txt versions from the sidebar with low-memory offset indexing.",
      "workbench.crash.k1": "Detects tombstones, Scudo errors, and ART aborts",
      "workbench.crash.k2": "On-demand per-class parsing with stale-file detection",
      "workbench.crash.k3": "Click blue stack frame links to open in your editor",
      "workbench.adb.title": "Handle device tasks without leaving the window",
      "workbench.adb.desc": "Docked Device Explorer supports multi-user run-as browsing and opening .log/.xlog directly. Standalone ADB Tools covers apps, DeepLinks, keys, reverse ports, and Bugreport.",
      "workbench.adb.k1": "Shares port 5037 so it coexists with Android Studio",
      "workbench.adb.k2": "Bidirectional clipboard sync without installing a helper APK",
      "workbench.adb.k3": "Auto-detects scrcpy and reuses the active ADB binary",
      "workbench.storage.title": "Inspect app storage and offline Xlog safely",
      "workbench.storage.desc": "SQLite replays sibling -wal logs in an isolated temp snapshot without modifying the original file. XML and DataStore force-stop before writing; Xlog keys stay local.",
      "workbench.storage.k1": "Read-only SQL (12s timeout), Schema DDL, and CSV/JSON export",
      "workbench.storage.k2": "Transactional .preferences_pb editing and generic Proto decoding",
      "workbench.storage.k3": "Single-file or batch decryption with sliding-window recovery",
      "download.title": "Download Logcat Studio",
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
      "download.linuxNoteBody": "On Ubuntu 22.04 / 24.04, running .AppImage requires FUSE 2 (or --appimage-extract-and-run). Install android-sdk-platform-tools-common or add udev rules for USB debugging. arm64 uses system adb.",
      "download.allReleasesPrefix": "Looking for older builds or checksums?",
      "download.allReleasesLink": "Browse all GitHub Releases",
      "common.copy": "Copy",
      "common.copied": "Copied",
    },
  };

  var state = {
    lang: document.documentElement.lang === "zh-CN" ? "zh" : "en",
    theme: document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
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

    var langBtn = document.getElementById("lang-toggle");
    if (langBtn) {
      langBtn.textContent = state.lang === "zh" ? "EN" : "中文";
      langBtn.setAttribute("aria-label", state.lang === "zh" ? "Switch to English" : "切换到中文");
    }

    renderReleaseState();
  }

  function renderReleaseState() {
    var m = state.manifest;
    var releaseUrl = isSafeHttpsUrl(m.releaseUrl) ? m.releaseUrl : FALLBACK_RELEASE_URL;
    var releasesUrl = isSafeHttpsUrl(m.releasesUrl) ? m.releasesUrl : FALLBACK_RELEASES_URL;

    var versionEl = document.getElementById("release-version-label");
    if (versionEl) {
      versionEl.textContent = m.tagName || "v" + (m.version || "0.9.0");
    }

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
    if (heroLabel) {
      heroLabel.textContent = t(state.target.labelKey);
    }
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

  function setupTabGroup(tabSelector, panelSelector, dataAttr) {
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
        var panelKey = panel.getAttribute(dataAttr.replace("-tab", "-panel"));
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

  function detectVisitorPlatform(onDetected) {
    var ua = (navigator.userAgent || "").toLowerCase();
    var platform = (navigator.platform || "").toLowerCase();

    function finish(os, slot, labelKey) {
      state.target = { os: os, slot: slot, labelKey: labelKey };
      onDetected(os);
      renderReleaseState();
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
        .catch(function () {
          fallbackDetect();
        });
      return;
    }

    fallbackDetect();

    function fallbackDetect() {
      if (platform.indexOf("win") >= 0 || ua.indexOf("windows") >= 0) {
        finish("windows", "windowsInstaller", "hero.downloadWindows");
      } else if (platform.indexOf("linux") >= 0 || (ua.indexOf("linux") >= 0 && ua.indexOf("android") < 0)) {
        finish("linux", "linuxAppImage", "hero.downloadLinux");
      } else if (platform.indexOf("mac") >= 0 || ua.indexOf("macintosh") >= 0) {
        finish("macos", "macosArm64", "hero.downloadMacArm");
      }
    }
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
        state.theme = state.theme === "dark" ? "light" : "dark";
        document.documentElement.setAttribute("data-theme", state.theme);
        try {
          localStorage.setItem(STORAGE_THEME, state.theme);
        } catch (_err) {
          /* ignore */
        }
      });
    }

    setupTabGroup("[data-workbench-tab]", "[data-workbench-panel]", "data-workbench-tab");
    var activateOsTab = setupTabGroup("[data-os-tab]", "[data-os-panel]", "data-os-tab");
    setupCopyButtons();
    applyTranslations();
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
