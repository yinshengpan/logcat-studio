//! APK 检查器、纯 Rust DEX 索引会话管理与 `jadx` 反编译模块。
//!
//! 子模块划分：
//! - `mod.rs`：[`ApkInspectorState`]、临时目录守卫、生命周期清理与会话/DEX 检索命令；
//! - `jadx.rs`：`jadx` / `jadx-gui` / `JAVA_HOME` 探测、命令构建、`detect_jadx` / `set_jadx_path` 与 `jadx-gui` 启动；
//! - `decompile.rs`：工作区磁盘直读与 `jadx --single-class` 按需反编译；
//! - `export.rs`：后台整包反编译工作区缓存、流式导出、另存 APK 与进度解析。

use super::*;
use crate::dex_index::ApkDexIndex;
use crate::models::{
    ApkClassDetail, ApkClassSearchResult, ApkDecompileResult, ApkExportProgressEvent,
    ApkFullExportOptions, ApkInspectorWindowLaunch, ApkMappingStatus, ApkSessionSummary,
    ApkWorkspaceDecompileStatus, JadxStatus, SymbolDiagnostic,
};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::io::AsyncReadExt;

/// 内存中最多同时保留的 APK 索引会话数量（超出时淘汰最旧会话并删除临时拉取文件）。
const MAX_APK_SESSIONS: usize = 4;
/// 内存中最多缓存的单类反编译源码条目数量。
const MAX_DECOMPILE_CACHE_ENTRIES: usize = 64;
/// 单个反编译输出 `.java` 文件读取字节上限（8 MiB）。
const MAX_DECOMPILED_JAVA_BYTES: u64 = 8 * 1024 * 1024;
/// `jadx --version` 探测超时。
const JADX_VERSION_TIMEOUT: Duration = Duration::from_secs(6);
/// 单类反编译超时。
const JADX_DECOMPILE_TIMEOUT: Duration = Duration::from_secs(45);
/// 整包反编译超时上限（30 分钟，适配 30+ DEX / 15 万类大包）。
const JADX_FULL_EXPORT_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// 整包导出进度事件节流间隔（百分比变化时立即推送）。
const EXPORT_PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(180);
/// 整包导出单行日志最大字节上限。
const MAX_EXPORT_LINE_BYTES: usize = 4096;
/// 整包导出失败时保留的最近诊断行数上限。
const MAX_EXPORT_DIAG_LINES: usize = 20;
/// 排空 `jadx` stdout/stderr 时保留的最大诊断字节数。
const MAX_JADX_OUTPUT_BYTES: usize = 16 * 1024;
/// 反编译临时目录递归扫描的最大目录/文件深度。
const MAX_SOURCE_WALK_DEPTH: usize = 24;
/// 反编译临时目录递归扫描的最大文件数。
const MAX_SOURCE_WALK_ENTRIES: usize = 256;

static APK_SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

/// 临时目录引用计数守卫：仅当最后一个持有它的会话或后台任务释放时才删除目录，
/// 防止淘汰/关闭会话时误删仍在被导出、反编译或另存任务读取的 `apk_path` 或缓存。
pub struct TempDirGuard(pub(super) PathBuf);

