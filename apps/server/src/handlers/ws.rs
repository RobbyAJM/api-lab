use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::response::IntoResponse;
use futures::{SinkExt, StreamExt};
use rust_core::crypto::hash_token_sha256;
use rust_core::dto::{PresenceEvent, PresenceUser, PresenceUserLocation};
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;
use uuid::Uuid;

use crate::error::ApiError;
use crate::middleware::auth::verify_session_and_workspace_role;
use crate::state::SharedState;

/// How often an established workspace socket revalidates session & workspace access
/// so missed broadcast notifications can never leave a revoked session connected.
const SESSION_REVALIDATE_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Deserialize)]
pub struct WsAuthQuery {
    pub token: String,
}

/// Authenticated WebSocket session retaining both the user's presence profile
/// and the database session ID for revocation tracking.
#[derive(Clone, Debug)]
pub struct AuthenticatedWsSession {
    pub user: PresenceUser,
    pub session_id: Uuid,
}

/// Maps an access/session validation error to a WebSocket close frame.
/// - `4403`: 2FA policy required (client prompts enrollment & polls for unlock)
/// - `4401`: definitive session/access revocation (client stops reconnecting)
/// - `1011`: transient internal/database failure (client may reconnect with backoff)
pub(crate) fn ws_close_frame_for_error(err: &ApiError) -> CloseFrame {
    match err {
        ApiError::TwoFactorRequired(_) => CloseFrame {
            code: 4403,
            reason: "two_factor_required".into(),
        },
        ApiError::Unauthorized(_) | ApiError::Forbidden(_) | ApiError::NotFound(_) => CloseFrame {
            code: 4401,
            reason: "access_revoked".into(),
        },
        _ => CloseFrame {
            code: 1011,
            reason: "temporary_error".into(),
        },
    }
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    Path(workspace_id): Path<Uuid>,
    Query(query): Query<WsAuthQuery>,
    State(state): State<SharedState>,
) -> Result<impl IntoResponse, ApiError> {
    let auth_session = authenticate_ws_token(&state.pool, &query.token).await?;

    // Verify session validity, workspace membership, and 2FA policy
    let _ = verify_session_and_workspace_role(
        &state,
        workspace_id,
        auth_session.user.user_id,
        auth_session.session_id,
    )
    .await?;

    Ok(ws.on_upgrade(move |socket| handle_socket(socket, workspace_id, auth_session, state)))
}

/// Resolves a WebSocket `?token=` session token to its session ID and user, exactly like
/// the REST `Authorization: Bearer` extractor does (valid, unexpired session).
pub async fn authenticate_ws_token(
    pool: &sqlx::PgPool,
    token: &str,
) -> Result<AuthenticatedWsSession, ApiError> {
    let token_hash = hash_token_sha256(token);
    let user_row = sqlx::query!(
        r#"
        SELECT s.id AS session_id, u.id, u.name, u.email, u.avatar
        FROM sessions s
        JOIN users u ON s.user_id = u.id
        WHERE s.token_hash = $1 AND s.expires_at > NOW()
        "#,
        token_hash
    )
    .fetch_optional(pool)
    .await
    .map_err(ApiError::Database)?
    .ok_or_else(|| ApiError::Unauthorized("invalid session token".into()))?;

    Ok(AuthenticatedWsSession {
        session_id: user_row.session_id,
        user: PresenceUser {
            user_id: user_row.id,
            name: user_row.name,
            email: user_row.email,
            avatar: user_row.avatar,
            current_location: None,
        },
    })
}

