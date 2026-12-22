pub mod fix_runner;
pub mod grpc_runner;
pub mod http_body;
pub mod http_runner;
pub mod logging;
pub mod mcp;
#[cfg(feature = "desktop")]
mod mcp_commands;
pub mod redact;

use std::collections::HashMap;
use rust_core::dto::{
    FixConnectRequest, GrpcExecutionRequest, GrpcExecutionResponse, GrpcReflectionRequest,
    GrpcReflectionResponse, GrpcSamplePayloadRequest, GrpcSamplePayloadResponse,
    HttpExecutionRequest, HttpExecutionResponse,
};

#[cfg(feature = "desktop")]
mod commands {
    use super::*;

    #[tauri::command]
    pub async fn execute_http_request(
        req: HttpExecutionRequest,
        variables: HashMap<String, String>,
    ) -> HttpExecutionResponse {
        let started = std::time::Instant::now();
        let target = format!("{} {}", req.method, redact::redact_url(&req.url));
        let resp = http_runner::run_http(req, variables).await;
        logging::log_runner_outcome("execute_http_request", &target, resp.error.as_deref(), started.elapsed());
        resp
    }

    #[tauri::command]
    pub async fn execute_grpc_request(
        req: GrpcExecutionRequest,
        variables: HashMap<String, String>,
    ) -> GrpcExecutionResponse {
        let started = std::time::Instant::now();
        let target = format!("{}/{}/{}", req.server_address, req.service, req.method);
        let resp = grpc_runner::run_grpc(req, variables).await;
        logging::log_runner_outcome("execute_grpc_request", &target, resp.error.as_deref(), started.elapsed());
        resp
    }

    #[tauri::command]
    pub async fn discover_grpc_services(
        req: GrpcReflectionRequest,
        variables: HashMap<String, String>,
    ) -> GrpcReflectionResponse {
        let started = std::time::Instant::now();
        let target = req.server_address.clone();
        let resp = grpc_runner::run_grpc_reflection(req, variables).await;
        logging::log_runner_outcome("discover_grpc_services", &target, resp.error.as_deref(), started.elapsed());
        resp
    }

    #[tauri::command]
    pub async fn generate_grpc_sample_payload(
        req: GrpcSamplePayloadRequest,
        variables: HashMap<String, String>,
    ) -> GrpcSamplePayloadResponse {
        let started = std::time::Instant::now();
        let target = format!("{}/{}/{}", req.server_address, req.service, req.method);
        let resp = grpc_runner::run_grpc_sample_payload(req, variables).await;
        logging::log_runner_outcome("generate_grpc_sample_payload", &target, resp.error.as_deref(), started.elapsed());
        resp
    }

    #[tauri::command]
    pub async fn execute_grpc_stream(
        req: GrpcExecutionRequest,
        variables: HashMap<String, String>,
        stream_id: String,
        channel: tauri::ipc::Channel<serde_json::Value>,
    ) -> GrpcExecutionResponse {
        let started = std::time::Instant::now();
        let target = format!("{}/{}/{}", req.server_address, req.service, req.method);
        let resp = grpc_runner::run_grpc_stream(req, variables, stream_id, move |msg| {
            let _ = channel.send(msg);
        })
        .await;
        logging::log_runner_outcome("execute_grpc_stream", &target, resp.error.as_deref(), started.elapsed());
        resp
    }

    #[tauri::command]
    pub fn cancel_grpc_stream(stream_id: String) -> bool {
        grpc_runner::cancel_stream(&stream_id)
    }

    #[tauri::command]
    pub fn finish_grpc_stream_input(stream_id: String) -> bool {
        grpc_runner::finish_stream_input(&stream_id)
    }

    #[tauri::command]
    pub async fn send_grpc_stream_message(
        stream_id: String,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        let result = grpc_runner::send_stream_message(&stream_id, payload).await;
        if let Err(error) = &result {
            tracing::warn!(stream_id, error = %redact::redact_text(error), "gRPC stream message failed");
        }
        result
    }

