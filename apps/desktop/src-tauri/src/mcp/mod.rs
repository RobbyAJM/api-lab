//! Local MCP (Model Context Protocol) server hosted by the desktop app.
//!
//! The transport lives here in Rust (a long-lived `127.0.0.1` listener). Tool *execution*
//! happens in the webview, where the session token, query cache and all domain logic live:
//! [`bridge::Bridge`] forwards each `tools/call` to the webview and awaits its answer.
//!
//! Everything in this module is free of Tauri so it can be unit-tested headless; the Tauri
//! glue (commands, event emit) lives in `lib.rs` behind the `desktop` feature.
//! See `docs/plans/mcp-server.md`.

pub mod activity;
pub mod bridge;
pub mod clients;
pub mod config;
pub mod gate;
pub mod server;
