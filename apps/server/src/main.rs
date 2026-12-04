use std::net::SocketAddr;
use std::sync::Arc;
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

    let encryption_key = std::env::var("ENV_ENCRYPTION_KEY")
        .unwrap_or_else(|_| "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into());

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);

    tracing::info!("Connecting to PostgreSQL at {db_url}...");
    let pool = PgPoolOptions::new()
        .max_connections(20)
        .connect(&db_url)
        .await?;

    tracing::info!("Running database migrations...");
    sqlx::migrate!("../../migrations").run(&pool).await?;

    let (tx_ws, _) = broadcast::channel(1024);
    let (tx_presence, _) = broadcast::channel(1024);
    let presence = Arc::new(tokio::sync::RwLock::new(std::collections::HashMap::new()));

    let state = Arc::new(AppState {
        pool,
        encryption_key,
        tx_ws,
        tx_presence,
        presence,
        collab: Arc::new(api_lab_server::collab::CollabHub::new()),
    });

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