impl TempDirGuard {
    /// 返回受守卫保护的目录路径。
    pub(super) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 同 ABI 目录下的 `.so -> DT_NEEDED` 映射缓存类型。
type AbiNeededMap = HashMap<String, Vec<String>>;
/// 全包 DEX `loadLibrary` 调用点索引缓存类型。
type DexLoadersMap = HashMap<String, Vec<crate::apk_analyzer::native_origin::RawDexLoadSite>>;

/// 单个已打开 APK / AAB / DEX 的索引会话记录。
pub struct ApkSessionEntry {
    pub apk_path: PathBuf,
    pub _temp_dir: Option<Arc<TempDirGuard>>,
    pub index: Arc<ApkDexIndex>,
    pub analysis_cache: Mutex<Option<Arc<crate::models::ApkAnalysisReport>>>,
    /// 最近打开的 `resources.arsc` 原始字节缓存（路径 + 内容），避免分页检索重复解压。
    pub arsc_cache: Mutex<Option<(String, Arc<Vec<u8>>)>>,
    /// 按 `.so` 路径缓存的 ELF 动态依赖与 JNI 导出符号摘要。
    pub native_elf_cache:
        Mutex<HashMap<String, Arc<crate::apk_analyzer::native_origin::ElfDynamicSummary>>>,
    /// 按 ABI 缓存的同目录 `.so` -> `DT_NEEDED` 映射（用于计算 `required_by`）。
    pub native_abi_deps_cache: Mutex<HashMap<String, Arc<AbiNeededMap>>>,
    /// 按会话缓存的全包 DEX `loadLibrary` 调用点索引（首次点击 `.so` 时懒构建）。
    pub native_loaders_cache: Mutex<Option<Arc<DexLoadersMap>>>,
    pub created_seq: u64,
}

/// 单类反编译缓存键（同时包含会话 ID、类名、是否启用 mapping、mapping 路径与代次）。
#[derive(Debug, Clone, Hash, PartialEq, Eq)]
pub(super) struct DecompileCacheKey {
    pub(super) session_id: String,
    class_name: String,
    use_mapping: bool,
    mapping_key: String,
    pub(super) mapping_rev: u64,
}

/// 正在运行的整包 `jadx` 反编译导出任务句柄。
pub(super) struct FullExportJobHandle {
    pub(super) job_id: String,
    pub(super) session_id: String,
    pub(super) cancel_tx: watch::Sender<bool>,
    /// 最新一次推送的导出进度快照（叶子同步锁，严禁跨 `.await` 持锁）。
    pub(super) last_event: Arc<std::sync::Mutex<ApkExportProgressEvent>>,
    pub(super) handle: tauri::async_runtime::JoinHandle<()>,
}

/// 会话专属整包反编译工作区缓存（全局最多保留 1 份，切换/关闭会话或退出时自动清理）。
pub(super) struct WorkspaceDecompileCache {
    pub(super) job_id: String,
    pub(super) session_id: String,
    pub(super) cache_dir: Arc<TempDirGuard>,
    pub(super) used_mapping: bool,
    pub(super) mapping_rev: u64,
    /// 是否因旧版 `jadx` 不支持 `--mappings-path` 而回退为无映射构建（避免后续请求反复绕过缓存）
    pub(super) mapping_fallback: bool,
    pub(super) ready: bool,
    pub(super) error_count: Option<u32>,
    pub(super) note: Option<String>,
}

/// 正在运行的后台整包反编译工作区任务句柄。
pub(super) struct WorkspaceDecompileJobHandle {
    pub(super) job_id: String,
    pub(super) session_id: String,
    pub(super) cancel_tx: watch::Sender<bool>,
    /// 最新一次推送的工作区反编译进度快照（叶子同步锁，严禁跨 `.await` 持锁）。
    pub(super) last_event: Arc<std::sync::Mutex<ApkWorkspaceDecompileStatus>>,
    pub(super) handle: tauri::async_runtime::JoinHandle<()>,
}

/// 独立「APK 检查器 / 反编译」领域状态服务。
///
/// 内部各 `Mutex` 表均为叶子锁，严禁跨 `.await` 或在执行外部子进程期间持锁。
pub struct ApkInspectorState {
    pub apk_inspector_window: ToolWindowSlot<ApkInspectorWindowLaunch>,
    pub custom_jadx_path: RwLock<Option<String>>,
    pub jadx_cache: RwLock<Option<JadxStatus>>,
    /// 缓存探测到的可用 `JAVA_HOME`（外层 `None` 表示尚未探测，内层 `None` 表示沿用当前环境）。
    pub(super) java_home_cache: RwLock<Option<Option<PathBuf>>>,
    pub(super) jadx_cache_gen: AtomicU64,
    pub(super) sessions: Mutex<HashMap<String, Arc<ApkSessionEntry>>>,
    pub(super) decompile_cache: Mutex<HashMap<DecompileCacheKey, (u64, ApkDecompileResult)>>,
    pub(super) cache_clock: AtomicU64,
    /// 当前活跃单类反编译任务的取消通道；新请求到来或窗口关闭时触发，立即终止被取代的旧 `jadx` JVM。
    pub(super) active_decompile_cancel: Mutex<Option<watch::Sender<bool>>>,
    /// 限制同一时刻最多运行一个 `jadx` 单类预览子进程，防止快速切换类触发 JVM 进程风暴。
    pub(super) decompile_semaphore: Arc<tokio::sync::Semaphore>,
    /// 当前活跃的整包反编译导出任务句柄（单次仅允许一个整包导出，独立于单类预览）。
    pub(super) active_full_export: Mutex<Option<FullExportJobHandle>>,
    /// 当前会话的整包反编译工作区缓存（磁盘最多保留 1 份）。
    pub(super) workspace_cache: Mutex<Option<WorkspaceDecompileCache>>,
    /// 当前活跃的后台整包反编译工作区任务句柄。
    pub(super) active_workspace_job: Mutex<Option<WorkspaceDecompileJobHandle>>,
    /// 串行化工作区整包反编译任务的启动与取消，避免并发双启动竞态与锁嵌套。
    pub(super) workspace_op_lock: Mutex<()>,
    /// 无锁记录活跃后台导出/反编译任务数量，供窗口关闭拦截使用。
    pub(super) active_job_count: std::sync::atomic::AtomicUsize,
}

impl ApkInspectorState {
    /// 创建空的 APK 检查器状态服务。
    pub fn new() -> Self {
        Self {
            apk_inspector_window: ToolWindowSlot::default(),
            custom_jadx_path: RwLock::new(None),
            jadx_cache: RwLock::new(None),
            java_home_cache: RwLock::new(None),
            jadx_cache_gen: AtomicU64::new(0),
            sessions: Mutex::new(HashMap::new()),
            decompile_cache: Mutex::new(HashMap::new()),
            cache_clock: AtomicU64::new(1),
            active_decompile_cancel: Mutex::new(None),
            decompile_semaphore: Arc::new(tokio::sync::Semaphore::new(1)),
            active_full_export: Mutex::new(None),
            workspace_cache: Mutex::new(None),
            active_workspace_job: Mutex::new(None),
            workspace_op_lock: Mutex::new(()),
            active_job_count: std::sync::atomic::AtomicUsize::new(0),
        }
    }

