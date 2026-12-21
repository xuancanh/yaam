//! Agent Client Protocol (ACP) peer. ACP agents (`kiro-cli acp`,
//! `gemini --acp`, the Claude adapter) are plain child processes speaking
//! newline-delimited JSON-RPC 2.0 over stdio — no PTY. YAAM is the CLIENT:
//! it drives the agent (initialize → session/new → session/prompt) and also
//! answers the agent's own requests (session/request_permission). The protocol
//! is small enough that the framing lives here instead of an SDK dependency.
//!
//! Flow: `acp_start` spawns the agent and runs the handshake; every inbound
//! message the frontend cares about is forwarded as an `acp-event`
//! ({agent, kind: ready|prompt|update|permission|answered|response|error, ...}). Client
//! methods we did not advertise (fs/*, terminal/*) are auto-declined with
//! method-not-found. Child exit emits the same `session-exit` event PTY
//! sessions use, so the whole exit pipeline (watchers, status) applies as-is.

mod approval;
mod codex;
mod v2;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct AcpManager {
    sessions: Mutex<HashMap<String, AcpHandle>>,
}

type Receipt = tokio::sync::oneshot::Sender<Result<(), String>>;
#[derive(Clone)]
struct Writer(std::sync::mpsc::Sender<(String, Option<Receipt>)>);

impl Writer {
    fn send(&self, line: String) -> Result<(), String> {
        self.0
            .send((line, None))
            .map_err(|_| "agent writer closed".to_string())
    }

    fn tracked(
        &self,
        line: String,
    ) -> Result<tokio::sync::oneshot::Receiver<Result<(), String>>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.0
            .send((line, Some(tx)))
            .map_err(|_| "agent writer closed".to_string())?;
        Ok(rx)
    }
}

struct AcpHandle {
    stopped: Arc<AtomicBool>,
    connection: String,
    closing: Option<(i64, tokio::sync::oneshot::Sender<()>)>,
    child: Arc<Mutex<Child>>,
    writer: Writer,
    generation: i64,
    session_id: Option<String>,
    turn: Option<i64>,
    cancelling: bool,
    initialized: bool,
    /// Open approvals: our token -> (the agent's request id, its option ids,
    /// and for a Codex permissions request what it asked for).
    permissions: HashMap<i64, (Value, Vec<String>, Option<Value>)>,
    /// Open questions (ACP form elicitations, Codex request_user_input):
    /// our token -> (the agent's request id, from Codex).
    questions: HashMap<i64, (Value, bool)>,
    /// Requests whose reply a command awaits (rewind), by our token.
    waiters: HashMap<i64, tokio::sync::oneshot::Sender<Result<Value, Value>>>,
    resume: Option<String>,
    can_resume: bool,
    codex: Option<codex::Codex>,
    config: Option<(i64, String, String)>,
    images: bool,
    /// The agent takes `_session/steering`: a message delivered into the
    /// running turn at its next tool boundary (claude-agent-acp).
    steering: bool,
    steer: Option<Steer>,
    v2: Option<v2::Peer>,
    legacy_model: bool,
    /// Show the resumed conversation's earlier turns: the thread is empty
    /// (a past conversation was just picked), so the replay is wanted.
    history: bool,
    /// ACP `session/load` replays history before it answers; held until then.
    replay: Vec<Value>,
    /// The thread's working directory, for requests that need it (fork).
    cwd: String,
    /// Asked the agent to predict the next prompt.
    suggestions: bool,
}

/// Updates kept from one history replay; older ones are dropped.
const MAX_REPLAY: usize = 20_000;

/// ids reserved for the handshake; user requests start above them
const ID_INITIALIZE: i64 = 0;
const ID_NEW_SESSION: i64 = 1;
/// Codex model/list, and the ACP v1 retry after a rejected v2 initialize
const ID_MODELS: i64 = -1;
const ID_V1_INITIALIZE: i64 = -2;
/// Codex skills/list, for the `/` menu
const ID_SKILLS: i64 = -3;
// Opaque tokens never alias a previous child's JSON-RPC ids, even across windows.
static NEXT_TOKEN: AtomicI64 = AtomicI64::new(2);
fn token() -> i64 {
    NEXT_TOKEN.fetch_add(1, Ordering::Relaxed)
}

fn rpc(method: &str, id: Option<i64>, params: serde_json::Value) -> String {
    let mut v = serde_json::json!({ "jsonrpc": "2.0", "method": method, "params": params });
    if let Some(id) = id {
        v["id"] = serde_json::json!(id);
    }
    v.to_string()
}

/// Extensions YAAM renders. `asyncTasks` makes Claude Code report its
/// background shells and tasks so the session rail can list and stop them;
/// `sessionFailure` sends failures as structured notices, `recommendedValue`
/// marks the recommended model and effort, `sessionIndex` adds row details
/// (worktree, archived, model) to the past-conversation list. OpenCode sends
/// its subagents as child sessions when asked. `suggestions` asks Claude to
/// predict the next prompt (one small request per turn).
fn client_capabilities(suggestions: bool) -> Value {
    let mut caps = json!({"elicitation":{"form":{}},"_meta":{
        "jetbrains":{"air":{"version":1,"capabilities":["asyncTasks","backgroundSubagents","sessionRewind","sessionFailure","recommendedValue","sessionIndex"]}},
        "opencode/child-session-updates":true}});
    if suggestions {
        caps["session"] = json!({"promptSuggestions":{}});
    }
    caps
}

/// Account and agent-specific messages outside `session/update`, as the
/// session updates the UI renders: Claude's plan quota, Kiro's context meter,
/// commands, compaction and MCP sign-in links.
fn extension_update(method: &str, p: &Value) -> Option<Value> {
    Some(match method {
        "quota/status_update" => {
            let meters: Vec<Value> = p["pools"].as_array().into_iter().flatten()
                .filter(|pool| pool["state"] != "exhausted" || pool["poolId"] == "plan")
                .flat_map(|pool| pool["meters"].as_array().cloned().unwrap_or_default())
                .take(8)
                .map(|m| {
                    let mut meter = json!({"meterId":m["meterId"],"label":m["label"],"status":m["status"]});
                    if m["usedPercent"].is_number() {
                        meter["usedPercent"] = m["usedPercent"].clone();
                    }
                    if m["resetsAt"].is_string() {
                        meter["resetsAt"] = m["resetsAt"].clone();
                    }
                    meter
                })
                .collect();
            json!({"sessionUpdate":"quota_update","meters":meters})
        }
        // OpenCode's subagents, when the client opts in to child sessions.
        "opencode/session/child_update" | "_opencode/session/child_update" => {
            let child = p["childSessionId"].as_str().filter(|c| !c.is_empty() && c.len() <= 512)?;
            let parent = p["parentSessionId"].as_str().filter(|s| *s != p["rootSessionId"].as_str().unwrap_or_default());
            let mut out = json!({"sessionUpdate":"child_session","childId":child,"parentId":parent,"source":"opencode"});
            if let Some(title) = p["title"].as_str().filter(|t| !t.is_empty()) {
                out["name"] = json!(title.chars().take(120).collect::<String>());
            }
            match p["type"].as_str()? {
                "update" => out["update"] = p["update"].clone(),
                "status" => {
                    out["status"] = json!(match p["status"].as_str()? { "created" => "pending", other => other });
                    if let Some(message) = p["error"]["message"].as_str() {
                        out["report"] = json!(message.chars().take(2000).collect::<String>());
                    }
                }
                _ => return None,
            }
            out
        }
        "_kiro.dev/metadata" => {
            let pct = p["contextUsagePercentage"].as_f64()?;
            json!({"sessionUpdate":"usage_update","used":(pct * 10.0).round() as i64,"size":1000})
        }
        "_kiro.dev/commands/available" => {
            json!({"sessionUpdate":"available_commands_update","availableCommands":p["commands"].as_array().cloned().unwrap_or_default()})
        }
        "_kiro.dev/compaction/status" => {
            let done = matches!(p["status"].as_str(), Some("completed" | "complete" | "done" | "finished"));
            json!({"sessionUpdate":"compaction_update","compactionId":"kiro","status":if done {"completed"} else {"in_progress"},"summary":p["summary"]})
        }
        "_kiro.dev/mcp/oauth_request" => {
            let url = p["url"].as_str().or(p["authorizationUrl"].as_str())?;
            json!({"sessionUpdate":"notice","severity":"warning","title":format!("{} needs you to sign in", p["serverName"].as_str().or(p["server"].as_str()).unwrap_or("An MCP server")),
                "description":url,"url":url})
        }
        _ => return None,
    })
}

/// Claude's structured session failure (`sessionFailure`) as a notice that
/// says what went wrong and what would recover it.
fn failure_notice(update: &Value) -> Option<Value> {
    if update["sessionUpdate"] != "session_info_update" {
        return None;
    }
    let f = &update["_meta"]["jetbrains"]["air"]["sessionFailure"];
    let title = f["title"].as_str().filter(|t| !t.is_empty())?;
    let detail = [f["details"].as_str(), f["reason"].as_str()].into_iter().flatten().collect::<Vec<_>>().join("\n");
    let severity = if matches!(f["severity"].as_str(), Some("info" | "advisory")) { "info" } else { "warning" };
    let actions: Vec<Value> = f["actions"].as_array().into_iter().flatten().filter(|a| a.is_string()).take(4).cloned().collect();
    Some(json!({"sessionUpdate":"notice","severity":severity,"title":title.chars().take(300).collect::<String>(),
        "description":detail.chars().take(2000).collect::<String>(),"actions":actions}))
}

fn initialize_line(suggestions: bool) -> String {
    let info = json!({"name":"yaam","version":env!("CARGO_PKG_VERSION")});
    rpc(
        "initialize",
        Some(ID_INITIALIZE),
        json!({"protocolVersion":2,
        "capabilities":client_capabilities(suggestions), "info":info, "clientCapabilities":client_capabilities(suggestions), "clientInfo":info}),
    )
}

fn v1_initialize(suggestions: bool) -> String {
    // no fs/terminal capabilities: the agent must fall back to its own file
    // and process access, so nothing needs implementing client-side yet
    rpc(
        "initialize",
        Some(ID_V1_INITIALIZE),
        serde_json::json!({
            "protocolVersion": 1,
            "clientCapabilities": client_capabilities(suggestions),
            "clientInfo": { "name": "yaam", "version": env!("CARGO_PKG_VERSION") }
        }),
    )
}

fn new_session_line(cwd: &str, servers: &[Value]) -> String {
    rpc(
        "session/new",
        Some(ID_NEW_SESSION),
        serde_json::json!({ "cwd": cwd, "mcpServers": servers }),
    )
}

fn reconnect_method(caps: &Value) -> Option<&'static str> {
    if caps["sessionCapabilities"]["resume"].is_object() {
        Some("session/resume")
    } else if caps["loadSession"] == true {
        Some("session/load")
    } else {
        None
    }
}

fn settings(result: &Value) -> Value {
    json!({"configOptions":result["configOptions"],"models":result["models"],"modes":result["modes"]})
}

/// What one inbound line means to the peer.
enum Inbound {
    /// agent → client request (has method + id)
    Request {
        id: serde_json::Value,
        method: String,
        params: serde_json::Value,
    },
    /// agent notification (method, no id)
    Notification {
        method: String,
        params: serde_json::Value,
    },
    /// response to one of our requests
    Response {
        id: i64,
        result: Option<serde_json::Value>,
        error: Option<serde_json::Value>,
    },
    Ignored,
}

fn classify(v: &serde_json::Value) -> Inbound {
    let method = v.get("method").and_then(|m| m.as_str());
    let id = v.get("id");
    match (method, id) {
        (Some(m), Some(id)) => Inbound::Request {
            id: id.clone(),
            method: m.to_string(),
            params: v.get("params").cloned().unwrap_or(serde_json::Value::Null),
        },
        (Some(m), None) => Inbound::Notification {
            method: m.to_string(),
            params: v.get("params").cloned().unwrap_or(serde_json::Value::Null),
        },
        (None, Some(id)) => match id.as_i64() {
            Some(id) => Inbound::Response {
                id,
                result: v.get("result").cloned(),
                error: v.get("error").cloned(),
            },
            None => Inbound::Ignored,
        },
        _ => Inbound::Ignored,
    }
}

