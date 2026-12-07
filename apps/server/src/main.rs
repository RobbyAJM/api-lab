use std::net::SocketAddr;
use std::sync::Arc;
use api_lab_server::config::{
    is_truthy_flag, redact_database_url, resolve_encryption_key, resolve_two_factor_config,
    ALLOW_INSECURE_DEV_KEY_VAR, ENCRYPTION_KEY_VAR, TWO_FACTOR_ENABLED_VAR,
    TWO_FACTOR_REQUIRED_VAR,
};
use api_lab_server::router::create_router;
use api_lab_server::state::AppState;
use sqlx::postgres::PgPoolOptions;
use tokio::sync::broadcast;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    dotenvy::dotenv().ok();

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "api_lab_server=debug,tower_http=debug,axum=trace".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let db_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "postgres://root:root@localhost:5432/api_lab?sslmode=disable".into());

    let allow_insecure_dev_key =
        is_truthy_flag(std::env::var(ALLOW_INSECURE_DEV_KEY_VAR).ok().as_deref());
    let encryption_key = match resolve_encryption_key(
        std::env::var(ENCRYPTION_KEY_VAR).ok().as_deref(),
        allow_insecure_dev_key,
    ) {
        Ok(key) => key,
        Err(e) => {
            // stderr rather than tracing, so RUST_LOG can't hide why the server exited.
            eprintln!("Refusing to start: {e}");
            std::process::exit(1);
        }
    };
    if encryption_key.insecure_dev_key {
        tracing::warn!(
            "!!! INSECURE: using the PUBLIC example ENV_ENCRYPTION_KEY because {ALLOW_INSECURE_DEV_KEY_VAR} is set. \
             Environment variables stored by this server are readable by anyone. \
             Use this for local development only. !!!"
        );
    }

    let two_factor_config = match resolve_two_factor_config(
        std::env::var(TWO_FACTOR_ENABLED_VAR).ok().as_deref(),
        std::env::var(TWO_FACTOR_REQUIRED_VAR).ok().as_deref(),
    ) {
        Ok(cfg) => cfg,
        Err(e) => {
            eprintln!("Refusing to start: {e}");
            std::process::exit(1);
        }
    };

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);

    tracing::info!(
        "Connecting to PostgreSQL at {}...",
        redact_database_url(&db_url)
    );
    let pool = PgPoolOptions::new()
        .max_connections(20)
        .connect(&db_url)
        .await?;

    tracing::info!("Running database migrations...");
    sqlx::migrate!("../../migrations").run(&pool).await?;

    let (tx_ws, _) = broadcast::channel(1024);
    let (tx_presence, _) = broadcast::channel(1024);
    let (tx_session_revoked, _) = broadcast::channel(1024);
    let presence = Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new()));

    let state = Arc::new(AppState {
        pool,
        encryption_key: encryption_key.key_hex,
        two_factor_config,
        totp_clock_override: None,
        tx_ws,
        tx_presence,
        tx_session_revoked,
        presence,
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });

    tracing::info!(
        "Two-factor authentication: enabled={}, required={}",
        two_factor_config.enabled,
        two_factor_config.required
    );

    let app = create_router(state);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!(
        "API Lab Server v{} ({}) listening on http://{addr}",
        api_lab_server::version::SERVER_VERSION,
        api_lab_server::version::SERVER_GIT_SHA
    );

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;

    Ok(())
}