    #[tauri::command]
    pub async fn connect_fix_session(
        req: FixConnectRequest,
        variables: HashMap<String, String>,
        session_id: String,
        channel: tauri::ipc::Channel<serde_json::Value>,
    ) -> Result<(), String> {
        let (event_tx, mut event_rx) =
            tokio::sync::mpsc::unbounded_channel::<rust_core::dto::FixSessionEvent>();
        let forward = tokio::spawn(async move {
            while let Some(event) = event_rx.recv().await {
                match serde_json::to_value(event) {
                    Ok(value) => {
                        if channel.send(value).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        tracing::error!(%error, "failed to serialize FIX session event");
                        break;
                    }
                }
            }
        });
        let started = std::time::Instant::now();
        let target = format!("{}:{}", req.host, req.port);
        let result =
            fix_runner::connect_fix_session(req, variables, session_id, event_tx).await;
        let _ = forward.await;
        logging::log_runner_outcome(
            "connect_fix_session",
            &target,
            result.as_ref().err().map(String::as_str),
            started.elapsed(),
        );
        result
    }

    #[tauri::command]
    pub async fn send_fix_session_message(
        session_id: String,
        message: String,
        variables: HashMap<String, String>,
    ) -> Result<(), String> {
        let result = fix_runner::send_fix_message(&session_id, message, &variables).await;
        if let Err(error) = &result {
            tracing::warn!(fix_id = %session_id, error = %redact::redact_text(error), "FIX message failed");
        }
        result
    }

    #[tauri::command]
    pub fn disconnect_fix_session(session_id: String) -> bool {
        fix_runner::disconnect_fix_session(&session_id)
    }

    /// Where logs live and the persisted verbose preference. Managed by Tauri.
    pub struct LoggingState {
        pub dir: std::path::PathBuf,
        pub prefs_path: std::path::PathBuf,
        pub handle: Option<logging::LoggingHandle>,
    }

    #[derive(serde::Serialize)]
    pub struct SystemInfo {
        pub os: &'static str,
        pub os_family: &'static str,
        pub arch: &'static str,
        pub app_version: String,
        pub tauri_version: &'static str,
        pub webview_version: Option<String>,
        pub exe_path: Option<String>,
    }

    #[tauri::command]
    pub fn log_frontend(entries: Vec<logging::FrontendLogEntry>) {
        for entry in entries.iter().take(logging::MAX_FRONTEND_BATCH) {
            logging::write_frontend_entry(entry);
        }
        if entries.len() > logging::MAX_FRONTEND_BATCH {
            tracing::warn!(
                target: "web",
                dropped = entries.len() - logging::MAX_FRONTEND_BATCH,
                "frontend log batch truncated"
            );
        }
    }