// A workspace changes GUI event owners at an ordered marker. Both windows
// must see the same last delta before the outgoing window takes its snapshot.
static EVENT_ORDER: Mutex<()> = Mutex::new(());

#[tauri::command]
pub fn acp_window_boundary(
    window: tauri::WebviewWindow,
    workspace: String,
    closing: bool,
) -> Result<(), String> {
    if workspace.is_empty() || workspace.len() > 128 || window.label() != format!("ws-{workspace}")
    {
        return Err("Invalid workspace window".into());
    }
    let _order = EVENT_ORDER.lock().unwrap_or_else(|e| e.into_inner());
    window
        .emit(
            "acp-event",
            json!({"kind":"window","agent":"","workspace":workspace,"closing":closing}),
        )
        .map_err(|e| e.to_string())
}

// A rejected request can include an API key, a signed URL and a raw response.
// Normalize it before broadcasting to any webview, including detached windows.
fn filter_agent_error(payload: &mut Value) {
    let Some(error) = payload.get("error").filter(|e| !e.is_null()) else {
        return;
    };
    let info = &error["codexErrorInfo"];
    let auth = error["code"] == -32000
        || error["code"] == 401
        || error["code"] == "invalid_api_key"
        || error["status"] == 401
        || info == "unauthorized"
        || info["httpConnectionFailed"]["httpStatusCode"] == 401
        || info["responseStreamConnectionFailed"]["httpStatusCode"] == 401;
    let message = error["message"]
        .as_str()
        .or_else(|| error.as_str())
        .unwrap_or("");
    let lower = message.to_ascii_lowercase();
    let auth = auth
        || [
            "401 unauthorized",
            "http 401",
            "invalid api key",
            "incorrect api key",
            "authentication required",
            "token has expired",
            "token expired",
            "invalid_api_key",
        ]
        .iter()
        .any(|term| lower.contains(term));
    let sensitive = [
        "authorization:",
        "bearer ",
        "api_key=",
        "access_token=",
        "x-api-key:",
        "refresh_token=",
    ]
    .iter()
    .any(|term| lower.contains(term));
    payload["error"] = if auth {
        json!({"code": -32000, "message": "Sign-in required. Check the agent account or credentials on desktop."})
    } else if sensitive {
        json!({"message":"Request failed. Potentially sensitive provider details were hidden."})
    } else {
        // Arbitrary error data can contain the entire HTTP exchange.
        json!({"code":error["code"].as_i64(),"message":message.chars().take(2048).collect::<String>()})
    };
    // ACP v2 can include the same error twice in an idle notification.
    if let Some(result) = payload.get_mut("result").and_then(Value::as_object_mut) {
        result.remove("error");
    }
}

fn emit_event(app: &AppHandle, agent: &str, connection: &str, mut payload: serde_json::Value) {
    filter_agent_error(&mut payload);
    payload["connection"] = json!(connection);
    payload["agent"] = serde_json::json!(agent);
    let _order = EVENT_ORDER.lock().unwrap_or_else(|e| e.into_inner());
    let _ = app.emit("acp-event", payload);
}

