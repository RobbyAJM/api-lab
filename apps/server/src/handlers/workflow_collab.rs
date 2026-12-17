//! `GET /api/v1/workflows/{id}/collab?token=...` — real-time collaborative workflow editing.
//!
//! Authentication mirrors the workspace WebSocket: the session token is resolved exactly like
//! the REST bearer token, then workspace membership of the workflow's workspace is required.
//! Rejections happen before the upgrade, so unauthenticated clients get a plain 401/403/404.

use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::IntoResponse;
use futures::stream::SplitSink;
use futures::{SinkExt, StreamExt};
use rust_core::collab::{
    encode_server_message, CollabParticipant, CollabServerMessage, MAX_CLIENT_MESSAGE_BYTES,
};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use crate::collab::JoinedSession;
use crate::error::ApiError;
use crate::handlers::workflows::persist_collab_definition;
use crate::handlers::ws::{
    authenticate_ws_token, ws_close_frame_for_error, AuthenticatedWsSession, WsAuthQuery,
};
use crate::middleware::auth::{get_workspace_id_for_workflow, verify_session_and_workspace_role};
use crate::state::SharedState;

/// How often the server pings and checks for stale clients.
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
/// A client that sent nothing (not even a pong) for this long is dropped.
const STALE_AFTER: Duration = Duration::from_secs(45);

pub async fn workflow_collab_ws(
    ws: WebSocketUpgrade,
    Path(workflow_id): Path<Uuid>,
    Query(query): Query<WsAuthQuery>,
    State(state): State<SharedState>,
) -> Result<impl IntoResponse, ApiError> {
    let auth_session = authenticate_ws_token(&state.pool, &query.token).await?;
    let workspace_id = get_workspace_id_for_workflow(&state.pool, workflow_id).await?;
    let _ = verify_session_and_workspace_role(
        &state,
        workspace_id,
        auth_session.user.user_id,
        auth_session.session_id,
    )
    .await?;

    Ok(ws
        .max_message_size(MAX_CLIENT_MESSAGE_BYTES)
        .on_upgrade(move |socket| {
            run_session(socket, state, workflow_id, workspace_id, auth_session)
        }))
}

async fn load_workflow_state(
    pool: &sqlx::PgPool,
    workflow_id: Uuid,
) -> Result<(Value, i32), ApiError> {
    sqlx::query_as::<_, (Value, i32)>("SELECT definition, version FROM workflows WHERE id = $1")
        .bind(workflow_id)
        .fetch_optional(pool)
        .await
        .map_err(ApiError::Database)?
        .ok_or_else(|| ApiError::NotFound("workflow not found".into()))
}

type Sender = SplitSink<WebSocket, Message>;

async fn send_message(sender: &mut Sender, msg: &CollabServerMessage) -> Result<(), ()> {
    let text = encode_server_message(msg).map_err(|_| ())?;
    sender.send(Message::Text(text.into())).await.map_err(|_| ())
}