    /// 无锁判断是否存在正在运行的导出或全量工作区反编译任务。
    pub fn has_active_jobs(&self) -> bool {
        self.active_job_count.load(Ordering::Acquire) > 0
    }
}

/// 返回 APK 检查器专属临时目录（按 PID 隔离，位于系统临时目录下）。
pub(super) fn apk_inspector_temp_root() -> PathBuf {
    std::env::temp_dir().join(format!(
        "logcat-studio-apk-inspector-{}",
        std::process::id()
    ))
}

/// 在应用退出阶段同步清理 APK 检查器临时目录（吞掉已删除或权限异常）。
pub fn cleanup_apk_inspector_temp_dir_on_exit() {
    let root = apk_inspector_temp_root();
    if root.exists() {
        let _ = std::fs::remove_dir_all(&root);
    }
}

/// 异步关闭全部 APK 会话、并发取消在途 `jadx` 单类反编译/工作区反编译/整包导出、清空缓存并释放临时目录。
pub async fn cleanup_apk_inspector_async(apk_state: &ApkInspectorState) {
    let _op_guard = apk_state.workspace_op_lock.lock().await;
    // 先移除全部会话（局部变量保活临时目录），再取消并等待后台任务，杜绝并发启动新任务
    let evicted_entries: Vec<Arc<ApkSessionEntry>> = {
        let mut sessions = apk_state.sessions.lock().await;
        sessions.drain().map(|(_, e)| e).collect()
    };
    if let Some(tx) = apk_state.active_decompile_cancel.lock().await.take() {
        let _ = tx.send(true);
    }
    let ws_job = apk_state.active_workspace_job.lock().await.take();
    let export_job = apk_state.active_full_export.lock().await.take();
    // 立即同时向两个后台任务发送取消信号，确保应用退出 1.2s 总预算内都能触发终止
    if let Some(ref job) = ws_job {
        let _ = job.cancel_tx.send(true);
    }
    if let Some(ref job) = export_job {
        let _ = job.cancel_tx.send(true);
    }
    let wait_ws = async {
        if let Some(job) = ws_job {
            let _ = tokio::time::timeout(Duration::from_secs(2), job.handle).await;
        }
    };
    let wait_export = async {
        if let Some(job) = export_job {
            let _ = tokio::time::timeout(Duration::from_secs(2), job.handle).await;
        }
    };
    tokio::join!(wait_ws, wait_export);
    let ws_cache = apk_state.workspace_cache.lock().await.take();
    {
        let mut cache = apk_state.decompile_cache.lock().await;
        cache.clear();
    }
    if !evicted_entries.is_empty() || ws_cache.is_some() {
        let _ = tokio::task::spawn_blocking(move || {
            drop(ws_cache);
            drop(evicted_entries);
        })
        .await;
    }
}

/// 校验 Java/Kotlin 全限定类名（防选项注入与异常字符，兼容内部类 `$` 与匿名数字名）。
pub(super) fn is_valid_java_class_name(name: &str) -> bool {
    let t = name.trim();
    !t.is_empty()
        && t.len() <= 512
        && !t.starts_with('-')
        && !t.contains("..")
        && t.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '$'))
}