#[allow(clippy::too_many_lines)]
fn reader_loop(
    app: AppHandle,
    agent: String,
    stdout: std::process::ChildStdout,
    generation: i64,
    cwd: String,
    mut servers: Vec<Value>,
    approval: Option<String>,
) {
    let emit = |connection: &str, payload: Value| emit_event(&app, &agent, connection, payload);
    let mgr = app.state::<AcpManager>();
    let mut fallback = false;
    // Permission requests re-sent while a v2 session resumes. They become
    // actionable only after the provider confirms the root session.
    let mut deferred = Vec::new();
    let mut approval_inputs = approval::Inputs::default();
    // Some peers advertise commands during session/load, before the session
    // ID is confirmed. Retain only the latest command list, never replay chat.
    let mut early_commands: Option<Value> = None;
    for line in BufReader::new(stdout).lines() {
        let Ok(line) = line else { break };
        let Ok(v) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Ok(mut sessions) = mgr.sessions.lock() else {
            break;
        };
        let Some(handle) = sessions
            .get_mut(&agent)
            .filter(|h| h.generation == generation)
        else {
            break;
        };
        let writer = &handle.writer;
        let mut incoming = classify(&v);
        if let Some((request, _)) = &handle.closing {
            if matches!(&incoming, Inbound::Response { id, .. } if id == request) {
                if let Some((_, tx)) = handle.closing.take() {
                    let _ = tx.send(());
                }
                break;
            }
            continue;
        }
        if let Inbound::Response { id, result, error } = &incoming {
            if handle.steer.as_ref().is_some_and(|s| s.id == *id) {
                let pending = handle.steer.take().unwrap();
                let accepted = pending.validate(result.as_ref(), error.as_ref());
                if accepted.is_ok() {
                    emit(
                        &handle.connection,
                        json!({"kind":"steered","id":handle.turn,"text":pending.text}),
                    );
                }
                let _ = pending.receipt.send(accepted);
                continue;
            }
        }
        // Retry only a rejected initialization, never a session or a prompt.
        if handle.codex.is_none() && !handle.initialized {
            match &mut incoming {
                Inbound::Response {
                    id: ID_INITIALIZE,
                    error: Some(e),
                    ..
                } if !fallback && e["code"] == -32602 => {
                    fallback = true;
                    let _ = writer.send(v1_initialize(handle.suggestions));
                    continue;
                }
                Inbound::Response {
                    id: ID_INITIALIZE, ..
                } if fallback => continue,
                Inbound::Response { id, .. } if *id == ID_V1_INITIALIZE && fallback => {
                    *id = ID_INITIALIZE
                }
                _ => {}
            }
        }
        if let Inbound::Response { id, result, error } = &incoming {
            if let Some(waiter) = handle.waiters.remove(id) {
                let _ = waiter.send(match error {
                    Some(e) => Err(e.clone()),
                    None => Ok(result.clone().unwrap_or_default()),
                });
                continue;
            }
        }
        // Duplicated handshake replies must never create or replace a live thread.
        match &incoming {
            Inbound::Response {
                id: ID_INITIALIZE, ..
            } if handle.initialized => continue,
            Inbound::Response {
                id: ID_INITIALIZE, ..
            } => handle.initialized = true,
            Inbound::Response {
                id: ID_NEW_SESSION, ..
            } if !handle.initialized || handle.session_id.is_some() => continue,
            _ => {}
        }
        if let Some(peer) = handle.codex.as_mut() {
            let sid = handle.session_id.as_deref().unwrap_or_default();
            incoming = match incoming {
                Inbound::Response {
                    id: ID_INITIALIZE,
                    error: None,
                    ..
                } => {
                    let _ = writer.send(rpc("initialized", None, json!({})));
                    let _ = writer.send(rpc("model/list", Some(ID_MODELS), json!({})));
                    let _ = writer.send(codex::skills_request(ID_SKILLS, &cwd));
                    let _ = writer.send(codex::thread(&cwd, handle.resume.as_deref(), approval.as_deref()));
                    handle.can_resume = handle.resume.is_some();
                    continue;
                }
                Inbound::Response {
                    id: ID_MODELS,
                    result,
                    ..
                } => {
                    peer.set_models(&result.unwrap_or_default());
                    if !sid.is_empty() {
                        emit(
                            &handle.connection,
                            json!({"kind":"config","params":peer.config()}),
                        );
                    }
                    continue;
                }
                Inbound::Response { id: ID_SKILLS, result, .. } => {
                    peer.set_skills(&result.unwrap_or_default());
                    if !sid.is_empty() {
                        emit(
                            &handle.connection,
                            json!({"kind":"update","params":{"sessionId":sid,"update":peer.commands()}}),
                        );
                    }
                    continue;
                }
                Inbound::Response {
                    id: ID_NEW_SESSION,
                    result: Some(r),
                    error: None,
                } => {
                    peer.model = r["model"].as_str().map(str::to_owned);
                    peer.effort = r["reasoningEffort"].as_str().map(str::to_owned);
                    let mut result = peer.config();
                    result["sessionId"] = r["thread"]["id"].clone();
                    Inbound::Response {
                        id: ID_NEW_SESSION,
                        result: Some(result),
                        error: None,
                    }
                }
                // turn/start only acknowledges receipt; turn/completed ends it
                Inbound::Response {
                    id,
                    result: Some(r),
                    error: None,
                } if handle.turn == Some(id) => {
                    peer.turn = r["turn"]["id"].as_str().map(str::to_owned);
                    continue;
                }
                // Goal progress arrives between turns too.
                Inbound::Notification { method, params }
                    if (method == "thread/goal/updated" || method == "thread/goal/cleared") && params["threadId"] == sid =>
                {
                    let goal = if method == "thread/goal/cleared" { Value::Null } else { params["goal"].clone() };
                    emit(&handle.connection, json!({"kind":"update","params":{"sessionId":sid,"update":{"sessionUpdate":"goal_update","goal":goal}}}));
                    continue;
                }
                // An approval or question settled without us (auto-review, interrupt).
                Inbound::Notification { method, params } if method == "serverRequest/resolved" => {
                    let native = &params["requestId"];
                    let mut gone: Vec<i64> = handle.permissions.iter().filter(|(_, p)| p.0 == *native).map(|(k, _)| *k).collect();
                    gone.extend(handle.questions.iter().filter(|(_, (n, _))| n == native).map(|(k, _)| *k));
                    for request in gone {
                        handle.permissions.remove(&request);
                        handle.questions.remove(&request);
                        emit(&handle.connection, json!({"kind":"answered","requestId":request,"resolved":true}));
                    }
                    continue;
                }
                Inbound::Notification { method, params } => {
                    // A turn Codex starts on its own (an active goal) becomes a
                    // tracked turn, so its work shows and its end is reported.
                    if method == "turn/started" && handle.turn.is_none() && params["threadId"] == sid {
                        let id = token();
                        handle.turn = Some(id);
                        emit(&handle.connection, json!({"kind":"activity","id":id,"text":"Working toward the goal"}));
                    }
                    peer.notification(&method, &params, sid, handle.turn)
                }
                Inbound::Request { id, method, mut params } if method == "item/tool/requestUserInput"
                    && (params["threadId"] == sid || params["threadId"].as_str().is_some_and(|t| peer.children.contains_key(t))) =>
                {
                    if let Some(name) = params["threadId"].as_str().filter(|t| *t != sid).and_then(|t| peer.child_name(t)) {
                        params["_child"] = json!({"id":params["threadId"],"name":name});
                    }
                    let request = token();
                    handle.questions.insert(request, (id, true));
                    emit(&handle.connection, json!({"kind":"question","requestId":request,"source":"codex","params":params}));
                    continue;
                }
                // An MCP server asks you something: a form, or a page to open (sign-in).
                Inbound::Request { id, method, params } if method == "mcpServer/elicitation/request"
                    && (params["threadId"] == sid || params["threadId"].as_str().is_some_and(|t| peer.children.contains_key(t))) =>
                {
                    let Some((source, mut question)) = codex::elicitation(&params) else {
                        let _ = writer.send(json!({"jsonrpc":"2.0","id":id,"result":{"action":"decline","content":null}}).to_string());
                        continue;
                    };
                    if let Some(name) = params["threadId"].as_str().filter(|t| *t != sid).and_then(|t| peer.child_name(t)) {
                        question["_child"] = json!({"id":params["threadId"],"name":name});
                    }
                    let request = token();
                    handle.questions.insert(request, (id, false));
                    emit(&handle.connection, json!({"kind":"question","requestId":request,"source":source,"params":question}));
                    continue;
                }
                Inbound::Request { id, method, params } => {
                    // The root's approvals belong to its running turn; a
                    // subagent's to whatever its thread is doing.
                    let current = match params["threadId"].as_str() {
                        Some(t) if t == sid => handle.turn.is_some() && peer.turn.as_deref() == params["turnId"].as_str(),
                        Some(t) => peer.children.contains_key(t),
                        None => false,
                    };
                    match peer.approval(&method, &params, sid).filter(|_| current) {
                        Some(approval) => Inbound::Request {
                            id,
                            method: "session/request_permission".into(),
                            params: approval,
                        },
                        None => {
                            let _ = writer.send(json!({"id":id,"error":{"code":-32601,"message":"Unsupported Codex request"}}).to_string());
                            emit(
                                &handle.connection,
                                json!({"kind":"warning","error":{"message":format!("Unsupported request: {method}")}}),
                            );
                            continue;
                        }
                    }
                }
                other => other,
            };
        }
        if let Some(peer) = handle.v2.as_mut() {
            if let Inbound::Notification { method, params } = &incoming {
                let sid = handle.session_id.as_deref().or(handle.resume.as_deref());
                if let Some(sid) = sid.filter(|_| method == "session/update") {
                    if let Some(updates) = peer.child(sid, params) {
                        for update in updates {
                            if handle.session_id.is_some() {
                                emit(&handle.connection, json!({"kind":"update","params":update}));
                            } else if peer.buffered.len() < 128 {
                                peer.buffered.push(update);
                            }
                        }
                        continue;
                    }
                    if params["sessionId"].as_str() != Some(sid) {
                        continue;
                    }
                    // Live output can precede the resume response. Keep only
                    // bounded display updates until the session is confirmed.
                    if handle.session_id.is_none()
                        && peer.buffered.len() < 128
                        && line.len() <= 32768
                        && matches!(
                            params["update"]["sessionUpdate"].as_str(),
                            Some(
                                "tool_call_update"
                                    | "agent_message"
                                    | "agent_message_chunk"
                                    | "usage_update"
                            )
                        )
                    {
                        peer.buffered.push(params.clone());
                        continue;
                    }
                }
            }
            incoming = match incoming {
                Inbound::Response { id, result, error } if handle.turn == Some(id) => {
                    peer.accepted(id, result, error)
                }
                Inbound::Notification { method, params }
                    if method == "session/update"
                        && params["update"]["sessionUpdate"] == "state_update" =>
                {
                    if handle.session_id.is_none() {
                        peer.initial = Some(params);
                        continue;
                    }
                    if params["sessionId"].as_str() != handle.session_id.as_deref() {
                        continue;
                    }
                    let state = &params["update"];
                    // Background shells, tool calls and subagents still running.
                    if let Some(items) = state.get("background").filter(|b| b.is_array()) {
                        // v2 stops a listed terminal or tool call (`terminal/cancel`,
                        // `tool_call/cancel`) and a subagent (`session/cancel`).
                        let items: Vec<Value> = items.as_array().into_iter().flatten().map(|item| {
                            let mut item = item.clone();
                            if matches!(item["type"].as_str(), Some("terminal" | "tool_call" | "subagent")) {
                                item["cancel"] = json!(true);
                            }
                            item
                        }).collect();
                        emit(&handle.connection, json!({"kind":"update","params":{"sessionId":params["sessionId"],
                            "update":{"sessionUpdate":"background_update","background":items}}}));
                    }
                    // ACP v2 can resume an active turn without a local prompt.
                    if handle.turn.is_none() && v2::active(state) {
                        let id = token();
                        handle.turn = Some(id);
                        emit(&handle.connection, json!({"kind":"activity","id":id}));
                    }
                    let Some(id) = handle.turn else { continue };
                    peer.activity(id, state)
                }
                Inbound::Request {
                    id,
                    method,
                    mut params,
                } if method == "session/request_permission" => {
                    if !handle
                        .session_id
                        .as_deref()
                        .or(handle.resume.as_deref())
                        .is_some_and(|sid| peer.address_permission(sid, &mut params))
                        || (handle.session_id.is_none()
                            && (deferred.len() >= 16 || line.len() > 65536))
                        || !v2::permission(&mut params)
                    {
                        let _ = writer.send(cancel_decision(&id, false));
                        continue;
                    }
                    Inbound::Request { id, method, params }
                }
                Inbound::Notification { method, params } if method == "$/cancel_request"
                    && handle.questions.values().any(|(native, _)| *native == params["id"]) =>
                {
                    let gone: Vec<i64> = handle.questions.iter().filter(|(_, (n, _))| *n == params["id"]).map(|(k, _)| *k).collect();
                    for request in gone {
                        handle.questions.remove(&request);
                        emit(&handle.connection, json!({"kind":"answered","requestId":request}));
                    }
                    continue;
                }
                Inbound::Notification { method, params } if method == "$/cancel_request" => {
                    let expired = handle
                        .permissions
                        .iter()
                        .find(|(_, (native, ..))| *native == params["id"])
                        .map(|(n, _)| *n);
                    if let Some(request) = expired {
                        handle.permissions.remove(&request);
                        deferred.retain(|(key, _)| *key != request);
                        let _ = writer.send(cancel_decision(&params["id"], false));
                        emit(
                            &handle.connection,
                            json!({"kind":"answered","requestId":request}),
                        );
                    }
                    continue;
                }
                other => other,
            };
        }
        match incoming {
            Inbound::Response {
                id: ID_INITIALIZE,
                result,
                error,
            } => {
                let fail = |message: Value| {
                    emit(
                        &handle.connection,
                        json!({"kind":"error","stage":"initialize","error":message}),
                    )
                };
                if let Some(err) = error {
                    fail(err);
                    break;
                }
                let result = result.unwrap_or_default();
                let caps = match result["protocolVersion"].as_i64() {
                    Some(1) => result["agentCapabilities"].clone(),
                    Some(2) => match v2::capabilities(&result, &mut servers) {
                        Ok(caps) => caps,
                        Err(message) => {
                            fail(json!({"message":message}));
                            break;
                        }
                    },
                    _ => {
                        fail(json!({"message":"This agent did not negotiate ACP v1 or v2."}));
                        break;
                    }
                };
                if servers.iter().any(|s| s["type"] == "http")
                    && caps["mcpCapabilities"]["http"] != true
                {
                    emit(
                        &handle.connection,
                        json!({"kind":"error","stage":"MCP","error":{"message":"This agent does not support HTTP MCP servers. Deselect them and restart."}}),
                    );
                    break;
                }
                if result["protocolVersion"] == 2 {
                    handle.v2 = Some(v2::Peer::default());
                }
                handle.images = caps["promptCapabilities"]["image"] == true;
                handle.steering = result["_meta"]["steering"]["supported"] == true;
                let mut method = reconnect_method(&caps);
                handle.can_resume = method.is_some();
                // Only `session/load` replays history; `session/resume` skips it.
                if handle.history && caps["loadSession"] == true {
                    method = Some("session/load");
                }
                let line = match (&handle.resume, method) {
                    (None, _) => new_session_line(&cwd, &servers),
                    (Some(id), Some(method)) => rpc(
                        method,
                        Some(ID_NEW_SESSION),
                        json!({"sessionId":id,"cwd":cwd,"mcpServers":servers}),
                    ),
                    (Some(_), None) => {
                        emit(
                            &handle.connection,
                            json!({"kind":"error","stage":"resume","error":{"message":"This agent no longer supports resume. Start fresh to continue."}}),
                        );
                        break;
                    }
                };
                let _ = writer.send(line);
            }
            Inbound::Response {
                id: ID_NEW_SESSION,
                result,
                error,
            } => {
                let stage = if handle.resume.is_some() {
                    "resume"
                } else {
                    "start"
                };
                if let Some(err) = error {
                    emit(
                        &handle.connection,
                        json!({"kind":"error","stage":stage,"error":err}),
                    );
                    break;
                }
                let result = result.unwrap_or_default();
                let sid = result["sessionId"]
                    .as_str()
                    .or(handle.resume.as_deref())
                    .unwrap_or("")
                    .to_string();
                if sid.trim().is_empty() || handle.resume.as_ref().is_some_and(|old| old != &sid) {
                    emit(
                        &handle.connection,
                        json!({"kind":"error","stage":stage,"error":{"message":"Missing or mismatched session ID."}}),
                    );
                    break;
                }
                handle.session_id = Some(sid.clone());
                handle.legacy_model = result["models"].is_object()
                    && !result["configOptions"]
                        .as_array()
                        .is_some_and(|opts| opts.iter().any(|o| o["category"] == "model"));
                let protocol = if handle.codex.is_some() {
                    "Codex"
                } else if handle.v2.is_some() {
                    "ACP v2"
                } else {
                    "ACP v1"
                };
                let images = handle.images || handle.codex.as_ref().is_some_and(|p| p.images());
                let steering = handle.steering || handle.codex.is_some();
                let mcp: Vec<_> = servers.iter().filter_map(|s| s["name"].as_str()).collect();
                if std::mem::take(&mut handle.history) {
                    let replay: Vec<Value> = if handle.codex.is_some() {
                        codex::history(&result).into_iter().rev().take(MAX_REPLAY).rev()
                            .map(|update| json!({"sessionId":sid,"update":update})).collect()
                    } else {
                        std::mem::take(&mut handle.replay)
                    };
                    for params in replay {
                        emit(&handle.connection, json!({"kind":"update","params":params,"replay":true}));
                    }
                }
                emit(
                    &handle.connection,
                    json!({"kind":"ready","protocol":protocol,"sessionId":sid,
                        "resumed":handle.resume.is_some(),"canResume":handle.can_resume,
                        "params":settings(&result),"mcp":mcp,"images":images,"steering":steering}),
                );
                if let Some(peer) = handle.codex.as_ref() {
                    emit(
                        &handle.connection,
                        json!({"kind":"update","params":{"sessionId":sid,"update":peer.commands()}}),
                    );
                }
                if let Some(peer) = handle.v2.as_mut() {
                    if result["availableCommands"].is_array() {
                        emit(
                            &handle.connection,
                            json!({"kind":"update","params":{"sessionId":sid,"update":{"sessionUpdate":"available_commands_update","availableCommands":result["availableCommands"]}}}),
                        );
                    }
                    if let Some(initial) = peer
                        .initial
                        .take()
                        .filter(|p| p["sessionId"] == sid && v2::active(&p["update"]))
                    {
                        let id = token();
                        handle.turn = Some(id);
                        peer.activity(id, &initial["update"]);
                        emit(&handle.connection, json!({"kind":"activity","id":id}));
                    }
                    for update in peer.buffered.drain(..) {
                        emit(&handle.connection, json!({"kind":"update","params":update}));
                    }
                    for (request, params) in deferred.drain(..) {
                        emit(
                            &handle.connection,
                            json!({"kind":"permission","requestId":request,"params":params}),
                        );
                    }
                } else if let Some(params) = early_commands.take().filter(|p| p["sessionId"] == sid)
                {
                    emit(&handle.connection, json!({"kind":"update","params":params}));
                }
            }
            Inbound::Response { id, result, error } => {
                if handle.config.as_ref().is_some_and(|(key, _, _)| *key == id) {
                    let (_, option, model) = handle.config.take().unwrap();
                    emit(
                        &handle.connection,
                        json!({"kind":"config","params":settings(&result.unwrap_or_default()),"option":option,"text":model,"error":error}),
                    );
                } else if handle.turn == Some(id) {
                    if let Some(pending) = handle.steer.take() {
                        let _ = pending
                            .receipt
                            .send(Err("Turn ended before steering was confirmed.".into()));
                    }
                    approval_inputs = approval::Inputs::default();
                    handle.turn = None;
                    handle.cancelling = false;
                    let retain = handle.v2.is_some() && !handle.permissions.is_empty();
                    if !retain {
                        handle.permissions.clear();
                    }
                    emit(
                        &handle.connection,
                        json!({"kind":"response","id":id,"result":result,"error":error,"retainPermissions":retain}),
                    );
                }
            }
            Inbound::Request {
                id,
                method,
                mut params,
            } => {
                let sid = handle.session_id.as_deref().or(handle.resume.as_deref());
                if method == "elicitation/create" && params["mode"] == "form" && handle.session_id.is_some()
                    && (params["sessionId"].as_str() == sid || params["requestId"].is_number() || params["requestId"].is_string())
                {
                    let request = token();
                    handle.questions.insert(request, (id, false));
                    emit(&handle.connection, json!({"kind":"question","requestId":request,"source":"acp","params":params}));
                    continue;
                }
                let addressed = method == "session/request_permission"
                    && (handle.session_id.is_some() || handle.v2.is_some())
                    && sid.is_some()
                    && params["sessionId"].as_str() == sid;
                if !addressed {
                    // capabilities we did not advertise: decline politely
                    let _ = writer.send(
                        json!({
                            "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32601, "message": format!("client method not supported: {method}") }
                        })
                        .to_string(),
                    );
                    continue;
                }
                if handle
                    .permissions
                    .values()
                    .any(|(existing, ..)| existing == &id)
                {
                    continue;
                }
                if handle.cancelling {
                    let _ = handle
                        .writer
                        .send(cancel_decision(&id, handle.codex.is_some()));
                    continue;
                }
                if let Some(tool) = params.get_mut("toolCall") {
                    approval_inputs.enrich(tool);
                }
                let grant = params.as_object_mut().and_then(|o| o.remove("_grant"));
                let request = token();
                let options = params["options"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|o| o["optionId"].as_str().map(str::to_owned))
                    .collect();
                handle.permissions.insert(request, (id, options, grant));
                if handle.session_id.is_none() {
                    deferred.push((request, params));
                } else {
                    emit(
                        &handle.connection,
                        json!({"kind":"permission","requestId":request,"params":params}),
                    );
                }
            }
            Inbound::Notification { method, params } => {
                if method != "session/update" {
                    if let (Some(sid), Some(update)) = (handle.session_id.as_deref(), extension_update(&method, &params)) {
                        emit(&handle.connection, json!({"kind":"update","params":{"sessionId":sid,"update":update}}));
                    }
                } else if handle.session_id.is_none() {
                    if params["update"]["sessionUpdate"] == "available_commands_update" {
                        early_commands = Some(params);
                    } else if handle.history
                        && handle.resume.is_some()
                        && params["sessionId"].as_str() == handle.resume.as_deref()
                        && handle.replay.len() < MAX_REPLAY
                    {
                        handle.replay.push(params);
                    }
                } else if params["sessionId"].as_str() == handle.session_id.as_deref() {
                    if handle.turn.is_some() && handle.v2.is_none() && handle.codex.is_none() {
                        approval_inputs.update(&params["update"]);
                    }
                    if let Some(notice) = failure_notice(&params["update"]) {
                        emit(&handle.connection, json!({"kind":"update","params":{"sessionId":params["sessionId"],"update":notice}}));
                    }
                    emit(&handle.connection, json!({"kind":"update","params":params}));
                }
            }
            Inbound::Ignored => {}
        }
    }
    // A failed negotiation or closed stdout leaves no usable protocol. Stop
    // only this child, never the replacement of a rapidly restarted pane.
    if let Ok(sessions) = mgr.sessions.lock() {
        if let Some(handle) = sessions.get(&agent).filter(|h| h.generation == generation) {
            stop_process(&handle.child);
        }
    };
}