async fn handle_socket(
    socket: WebSocket,
    workspace_id: Uuid,
    auth_session: AuthenticatedWsSession,
    state: SharedState,
) {
    let presence_user = auth_session.user;
    let auth_session_id = auth_session.session_id;
    let user_id = presence_user.user_id;

    let (mut sender, mut receiver) = socket.split();

    // Subscribe BEFORE running the post-upgrade check so no policy or revocation event
    // committed between handshake and subscription can be missed.
    let mut rx_sync = state.tx_ws.subscribe();
    let mut rx_presence = state.tx_presence.subscribe();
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

    // 1. Register this socket under its own connection ID (so cleanup or rollback never
    //    removes another live socket belonging to the same user) and build a deduplicated
    //    presence snapshot.
    let conn_id = Uuid::new_v4();
    let users_list = {
        let mut p = state.presence.write().await;
        let ws_users = p.entry(workspace_id).or_default();
        ws_users.insert(conn_id, presence_user.clone());
        let mut dedup = std::collections::HashMap::<Uuid, PresenceUser>::new();
        for u in ws_users.values() {
            dedup.insert(u.user_id, u.clone());
        }
        dedup.into_values().collect::<Vec<_>>()
    };

    // Recheck access after preparing the snapshot and before sending it to the client.
    if let Err(err) =
        verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await
    {
        {
            let mut p = state.presence.write().await;
            if let Some(ws_users) = p.get_mut(&workspace_id) {
                ws_users.remove(&conn_id);
                if ws_users.is_empty() {
                    p.remove(&workspace_id);
                }
            }
        }
        let _ = sender
            .send(Message::Close(Some(ws_close_frame_for_error(&err))))
            .await;
        let _ = sender.close().await;
        return;
    }

    // 2. Send initial presence_state to this client
    let init_msg = serde_json::json!({
        "type": "presence_state",
        "workspace_id": workspace_id,
        "users": users_list
    });
    if sender.send(Message::Text(init_msg.to_string().into())).await.is_ok() {
        // 3. Broadcast join to other clients
        let _ = state.tx_presence.send(PresenceEvent::Join {
            workspace_id,
            user: presence_user.clone(),
        });

        let mut revalidate = tokio::time::interval(SESSION_REVALIDATE_INTERVAL);
        revalidate.tick().await;

        // 4. Unified loop prioritizing revocations & policy updates ahead of outbound frames.
        loop {
            tokio::select! {
                biased;
                rev_res = rx_revoked.recv() => {
                    match rev_res {
                        Ok(ev) => {
                            if ev.affects(auth_session_id) {
                                let _ = sender.send(Message::Close(Some(CloseFrame {
                                    code: 4401,
                                    reason: "access_revoked".into(),
                                }))).await;
                                break;
                            }
                        }
                        Err(RecvError::Lagged(_)) => {
                            if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                                let _ = sender.send(Message::Close(Some(ws_close_frame_for_error(&err)))).await;
                                break;
                            }
                        }
                        Err(RecvError::Closed) => break,
                    }
                }
                sync_res = rx_sync.recv() => {
                    match sync_res {
                        Ok(event) => {
                            if event.workspace_id == workspace_id {
                                if event.entity == "workspace" || event.entity == "member" {
                                    if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                                        let _ = sender.send(Message::Close(Some(ws_close_frame_for_error(&err)))).await;
                                        break;
                                    }
                                }
                                if let Ok(msg_text) = serde_json::to_string(&event) {
                                    if sender.send(Message::Text(msg_text.into())).await.is_err() {
                                        break;
                                    }
                                }
                            }
                        }
                        Err(RecvError::Lagged(_)) => {
                            if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                                let _ = sender.send(Message::Close(Some(ws_close_frame_for_error(&err)))).await;
                                break;
                            }
                        }
                        Err(RecvError::Closed) => break,
                    }
                }
                _ = revalidate.tick() => {
                    if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                        let _ = sender.send(Message::Close(Some(ws_close_frame_for_error(&err)))).await;
                        break;
                    }
                }
                incoming = receiver.next() => {
                    match incoming {
                        Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                        Some(Ok(Message::Text(text))) => {
                            if let Err(err) = verify_session_and_workspace_role(&state, workspace_id, user_id, auth_session_id).await {
                                let _ = sender.send(Message::Close(Some(ws_close_frame_for_error(&err)))).await;
                                break;
                            }
                            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                                if val.get("type").and_then(|t| t.as_str()) == Some("presence_location") {
                                    let loc = val.get("location").and_then(|l| {
                                        serde_json::from_value::<PresenceUserLocation>(l.clone()).ok()
                                    });
                                    let updated_user = {
                                        let mut p = state.presence.write().await;
                                        if let Some(ws_users) = p.get_mut(&workspace_id) {
                                            if let Some(user) = ws_users.get_mut(&conn_id) {
                                                user.current_location = loc;
                                                Some(user.clone())
                                            } else {
                                                None
                                            }
                                        } else {
                                            None
                                        }
                                    };
                                    if let Some(user) = updated_user {
                                        let _ = state.tx_presence.send(PresenceEvent::Update {
                                            workspace_id,
                                            user,
                                        });
                                    }
                                }
                            }
                        }
                        Some(Ok(_)) => {}
                    }
                }
                pres_res = rx_presence.recv() => {
                    match pres_res {
                        Ok(pres) => match pres {
                            PresenceEvent::Join { workspace_id: ws_id, user } if ws_id == workspace_id => {
                                let msg = serde_json::json!({
                                    "type": "presence_join",
                                    "workspace_id": ws_id,
                                    "user": user
                                });
                                if sender.send(Message::Text(msg.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            PresenceEvent::Leave { workspace_id: ws_id, user_id: leave_uid } if ws_id == workspace_id => {
                                let msg = serde_json::json!({
                                    "type": "presence_leave",
                                    "workspace_id": ws_id,
                                    "user_id": leave_uid
                                });
                                if sender.send(Message::Text(msg.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            PresenceEvent::Update { workspace_id: ws_id, user } if ws_id == workspace_id => {
                                let msg = serde_json::json!({
                                    "type": "presence_update",
                                    "workspace_id": ws_id,
                                    "user": user
                                });
                                if sender.send(Message::Text(msg.to_string().into())).await.is_err() {
                                    break;
                                }
                            }
                            PresenceEvent::Notification { workspace_id: ws_id, notification } => {
                                // ponytail: route to target user or workspace broadcast; upgrade to dedicated user channel when rooms exceed 10k
                                let target_uid = notification.get("user_id").and_then(|u| u.as_str());
                                let is_for_user = target_uid.map_or(false, |uid| uid == user_id.to_string());
                                let is_workspace_broadcast = target_uid.is_none() && ws_id == workspace_id;

                                if is_for_user || is_workspace_broadcast {
                                    let msg = serde_json::json!({
                                        "type": "notification",
                                        "workspace_id": ws_id,
                                        "notification": notification
                                    });
                                    if sender.send(Message::Text(msg.to_string().into())).await.is_err() {
                                        break;
                                    }
                                }
                            }
                            _ => {}
                        },
                        Err(RecvError::Lagged(_)) => continue,
                        Err(RecvError::Closed) => break,
                    }
                }
            }
        }
    }

    let _ = sender.close().await;

    // Clean up only this socket's presence entry; broadcast Leave only if the user
    // has no other live socket in this workspace.
    let still_present = {
        let mut p = state.presence.write().await;
        if let Some(ws_users) = p.get_mut(&workspace_id) {
            ws_users.remove(&conn_id);
            let remaining = ws_users.values().any(|u| u.user_id == user_id);
            if ws_users.is_empty() {
                p.remove(&workspace_id);
            }
            remaining
        } else {
            false
        }
    };
    if !still_present {
        let _ = state.tx_presence.send(PresenceEvent::Leave {
            workspace_id,
            user_id,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::SessionRevocationEvent;

    #[test]
    fn close_frame_distinguishes_policy_revocation_and_transient_errors() {
        let f_2fa = ws_close_frame_for_error(&ApiError::TwoFactorRequired("need 2fa".into()));
        assert_eq!(f_2fa.code, 4403);
        assert_eq!(f_2fa.reason.as_str(), "two_factor_required");

        for err in [
            ApiError::Unauthorized("revoked".into()),
            ApiError::Forbidden("denied".into()),
            ApiError::NotFound("gone".into()),
        ] {
            let f = ws_close_frame_for_error(&err);
            assert_eq!(f.code, 4401);
            assert_eq!(f.reason.as_str(), "access_revoked");
        }

        let f_tmp = ws_close_frame_for_error(&ApiError::Internal("db timeout".into()));
        assert_eq!(f_tmp.code, 1011);
        assert_eq!(f_tmp.reason.as_str(), "temporary_error");
    }

    #[test]
    fn session_revocation_event_matches_only_deleted_session_ids() {
        let keep = Uuid::new_v4();
        let revoked_a = Uuid::new_v4();
        let revoked_b = Uuid::new_v4();
        let post_commit_new = Uuid::new_v4();

        let batch = SessionRevocationEvent::from_ids(vec![revoked_a, revoked_b]);
        assert!(!batch.affects(keep));
        assert!(batch.affects(revoked_a));
        assert!(batch.affects(revoked_b));
        assert!(!batch.affects(post_commit_new));

        let single = SessionRevocationEvent::single(revoked_a);
        assert!(!single.affects(keep));
        assert!(single.affects(revoked_a));
        assert!(!single.affects(post_commit_new));
    }
}