    #[tauri::command]
    pub fn get_log_info(state: tauri::State<'_, LoggingState>) -> Result<logging::LogInfo, String> {
        let verbose = logging::read_verbose_flag(&state.prefs_path);
        logging::log_info(&state.dir, verbose).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn open_log_dir(
        app: tauri::AppHandle,
        state: tauri::State<'_, LoggingState>,
    ) -> Result<(), String> {
        use tauri_plugin_opener::OpenerExt;
        std::fs::create_dir_all(&state.dir).map_err(|e| e.to_string())?;
        app.opener()
            .open_path(state.dir.to_string_lossy(), None::<&str>)
            .map_err(|e| {
                tracing::warn!(error = %e, "could not open log directory");
                e.to_string()
            })
    }

    #[tauri::command]
    pub fn set_verbose_logging(
        state: tauri::State<'_, LoggingState>,
        enabled: bool,
    ) -> Result<(), String> {
        if let Some(handle) = &state.handle {
            handle.set_verbose(enabled).map_err(|e| e.to_string())?;
        }
        logging::write_verbose_flag(&state.prefs_path, enabled).map_err(|e| e.to_string())?;
        tracing::info!(verbose = enabled, "log level changed");
        Ok(())
    }

    #[tauri::command]
    pub fn read_log_tail(
        state: tauri::State<'_, LoggingState>,
        lines: u16,
    ) -> Result<Vec<String>, String> {
        logging::tail_newest(&state.dir, usize::from(lines)).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn get_system_info(app: tauri::AppHandle) -> SystemInfo {
        SystemInfo {
            os: std::env::consts::OS,
            os_family: std::env::consts::FAMILY,
            arch: std::env::consts::ARCH,
            app_version: app.package_info().version.to_string(),
            tauri_version: tauri::VERSION,
            webview_version: tauri::webview_version().ok(),
            exe_path: std::env::current_exe()
                .ok()
                .map(|p| p.to_string_lossy().into_owned()),
        }
    }

    /// Opens the WebView inspector for the calling window.
    #[tauri::command]
    pub fn open_devtools(window: tauri::WebviewWindow) {
        tracing::info!(window = window.label(), "DevTools opened");
        window.open_devtools();
    }

    /// Initializes logging during `setup`. Never fails: a broken log directory falls back
    /// to stderr so the app still starts.
    pub fn setup_logging(app: &tauri::App) -> LoggingState {
        use tauri::{Emitter, Manager};

        let fallback = std::env::temp_dir().join("com.apilab.desktop").join("logs");
        let dir = app.path().app_log_dir().unwrap_or(fallback);
        let prefs_path = app
            .path()
            .app_config_dir()
            .unwrap_or_else(|_| dir.clone())
            .join("logging.json");
        let verbose = logging::read_verbose_flag(&prefs_path);

        let handle = match logging::init_logging(&dir, verbose) {
            Ok(handle) => Some(handle),
            Err(error) => {
                eprintln!("api-lab: file logging disabled: {error}");
                let _ = tracing_subscriber::fmt().with_ansi(false).try_init();
                None
            }
        };
        logging::install_panic_hook();

        let emitter = app.handle().clone();
        logging::set_forward_sink(Box::new(move |entry| {
            let _ = emitter.emit(logging::FORWARD_EVENT, entry);
        }));

        let info = app.package_info();
        tracing::info!(
            version = %info.version,
            os = std::env::consts::OS,
            arch = std::env::consts::ARCH,
            webview = %tauri::webview_version().unwrap_or_else(|_| "unknown".into()),
            verbose,
            log_dir = %dir.display(),
            exe = %std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default(),
            "API Lab desktop starting"
        );

        LoggingState {
            dir,
            prefs_path,
            handle,
        }
    }

    #[tauri::command]
    pub fn minimize_window(window: tauri::Window) {
        let _ = window.minimize();
    }

    #[tauri::command]
    pub fn toggle_maximize_window(window: tauri::Window) {
        if let Ok(is_max) = window.is_maximized() {
            if is_max {
                let _ = window.unmaximize();
            } else {
                let _ = window.maximize();
            }
        }
    }

    #[tauri::command]
    pub fn close_window(window: tauri::Window) {
        let _ = window.close();
    }

    #[tauri::command]
    pub fn is_window_maximized(window: tauri::Window) -> bool {
        window.is_maximized().unwrap_or(false)
    }

    #[tauri::command]
    pub fn start_dragging_window(
        window: tauri::Window,
        screen_x: Option<f64>,
        screen_y: Option<f64>,
    ) {
        if window.is_maximized().unwrap_or(false) {
            let _ = window.unmaximize();
            if let (Some(sx), Some(sy)) = (screen_x, screen_y) {
                if let (Ok(size), Ok(scale)) = (window.outer_size(), window.scale_factor()) {
                    let logical_width = size.width as f64 / scale;
                    let target_x = (sx - logical_width / 2.0).max(0.0);
                    let target_y = (sy - 18.0).max(0.0);
                    let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(
                        target_x, target_y,
                    )));
                }
            }
        }
        let _ = window.start_dragging();
    }
}

#[cfg(not(feature = "desktop"))]
mod commands {
    use super::*;

    pub async fn execute_http_request(
        req: HttpExecutionRequest,
        variables: HashMap<String, String>,
    ) -> HttpExecutionResponse {
        http_runner::run_http(req, variables).await
    }

    pub async fn execute_grpc_request(
        req: GrpcExecutionRequest,
        variables: HashMap<String, String>,
    ) -> GrpcExecutionResponse {
        grpc_runner::run_grpc(req, variables).await
    }