// A shell tool can keep running and writing after a stuck peer is stopped.
// Only signal the group created at launch while its leader is still ours.
// The reaper uses the same mutex, so the PID cannot be reused in between.
fn stop_process(process: &Mutex<Child>) {
    let Ok(mut child) = process.lock() else {
        return;
    };
    #[cfg(unix)]
    if matches!(child.try_wait(), Ok(None)) {
        let pid = child.id() as libc::pid_t;
        if pid > 1 && unsafe { libc::kill(-pid, libc::SIGKILL) } == 0 {
            return;
        }
    }
    let _ = child.kill();
}

/// Probe through the same login shell as the launch. Keep the executable a
/// positional argument, never a fragment of a command line.
#[tauri::command]
pub async fn gui_installed(executable: String, shell: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if executable.is_empty()
            || executable.starts_with('-')
            || !executable
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-./".contains(&b))
        {
            return Err("Expected an executable name".to_string());
        }
        let out = crate::util::run_bounded(
            Command::new(shell).args(["-lc", r#"command -v "$1""#, "yaam", &executable]),
            std::time::Duration::from_secs(5),
            4096,
        )
        .map_err(|e| e.to_string())?;
        Ok(out.code == Some(0))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Adapter packages YAAM offers to install. The webview names an executable,
/// never a package, so it cannot install anything outside this list.
const ADAPTER_PACKAGES: [(&str, &str); 3] = [
    ("claude-agent-acp", "@agentclientprotocol/claude-agent-acp"),
    ("codex-acp", "@agentclientprotocol/codex-acp"),
    ("pi-acp", "pi-acp"),
];

fn adapter_package(executable: &str) -> Option<&'static str> {
    ADAPTER_PACKAGES.iter().find(|(bin, _)| *bin == executable).map(|(_, pkg)| *pkg)
}

/// Install a known ACP adapter with npm through the user's login shell, then
/// confirm the executable resolves there.
#[tauri::command]
pub async fn gui_install(executable: String, shell: String) -> Result<(), String> {
    let Some(package) = adapter_package(&executable) else {
        return Err(format!("YAAM can't install {executable}. Install it yourself."));
    };
    let probe_shell = shell.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let out = crate::util::run_bounded(
            Command::new(&shell).args(["-lc", r#"npm install -g "$1""#, "yaam", package]),
            std::time::Duration::from_secs(300),
            64 * 1024,
        )?;
        if out.code == Some(127) {
            return Err("npm isn't available in the login shell. Install Node.js, then try again.".to_string());
        }
        if out.code != Some(0) {
            let text = String::from_utf8_lossy(&out.stderr);
            let text = text.trim();
            let tail: String = text.chars().rev().take(600).collect::<Vec<_>>().into_iter().rev().collect();
            let hint = if text.contains("EACCES") { " npm can't write its global folder. Fix npm's prefix or run the command in a terminal." } else { "" };
            return Err(format!("npm install -g {package} failed.{hint}\n{tail}"));
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;
    if !gui_installed(executable.clone(), probe_shell).await? {
        return Err(format!("Installed, but {executable} isn't on the login shell's PATH yet."));
    }
    Ok(())
}

/// Spawn an ACP agent for one YAAM session and run the handshake. `command`
/// runs through the user's shell (login + -c) so PATH matches their terminal.
/// The reply to a question: ACP takes {action, content}, Codex takes
/// {answers: {questionId: {answers: [..]}}}. None declines.
fn question_reply(id: &Value, codex: bool, answer: Option<&Value>) -> String {
    let result = match (codex, answer) {
        (false, Some(content)) => json!({"action":"accept","content":content}),
        (false, None) => json!({"action":"decline"}),
        (true, answer) => {
            let mut answers = serde_json::Map::new();
            for (key, value) in answer.and_then(Value::as_object).into_iter().flatten() {
                let list: Vec<Value> = match value {
                    Value::Array(items) => items.iter().map(|v| json!(v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()))).collect(),
                    Value::String(text) => vec![json!(text)],
                    other => vec![json!(other.to_string())],
                };
                answers.insert(key.clone(), json!({"answers":list}));
            }
            json!({"answers":answers})
        }
    };
    json!({"jsonrpc":"2.0","id":id,"result":result}).to_string()
}

/// Answer an open question; `answer` maps field ids to values, None declines.
#[tauri::command]
pub fn acp_answer_question(app: AppHandle, state: State<AcpManager>, agent: String, request: i64, answer: Option<Value>) -> Result<(), String> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get_mut(&agent).ok_or("no acp session")?;
    let (id, codex) = handle.questions.remove(&request).ok_or("This question is no longer open")?;
    handle
        .writer
        .send(question_reply(&id, codex, answer.as_ref()))
        .map_err(|_| "acp writer closed".to_string())?;
    emit_event(&app, &agent, &handle.connection, json!({"kind":"answered","requestId":request}));
    Ok(())
}

/// Drop the conversation from one earlier message on, in the same session:
/// Claude via `_session/rewind` at the cursor before that message, Codex via
/// `thread/revert` before that turn. Files on disk are not touched.
#[tauri::command]
pub async fn acp_rewind(state: State<'_, AcpManager>, agent: String, target: String) -> Result<(), String> {
    if target.is_empty() || target.len() > 200 {
        return Err("Expected a rewind point".into());
    }
    let reply = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        let handle = sessions.get_mut(&agent).ok_or("no acp session")?;
        if handle.turn.is_some() || !handle.permissions.is_empty() {
            return Err("Wait for the current turn to finish.".into());
        }
        let sid = handle
            .session_id
            .clone()
            .ok_or("ACP session is still starting")?;
        let id = token();
        let line = if handle.codex.is_some() {
            rpc("thread/revert", Some(id), json!({"threadId":sid,"beforeTurnId":target}))
        } else {
            rpc("_session/rewind", Some(id), json!({"sessionId":sid,"cursorId":target}))
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        handle.waiters.insert(id, tx);
        handle
            .writer
            .send(line)
            .map_err(|_| "acp writer closed".to_string())?;
        rx
    };
    let result = tokio::time::timeout(std::time::Duration::from_secs(30), reply)
        .await
        .map_err(|_| "The agent did not answer the rewind".to_string())?
        .map_err(|_| "The agent closed".to_string())?
        .map_err(|e| e["message"].as_str().unwrap_or("The agent refused the rewind").to_string())?;
    if result["rewound"] == false {
        let reason = match result["reason"].as_str() {
            Some("busy") => "the agent is busy",
            Some("backgroundWork") => "background work is still running",
            Some("beforeCompaction") => "that message is before the last compaction",
            _ => "the agent refused",
        };
        return Err(format!("Could not rewind: {reason}."));
    }
    Ok(())
}

/// Past conversations the running agent can resume, newest first:
/// ACP `session/list`, Codex `thread/list`. Each is {id, title, updatedAt, cwd}.
#[tauri::command]
pub async fn acp_list_sessions(state: State<'_, AcpManager>, agent: String, cwd: Option<String>) -> Result<Vec<Value>, String> {
    let (reply, codex) = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        let handle = sessions.get_mut(&agent).ok_or("Start the thread to see its past conversations.")?;
        if handle.session_id.is_none() {
            return Err("The agent is still starting.".into());
        }
        let id = token();
        let codex = handle.codex.is_some();
        let line = if codex {
            let mut params = json!({"limit":50,"sortKey":"updated_at"});
            if let Some(dir) = cwd.as_deref() { params["cwd"] = json!(dir); }
            rpc("thread/list", Some(id), params)
        } else {
            rpc("session/list", Some(id), cwd.as_deref().map(|d| json!({"cwd":d})).unwrap_or(json!({})))
        };
        let (tx, rx) = tokio::sync::oneshot::channel();
        handle.waiters.insert(id, tx);
        handle.writer.send(line).map_err(|_| "acp writer closed".to_string())?;
        (rx, codex)
    };
    let result = tokio::time::timeout(std::time::Duration::from_secs(20), reply)
        .await
        .map_err(|_| "The agent did not answer".to_string())?
        .map_err(|_| "The agent closed".to_string())?
        .map_err(|e| if e["code"] == -32601 { "This agent cannot list past conversations.".to_string() } else { e["message"].as_str().unwrap_or("Listing failed").to_string() })?;
    Ok(past_sessions(&result, codex))
}

fn past_sessions(result: &Value, codex: bool) -> Vec<Value> {
    let rows = if codex { &result["data"] } else { &result["sessions"] };
    rows.as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let id = r[if codex { "id" } else { "sessionId" }].as_str()?;
            let title = r["name"].as_str().filter(|t| !t.is_empty())
                .or(r["title"].as_str())
                .or(r["preview"].as_str())
                .unwrap_or("Untitled");
            let mut row = json!({"id":id,"title":title.chars().take(200).collect::<String>(),"updatedAt":r["updatedAt"],"cwd":r["cwd"]});
            // Claude's session index adds row details under `_meta.jetbrains.air`.
            let air = &r["_meta"]["jetbrains"]["air"];
            if air["agentWorktree"] == true { row["worktree"] = json!(true); }
            if air["archived"] == true { row["archived"] = json!(true); }
            if let Some(model) = air["model"].as_str() { row["model"] = json!(model); }
            Some(row)
        })
        .take(100)
        .collect()
}

