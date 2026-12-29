//! Tauri 构建脚本，负责在编译期生成应用资源与上下文元数据，并在 macOS 上编译原生 CoreMediaIO iOS 采集桥接。

/// 在 macOS 宿主上且目标平台为 macOS 时编译 `src/ios/macos_capture.m` 并链接系统音视频框架。
#[cfg(target_os = "macos")]
fn compile_macos_ios_capture() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/ios/macos_capture.m");
        cc::Build::new()
            .file("src/ios/macos_capture.m")
            .flag("-fobjc-arc")
            .flag("-Wno-deprecated-declarations")
            .compile("ios_macos_capture");
        for fw in [
            "CoreMediaIO",
            "AVFoundation",
            "CoreImage",
            "CoreMedia",
            "CoreVideo",
            "Cocoa",
            "QuartzCore",
        ] {
            println!("cargo:rustc-link-lib=framework={fw}");
        }
    }
}

/// 构建脚本入口：macOS 下编译 `src/ios/macos_capture.m` 并链接音视频框架，再执行 `tauri_build::build()`。
fn main() {
    #[cfg(target_os = "macos")]
    compile_macos_ios_capture();
    tauri_build::build()
}
