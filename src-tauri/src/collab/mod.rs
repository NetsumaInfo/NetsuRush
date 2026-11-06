//! Tauri glue for collaborative projects. The engine lives in the `netsurush-collab` crate
//! (`docs/collab.md`); this module only adapts it to the webview — commands and the media protocol.

pub mod commands;
pub mod media_protocol;

pub use netsurush_collab::{blobs, service};

/// Starts the engine on Tauri's own tokio runtime, the one the webview commands already run on.
pub fn spawn_service() -> service::CollabService {
    let tauri::async_runtime::RuntimeHandle::Tokio(handle) = tauri::async_runtime::handle();
    netsurush_collab::runtime::install(handle);
    service::CollabService::spawn()
}