/// Pause, resume or clear a Codex thread's goal.
#[tauri::command]
pub fn acp_goal(state: State<AcpManager>, agent: String, action: String) -> Result<(), String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get(&agent).ok_or("no acp session")?;
    if handle.codex.is_none() {
        return Err("Only Codex threads have goals here; other agents take /goal as a command.".into());
    }
    let sid = handle.session_id.as_deref().ok_or("The agent is still starting")?;
    let line = codex::goal_request(token(), sid, &action).ok_or("Expected pause, resume or clear")?;
    handle.writer.send(line).map_err(|_| "acp writer closed".to_string())
}

/// Send one request to the thread's agent and wait for its answer.
async fn ask(
    state: &State<'_, AcpManager>,
    agent: &str,
    build: impl FnOnce(&mut AcpHandle, i64) -> Result<String, String>,
) -> Result<Value, String> {
    let reply = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        let handle = sessions.get_mut(agent).ok_or("no acp session")?;
        if handle.session_id.is_none() {
            return Err("The agent is still starting.".into());
        }
        let id = token();
        let line = build(handle, id)?;
        let (tx, rx) = tokio::sync::oneshot::channel();
        handle.waiters.insert(id, tx);
        handle.writer.send(line).map_err(|_| "acp writer closed".to_string())?;
        rx
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), reply)
        .await
        .map_err(|_| "The agent did not answer".to_string())?
        .map_err(|_| "The agent closed".to_string())?
        .map_err(|e| if e["code"] == -32601 { "This agent does not support that.".to_string() } else { e["message"].as_str().unwrap_or("The agent refused").to_string() })
}

/// A subagent's past conversation, as session updates for its own view.
/// Codex keeps each subagent as a thread it can read back; ACP agents stream
/// a child's conversation only while it runs (or in a replay).
#[tauri::command]
pub async fn acp_child_history(state: State<'_, AcpManager>, agent: String, child: String) -> Result<Vec<Value>, String> {
    let result = ask(&state, &agent, |handle, id| {
        let peer = handle.codex.as_ref().ok_or("history not available")?;
        if !peer.children.contains_key(&child) {
            return Err("Unknown subagent".into());
        }
        Ok(rpc("thread/read", Some(id), json!({"threadId":child,"includeTurns":true})))
    })
    .await?;
    Ok(codex::history(&result))
}

/// Stop one subagent: ACP cancels its child session, Codex interrupts the
/// subagent thread's turn. The parent keeps working.
#[tauri::command]
pub fn acp_child_stop(state: State<AcpManager>, agent: String, child: String) -> Result<(), String> {
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get(&agent).ok_or("no acp session")?;
    let line = if let Some(peer) = &handle.codex {
        let turn = peer.child_turn(&child).ok_or("This subagent is not running.")?;
        rpc("turn/interrupt", Some(token()), json!({"threadId":child,"turnId":turn}))
    } else if handle.v2.as_ref().is_some_and(|p| p.is_child(&child)) {
        rpc("session/cancel", None, json!({"sessionId":child}))
    } else {
        return Err("Unknown subagent".into());
    };
    handle.writer.send(line).map_err(|_| "acp writer closed".to_string())
}

/// Stop one background shell, tool call or subagent the agent listed as
/// still running (ACP v2 `terminal/cancel`, `tool_call/cancel`).
#[tauri::command]
pub async fn acp_background_stop(
    state: State<'_, AcpManager>,
    agent: String,
    tool_call_id: Option<String>,
    terminal_id: Option<String>,
    session_id: Option<String>,
) -> Result<(), String> {
    if let Some(child) = session_id {
        return acp_child_stop(state, agent, child);
    }
    ask(&state, &agent, |handle, id| {
        if handle.v2.is_none() {
            return Err("This agent cannot stop background work from here.".into());
        }
        let sid = handle.session_id.clone().unwrap_or_default();
        Ok(match (tool_call_id, terminal_id) {
            (Some(call), _) => rpc("tool_call/cancel", Some(id), json!({"sessionId":sid,"toolCallId":call})),
            (None, Some(terminal)) => rpc("terminal/cancel", Some(id), json!({"sessionId":sid,"terminalId":terminal})),
            _ => return Err("Expected a tool call or a terminal".into()),
        })
    })
    .await
    .map(|_| ())
}

/// Copy the conversation into a new one and return its id; a new thread
/// resumes it. The copy is closed here so only that thread runs it.
#[tauri::command]
pub async fn acp_fork(state: State<'_, AcpManager>, agent: String) -> Result<String, String> {
    let mut codex = false;
    let result = ask(&state, &agent, |handle, id| {
        let sid = handle.session_id.clone().unwrap_or_default();
        codex = handle.codex.is_some();
        Ok(if codex {
            rpc("thread/fork", Some(id), json!({"threadId":sid}))
        } else {
            rpc("session/fork", Some(id), json!({"sessionId":sid,"cwd":handle.cwd,"mcpServers":[]}))
        })
    })
    .await
    .map_err(|e| if e.contains("does not support") { "This agent cannot fork conversations.".into() } else { e })?;
    let fork = if codex { result["thread"]["id"].as_str() } else { result["sessionId"].as_str() }
        .ok_or("The agent did not return the new conversation")?
        .to_owned();
    if let Ok(sessions) = state.sessions.lock() {
        if let Some(handle) = sessions.get(&agent) {
            let line = if codex {
                rpc("thread/unsubscribe", Some(token()), json!({"threadId":fork}))
            } else {
                rpc("session/close", Some(token()), json!({"sessionId":fork}))
            };
            let _ = handle.writer.send(line);
        }
    }
    Ok(fork)
}

/// Keep the agent's own name for the conversation in step with the thread's.
#[tauri::command]
pub fn acp_set_title(state: State<AcpManager>, agent: String, title: String) -> Result<(), String> {
    let title: String = title.trim().chars().take(200).collect();
    if title.is_empty() {
        return Err("Expected a title".into());
    }
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get(&agent).ok_or("no acp session")?;
    let sid = handle.session_id.as_deref().ok_or("The agent is still starting")?;
    let line = if handle.codex.is_some() {
        rpc("thread/name/set", Some(token()), json!({"threadId":sid,"name":title}))
    } else if handle.v2.is_some() {
        rpc("session/set_title", Some(token()), json!({"sessionId":sid,"title":title}))
    } else {
        rpc("_session/rename", Some(token()), json!({"sessionId":sid,"title":title}))
    };
    handle.writer.send(line).map_err(|_| "acp writer closed".to_string())
}

/// Stop one background task the agent reported (Claude Code's async tasks).
#[tauri::command]
pub fn acp_task_stop(state: State<AcpManager>, agent: String, task: String) -> Result<(), String> {
    if task.is_empty() || task.len() > 200 {
        return Err("Expected a task id".into());
    }
    let sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get(&agent).ok_or("no acp session")?;
    if handle.codex.is_some() {
        return Err("Codex does not support stopping background tasks".into());
    }
    let sid = handle
        .session_id
        .as_deref()
        .ok_or("ACP session is still starting")?;
    handle
        .writer
        .send(rpc(
            "_session/async_task/stop",
            Some(token()),
            json!({"sessionId":sid,"asyncTaskId":task}),
        ))
        .map_err(|_| "acp writer closed".to_string())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn acp_start(
    app: AppHandle,
    state: State<AcpManager>,
    agent: String,
    connection: String,
    command: String,
    cwd: String,
    shell: Option<String>,
    resume: Option<String>,
    codex: Option<bool>,
    mcp_servers: Option<Vec<Value>>,
    approval: Option<String>,
    remote: Option<bool>,
    history: Option<bool>,
    persist: Option<bool>,
    suggestions: Option<bool>,
) -> Result<(), String> {
    let approval = approval.filter(|a| matches!(a.as_str(), "safe" | "edits" | "full"));
    // An agent on another machine (over ssh): `cwd` is its folder there, so
    // the local ssh client starts in the home directory instead.
    let remote = remote.unwrap_or(false);
    let codex = codex.unwrap_or(false);
    let history = history.unwrap_or(false) && resume.is_some();
    let servers = mcp_servers.unwrap_or_default();
    if codex && !servers.is_empty() {
        return Err("Direct Codex uses its own MCP configuration.".into());
    }
    let sh = shell
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "zsh".to_string());
    let mut cmd = Command::new(&sh);
    for (key, value) in crate::util::session_env(&agent) {
        cmd.env(key, value);
    }
    // Claude Code omits thinking text on recent models unless asked; the
    // GUI shows it, and its headings, the way the terminal does.
    let thinking = command.contains("claude") && std::env::var_os("CLAUDE_CODE_THINKING_DISPLAY").is_none();
    if thinking {
        cmd.env("CLAUDE_CODE_THINKING_DISPLAY", "summarized");
    }
    // Keep the agent running when YAAM quits (experimental, local ACP threads):
    // a host process owns the agent, and this connection runs an attach that
    // relays to it. A host already running means YAAM restarted mid-thread.
    let persist = persist.unwrap_or(false) && !remote && !codex;
    let spawned = if persist {
        let mut env: Vec<(String, String)> = crate::util::session_env(&agent).into_iter().map(|(k, v)| (k.to_owned(), v)).collect();
        if thinking {
            env.push(("CLAUDE_CODE_THINKING_DISPLAY".into(), "summarized".into()));
        }
        let (attach, _reattached) = super::acp_host::ensure(super::acp_host::HostSpec {
            id: agent.clone(), command: command.clone(), cwd: cwd.clone(), shell: sh.clone(), env, ..Default::default()
        })?;
        attach
    } else {
        command.clone()
    };
    cmd.args(["-lc", &format!("exec {spawned}")])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if remote {
        if let Some(home) = std::env::var_os("HOME") {
            cmd.current_dir(home);
        }
    } else if !cwd.is_empty() {
        cmd.current_dir(&cwd);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("acp spawn failed: {e}"))?;
    let stdin = child.stdin.take().ok_or("acp stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("acp stdout unavailable")?;
    if let Some(mut stderr) = child.stderr.take() {
        // Provider diagnostics can contain credentials. Drain even an
        // unterminated stream without retaining it in memory or writing logs.
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        });
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let tx = Writer(tx);
    let generation = token();
    let writer_app = app.clone();
    let writer_agent = agent.clone();
    std::thread::spawn(move || {
        let mut stdin = stdin;
        while let Ok((line, ack)) = rx.recv() {
            if let Err(err) = writeln!(stdin, "{line}").and_then(|_| stdin.flush()) {
                if let Some(tx) = ack {
                    let _ = tx.send(Err(err.to_string()));
                }
                let mgr = writer_app.state::<AcpManager>();
                if let Ok(sessions) = mgr.sessions.lock() {
                    if let Some(handle) = sessions
                        .get(&writer_agent)
                        .filter(|h| h.generation == generation)
                    {
                        emit_event(
                            &writer_app,
                            &writer_agent,
                            &handle.connection,
                            serde_json::json!({
                                "kind": "error", "stage": "write", "error": { "message": err.to_string() }
                            }),
                        );
                        stop_process(&handle.child);
                    }
                }
                break;
            }
            if let Some(tx) = ack {
                let _ = tx.send(Ok(()));
            }
        }
    });

    let child = Arc::new(Mutex::new(child));
    let stopped = Arc::new(AtomicBool::new(false));
    let handle = AcpHandle {
        cwd: cwd.clone(),
        suggestions: suggestions.unwrap_or(true),
        stopped: stopped.clone(),
        connection: connection.clone(),
        closing: None,
        child: child.clone(),
        writer: tx.clone(),
        generation,
        session_id: None,
        turn: None,
        cancelling: false,
        initialized: false,
        permissions: HashMap::new(),
        questions: HashMap::new(),
        waiters: HashMap::new(),
        resume,
        can_resume: false,
        config: None,
        images: false,
        steering: false,
        steer: None,
        v2: None,
        legacy_model: false,
        history,
        replay: Vec::new(),
        codex: codex.then(codex::Codex::new),
    };
    {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        if let Some(old) = sessions.insert(agent.clone(), handle) {
            stop_process(&old.child);
        }
    }

    let _ = tx.send(if codex {
        codex::initialize()
    } else {
        initialize_line(suggestions.unwrap_or(true))
    });
    {
        let app = app.clone();
        let agent = agent.clone();
        std::thread::spawn(move || reader_loop(app, agent, stdout, generation, cwd, servers, approval));
    }
    // reaper: the frontend's whole exit pipeline listens for session-exit
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let mut checked_startup = false;
        let code = loop {
            if !checked_startup && started.elapsed().as_secs() >= 60 {
                checked_startup = true;
                let mgr = app.state::<AcpManager>();
                if let Ok(sessions) = mgr.sessions.lock() {
                    if sessions
                        .get(&agent)
                        .is_some_and(|h| h.generation == generation && h.session_id.is_none())
                    {
                        emit_event(
                            &app,
                            &agent,
                            &connection,
                            serde_json::json!({ "kind": "error", "stage": "startup", "error": {"message": "No GUI session after 60s. Check the command and sign in using the agent CLI."} }),
                        );
                        stop_process(&child);
                    }
                };
            }
            {
                let mut guard = match child.lock() {
                    Ok(g) => g,
                    Err(_) => break None,
                };
                match guard.try_wait() {
                    Ok(Some(status)) => break status.code(),
                    Ok(None) => {}
                    Err(_) => break None,
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(300));
        };
        // Only the current process for this id reports an exit: a restarted
        // chat replaces (and kills) the old child, whose reaper must not mark
        // the new live session as exited. The current handle is forgotten.
        let current = {
            let mgr = app.state::<AcpManager>();
            let mut sessions = match mgr.sessions.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            match sessions.get(&agent) {
                Some(h) if Arc::ptr_eq(&h.child, &child) => {
                    sessions.remove(&agent);
                    true
                }
                Some(_) => false,
                // already removed by acp_stop: that stop is the exit
                None => true,
            }
        };
        // The connection ended while YAAM is running (a stop, sleep, failure
        // or a reattach that never completed): the agent under the host goes
        // too. Only quitting YAAM leaves it running.
        if current && persist {
            super::acp_host::stop(&agent);
        }
        if current {
            let _order = EVENT_ORDER.lock().unwrap_or_else(|e| e.into_inner());
            let _ = app.emit(
                "session-exit",
                json!({ "id": agent, "connection": connection, "code": code,
                    "userStopped": stopped.load(Ordering::Acquire) }),
            );
        }
    });
    Ok(())
}

