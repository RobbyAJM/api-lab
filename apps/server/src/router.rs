use axum::extract::DefaultBodyLimit;
use axum::handler::Handler;
use axum::routing::{delete, get, patch, post, put};
use axum::Router;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{Any, CorsLayer};
use tower_http::trace::TraceLayer;

use crate::handlers::{
    auth, collections, environments, import, notifications, saved_responses, two_factor,
    workflow_collab, workflows, workspaces, ws,
};
use crate::state::SharedState;

pub fn create_router(state: SharedState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    let api_routes = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/version", get(crate::version::get_version))
        // Auth
        .route("/auth/register", post(auth::register))
        .route("/invitations/accept", post(auth::accept_invitation))
        .route("/auth/login", post(auth::login))
        .route("/auth/login/2fa", post(two_factor::verify_login))
        .route("/auth/logout", post(auth::logout))
        .route("/auth/forgot-password", post(auth::forgot_password))
        .route("/auth/reset-password", post(auth::reset_password))
        .route("/auth/me", get(auth::get_me))
        .route("/auth/theme", patch(auth::update_theme))
        .route("/auth/profile", put(auth::update_profile).patch(auth::update_profile))
        // Two-Factor Authentication
        .route("/auth/2fa/config", get(two_factor::get_config))
        .route("/auth/2fa/status", get(two_factor::get_status))
        .route("/auth/2fa/setup", post(two_factor::setup))
        .route("/auth/2fa/verify-setup", post(two_factor::verify_setup))
        .route("/auth/2fa/disable", post(two_factor::disable))
        .route(
            "/auth/2fa/recovery-codes/regenerate",
            post(two_factor::regenerate_recovery_codes),
        )
        // Notifications
        .route("/notifications", get(notifications::list_notifications))
        .route("/notifications/{id}/read", patch(notifications::mark_notification_read))
        .route("/notifications/mark-all-read", post(notifications::mark_all_notifications_read))
        .route("/notifications/{id}", delete(notifications::delete_notification))
        // Workspaces
        .route("/workspaces", get(workspaces::list_workspaces).post(workspaces::create_workspace))
        .route("/workspaces/join", post(workspaces::join_workspace))
        .route("/workspaces/overview", get(workspaces::list_workspace_overviews))
        .route(
            "/workspaces/{workspace_id}",
            patch(workspaces::update_workspace).delete(workspaces::delete_workspace),
        )
        .route(
            "/workspaces/{workspace_id}/members",
            get(workspaces::list_members),
        )
        .route(
            "/workspaces/{workspace_id}/members/{member_id}",
            patch(workspaces::update_member_role).delete(workspaces::remove_member),
        )
        .route(
            "/workspaces/{workspace_id}/invitations",
            get(workspaces::list_invitations).post(workspaces::create_invitation),
        )
        .route(
            "/workspaces/{workspace_id}/invitations/{id}",
            patch(workspaces::update_invitation).delete(workspaces::delete_invitation),
        )
        // Collections & Folders
        .route(
            "/workspaces/{workspace_id}/import",
            post(import::import.layer(DefaultBodyLimit::max(import::MAX_BODY_BYTES))),
        )
        .route(
            "/workspaces/{workspace_id}/collections",
            get(collections::list_collections).post(collections::create_collection),
        )
        .route(
            "/collections/{id}",
            get(collections::get_collection)
                .patch(collections::update_collection)
                .delete(collections::delete_collection),
        )
        .route(
            "/collections/{collection_id}/folders",
            get(collections::list_folders).post(collections::create_folder),
        )
        .route(
            "/folders/{id}",
            patch(collections::update_folder).delete(collections::delete_folder),
        )
        // Endpoints
        .route(
            "/collections/{collection_id}/endpoints",
            get(collections::list_endpoints).post(collections::create_endpoint),
        )
        .route(
            "/collections/{collection_id}/endpoints/batch",
            post(collections::create_endpoints_batch),
        )
        .route(
            "/endpoints/{id}",
            get(collections::get_endpoint)
                .patch(collections::update_endpoint)
                .delete(collections::delete_endpoint),
        )
        // Environments & Variables
        .route(
            "/workspaces/{workspace_id}/environments",
            get(environments::list_environments).post(environments::create_environment),
        )
        .route(
            "/environments/{id}",
            patch(environments::update_environment).delete(environments::delete_environment),
        )
        .route(
            "/environments/{id}/variables",
            get(environments::list_variables).post(environments::create_variable),
        )
        .route(
            "/variables/{id}",
            patch(environments::update_variable).delete(environments::delete_variable),
        )
        .route(
            "/variables/{id}/local-value",
            put(environments::set_local_value).delete(environments::clear_local_value),
        )
        // Saved Responses
        .route(
            "/endpoints/{id}/saved-response",
            get(saved_responses::get_saved_response)
                .put(saved_responses::put_saved_response)
                .delete(saved_responses::delete_saved_response),
        )
        // Workflows, Blob Files (<= 512 KB), and Run History
        .route(
            "/workspaces/{workspace_id}/endpoints",
            get(workflows::list_workspace_endpoints),
        )
        .route(
            "/workspaces/{workspace_id}/workflows",
            get(workflows::list_workflows).post(workflows::create_workflow),
        )
        .route(
            "/workflows/{id}",
            get(workflows::get_workflow)
                .patch(workflows::update_workflow)
                .delete(workflows::delete_workflow),
        )
        .route(
            "/workflows/{id}/duplicate",
            post(workflows::duplicate_workflow),
        )
        .route(
            "/workflows/{id}/files",
            get(workflows::list_workflow_files).post(
                workflows::upload_workflow_file
                    .layer(DefaultBodyLimit::max(768 * 1024)),
            ),
        )
        .route(
            "/workflows/{id}/files/{file_id}/content",
            get(workflows::download_workflow_file),
        )
        .route(
            "/workflows/{id}/files/{file_id}",
            delete(workflows::delete_workflow_file),
        )
        .route(
            "/workflows/{id}/runs",
            get(workflows::list_workflow_runs)
                .post(workflows::create_workflow_run)
                .delete(workflows::clear_workflow_runs),
        )
        .route(
            "/workflows/{id}/runs/{run_id}",
            delete(workflows::delete_workflow_run),
        )
        // Real-time collaborative workflow editing
        .route(
            "/workflows/{id}/collab",
            get(workflow_collab::workflow_collab_ws),
        )
        // WebSocket sync
        .route("/workspaces/{workspace_id}/ws", get(ws::ws_handler));

    Router::new()
        .route("/health", get(|| async { "ok" }))
        .nest("/api/v1", api_routes)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .layer(CompressionLayer::new())
        .with_state(state)
}