/// 校验允许在检查器中打开的本地目标文件扩展名。
pub(super) fn is_supported_apk_ext(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "apk" | "aab" | "dex"))
}

/// 将会话写入缓存（超过 `MAX_APK_SESSIONS` 时跳过被活跃任务固定的会话并淘汰最旧空闲会话），返回摘要。
async fn register_apk_session(
    apk_state: &ApkInspectorState,
    apk_path: PathBuf,
    is_pulled_from_device: bool,
    temp_dir: Option<Arc<TempDirGuard>>,
    split_apk_count: usize,
    index: ApkDexIndex,
) -> ApkSessionSummary {
    let seq = APK_SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
    let session_id = format!("apk-{seq}");
    let index_arc = Arc::new(index);
    let summary = ApkSessionSummary {
        session_id: session_id.clone(),
        source_label: index_arc.source_label.clone(),
        apk_path: apk_path.to_string_lossy().to_string(),
        is_pulled_from_device,
        dex_count: index_arc.dex_count,
        class_count: index_arc.class_count(),
        method_count: index_arc.method_count,
        field_count: index_arc.field_count,
        top_packages: index_arc.top_packages().to_vec(),
        split_apk_count,
    };

    let entry = Arc::new(ApkSessionEntry {
        apk_path,
        _temp_dir: temp_dir,
        index: index_arc,
        analysis_cache: Mutex::new(None),
        arsc_cache: Mutex::new(None),
        native_elf_cache: Mutex::new(HashMap::new()),
        native_abi_deps_cache: Mutex::new(HashMap::new()),
        native_loaders_cache: Mutex::new(None),
        created_seq: seq,
    });

    // 收集当前正在被整包导出或工作区任务引用的会话 ID，避免淘汰时误删
    let pinned_export = apk_state
        .active_full_export
        .lock()
        .await
        .as_ref()
        .filter(|j| !j.handle.inner().is_finished())
        .map(|j| j.session_id.clone());
    let pinned_ws = apk_state
        .active_workspace_job
        .lock()
        .await
        .as_ref()
        .filter(|j| !j.handle.inner().is_finished())
        .map(|j| j.session_id.clone());

    let mut evicted_entries = Vec::new();
    let mut evicted_ids = Vec::new();
    {
        let mut sessions = apk_state.sessions.lock().await;
        sessions.insert(session_id, entry);
        while sessions.len() > MAX_APK_SESSIONS {
            if let Some(oldest_id) = sessions
                .iter()
                .filter(|(k, _)| {
                    pinned_export.as_deref() != Some(k.as_str())
                        && pinned_ws.as_deref() != Some(k.as_str())
                })
                .min_by_key(|(_, e)| e.created_seq)
                .map(|(k, _)| k.clone())
                && let Some(old) = sessions.remove(&oldest_id)
            {
                evicted_ids.push(oldest_id);
                evicted_entries.push(old);
            } else {
                break;
            }
        }
    }

    if !evicted_ids.is_empty() {
        let mut cache = apk_state.decompile_cache.lock().await;
        cache.retain(|k, _| !evicted_ids.iter().any(|id| id == &k.session_id));
    }

    if !evicted_entries.is_empty() {
        let _ = tokio::task::spawn_blocking(move || {
            drop(evicted_entries);
        })
        .await;
    }

    summary
}

