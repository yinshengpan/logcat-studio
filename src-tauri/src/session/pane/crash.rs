//! 崩溃与 ANR 检测、摘要提取、同事件合并与汇总列表构建子模块。

use super::*;

/// 判断单行文本是否为崩溃/tombstone 样板头行（摘要提取时应跳过）。
fn is_crash_boilerplate(line: &str) -> bool {
    line.starts_with("*** ***")
        || line.starts_with("Build fingerprint:")
        || line.starts_with("Revision:")
        || line.starts_with("ABI:")
        || line.starts_with("Timestamp:")
        || line.starts_with("Process uptime:")
        || line.starts_with("Cmdline:")
        || line.starts_with("pid:")
        || line.starts_with("Process:")
        || line.starts_with("PID:")
}

/// 从多行崩溃堆栈文本中提取最具代表性的单行摘要（最多 160 个字符，超出部分以 `…` 截断）。
///
/// 跳过 tombstone 与进程样板头行，按根因优先级依次选取：
/// 1. `Caused by:`
/// 2. `Fatal signal ` / `Abort message:` / `Scudo ERROR:` / `JNI DETECTED ERROR IN APPLICATION` / `FORTIFY:`
/// 3. `ANR in ` / `Application is not responding:` / `Reason:`
/// 4. 包含 `Exception` 或 `Error` 的非样板行（排除 `FATAL EXCEPTION:` 与 `at ` 堆栈帧）
/// 5. 首条非样板非空行，最后回退到首条非空行。
pub(in crate::session) fn summarize_crash_message(message: &str) -> String {
    let lines: Vec<&str> = message
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();

    let best = lines
        .iter()
        .find(|l| l.starts_with("Caused by:"))
        .or_else(|| {
            lines.iter().find(|l| {
                l.contains("Fatal signal ")
                    || l.contains("Abort message:")
                    || l.contains("Scudo ERROR:")
                    || l.contains("JNI DETECTED ERROR IN APPLICATION")
                    || l.contains("FORTIFY:")
                    || l.contains("*** Terminating app due to uncaught exception")
                    || l.contains("EXC_BAD_ACCESS")
                    || l.contains("EXC_CRASH")
                    || l.contains("Fatal error:")
                    || l.contains("Termination Reason:")
            })
        })
        .or_else(|| lines.iter().find(|l| l.starts_with("ANR in ")))
        .or_else(|| {
            lines
                .iter()
                .find(|l| l.starts_with("Application is not responding:"))
        })
        .or_else(|| lines.iter().find(|l| l.starts_with("Reason:")))
        .or_else(|| {
            lines.iter().find(|l| {
                !is_crash_boilerplate(l)
                    && !l.starts_with("FATAL EXCEPTION:")
                    && !l.starts_with("at ")
                    && (l.contains("Exception") || l.contains("Error"))
            })
        })
        .or_else(|| {
            lines.iter().find(|l| {
                !is_crash_boilerplate(l)
                    && !l.starts_with("FATAL EXCEPTION:")
                    && !l.starts_with("at ")
            })
        })
        .or_else(|| lines.first())
        .copied()
        .unwrap_or("");
    // 限制摘要长度以适配崩溃抽屉列表的单行紧凑展示（按 Unicode 字符数截断以免切碎多字节字符）
    const MAX_CHARS: usize = 160;
    if best.chars().count() > MAX_CHARS {
        let mut s: String = best.chars().take(MAX_CHARS - 1).collect();
        s.push('…');
        s
    } else {
        best.to_string()
    }
}

/// 判断 Tag 是否属于 Native Crash 关联输出组件（`DEBUG`/`crash_dump*`/`libc`/`tombstoned`）。
fn is_native_crash_merge_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("DEBUG")
        || tag.eq_ignore_ascii_case("crash_dump64")
        || tag.eq_ignore_ascii_case("crash_dump32")
        || tag.eq_ignore_ascii_case("libc")
        || tag.eq_ignore_ascii_case("tombstoned")
}

/// 判断 Tag 是否属于系统 ANR 管理组件（用于与 `InputDispatcher` 归并）。
fn is_anr_manager_tag(tag: &str) -> bool {
    tag.eq_ignore_ascii_case("ActivityManager")
        || tag.eq_ignore_ascii_case("AnrHelper")
        || tag.eq_ignore_ascii_case("ActivityManagerService")
        || tag.eq_ignore_ascii_case("ProcessErrorStateRecord")
}

/// 判断两个 Tag 是否构成 `InputDispatcher` 与系统 ANR 管理器的成对上报关系。
fn is_anr_tag_pair(a: &str, b: &str) -> bool {
    (a.eq_ignore_ascii_case("InputDispatcher") && is_anr_manager_tag(b))
        || (b.eq_ignore_ascii_case("InputDispatcher") && is_anr_manager_tag(a))
}

/// 共享崩溃去重合并判定，供 [`collect_pane_crashes`] 与 [`count_pane_crashes`] 复用以保证角标与抽屉口径一致。
fn should_merge_crash_fields(
    prev_kind: crate::parser::CrashKind,
    prev_ts: i64,
    prev_pid: u32,
    prev_tag: &str,
    prev_pkg: &str,
    entry: &LogEntry,
    kind: crate::parser::CrashKind,
) -> bool {
    if prev_kind != kind {
        return false;
    }
    let dt = entry.timestamp_sec.abs_diff(prev_ts);
    match kind {
        crate::parser::CrashKind::NativeCrash => {
            dt <= 2
                && (entry.pid == prev_pid
                    || is_native_crash_merge_tag(&entry.tag)
                    || is_native_crash_merge_tag(prev_tag))
        }
        crate::parser::CrashKind::Anr => {
            dt <= 3
                && (entry.pid == prev_pid
                    || (!entry.package_name.is_empty() && entry.package_name == prev_pkg)
                    || is_anr_tag_pair(prev_tag, &entry.tag))
        }
        crate::parser::CrashKind::JavaCrash => false,
    }
}

