//! Where the engine's background tasks run.
//!
//! The host owns the tokio runtime and hands the core a handle. Tauri's async runtime is tokio, so
//! the desktop app passes that very handle: a second runtime next to it would deadlock the iroh
//! endpoint.

use std::future::Future;
use std::sync::OnceLock;

use tokio::runtime::Handle;
use tokio::task::JoinHandle;

static HANDLE: OnceLock<Handle> = OnceLock::new();

/// Installs the host runtime. The first call wins; later calls are ignored.
pub fn install(handle: Handle) {
    let _ = HANDLE.set(handle);
}

/// Spawns on the installed runtime. Without one (unit tests under `#[tokio::test]`), the current
/// runtime is used; spawning from outside any runtime is a host bug and panics.
pub(crate) fn spawn<F>(future: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match HANDLE.get() {
        Some(handle) => handle.spawn(future),
        None => tokio::spawn(future),
    }
}