/// 查询当前全局已加载 R8/ProGuard `mapping.txt` 摘要状态。
#[tauri::command]
pub async fn apk_get_mapping_status(
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
) -> Result<ApkMappingStatus, String> {
    let guard = log_streams.mapping.read().await;
    match guard.as_ref() {
        Some(m) => Ok(ApkMappingStatus {
            loaded: true,
            path: m
                .mapping_file_path()
                .map(|p| p.to_string_lossy().to_string()),
            classes: m.class_count(),
            methods: m.method_count(),
        }),
        None => Ok(ApkMappingStatus {
            loaded: false,
            path: None,
            classes: 0,
            methods: 0,
        }),
    }
}

/// 打开并索引本地 `.apk` / `.aab` / `.dex` 文件。
#[tauri::command]
pub async fn apk_open_local(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    path: String,
) -> Result<ApkSessionSummary, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid APK/AAB/DEX path".to_string());
    }
    let clean_path = PathBuf::from(crate::adb::strip_windows_verbatim_prefix_str(trimmed));
    if !is_supported_apk_ext(&clean_path) {
        return Err("Only .apk, .aab, or .dex files are supported".to_string());
    }
    let label = clean_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("app.apk")
        .to_string();

    let path_for_task = clean_path.clone();
    let index =
        tokio::task::spawn_blocking(move || ApkDexIndex::load_from_path(&path_for_task, label))
            .await
            .map_err(|e| format!("DEX index task failed: {e}"))??;

    Ok(register_apk_session(&apk_state, clean_path, false, None, 0, index).await)
}