// Context is sent separately so tool output, file contents and image data do
// not get copied into the persistent transcript, activity log or phone feed.
#[derive(serde::Deserialize)]
pub struct PromptContext {
    #[serde(rename = "draftLength")]
    draft_length: Option<usize>,
    excerpts: Vec<String>,
    images: Vec<PromptImage>,
}

#[derive(serde::Deserialize)]
struct PromptImage {
    mime: String,
    data: String,
}

fn prompt_input(
    text: &str,
    context: Option<PromptContext>,
    codex: bool,
    images: bool,
) -> Result<Value, String> {
    let mut input = vec![json!({"type":"text","text":text})];
    if let Some(ctx) = context {
        if ctx.images.len() + ctx.excerpts.len() > 8
            || ctx.excerpts.iter().map(String::len).sum::<usize>() > 128_000
            || ctx.images.iter().map(|i| i.data.len()).sum::<usize>() > 5_600_000
        {
            return Err("Attachments exceed the prompt limit.".into());
        }
        for excerpt in ctx.excerpts {
            input.push(json!({"type":"text","text":excerpt}));
        }
        for image in ctx.images {
            if !images
                || !matches!(
                    image.mime.as_str(),
                    "image/png" | "image/jpeg" | "image/webp"
                )
            {
                return Err("The selected agent or model cannot accept this image.".into());
            }
            input.push(if codex {
                json!({"type":"image","url":format!("data:{};base64,{}",image.mime,image.data)})
            } else {
                json!({"type":"image","mimeType":image.mime,"data":image.data})
            });
        }
    }
    Ok(Value::Array(input))
}

struct Steer {
    id: i64,
    /// Codex: the turn the correction must land in. ACP steering: none.
    turn: Option<String>,
    text: String,
    receipt: Receipt,
}

impl Steer {
    fn validate(&self, result: Option<&Value>, error: Option<&Value>) -> Result<(), String> {
        if let Some(err) = error {
            let mut payload = json!({"error":err});
            filter_agent_error(&mut payload);
            return Err(payload["error"]["message"]
                .as_str()
                .unwrap_or("Codex rejected the correction.")
                .to_owned());
        }
        match &self.turn {
            Some(turn) if result.and_then(|r| r["turnId"].as_str()) != Some(turn.as_str()) => {
                Err("The correction was not confirmed for this turn.".into())
            }
            Some(_) => Ok(()),
            // `promptRequired`: the turn ended before the message arrived; the
            // caller sends it as a normal prompt instead
            None => match result.and_then(|r| r["outcome"].as_str()) {
                Some("injected") | Some("startedNewTurn") => Ok(()),
                Some("promptRequired") => Err(TURN_ENDED.into()),
                _ => Err("The agent did not confirm the message.".into()),
            },
        }
    }
}

/// The steer found no running turn; the frontend sends a normal prompt.
const TURN_ENDED: &str = "turn-ended";

#[tauri::command]
pub async fn acp_steer(
    state: State<'_, AcpManager>,
    agent: String,
    expected_turn: i64,
    text: String,
    context: Option<PromptContext>,
) -> Result<(), String> {
    let id = token();
    let (tx, rx) = tokio::sync::oneshot::channel();
    {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "Session lock unavailable")?;
        let h = sessions.get_mut(&agent).ok_or("Agent stopped")?;
        if h.turn != Some(expected_turn)
            || h.cancelling
            || !h.permissions.is_empty()
            || h.steer.is_some()
        {
            return Err("The turn changed or is waiting for a decision.".into());
        }
        let sid = h.session_id.as_deref().ok_or("Agent starting")?;
        let turn = if let Some(peer) = h.codex.as_ref() {
            let input = prompt_input(&text, context, true, peer.images())?;
            h.writer.send(peer.steer(id, sid, input)?)?;
            peer.turn.clone()
        } else if h.steering {
            let prompt = prompt_input(&text, context, false, h.images)?;
            h.writer.send(rpc(
                "_session/steering",
                Some(id),
                json!({"sessionId":sid,"prompt":prompt,"_meta":{"steering":{"idleBehavior":"promptRequired"}}}),
            ))?;
            None
        } else {
            return Err("This agent cannot take a message during a turn.".into());
        };
        h.steer = Some(Steer { id, turn, text, receipt: tx });
    }
    match tokio::time::timeout(std::time::Duration::from_secs(15), rx).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => Err("Agent disconnected during steering.".into()),
        Err(_) => {
            if let Ok(mut sessions) = state.sessions.lock() {
                if let Some(h) = sessions
                    .get_mut(&agent)
                    .filter(|h| h.steer.as_ref().is_some_and(|s| s.id == id))
                {
                    h.steer = None;
                }
            }
            Err("No confirmation from the agent. Check the turn before retrying.".into())
        }
    }
}

/// Send one prompt turn. The response streams back as update events, then a
/// `response` event carrying stopReason.
#[tauri::command]
pub async fn acp_prompt(
    app: AppHandle,
    state: State<'_, AcpManager>,
    agent: String,
    text: String,
    context: Option<PromptContext>,
) -> Result<(), String> {
    let (ack, generation, id) = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        let handle = sessions.get_mut(&agent).ok_or("no acp session")?;
        let sid = handle
            .session_id
            .as_deref()
            .ok_or("ACP session is still starting")?;
        if handle.turn.is_some() || handle.config.is_some() || !handle.permissions.is_empty() {
            return Err("Wait for the current turn to finish.".into());
        }
        let id = token();
        let had_context = context.is_some();
        let draft_length = context.as_ref().and_then(|c| c.draft_length);
        let input = prompt_input(
            &text,
            context,
            handle.codex.is_some(),
            handle.images || handle.codex.as_ref().is_some_and(|p| p.images()),
        )?;
        let line = match &handle.codex {
            Some(peer) => peer.prompt(id, sid, input),
            None => rpc(
                "session/prompt",
                Some(id),
                json!({"sessionId":sid,"prompt":input}),
            ),
        };
        let ack = handle.writer.tracked(line)?;
        handle.turn = Some(id);
        if let Some(peer) = handle.v2.as_mut() {
            peer.start();
        }
        emit_event(
            &app,
            &agent,
            &handle.connection,
            json!({"kind":"prompt","id":id,"text":text,"hadContext":had_context,"draftLength":draft_length}),
        );
        (ack, handle.generation, id)
    };
    finish_write(
        &app,
        &state,
        &agent,
        generation,
        ack,
        json!({"kind":"written","id":id}),
    )
    .await
}

async fn finish_write(
    app: &AppHandle,
    state: &AcpManager,
    agent: &str,
    generation: i64,
    ack: tokio::sync::oneshot::Receiver<Result<(), String>>,
    event: Value,
) -> Result<(), String> {
    // Do not hold the global sessions lock across a potentially blocked pipe.
    match tokio::time::timeout(std::time::Duration::from_secs(15), ack).await {
        Ok(Ok(result)) => {
            if result.is_ok() {
                let sessions = state
                    .sessions
                    .lock()
                    .map_err(|_| "acp lock poisoned".to_string())?;
                if !sessions
                    .get(agent)
                    .is_some_and(|h| h.generation == generation)
                {
                    return Err("Session changed during delivery".into());
                }
                emit_event(app, agent, &sessions[agent].connection, event);
            }
            result
        }
        Ok(Err(_)) => Err("Agent disconnected during delivery".into()),
        Err(_) => {
            if let Ok(sessions) = state.sessions.lock() {
                if let Some(h) = sessions.get(agent).filter(|h| h.generation == generation) {
                    stop_process(&h.child);
                }
            }
            Err("Agent stopped after a write timeout. Check history before retrying.".into())
        }
    }
}

fn config_params(
    sid: &str,
    option: &str,
    value: &str,
    v2: bool,
    boolean: bool,
) -> Result<Value, String> {
    let mut params = json!({"sessionId":sid, "configId":option, "value":value});
    if boolean {
        if !v2 {
            return Err("Boolean settings require an ACP v2 connection.".into());
        }
        params["type"] = json!("boolean");
        params["value"] = json!(value
            .parse::<bool>()
            .map_err(|_| "Invalid boolean setting")?);
    } else if v2 {
        params["type"] = json!("id");
    }
    Ok(params)
}

