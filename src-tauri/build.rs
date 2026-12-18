//! Tauri 构建脚本，负责在编译期生成应用资源与上下文元数据。

/// 构建脚本入口，委托 `tauri_build::build()` 执行 Tauri 编译期代码生成。
fn main() {
    tauri_build::build()
}
