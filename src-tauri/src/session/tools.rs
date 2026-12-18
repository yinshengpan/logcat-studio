use super::*;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MappingStats {
    pub classes: usize,
    pub methods: usize,
}

/// Loads (or clears, when `path` is empty) an R8/ProGuard `mapping.txt` used for retracing.
#[tauri::command]
pub async fn load_mapping_file(
    state: tauri::State<'_, AppState>,
    path: String,
) -> Result<MappingStats, String> {
    let trimmed = path.trim().to_string();
    if trimmed.is_empty() {
        *state.mapping.write().await = None;
        return Ok(MappingStats { classes: 0, methods: 0 });
    }
    let mapping = tokio::task::spawn_blocking(move || -> Result<Mapping, String> {
        let bytes = std::fs::read(&trimmed).map_err(|e| format!("Failed to read mapping file: {e}"))?;
        Ok(parse_mapping(&String::from_utf8_lossy(&bytes)))
    })
    .await
    .map_err(|e| e.to_string())??;
    if mapping.class_count() == 0 {
        return Err("No class mappings found in file".to_string());
    }
    let stats = MappingStats {
        classes: mapping.class_count(),
        methods: mapping.method_count(),
    };
    *state.mapping.write().await = Some(Arc::new(mapping));
    Ok(stats)
}

/// Retraces obfuscated stack traces with the currently loaded mapping.
#[tauri::command]
pub async fn retrace_text(state: tauri::State<'_, AppState>, text: String) -> Result<String, String> {
    let mapping = state
        .mapping
        .read()
        .await
        .clone()
        .ok_or_else(|| "NO_MAPPING".to_string())?;
    tokio::task::spawn_blocking(move || mapping.retrace(&text))
        .await
        .map_err(|e| e.to_string())
}

/// Detects `applicationId`s declared in the project's Gradle scripts (for the `mine` alias).
#[tauri::command]
pub async fn detect_project_packages(project_root: String) -> Result<Vec<String>, String> {
    tokio::task::spawn_blocking(move || crate::project::detect_application_ids(&project_root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn dispose_panes(
    state: tauri::State<'_, AppState>,
    pane_ids: Vec<String>,
) -> Result<(), String> {
    let referenced_keys: HashSet<String> = {
        let mut caches = state.pane_caches.lock().await;
        for pid in &pane_ids {
            caches.remove(pid);
        }
        caches.values().map(|c| c.stream_key.clone()).collect()
    };

    let mut to_stop = Vec::new();
    {
        let mut streams = state.streams.lock().await;
        let orphan_keys: Vec<String> = streams
            .keys()
            .filter(|k| !k.starts_with("offline://") && !referenced_keys.contains(*k))
            .cloned()
            .collect();
        for k in orphan_keys {
            if let Some(s) = streams.remove(&k) {
                to_stop.push(s);
            }
        }
    }

    for s in to_stop {
        let mut guard = s.lock().await;
        if let Some(tx) = guard.cancel_tx.take() {
            let _ = tx.send(true);
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_in_external_editor(
    command_template: String,
    project_root: Option<String>,
    file_name: String,
    line: u32,
    package_hint: Option<String>,
) -> Result<bool, String> {
    let template = command_template.trim();
    if template.is_empty() {
        return Ok(false);
    }

    let resolved_path = if let Some(root) = project_root.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        find_file_under_root(PathBuf::from(root), &file_name, package_hint.as_deref())
    } else {
        None
    };

    let Some(target_file) = resolved_path else {
        return Ok(false);
    };

    let file_str = target_file.to_string_lossy().to_string();
    let tokens = parse_command_args(template);
    if tokens.is_empty() {
        return Ok(false);
    }

    let mut args: Vec<String> = tokens
        .into_iter()
        .map(|tok| {
            tok.replace("{file}", &file_str)
                .replace("{line}", &line.to_string())
        })
        .collect();
    let program = args.remove(0);

    std::process::Command::new(&program)
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to launch {program}: {e}"))?;

    Ok(true)
}

pub(super) fn find_file_under_root(
    root: PathBuf,
    target_name: &str,
    package_hint: Option<&str>,
) -> Option<PathBuf> {
    if !root.is_dir() {
        return None;
    }
    let hint_segments: Vec<String> = package_hint
        .map(|h| {
            h.trim()
                .split(['.', '/', '\\'])
                .filter(|s| !s.is_empty())
                .map(|s| s.to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();

    let mut stack = vec![(root, 0usize)];
    let mut visited = 0usize;
    let mut best_match: Option<(usize, PathBuf)> = None;

    while let Some((dir, depth)) = stack.pop() {
        if depth > 12 || visited > 15_000 {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            let path = entry.path();
            let name = entry.file_name();
            let name_s = name.to_string_lossy();
            if path.is_dir() {
                if matches!(
                    name_s.as_ref(),
                    ".git" | "node_modules" | "build" | "target" | ".gradle" | ".idea" | "dist"
                ) {
                    continue;
                }
                stack.push((path, depth + 1));
            } else if name_s == target_name {
                if hint_segments.is_empty() {
                    return Some(path);
                }
                let score = score_path_against_hint(&path, &hint_segments);
                if score == hint_segments.len() {
                    return Some(path);
                }
                if best_match.as_ref().is_none_or(|(best_s, _)| score > *best_s) {
                    best_match = Some((score, path));
                }
            }
        }
    }
    best_match.map(|(_, p)| p)
}

pub(super) fn score_path_against_hint(path: &std::path::Path, hint_segments: &[String]) -> usize {
    let parent_parts: Vec<String> = path
        .parent()
        .map(|p| {
            p.components()
                .map(|c| c.as_os_str().to_string_lossy().to_ascii_lowercase())
                .collect()
        })
        .unwrap_or_default();
    if parent_parts.len() < hint_segments.len() {
        return hint_segments
            .iter()
            .filter(|seg| parent_parts.contains(seg))
            .count();
    }
    // Check trailing suffix match first, then fallback to segment overlap
    let tail = &parent_parts[parent_parts.len() - hint_segments.len()..];
    if tail == hint_segments {
        return hint_segments.len();
    }
    hint_segments
        .iter()
        .filter(|seg| parent_parts.contains(seg))
        .count()
}

pub(super) fn parse_command_args(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in input.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}