#[tauri::command]
pub fn acp_model(
    app: AppHandle,
    state: State<AcpManager>,
    agent: String,
    option: String,
    model: String,
    boolean: Option<bool>,
) -> Result<(), String> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "Session lock unavailable")?;
    let h = sessions.get_mut(&agent).ok_or("Agent stopped")?;
    let sid = h.session_id.as_deref().ok_or("Agent starting")?;
    if h.turn.is_some() || h.config.is_some() || !h.permissions.is_empty() {
        return Err("Agent busy".into());
    }
    if let Some(peer) = h.codex.as_mut() {
        peer.configure(&option, &model)?;
        emit_event(
            &app,
            &agent,
            &h.connection,
            json!({"kind":"config","params":peer.config(),"option":option,"text":model}),
        );
        return Ok(());
    }
    let id = token();
    let line = if h.v2.is_none() && option == "__legacy_mode" {
        rpc(
            "session/set_mode",
            Some(id),
            json!({"sessionId":sid,"modeId":model}),
        )
    } else if h.v2.is_none() && h.legacy_model && option == "model" {
        rpc(
            "session/set_model",
            Some(id),
            json!({"sessionId":sid,"modelId":model}),
        )
    } else {
        rpc(
            "session/set_config_option",
            Some(id),
            config_params(
                sid,
                &option,
                &model,
                h.v2.is_some(),
                boolean.unwrap_or(false),
            )?,
        )
    };
    h.writer.send(line).map_err(|_| "Agent writer closed")?;
    h.config = Some((id, option, model));
    let generation = h.generation;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        let mgr = app.state::<AcpManager>();
        if let Ok(sessions) = mgr.sessions.lock() {
            if let Some(h) = sessions.get(&agent).filter(|h| {
                h.generation == generation && h.config.as_ref().is_some_and(|q| q.0 == id)
            }) {
                // The peer may have applied the value without replying. Do not
                // run the next prompt with an unconfirmed configuration.
                emit_event(
                    &app,
                    &agent,
                    &h.connection,
                    json!({"kind":"error","stage":"settings","error":{"message":"No confirmation after 30 seconds. Resume and check settings."}}),
                );
                stop_process(&h.child);
            }
        };
    });
    Ok(())
}

fn cancel_decision(id: &Value, codex: bool) -> String {
    let result = if codex {
        json!({"decision":"cancel"})
    } else {
        json!({"outcome":{"outcome":"cancelled"}})
    };
    json!({"jsonrpc":"2.0","id":id,"result":result}).to_string()
}

/// Cancel the in-flight turn (the agent still answers the prompt with
/// stopReason: cancelled).
#[tauri::command]
pub fn acp_cancel(
    app: AppHandle,
    state: State<AcpManager>,
    agent: String,
    expected_turn: Option<i64>,
) -> Result<(), String> {
    let mut sessions = state
        .sessions
        .lock()
        .map_err(|_| "acp lock poisoned".to_string())?;
    let handle = sessions.get_mut(&agent).ok_or("no acp session")?;
    let sid = handle
        .session_id
        .as_deref()
        .ok_or("ACP session is still starting")?;
    if expected_turn.is_some() && expected_turn != handle.turn {
        return Err("This turn has already ended".into());
    }
    if handle.cancelling {
        return Ok(());
    }
    if handle.turn.is_none() {
        return Err("No active turn".into());
    }
    let line = if let Some(peer) = &handle.codex {
        let turn = peer
            .turn
            .as_deref()
            .ok_or("Turn starting. Try Stop again.")?;
        rpc(
            "turn/interrupt",
            Some(token()),
            json!({"threadId":sid,"turnId":turn}),
        )
    } else {
        rpc("session/cancel", None, json!({"sessionId":sid}))
    };
    handle
        .writer
        .send(line)
        .map_err(|_| "acp writer closed".to_string())?;
    handle.cancelling = true;
    for (_, (id, codex)) in handle.questions.drain() {
        let _ = handle.writer.send(question_reply(&id, codex, None));
    }
    for (_, (id, _, grant)) in handle.permissions.drain() {
        let line = match grant {
            Some(_) => json!({"jsonrpc":"2.0","id":id,"result":{"permissions":{},"scope":"turn"}}).to_string(),
            None => cancel_decision(&id, handle.codex.is_some()),
        };
        let _ = handle.writer.send(line);
    }
    emit_event(
        &app,
        &agent,
        &handle.connection,
        json!({"kind":"cancelling","id":handle.turn}),
    );
    Ok(())
}

/// Answer a pending session/request_permission. `option_id` selects an
/// option; None responds cancelled.
#[tauri::command]
pub async fn acp_respond_permission(
    app: AppHandle,
    state: State<'_, AcpManager>,
    agent: String,
    request_id: i64,
    option_id: Option<String>,
) -> Result<(), String> {
    let (ack, generation) = {
        let mut sessions = state
            .sessions
            .lock()
            .map_err(|_| "acp lock poisoned".to_string())?;
        let h = sessions.get_mut(&agent).ok_or("no acp session")?;
        if h.session_id.is_none() {
            return Err("Conversation is not ready.".into());
        }
        let ack = queue_decision(
            &h.writer,
            &mut h.permissions,
            h.codex.is_some(),
            request_id,
            option_id.as_deref(),
        )?;
        (ack, h.generation)
    };
    finish_write(
        &app,
        &state,
        &agent,
        generation,
        ack,
        json!({"kind":"answered", "requestId":request_id, "optionId":option_id}),
    )
    .await
}

// Consume the request while holding the session lock. A second window
// cannot race the first, even while the agent's stdin is backpressured.
fn queue_decision(
    writer: &Writer,
    permissions: &mut HashMap<i64, (Value, Vec<String>, Option<Value>)>,
    codex: bool,
    request_id: i64,
    option_id: Option<&str>,
) -> Result<tokio::sync::oneshot::Receiver<Result<(), String>>, String> {
    let (native_id, options, grant) = permissions
        .get(&request_id)
        .ok_or("Permission request expired")?;
    if option_id.is_some_and(|o| !options.iter().any(|v| v == o)) {
        return Err("Unknown decision".into());
    }
    let outcome = if let (true, Some(asked)) = (codex, grant) {
        // Codex permissions: grant what it asked for, for the turn or the
        // conversation; declining grants nothing.
        match option_id {
            Some(scope @ ("turn" | "session")) => json!({"permissions":asked,"scope":scope}),
            _ => json!({"permissions":{},"scope":"turn"}),
        }
    } else if codex {
        json!({"decision":option_id.unwrap_or("cancel")})
    } else {
        match option_id {
            Some(oid) => json!({ "outcome": { "outcome": "selected", "optionId": oid } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        }
    };
    let ack = writer
        .tracked(json!({ "jsonrpc": "2.0", "id": native_id, "result": outcome }).to_string())?;
    permissions.remove(&request_id);
    Ok(ack)
}

/// Kill the agent process and forget the session.
#[tauri::command]
pub async fn acp_stop(
    state: State<'_, AcpManager>,
    agent: String,
    connection: Option<String>,
    cancelling_turn: Option<i64>,
) -> Result<(), String> {
    // A pipe flush alone can kill the peer before its transcript is durable.
    // Keep the reader alive until the peer acknowledges close, bounded for
    // unresponsive agents. A new process with the same ID is independent.
    let (generation, child, receipt) = {
        let mut sessions = state.sessions.lock().map_err(|_| "acp lock poisoned")?;
        let Some(h) = sessions.get_mut(&agent) else {
            return Ok(());
        };
        if let Some(turn) = cancelling_turn {
            if connection.as_ref() != Some(&h.connection) || h.turn != Some(turn) || !h.cancelling {
                return Err("This turn is no longer waiting to stop.".into());
            }
        }
        if h.closing.is_some() || connection.as_ref().is_some_and(|id| id != &h.connection) {
            return Ok(());
        }
        // Bind intent to this child. Its exit may arrive after a replacement
        // has started, or in a different window after a workspace handoff.
        h.stopped.store(true, Ordering::Release);
        let mut receipt = None;
        if let (Some(_), Some(sid)) = (&h.v2, h.session_id.take()) {
            let request = token();
            let (tx, rx) = tokio::sync::oneshot::channel();
            if h.writer
                .send(rpc(
                    "session/close",
                    Some(request),
                    json!({"sessionId":sid}),
                ))
                .is_ok()
            {
                h.closing = Some((request, tx));
                h.permissions.clear();
                receipt = Some(rx);
            }
        }
        (h.generation, h.child.clone(), receipt)
    };
    if let Some(rx) = receipt {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(2), rx).await;
    }
    if let Ok(mut sessions) = state.sessions.lock() {
        if sessions
            .get(&agent)
            .is_some_and(|h| h.generation == generation)
        {
            sessions.remove(&agent);
        }
    }
    stop_process(&child);
    Ok(())
}

#[cfg(test)]
mod tests {

    #[test]
    fn extension_messages_become_session_updates() {
        let quota = super::extension_update("quota/status_update", &json!({"pools":[
            {"poolId":"plan","state":"available","meters":[{"meterId":"five_hour","label":"5-hour limit","usedPercent":42.5,"resetsAt":"2026-12-21T12:00:00.000Z","status":"ok"}]},
            {"poolId":"extra_usage","state":"exhausted","meters":[{"meterId":"monthly_cap","label":"Monthly spend limit","status":"exceeded"}]}]})).unwrap();
        assert_eq!(quota, json!({"sessionUpdate":"quota_update","meters":[{"meterId":"five_hour","label":"5-hour limit","status":"ok","usedPercent":42.5,"resetsAt":"2026-12-21T12:00:00.000Z"}]}));
        let kiro = super::extension_update("_kiro.dev/metadata", &json!({"contextUsagePercentage":12.5})).unwrap();
        assert_eq!((kiro["used"].as_i64(), kiro["size"].as_i64()), (Some(125), Some(1000)));
        let oauth = super::extension_update("_kiro.dev/mcp/oauth_request", &json!({"serverName":"github","url":"https://example.com/auth"})).unwrap();
        assert_eq!(oauth["url"], "https://example.com/auth");
        assert!(super::extension_update("_kiro.dev/unknown", &json!({})).is_none());
    }

    #[test]
    fn past_sessions_normalize_acp_and_codex() {
        let acp = past_sessions(&json!({"sessions":[{"sessionId":"s1","cwd":"/p","title":"Fix login","updatedAt":"2026-12-12T06:51:30Z"}]}), false);
        assert_eq!(acp[0], json!({"id":"s1","title":"Fix login","updatedAt":"2026-12-12T06:51:30Z","cwd":"/p"}));
        let codex = past_sessions(&json!({"data":[{"id":"t1","name":null,"preview":"Add tests","updatedAt":1797000000,"cwd":"/p"}]}), true);
        assert_eq!(codex[0], json!({"id":"t1","title":"Add tests","updatedAt":1797000000,"cwd":"/p"}));
    }

    #[test]
    fn question_replies_match_each_protocol() {
        let acp: Value = serde_json::from_str(&question_reply(&json!(4), false, Some(&json!({"q":"Yes"})))).unwrap();
        assert_eq!(acp["result"], json!({"action":"accept","content":{"q":"Yes"}}));
        let declined: Value = serde_json::from_str(&question_reply(&json!("r"), false, None)).unwrap();
        assert_eq!(declined["result"], json!({"action":"decline"}));
        let codex: Value = serde_json::from_str(&question_reply(&json!(9), true, Some(&json!({"db":"Postgres","envs":["dev","prod"]})))).unwrap();
        assert_eq!(codex["result"], json!({"answers":{"db":{"answers":["Postgres"]},"envs":{"answers":["dev","prod"]}}}));
    }
    use super::*;

    #[test]
    fn installs_only_known_adapters() {
        assert_eq!(adapter_package("claude-agent-acp"), Some("@agentclientprotocol/claude-agent-acp"));
        assert_eq!(adapter_package("codex-acp"), Some("@agentclientprotocol/codex-acp"));
        assert_eq!(adapter_package("gemini"), None);
        assert_eq!(adapter_package("claude-agent-acp; rm -rf ~"), None);
    }

    #[test]
    #[cfg(unix)]
    fn ending_a_peer_also_closes_its_running_tool() {
        use std::os::unix::process::CommandExt;
        use std::time::{Duration, Instant};

        let mut peer = Command::new("/bin/sh")
            .args(["-c", "sleep 8 & echo running; wait"])
            .process_group(0)
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        // Both processes hold stdout. Killing only the shell would leave
        // the reader blocked until sleep exits.
        let mut lines = BufReader::new(peer.stdout.take().unwrap()).lines();
        assert_eq!(lines.next().unwrap().unwrap(), "running");
        let peer = Mutex::new(peer);
        let now = Instant::now();
        stop_process(&peer);
        assert!(lines.next().is_none());
        assert!(!peer.lock().unwrap().wait().unwrap().success());
        assert!(now.elapsed() < Duration::from_secs(4));
        stop_process(&peer);
    }

    #[test]
    fn provider_auth_errors_do_not_broadcast_credentials_or_duplicate_details() {
        for error in [
            json!({"code": -32000, "message":"secret"}),
            json!({"message":"secret", "codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":401}}}),
            json!({"message":"401 Unauthorized: secret"}),
        ] {
            let mut payload = json!({"error":error,"result":{"error":error,"stopReason":"failed"}});
            filter_agent_error(&mut payload);
            assert_eq!(payload["error"]["code"], -32000);
            assert_eq!(payload["result"]["stopReason"], "failed");
            assert!(!payload.to_string().contains("secret"));
        }
        let mut event = json!({"error":{"message":"Proxy rejected Authorization: Bearer secret"}});
        filter_agent_error(&mut event);
        assert!(!event.to_string().contains("secret"));
        assert!(event["error"]["code"].is_null());
        let mut normal = json!({"error":{"message":"Failed to load model 4010", "data":{"cookie":"secret"}},"result":{"error":"secret"}});
        filter_agent_error(&mut normal);
        assert!(!normal.to_string().contains("secret"));
        assert_eq!(normal["error"]["message"], "Failed to load model 4010");
    }

    #[test]
    fn config_values_follow_the_negotiated_protocol() {
        assert_eq!(
            config_params("s", "model", "x", false, false).unwrap(),
            json!({"sessionId":"s","configId":"model","value":"x"})
        );
        assert_eq!(
            config_params("s", "model", "x", true, false).unwrap(),
            json!({"sessionId":"s","configId":"model","type":"id","value":"x"})
        );
        assert_eq!(
            config_params("s", "fast", "false", true, true).unwrap(),
            json!({"sessionId":"s","configId":"fast","type":"boolean","value":false})
        );
        assert!(config_params("s", "fast", "yes", true, true).is_err());
        assert!(config_params("s", "fast", "true", false, true).is_err());
    }

    #[tokio::test]
    async fn decision_is_exclusive_and_waits_for_flush() {
        let (tx, rx) = std::sync::mpsc::channel();
        let writer = Writer(tx);
        let mut pending = HashMap::from([(1, (json!("remote"), vec!["once".to_string()], None))]);
        assert!(queue_decision(&writer, &mut pending, false, 1, Some("always")).is_err());
        let mut ack = queue_decision(&writer, &mut pending, false, 1, Some("once")).unwrap();
        assert!(queue_decision(&writer, &mut pending, false, 1, None).is_err());
        let (line, receipt) = rx.try_recv().unwrap();
        assert!(rx.try_recv().is_err());
        let msg: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(msg["id"], "remote");
        assert_eq!(msg["result"]["outcome"]["optionId"], "once");
        assert!(matches!(
            ack.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        receipt
            .unwrap()
            .send(Err("broken pipe".to_string()))
            .unwrap();
        assert_eq!(ack.await.unwrap().unwrap_err(), "broken pipe");
    }

    #[test]
    fn cancel_replies_preserve_the_request_id_and_protocol() {
        let id = json!("r1");
        for codex in [true, false] {
            let reply: Value = serde_json::from_str(&cancel_decision(&id, codex)).unwrap();
            assert_eq!(reply["id"], id);
            if codex {
                assert_eq!(reply["result"]["decision"], "cancel");
            } else {
                assert_eq!(reply["result"]["outcome"]["outcome"], "cancelled");
            }
        }
    }

    #[test]
    fn resume_requires_capability_and_prefers_no_replay() {
        assert_eq!(reconnect_method(&json!({})), None);
        assert_eq!(
            reconnect_method(&json!({"loadSession":true})),
            Some("session/load")
        );
        assert_eq!(
            reconnect_method(&json!({"loadSession":true,"sessionCapabilities":{"resume":{}}})),
            Some("session/resume")
        );
    }

    #[test]
    fn handshake_prefers_v2_and_retains_a_strict_v1_fallback() {
        let init: serde_json::Value = serde_json::from_str(&initialize_line(true)).unwrap();
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["protocolVersion"], 2);
        assert_eq!(init["params"]["info"]["name"], "yaam");
        let old: Value = serde_json::from_str(&v1_initialize(true)).unwrap();
        assert_eq!(old["params"]["protocolVersion"], 1);
        assert_eq!(old["id"], -2);
        assert_eq!(init["id"], 0);
        let new: serde_json::Value = serde_json::from_str(&new_session_line("/repo", &[])).unwrap();
        assert_eq!(new["method"], "session/new");
        assert_eq!(new["params"]["cwd"], "/repo");
        assert_eq!(new["params"]["mcpServers"], serde_json::json!([]));
    }

    #[test]
    fn classify_separates_requests_notifications_and_responses() {
        let req = serde_json::json!({"jsonrpc":"2.0","id":7,"method":"session/request_permission","params":{}});
        assert!(
            matches!(classify(&req), Inbound::Request { method, .. } if method == "session/request_permission")
        );
        let note = serde_json::json!({"jsonrpc":"2.0","method":"session/update","params":{}});
        assert!(
            matches!(classify(&note), Inbound::Notification { method, .. } if method == "session/update")
        );
        let resp = serde_json::json!({"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn"}});
        assert!(matches!(classify(&resp), Inbound::Response { id: 2, .. }));
        assert!(matches!(
            classify(&serde_json::json!({"jsonrpc":"2.0"})),
            Inbound::Ignored
        ));
    }
}