async fn run_session(
    socket: WebSocket,
    state: SharedState,
    workflow_id: Uuid,
    workspace_id: Uuid,
    auth_session: AuthenticatedWsSession,
) {
    let auth_session_id = auth_session.session_id;
    let user = auth_session.user;
    let user_id = user.user_id;
    let (mut sender, mut receiver) = socket.split();

    // Subscribe BEFORE running a fresh access/session check and BEFORE joining the room
    // or sending Welcome, closing any TOCTOU window during upgrade.
    let mut rx_ws = state.tx_ws.subscribe();
    let mut rx_revoked = state.tx_session_revoked.subscribe();

    if let Err(err) =
        verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await
    {
        let _ = sender
            .send(Message::Close(Some(ws_close_frame_for_error(&err))))
            .await;
        let _ = sender.close().await;
        return;
    }

    let collab_session_id = Uuid::new_v4();
    let participant = CollabParticipant {
        session_id: collab_session_id,
        user_id,
        name: user.name,
        email: user.email,
        avatar: user.avatar,
        activity: None,
        cursor: None,
    };

    let pool = state.pool.clone();
    let joined = state
        .collab
        .join(workflow_id, workspace_id, participant, || {
            load_workflow_state(&pool, workflow_id)
        })
        .await;
    let JoinedSession { room, mut rx, welcome } = match joined {
        Ok(j) => j,
        Err(err) => {
            tracing::warn!("collab join failed for workflow {workflow_id}: {err}");
            let _ = send_message(
                &mut sender,
                &CollabServerMessage::Error { message: "failed to open workflow".into() },
            )
            .await;
            return;
        }
    };

    // Revalidate access after join completes and before sending `Welcome` (which contains
    // the workflow definition). If access changed during join, release the participant cleanly.
    if let Err(err) =
        verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await
    {
        let _ = sender
            .send(Message::Close(Some(ws_close_frame_for_error(&err))))
            .await;
        let _ = sender.close().await;
        leave_and_persist(&state, &room, collab_session_id);
        return;
    }

    if send_message(&mut sender, &welcome).await.is_ok() {
        let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
        heartbeat.tick().await;
        let mut last_seen = Instant::now();

        loop {
            tokio::select! {
                biased;
                rev_ev = rx_revoked.recv() => match rev_ev {
                    Ok(ev) => {
                        if ev.affects(auth_session_id) {
                            let _ = sender
                                .send(Message::Close(Some(CloseFrame {
                                    code: 4401,
                                    reason: "access_revoked".into(),
                                })))
                                .await;
                            break;
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                            let _ = sender
                                .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                                .await;
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                },
                ws_ev = rx_ws.recv() => match ws_ev {
                    Ok(event) => {
                        if event.workspace_id == workspace_id
                            && (event.entity == "workspace" || event.entity == "member")
                        {
                            if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                                let _ = sender
                                    .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                                    .await;
                                break;
                            }
                        }
                    }
                    Err(RecvError::Lagged(_)) => {
                        if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                            let _ = sender
                                .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                                .await;
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                },
                _ = heartbeat.tick() => {
                    if last_seen.elapsed() > STALE_AFTER {
                        tracing::debug!("collab session {collab_session_id} is stale; dropping");
                        break;
                    }
                    if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                        let _ = sender
                            .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                            .await;
                        break;
                    }
                    if sender.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                },
                incoming = receiver.next() => match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                            let _ = sender
                                .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                                .await;
                            break;
                        }
                        last_seen = Instant::now();
                        // Sync call: the room lock is released before we await the send.
                        let reply = room.handle_client_text(collab_session_id, text.as_str(), last_seen);
                        if let Some(reply) = reply {
                            if send_message(&mut sender, &reply).await.is_err() {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(_)) => last_seen = Instant::now(),
                },
                out = rx.recv() => match out {
                    Ok(out) => {
                        if out.is_for(collab_session_id)
                            && sender.send(Message::Text(out.payload.as_ref().into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        // Revalidate access before sending a full resync snapshot after lag.
                        if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                            let _ = sender
                                .send(Message::Close(Some(ws_close_frame_for_error(&err))))
                                .await;
                            break;
                        }
                        // Too slow to keep up: ops were dropped, so resync the full state.
                        tracing::debug!("collab session {collab_session_id} lagged by {skipped}; resyncing");
                        let snapshot = room.snapshot("lagged");
                        if send_message(&mut sender, &snapshot).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                },
            }
        }
    }

    let _ = sender.close().await;
    leave_and_persist(&state, &room, collab_session_id);
}

fn leave_and_persist(
    state: &SharedState,
    room: &std::sync::Arc<crate::collab::Room>,
    collab_session_id: Uuid,
) {
    if let Some(job) = state.collab.leave(room, collab_session_id) {
        spawn_persist(state, job);
    }
}

/// Attempts at persisting a closed room's edits when the database fails (not when the edits
/// are rejected or the workflow was saved meanwhile).
const PERSIST_ATTEMPTS: u32 = 3;

/// Saves a closed room's multi-user edits in the background, logging the outcome.
///
/// Until it settles the workflow counts as closing (guarded saves are refused, joins wait), so
/// nothing can move its version under the write. A database error is retried with a short
/// backoff. After the last attempt (or a validation error) the edits are kept for recovery: the
/// next room of the workflow opens with them as unsaved edits. The workflow is released either
/// way so it never stays locked.
pub fn spawn_persist(state: &SharedState, job: crate::collab::PersistJob) {
    let state = state.clone();
    tokio::spawn(async move {
        let workflow_id = job.workflow_id;
        let mut attempt = 1;
        loop {
            match persist_collab_definition(&state, job.clone()).await {
                Ok(Some(version)) => {
                    tracing::info!("persisted collaborative edits of {workflow_id} as v{version}");
                }
                Ok(None) => tracing::info!(
                    "skipped persisting collaborative edits of {workflow_id}: saved meanwhile"
                ),
                Err(ApiError::Database(err)) if attempt < PERSIST_ATTEMPTS => {
                    tracing::warn!(
                        "persisting collaborative edits of {workflow_id} failed (attempt {attempt}): {err}; retrying"
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(200 * u64::from(attempt))).await;
                    attempt += 1;
                    continue;
                }
                Err(err) => {
                    tracing::error!(
                        "collaborative edits of {workflow_id} were not persisted: {err}; kept for the next room"
                    );
                    state.collab.persist_failed(job);
                    return;
                }
            }
            break;
        }
        state.collab.persist_settled(workflow_id);
    });
}