/// 从在线设备一键拉取指定包名的 Base APK 至私有临时目录并完成 DEX 索引。
#[tauri::command]
pub async fn apk_pull_from_device(
    adb_service: tauri::State<'_, Arc<AdbService>>,
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    serial: String,
    package_name: String,
) -> Result<ApkSessionSummary, String> {
    let serial = crate::session::driver::PlatformDriver::require_android_serial(&serial)?;
    if !is_valid_package_name(&package_name) {
        return Err(format!("Invalid package name: {package_name}"));
    }
    let adb = adb_service
        .get_adb_path()
        .await
        .ok_or_else(|| "ADB not found".to_string())?;
    let pm_path = run_adb_capture_timeout(
        &adb,
        &["-s", &serial, "shell", "pm", "path", &package_name],
        Duration::from_secs(10),
    )
    .await?;
    let split_apk_count = pm_path
        .lines()
        .filter(|l| l.trim().starts_with("package:"))
        .count()
        .saturating_sub(1);
    let remote_apk = adb_tools::pick_base_apk_path(&pm_path)
        .ok_or_else(|| format!("APK path not found for {package_name}"))?;

    let tmp_dir = apk_inspector_temp_root().join(format!(
        "pull_{}_{}_{}",
        std::process::id(),
        chrono::Utc::now().timestamp_millis(),
        next_temp_seq()
    ));
    let dir_clone = tmp_dir.clone();
    tokio::task::spawn_blocking(move || create_private_dir_sync(&dir_clone))
        .await
        .map_err(|e| format!("Temp dir task failed: {e}"))??;

    let safe_pkg = sanitize_local_filename(&package_name, "app");
    let local_apk = tmp_dir.join(format!("{safe_pkg}.apk"));
    let local_str = local_apk.to_string_lossy().to_string();

    if let Err(err) = adb_pull_file_with_ascii_fallback(
        &adb,
        &serial,
        &remote_apk,
        &local_str,
        Duration::from_secs(120),
        "logcat_studio_apkinsp",
        ".apk",
    )
    .await
    {
        let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
        return Err(err);
    }

    let label = format!("{package_name}.apk");
    let apk_for_task = local_apk.clone();
    let index_res =
        tokio::task::spawn_blocking(move || ApkDexIndex::load_from_path(&apk_for_task, label))
            .await
            .map_err(|e| format!("DEX index task failed: {e}"))?;

    let index = match index_res {
        Ok(idx) => idx,
        Err(err) => {
            let _ = tokio::fs::remove_dir_all(&tmp_dir).await;
            return Err(err);
        }
    };

    Ok(register_apk_session(
        &apk_state,
        local_apk,
        true,
        Some(Arc::new(TempDirGuard(tmp_dir))),
        split_apk_count,
        index,
    )
    .await)
}

/// 关闭指定 APK 会话并清理其临时拉取目录、工作区缓存与反编译缓存。
#[tauri::command]
pub async fn apk_close_session(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    session_id: String,
) -> Result<(), String> {
    let _op_guard = apk_state.workspace_op_lock.lock().await;
    // 先移除会话条目（局部变量保活临时目录），再取消并等待关联任务，消除并发启动孤儿任务竞态
    let removed = apk_state.sessions.lock().await.remove(&session_id);
    if let Some(tx) = apk_state.active_decompile_cancel.lock().await.take() {
        let _ = tx.send(true);
    }
    let ws_job = {
        let mut slot = apk_state.active_workspace_job.lock().await;
        if slot
            .as_ref()
            .is_some_and(|job| job.session_id == session_id)
        {
            slot.take()
        } else {
            None
        }
    };
    let export_job = {
        let mut slot = apk_state.active_full_export.lock().await;
        if slot
            .as_ref()
            .is_some_and(|job| job.session_id == session_id)
        {
            slot.take()
        } else {
            None
        }
    };
    // 立即同时向两个后台任务发送取消信号并并发等待，与 cleanup_apk_inspector_async 保持一致
    if let Some(ref job) = ws_job {
        let _ = job.cancel_tx.send(true);
    }
    if let Some(ref job) = export_job {
        let _ = job.cancel_tx.send(true);
    }
    let wait_ws = async {
        if let Some(job) = ws_job {
            let _ = tokio::time::timeout(Duration::from_secs(2), job.handle).await;
        }
    };
    let wait_export = async {
        if let Some(job) = export_job {
            let _ = tokio::time::timeout(Duration::from_secs(2), job.handle).await;
        }
    };
    tokio::join!(wait_ws, wait_export);
    let ws_cache = {
        let mut slot = apk_state.workspace_cache.lock().await;
        if slot.as_ref().is_some_and(|c| c.session_id == session_id) {
            slot.take()
        } else {
            None
        }
    };
    {
        let mut cache = apk_state.decompile_cache.lock().await;
        cache.retain(|k, _| k.session_id != session_id);
    }
    if removed.is_some() || ws_cache.is_some() {
        let _ = tokio::task::spawn_blocking(move || {
            drop(ws_cache);
            drop(removed);
        })
        .await;
    }
    Ok(())
}

/// 获取指定 APK 会话句柄。
pub(super) async fn get_session_entry(
    apk_state: &ApkInspectorState,
    session_id: &str,
) -> Result<Arc<ApkSessionEntry>, String> {
    apk_state
        .sessions
        .lock()
        .await
        .get(session_id)
        .cloned()
        .ok_or_else(|| "APK session not found or already closed".to_string())
}