#[cfg(test)]
mod context_tests {
    use super::*;

    fn image() -> PromptContext {
        PromptContext {
            draft_length: None,
            excerpts: vec!["excerpt".into()],
            images: vec![PromptImage {
                mime: "image/png".into(),
                data: "YQ==".into(),
            }],
        }
    }

    #[test]
    fn context_uses_negotiated_wire_format_and_requires_image_support() {
        assert!(prompt_input("check", Some(image()), false, false).is_err());
        let acp = prompt_input("check", Some(image()), false, true).unwrap();
        assert_eq!(acp[1]["text"], "excerpt");
        assert_eq!(
            acp[2],
            json!({"type":"image","mimeType":"image/png","data":"YQ=="})
        );
        let codex = prompt_input("check", Some(image()), true, true).unwrap();
        assert_eq!(codex[2]["url"], "data:image/png;base64,YQ==");
        let server = json!({"name":"local","command":"tool","args":[],"env":[]});
        let line: Value =
            serde_json::from_str(&new_session_line("/repo", std::slice::from_ref(&server)))
                .unwrap();
        assert_eq!(line["params"]["mcpServers"][0], server);
    }

    #[test]
    fn steer_is_bound_to_the_active_turn_and_requires_a_matching_confirmation() {
        let mut peer = codex::Codex::default();
        let input = json!([{"type":"text","text":"change direction"}]);
        assert!(peer.steer(3, "s", input.clone()).is_err());
        peer.turn = Some("turnA".into());
        let line: Value =
            serde_json::from_str(&peer.steer(3, "s", input.clone()).unwrap()).unwrap();
        assert_eq!(line["method"], "turn/steer");
        assert_eq!(
            line["params"],
            json!({"expectedTurnId":"turnA","threadId":"s","input":input})
        );
        let pending = Steer {
            id: 3,
            text: "change direction".into(),
            turn: Some("turnA".into()),
            receipt: tokio::sync::oneshot::channel().0,
        };
        assert!(pending
            .validate(Some(&json!({"turnId":"turnB"})), None)
            .is_err());
        assert!(pending
            .validate(None, Some(&json!({"message":"expired"})))
            .is_err());
        assert!(pending
            .validate(Some(&json!({"turnId":"turnA"})), None)
            .is_ok());
        // ACP steering: accepted into the turn, or the turn already ended
        let acp = Steer { id: 4, text: "also".into(), turn: None, receipt: tokio::sync::oneshot::channel().0 };
        assert!(acp.validate(Some(&json!({"outcome":"injected"})), None).is_ok());
        assert_eq!(acp.validate(Some(&json!({"outcome":"promptRequired","reason":"noRunningTurn"})), None), Err(TURN_ENDED.to_string()));
        assert!(acp.validate(Some(&json!({})), None).is_err());
    }

    #[test]
    fn a_model_change_replaces_effort_and_image_capabilities() {
        let mut peer = codex::Codex::default();
        peer.set_models(&json!({"data":[
            {"model":"a","inputModalities":["text","image"],"supportedReasoningEfforts":[{"reasoningEffort":"high"}]},
            {"model":"b","inputModalities":["text"],"defaultReasoningEffort":"low","supportedReasoningEfforts":[{"reasoningEffort":"low"}]}
        ]}));
        peer.configure("model", "a").unwrap();
        assert!(peer.images());
        peer.configure("effort", "high").unwrap();
        let request: Value = serde_json::from_str(&peer.prompt(9, "s", json!([]))).unwrap();
        assert_eq!(request["params"]["effort"], "high");
        peer.configure("model", "b").unwrap();
        assert!(!peer.images());
        assert!(peer.configure("effort", "high").is_err());
        assert_eq!(peer.config()["configOptions"][1]["currentValue"], "low");
    }
    #[test]
    fn opencode_children_failures_and_index_rows_are_read() {
        let child = extension_update("opencode/session/child_update", &json!({"rootSessionId":"r","childSessionId":"c","parentSessionId":"r","depth":1,"title":"explore","type":"update","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hi"}}})).unwrap();
        assert_eq!(child["sessionUpdate"], "child_session");
        assert_eq!(child["parentId"], Value::Null);
        assert_eq!(child["update"]["content"]["text"], "hi");
        let done = extension_update("_opencode/session/child_update", &json!({"rootSessionId":"r","childSessionId":"d","parentSessionId":"c","type":"status","status":"created"})).unwrap();
        assert_eq!((done["parentId"].as_str(), done["status"].as_str()), (Some("c"), Some("pending")));
        let failure = failure_notice(&json!({"sessionUpdate":"session_info_update","_meta":{"jetbrains":{"air":{"sessionFailure":{"title":"Rate limited","severity":"error","details":"Try later","actions":["retry"]}}}}})).unwrap();
        assert_eq!((failure["title"].as_str(), failure["severity"].as_str()), (Some("Rate limited"), Some("warning")));
        assert_eq!(failure["actions"][0], "retry");
        assert!(failure_notice(&json!({"sessionUpdate":"session_info_update","title":"x"})).is_none());
        let rows = past_sessions(&json!({"sessions":[{"sessionId":"s","title":"t","_meta":{"jetbrains":{"air":{"agentWorktree":true,"archived":true,"model":"opus"}}}}]}), false);
        assert_eq!((rows[0]["worktree"].as_bool(), rows[0]["archived"].as_bool(), rows[0]["model"].as_str()), (Some(true), Some(true), Some("opus")));
        let caps = client_capabilities(false);
        assert!(caps.get("session").is_none());
        assert_eq!(client_capabilities(true)["session"]["promptSuggestions"], json!({}));
        assert_eq!(caps["_meta"]["opencode/child-session-updates"], true);
    }

    #[test]
    fn codex_permission_grants_follow_the_chosen_scope() {
        let (tx, _rx) = std::sync::mpsc::channel();
        let writer = Writer(tx);
        let mut pending = HashMap::new();
        let asked = json!({"network":{"enabled":true}});
        pending.insert(7, (json!(41), vec!["turn".into(), "session".into(), "decline".into()], Some(asked.clone())));
        assert!(queue_decision(&writer, &mut pending, true, 7, Some("session")).is_ok());
        assert!(pending.is_empty());
    }

}
