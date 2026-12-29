//! 纯 Rust Android HTTP / HTTPS MITM / WebSocket / SSE 抓包代理引擎模块。
//!
//! 子模块职责：
//! - [`ca`]：本机 Root CA 持久化、ECDSA P-256 域名叶子证书 FIFO 缓存与 Android `subject_hash_old`；
//! - [`store`]：有界环形缓冲存储与 `gzip`/`deflate`/`zstd`/`br` Body 解压解码；
//! - [`ws`]：RFC 6455 WebSocket 透明帧嗅探器；
//! - [`har`]：cURL 命令生成与标准 HAR 1.2 导出；
//! - [`rules`]：Map Local / Map Remote 规则匹配、断点挂起枢纽与弱网限速计算；
//! - [`decrypt`]：按域名匹配的通用请求/响应自动解密引擎（整段 AES-GCM/ECB 与声明式字段信封扩展）；
//! - [`server`]：基于 `hyper` 1.x + `tokio-rustls` 的异步代理服务器与上游代理串联；
//! - [`android`]：设备代理自动启停、`adb reverse`、CA 检测与一键安装（User / System Overlay）及 Manifest 信任检查。

pub mod android;
pub mod ca;
pub mod decrypt;
pub mod har;
pub mod replay;
pub mod rules;
pub mod server;
pub mod store;
pub mod tls_peek;
pub mod upstream;
pub mod websocket;
pub mod ws;

#[cfg(test)]
mod tests;