/// 在已打开的 APK 索引中检索类列表（同时匹配 DEX 原名与 `mapping.txt` 原始类名）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn apk_search_classes(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    query: String,
    package_prefix: Option<String>,
    dex_name: Option<String>,
    hide_framework: bool,
    hide_inner: Option<bool>,
    limit: Option<usize>,
) -> Result<ApkClassSearchResult, String> {
    let session = get_session_entry(&apk_state, &session_id).await?;
    let mapping = log_streams.mapping.read().await.clone();
    let idx = Arc::clone(&session.index);
    let max_items = limit.unwrap_or(200);
    let hide_inner_val = hide_inner.unwrap_or(false);
    tokio::task::spawn_blocking(move || {
        idx.search_classes(
            &query,
            package_prefix.as_deref(),
            dex_name.as_deref(),
            hide_framework,
            hide_inner_val,
            mapping.as_deref(),
            max_items,
        )
    })
    .await
    .map_err(|e| format!("Class search failed: {e}"))
}

/// 读取指定类的 DEX 字段、方法清单及纯 Rust 生成的 Java 声明存根代码。
#[tauri::command]
pub async fn apk_get_class_detail(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    class_name: String,
) -> Result<ApkClassDetail, String> {
    if !is_valid_java_class_name(&class_name) {
        return Err("Invalid Java class name".to_string());
    }
    let session = get_session_entry(&apk_state, &session_id).await?;
    let mapping = log_streams.mapping.read().await.clone();
    let idx = Arc::clone(&session.index);
    tokio::task::spawn_blocking(move || idx.get_class_detail(&class_name, mapping.as_deref()))
        .await
        .map_err(|e| format!("Class detail lookup failed: {e}"))?
        .ok_or_else(|| "Class not found in DEX index".to_string())
}

/// 针对目标类名与可选成员名执行 R8/ProGuard 四态混淆与裁剪诊断。
#[tauri::command]
pub async fn apk_diagnose_symbol(
    apk_state: tauri::State<'_, Arc<ApkInspectorState>>,
    log_streams: tauri::State<'_, Arc<LogStreamService>>,
    session_id: String,
    class_name: String,
    member_name: Option<String>,
) -> Result<SymbolDiagnostic, String> {
    let trimmed_cls = class_name.trim().to_string();
    if !is_valid_java_class_name(&trimmed_cls) {
        return Err("Invalid Java class name".to_string());
    }
    let session = get_session_entry(&apk_state, &session_id).await?;
    let mapping = log_streams.mapping.read().await.clone();
    let idx = Arc::clone(&session.index);
    tokio::task::spawn_blocking(move || {
        idx.diagnose_symbol(&trimmed_cls, member_name.as_deref(), mapping.as_deref())
    })
    .await
    .map_err(|e| format!("Symbol diagnosis failed: {e}"))
}

/// 在同一把 `mapping` 读锁内原子读取当前映射句柄与代次，消除重载竞态。
pub(super) async fn read_mapping_snapshot(
    log_streams: &LogStreamService,
    use_mapping: bool,
) -> (Option<Arc<crate::retrace::Mapping>>, Option<PathBuf>, u64) {
    if !use_mapping {
        return (None, None, 0);
    }
    let guard = log_streams.mapping.read().await;
    let rev = if guard.is_some() {
        log_streams.mapping_rev.load(Ordering::SeqCst)
    } else {
        0
    };
    let mapping = guard.clone();
    let path = mapping
        .as_ref()
        .and_then(|m| m.mapping_file_path().map(Path::to_path_buf));
    let effective_rev = if path.is_some() { rev } else { 0 };
    (mapping, path, effective_rev)
}

mod jadx;
pub use jadx::*;
mod decompile;
pub use decompile::*;
mod export;
pub use export::*;
mod analyze;
pub use analyze::*;

#[cfg(test)]
mod tests;
