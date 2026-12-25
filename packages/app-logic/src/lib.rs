//! Request, protocol and spec logic for API Lab's desktop UI.
//!
//! Everything here is plain, synchronous Rust with native unit tests. The desktop UI loads
//! the crate as WebAssembly (see [`wasm`]) and calls it synchronously, so the same code
//! serves the Tauri window, the browser dev mode and the Node test runner.

pub mod bridge;
pub mod curl;
pub mod editor;
pub mod fix;
pub mod js;
pub mod openapi;
pub mod response;
pub mod script_chain;
pub mod sidebar;
pub mod sync;
pub mod transfer;
pub mod url_query;
pub mod variables;
pub mod version;
pub mod workflow;

#[cfg(target_arch = "wasm32")]
pub mod wasm;