/// 判断当前崩溃日志是否应与前一条已汇总的崩溃项合并去重。
fn should_merge_crash_item(
    prev: &CrashSummaryItem,
    entry: &LogEntry,
    kind: crate::parser::CrashKind,
) -> bool {
    let prev_kind = match prev.kind.as_str() {
        "java_crash" => crate::parser::CrashKind::JavaCrash,
        "native_crash" => crate::parser::CrashKind::NativeCrash,
        "anr" => crate::parser::CrashKind::Anr,
        _ => return false,
    };
    should_merge_crash_fields(
        prev_kind,
        prev.timestamp_sec,
        prev.pid,
        &prev.tag,
        &prev.package_name,
        entry,
        kind,
    )
}

/// 将关联日志正文并入已有崩溃摘要项：避免重复追加相同文本，补全缺失包名并重新提炼摘要。
fn merge_crash_entry(prev: &mut CrashSummaryItem, entry: &LogEntry) {
    let trimmed = entry.message.trim();
    if !trimmed.is_empty() && !prev.message.contains(trimmed) {
        if !prev.message.is_empty() {
            prev.message.push('\n');
        }
        prev.message.push_str(&entry.message);
    }
    if prev.package_name.is_empty() && !entry.package_name.is_empty() {
        prev.package_name = entry.package_name.clone();
    }
    prev.summary = summarize_crash_message(&prev.message);
}

/// 轻量级崩溃去重计数：与 [`collect_pane_crashes`] 保持完全一致的合并口径，但不克隆 `message`/`tag`/`summary`。
pub(super) fn count_pane_crashes(cache: &PaneCache, source: LogSource<'_>) -> usize {
    let mut count = 0usize;
    let mut last_kind: Option<crate::parser::CrashKind> = None;
    let mut last_ts: i64 = 0;
    let mut last_pid: u32 = 0;
    let mut last_tag: &str = "";
    let mut last_pkg: &str = "";

    for slot in &cache.display_slots {
        if slot.folded_label.is_some() || slot.level_flags & SLOT_FLAG_CRASH == 0 {
            continue;
        }
        if let Some(entry) = source.get_by_id(slot.entry_id)
            && entry.entry_type == EntryType::Log
            && entry.is_crash
        {
            let kind = crate::parser::detect_crash_kind(&entry.tag, entry.level, &entry.message)
                .unwrap_or(crate::parser::CrashKind::JavaCrash);
            let merge = last_kind.is_some_and(|pk| {
                should_merge_crash_fields(pk, last_ts, last_pid, last_tag, last_pkg, entry, kind)
            });
            if merge {
                if last_pkg.is_empty() && !entry.package_name.is_empty() {
                    last_pkg = &entry.package_name;
                }
                continue;
            }
            count += 1;
            last_kind = Some(kind);
            last_ts = entry.timestamp_sec;
            last_pid = entry.pid;
            last_tag = &entry.tag;
            last_pkg = &entry.package_name;
        }
    }
    count
}

/// 从已筛选的 `(filtered_index, Arc<LogEntry>)` 崩溃候选列表汇总并去重合并为 [`CrashSummaryItem`]。
pub(super) fn build_crash_summaries(
    candidates: impl IntoIterator<Item = (usize, Arc<LogEntry>)>,
) -> Vec<CrashSummaryItem> {
    let mut out: Vec<CrashSummaryItem> = Vec::new();
    for (idx, entry) in candidates {
        let kind = crate::parser::detect_crash_kind(&entry.tag, entry.level, &entry.message)
            .unwrap_or(crate::parser::CrashKind::JavaCrash);
        if let Some(prev) = out.last_mut()
            && should_merge_crash_item(prev, &entry, kind)
        {
            merge_crash_entry(prev, &entry);
            continue;
        }
        out.push(CrashSummaryItem {
            filtered_index: idx,
            entry_id: entry.id,
            kind: kind.as_str().to_string(),
            timestamp_sec: entry.timestamp_sec,
            timestamp_nanos: entry.timestamp_nanos,
            pid: entry.pid,
            tag: entry.tag.clone(),
            package_name: entry.package_name.clone(),
            summary: summarize_crash_message(&entry.message),
            message: entry.message.clone(),
        });
    }
    out
}

/// 遍历窗格当前的 `display_slots`，汇总所有未折叠的崩溃/ANR 条目及其在窗格中的跳转索引，
/// 并对短时间窗口内拆分为多条日志的 Native Crash 与 ANR 事件执行去重合并。
#[cfg(test)]
pub(in crate::session) fn collect_pane_crashes(
    cache: &PaneCache,
    store: &StreamStore,
) -> Vec<CrashSummaryItem> {
    let source = match cache.paused_snapshot.as_deref() {
        Some(s) => LogSource::Snapshot(s),
        None => LogSource::Live(store),
    };
    let candidates = cache
        .display_slots
        .iter()
        .enumerate()
        .filter_map(|(idx, slot)| {
            // 折叠组汇总行不作为独立崩溃条目上报，保持与上方统计计数口径一致
            if slot.folded_label.is_some() || slot.level_flags & SLOT_FLAG_CRASH == 0 {
                return None;
            }
            let entry = source.get_arc_by_id(slot.entry_id)?;
            if entry.entry_type == EntryType::Log && entry.is_crash {
                Some((idx, entry))
            } else {
                None
            }
        });
    build_crash_summaries(candidates)
}
