//! Multiplexed WebSocket transport (`/api/ws`) for the mobile companion.
//!
//! Decouples the socket writer into a bounded channel task so a slow cellular
//! link during a PTY flood never head-of-line blocks incoming commands (`Ctrl-C`,
//! `Esc`, `term_unsub`). Only client-originated frames refresh `last_seen`, and
//! unanswered pings close half-open TCP sockets promptly.
use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use flate2::Compression;
use futures_util::SinkExt;
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::mpsc;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;

use super::remote::{
    device_id, device_valid, enqueue_command, gzip_bytes, now_ms, rpc_key, session_is_published, AuthQuery,
    RemoteCommand, RemoteShared, Shared, MAX_RESPONSES,
};

/// Binary WebSocket frame tags:
/// - `0x01`: raw PTY bytes `[0x01][u8 id_len][id utf8][pty bytes...]`
/// - `0x02`: gzip-compressed JSON text frame `[0x02][gzip bytes...]`
pub(super) const WS_BIN_PTY: u8 = 0x01;
pub(super) const WS_BIN_GZIP_JSON: u8 = 0x02;

const WS_OUTBOX_CAP: usize = 64;
const WS_WRITE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const WS_PING_EVERY: std::time::Duration = std::time::Duration::from_secs(12);
const WS_MAX_MISSED_PONGS: u8 = 2;

pub(super) fn encode_ws_pty_frame(id: &str, bytes: &[u8]) -> WsMessage {
    let id_b = id.as_bytes();
    let id_len = id_b.len().min(255);
    let mut out = Vec::with_capacity(2 + id_len + bytes.len());
    out.push(WS_BIN_PTY);
    out.push(id_len as u8);
    out.extend_from_slice(&id_b[..id_len]);
    out.extend_from_slice(bytes);
    WsMessage::Binary(Bytes::from(out))
}

fn term_event(kind: &str, id: &str) -> WsMessage {
    WsMessage::Text(serde_json::json!({ "type": kind, "id": id }).to_string().into())
}