    pub async fn discover_grpc_services(
        req: GrpcReflectionRequest,
        variables: HashMap<String, String>,
    ) -> GrpcReflectionResponse {
        grpc_runner::run_grpc_reflection(req, variables).await
    }

    pub async fn generate_grpc_sample_payload(
        req: GrpcSamplePayloadRequest,
        variables: HashMap<String, String>,
    ) -> GrpcSamplePayloadResponse {
        grpc_runner::run_grpc_sample_payload(req, variables).await
    }

    pub async fn execute_grpc_stream(
        req: GrpcExecutionRequest,
        variables: HashMap<String, String>,
        stream_id: String,
    ) -> GrpcExecutionResponse {
        grpc_runner::run_grpc_stream(req, variables, stream_id, |_| {}).await
    }

    pub fn cancel_grpc_stream(stream_id: String) -> bool {
        grpc_runner::cancel_stream(&stream_id)
    }

    pub fn finish_grpc_stream_input(stream_id: String) -> bool {
        grpc_runner::finish_stream_input(&stream_id)
    }

    pub async fn send_grpc_stream_message(
        stream_id: String,
        payload: serde_json::Value,
    ) -> Result<(), String> {
        grpc_runner::send_stream_message(&stream_id, payload).await
    }

    pub async fn connect_fix_session(
        _req: FixConnectRequest,
        _variables: HashMap<String, String>,
        _session_id: String,
    ) -> Result<(), String> {
        Err("FIX sessions require the native desktop runtime".to_string())
    }

    pub async fn send_fix_session_message(
        _session_id: String,
        _message: String,
        _variables: HashMap<String, String>,
    ) -> Result<(), String> {
        Err("FIX sessions require the native desktop runtime".to_string())
    }

    pub fn disconnect_fix_session(_session_id: String) -> bool {
        false
    }

    pub fn minimize_window() {}
    pub fn toggle_maximize_window() {}
    pub fn close_window() {}
    pub fn is_window_maximized() -> bool {
        false
    }
    pub fn start_dragging_window(
        _screen_x: Option<f64>,
        _screen_y: Option<f64>,
    ) {}
}

pub use commands::*;

#[cfg(feature = "desktop")]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            use tauri::Manager;
            let logging_state = commands::setup_logging(app);
            app.manage(logging_state);
            app.manage(mcp_commands::setup_mcp(app));
            if let Err(error) = app
                .handle()
                .plugin(tauri_plugin_updater::Builder::new().build())
            {
                tracing::warn!(
                    %error,
                    "updater plugin did not initialize (ensure plugins.updater.pubkey is configured in tauri.conf.json)"
                );
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            execute_http_request,
            execute_grpc_request,
            discover_grpc_services,
            generate_grpc_sample_payload,
            execute_grpc_stream,
            cancel_grpc_stream,
            finish_grpc_stream_input,
            send_grpc_stream_message,
            connect_fix_session,
            send_fix_session_message,
            disconnect_fix_session,
            minimize_window,
            toggle_maximize_window,
            close_window,
            is_window_maximized,
            start_dragging_window,
            log_frontend,
            get_log_info,
            open_log_dir,
            set_verbose_logging,
            read_log_tail,
            get_system_info,
            open_devtools,
            mcp_commands::mcp_get_status,
            mcp_commands::mcp_set_enabled,
            mcp_commands::mcp_set_permissions,
            mcp_commands::mcp_resolve_approval,
            mcp_commands::mcp_confirm,
            mcp_commands::mcp_get_token,
            mcp_commands::mcp_rotate_token,
            mcp_commands::mcp_register_tools,
            mcp_commands::mcp_notify_resources_changed,
            mcp_commands::mcp_tool_result,
            mcp_commands::mcp_get_activity,
            mcp_commands::mcp_clear_activity
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                mcp_commands::on_exit(app);
            }
        });
}

#[cfg(not(feature = "desktop"))]
pub fn run() {
    println!("API Lab Native Engine compiled without Tauri desktop window feature");
}