pub(super) fn encode_ws_json_frame(json: String, use_gzip: bool) -> WsMessage {
    if use_gzip && json.len() > 2048 {
        if let Some(gz) = gzip_bytes(json.as_bytes(), Compression::fast()) {
            if gz.len() + 1 < json.len() {
                let mut out = Vec::with_capacity(1 + gz.len());
                out.push(WS_BIN_GZIP_JSON);
                out.extend_from_slice(&gz);
                return WsMessage::Binary(Bytes::from(out));
            }
        }
    }
    WsMessage::Text(json.into())
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WsClientMsg {
    Cmd {
        #[serde(default, rename = "reqId")]
        req_id: String,
        cmd: RemoteCommand,
    },
    TermSub {
        id: String,
    },
    TermUnsub,
    Presence {
        v: u8,
    },
    Ping,
}

/// Unified multiplexed WebSocket (`/api/ws`): carries snapshot deltas, binary
/// PTY frames (no base64), commands, RPC answers, and presence over a single
/// persistent connection — bypassing HTTP/1.1's 6-connection limit and per-tap
/// HTTP overhead.
pub(super) async fn ws_handler(
    State(s): Shared,
    Query(q): Query<AuthQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    let Some(dev_id) = device_id(&s, &q) else {
        return Err(StatusCode::FORBIDDEN);
    };
    let use_gzip = q.z == 1;
    let auth_t = q.t;
    let auth_d = q.d;
    Ok(ws.on_upgrade(move |socket| handle_ws(s, dev_id, auth_t, auth_d, use_gzip, socket)))
}

async fn handle_ws(
    s: Arc<RemoteShared>,
    dev_id: String,
    auth_t: String,
    auth_d: String,
    use_gzip: bool,
    socket: WebSocket,
) {
    let (mut ws_tx, mut ws_rx) = futures_util::StreamExt::split(socket);
    // Dedicated writer task with bounded queue + per-frame timeout so a slow
    // cellular socket never blocks `ws_rx` from reading Ctrl-C / commands.
    let (out_tx, mut out_rx) = mpsc::channel::<WsMessage>(WS_OUTBOX_CAP);
    let writer = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if tokio::time::timeout(WS_WRITE_TIMEOUT, ws_tx.send(msg))
                .await
                .map_or(true, |r| r.is_err())
            {
                break;
            }
        }
    });

    let mut snap_rx = s.snap_tx.subscribe();
    let mut resp_rx = s.resp_tx.subscribe();
    let mut auth_rx = s.auth_tx.subscribe();

    // Send initial full snapshot immediately on connect.
    let mut last_snap_ver = *snap_rx.borrow_and_update();
    let initial = s.snapshot.lock().unwrap().clone();
    if !initial.is_empty() {
        let msg = format!("{{\"type\":\"snap\",\"data\":{initial}}}");
        if out_tx.send(encode_ws_json_frame(msg, use_gzip)).await.is_err() {
            writer.abort();
            return;
        }
    }

    let mut term_sub: Option<(String, BroadcastStream<Vec<u8>>)> = None;
    // A terminal waiting to be (re)attached: set on `term_sub`, on a full
    // outbox and on a lagged broadcast. It attaches only once the outbox has
    // room for the reset + backlog pair, so neither frame is silently dropped
    // and the reader never blocks on a slow link.
    let mut resync: Option<String> = None;
    let mut pending_rpcs: HashSet<String> = HashSet::new();
    let mut ping_iv = tokio::time::interval(WS_PING_EVERY);
    ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    ping_iv.reset();
    let mut missed_pongs: u8 = 0;

    'conn: loop {
        let next_term = async {
            match term_sub.as_mut() {
                Some((_, rx)) => Some(rx.next().await),
                None => std::future::pending().await,
            }
        };

        tokio::select! {
            res = auth_rx.changed() => {
                let q = AuthQuery { t: auth_t.clone(), d: auth_d.clone(), ..AuthQuery::default() };
                if res.is_err() || !device_valid(&s, &q) {
                    let _ = out_tx.try_send(WsMessage::Close(None));
                    break;
                }
            }
            res = snap_rx.changed() => {
                if res.is_err() { break; }
                let ver = *snap_rx.borrow_and_update();
                let frame = {
                    let patch_guard = s.last_patch.lock().unwrap();
                    if last_snap_ver > 0 && ver == last_snap_ver.wrapping_add(1) && patch_guard.0 == ver && !patch_guard.1.is_empty() {
                        format!("{{\"type\":\"snap_patch\",\"patch\":{}}}", patch_guard.1)
                    } else {
                        drop(patch_guard);
                        let snap = s.snapshot.lock().unwrap().clone();
                        if snap.is_empty() {
                            String::new()
                        } else {
                            format!("{{\"type\":\"snap\",\"data\":{snap}}}")
                        }
                    }
                };
                last_snap_ver = ver;
                if !frame.is_empty() && out_tx.send(encode_ws_json_frame(frame, use_gzip)).await.is_err() {
                    break;
                }
            }
            res = resp_rx.changed() => {
                if res.is_err() { break; }
                let _ = resp_rx.borrow_and_update();
                if !pending_rpcs.is_empty() {
                    let mut ready: Vec<(String, String)> = Vec::new();
                    {
                        let mut map = s.responses.lock().unwrap();
                        pending_rpcs.retain(|id| {
                            if let Some((_, json)) = map.remove(&rpc_key(&dev_id, id)) {
                                ready.push((id.clone(), json));
                                false
                            } else {
                                true
                            }
                        });
                    }
                    for (id, json) in ready {
                        let id_json = serde_json::to_string(&id).unwrap_or_else(|_| "\"\"".into());
                        let msg = format!("{{\"type\":\"rpc_res\",\"id\":{id_json},\"json\":{json}}}");
                        if out_tx.send(encode_ws_json_frame(msg, use_gzip)).await.is_err() {
                            break 'conn;
                        }
                    }
                }
            }
            permits = out_tx.reserve_many(2), if resync.is_some() => {
                let Ok(mut permits) = permits else { break };
                let Some(id) = resync.take() else { continue };
                let (Some(first), Some(second)) = (permits.next(), permits.next()) else { continue };
                match crate::domains::session::tap_subscribe(&id) {
                    Some((backlog, rx)) => {
                        first.send(term_event("term_reset", &id));
                        if !backlog.is_empty() {
                            second.send(encode_ws_pty_frame(&id, &backlog));
                        }
                        term_sub = Some((id, BroadcastStream::new(rx)));
                    }
                    None => first.send(term_event("term_closed", &id)),
                }
            }
            Some(item) = next_term => {
                match item {
                    Some(Ok(bytes)) => {
                        let Some((term_id, _)) = term_sub.as_ref() else { continue };
                        match out_tx.try_send(encode_ws_pty_frame(term_id, &bytes)) {
                            Ok(()) => {}
                            // Slow link: pause the stream and resync onto a fresh
                            // ring backlog once the outbox drains, instead of
                            // blocking ws_rx or skipping mid-escape-sequence bytes.
                            Err(mpsc::error::TrySendError::Full(_)) => {
                                resync = term_sub.take().map(|(id, _)| id);
                            }
                            Err(mpsc::error::TrySendError::Closed(_)) => break,
                        }
                    }
                    // Lagged broadcast: the same resync, never a dropped socket.
                    Some(Err(_)) => resync = term_sub.take().map(|(id, _)| id),
                    None => {
                        if let Some((id, _)) = term_sub.take() {
                            let _ = out_tx.try_send(term_event("term_closed", &id));
                        }
                    }
                }
            }
            _ = ping_iv.tick() => {
                // Do NOT refresh `s.last_seen` here: only client-originated frames
                // prove the phone is alive. Close dead half-open sockets after 2 misses.
                if missed_pongs >= WS_MAX_MISSED_PONGS {
                    break;
                }
                missed_pongs = missed_pongs.saturating_add(1);
                // A full outbox is a slow link, not a dead one: skip this beat
                // (the writer's own timeout catches a stalled socket).
                if let Err(mpsc::error::TrySendError::Closed(_)) = out_tx.try_send(WsMessage::Ping(Bytes::new())) {
                    break;
                }
                // Browsers do not surface protocol pings: this is the phone's heartbeat.
                let _ = out_tx.try_send(WsMessage::Text("{\"type\":\"pong\"}".into()));
            }
            incoming = futures_util::StreamExt::next(&mut ws_rx) => {
                let txt = match incoming {
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => break,
                    Some(Ok(msg)) => {
                        missed_pongs = 0;
                        s.last_seen.store(now_ms(), std::sync::atomic::Ordering::Relaxed);
                        // tungstenite answers protocol pings itself
                        let WsMessage::Text(txt) = msg else { continue };
                        txt
                    }
                };
                let Ok(msg) = serde_json::from_str::<WsClientMsg>(&txt) else { continue };
                match msg {
                    WsClientMsg::Cmd { req_id, cmd } => {
                        let is_rpc = cmd.kind.starts_with("rpc_");
                        let rpc_id = cmd.id.clone();
                        let ack = match enqueue_command(&s, &dev_id, cmd) {
                            Ok(dup) => {
                                if is_rpc && !rpc_id.is_empty() {
                                    if pending_rpcs.len() >= MAX_RESPONSES {
                                        pending_rpcs.clear();
                                    }
                                    pending_rpcs.insert(rpc_id);
                                }
                                serde_json::json!({ "type": "cmd_ack", "reqId": req_id, "ok": true, "duplicate": dup })
                            }
                            Err((code, err)) => {
                                serde_json::json!({ "type": "cmd_ack", "reqId": req_id, "ok": false, "status": code.as_u16(), "error": err })
                            }
                        };
                        if !req_id.is_empty() && out_tx.send(WsMessage::Text(ack.to_string().into())).await.is_err() {
                            break;
                        }
                    }
                    WsClientMsg::TermSub { id } => {
                        term_sub = None;
                        if !id.is_empty() && session_is_published(&s, &id) {
                            resync = Some(id);
                        } else {
                            resync = None;
                            if out_tx.send(term_event("term_closed", &id)).await.is_err() {
                                break;
                            }
                        }
                    }
                    WsClientMsg::TermUnsub => {
                        term_sub = None;
                        resync = None;
                    }
                    WsClientMsg::Presence { v } => {
                        let mut seen = s.visible_at.lock().unwrap();
                        if v == 1 { seen.insert(dev_id.clone(), now_ms()); }
                        else { seen.remove(&dev_id); }
                    }
                    WsClientMsg::Ping => {
                        if out_tx.send(WsMessage::Text("{\"type\":\"pong\"}".into())).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
    drop(out_tx);
    let _ = writer.await;
}
