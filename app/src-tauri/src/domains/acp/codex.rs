//! Codex app-server over stdio. Normalize only public thread events. A
//! turn/start response acknowledges receipt, turn/completed ends the turn.
use super::{rpc, Inbound};
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Codex {
    pub turn: Option<String>,
    pub model: Option<String>,
    pub models: Vec<Value>,
    pub effort: Option<String>,
    /// Ask for reasoning summaries on each turn (see `summaries_default`).
    summaries: bool,
    /// Messages and reasoning that arrived as deltas, by item id.
    streaming: HashSet<String>,
    /// Agent messages Codex marked as commentary (preambles between steps).
    commentary: HashSet<String>,
    /// Commands still running in a background terminal: (item id, process id, command).
    procs: Vec<(String, String, String)>,
    /// Enabled skills from skills/list: (name, description, SKILL.md path).
    skills: Vec<(String, String, String)>,
    /// Live output of running commands, by item id: the tail the UI shows.
    output: std::collections::HashMap<String, String>,
    /// Subagent threads this thread spawned (and theirs), by thread id. Each
    /// keeps its own translation state; its updates reach the UI wrapped as
    /// `child_session` updates of the root thread.
    pub children: std::collections::HashMap<String, ChildThread>,
}

/// A subagent thread: who spawned it, what it is called, and its own peer.
#[derive(Default)]
pub(super) struct ChildThread {
    /// The spawning thread when it is another subagent; None for the root.
    pub parent: Option<String>,
    pub name: String,
    pub role: Option<String>,
    pub model: Option<String>,
    pub status: String,
    pub peer: Box<Codex>,
}

/// Subagents remembered per thread; spawns past this are shown only as steps.
const MAX_CHILDREN: usize = 64;

const OUTPUT_TAIL: usize = 4000;

/// Codex's own slash commands that the app-server can run. Skills follow.
const COMMANDS: [(&str, &str, &str); 4] = [
    ("goal", "Work toward an objective until it is done; /goal pause, resume or clear", "objective"),
    ("review", "Review uncommitted changes, or what you describe", "optional focus"),
    ("compact", "Summarize the conversation to free context", ""),
    ("init", "Create an AGENTS.md with instructions for this project", ""),
];

/// What Codex's /init asks for, so the GUI behaves like the TUI.
const INIT_PROMPT: &str = "Generate a file named AGENTS.md that serves as a contributor guide for this repository. \
Look at the project structure, build and test commands, code style and conventions, and commit and pull request \
practices, then write a concise, well-organized guide (200-400 words) with clear section headings. \
If an AGENTS.md already exists, improve it instead.";

/// Codex's TUI asks for reasoning summaries unless the user's config sets
/// them, or names a provider other than OpenAI. Their headings are what the
/// status line shows ("Inspecting the config loader") instead of "Working".
fn summaries_default() -> bool {
    let home = std::env::var_os("CODEX_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::Path::new(&h).join(".codex")));
    let Some(text) = home.and_then(|h| std::fs::read_to_string(h.join("config.toml")).ok()) else {
        return true;
    };
    !text.lines().map(str::trim).any(|line| {
        let key = line.split('=').next().unwrap_or("").trim();
        key == "model_reasoning_summary" || (key == "model_provider" && !line.contains("\"openai\""))
    })
}

/// `/bin/zsh -lc 'ls && cat x'` as `ls && cat x`, the way Codex's TUI shows it.
pub(super) fn display_command(command: &str) -> String {
    let c = command.trim();
    let mut parts = c.splitn(3, char::is_whitespace);
    let (Some(shell), Some(flag), Some(rest)) = (parts.next(), parts.next(), parts.next()) else {
        return c.to_owned();
    };
    let name = shell.rsplit('/').next().unwrap_or(shell);
    if !matches!(name, "bash" | "zsh" | "sh") || !matches!(flag, "-lc" | "-c") {
        return c.to_owned();
    }
    let rest = rest.trim();
    if rest.len() >= 2 && rest.starts_with('\'') && rest.ends_with('\'') {
        rest[1..rest.len() - 1].replace("'\\''", "'")
    } else if rest.len() >= 2 && rest.starts_with('"') && rest.ends_with('"') {
        rest[1..rest.len() - 1].replace("\\\"", "\"")
    } else {
        rest.to_owned()
    }
}

/// What a command does, from Codex's parse of it: "Read a.ts, b.ts",
/// "Search foo in src", "List src". None when any part is a plain command.
fn explore_title(actions: &[Value]) -> Option<(String, &'static str)> {
    if actions.is_empty() {
        return None;
    }
    let mut parts: Vec<String> = vec![];
    let mut reads: Vec<&str> = vec![];
    let mut all_reads = true;
    let flush = |reads: &mut Vec<&str>, parts: &mut Vec<String>| {
        if !reads.is_empty() {
            parts.push(format!("Read {}", reads.join(", ")));
            reads.clear();
        }
    };
    for a in actions {
        match a["type"].as_str() {
            Some("read") => reads.push(a["name"].as_str().or(a["path"].as_str()).unwrap_or("file")),
            Some("listFiles") => {
                all_reads = false;
                flush(&mut reads, &mut parts);
                parts.push(format!("List {}", a["path"].as_str().unwrap_or(".")));
            }
            Some("search") => {
                all_reads = false;
                flush(&mut reads, &mut parts);
                let query = a["query"].as_str().unwrap_or("files");
                parts.push(match a["path"].as_str() {
                    Some(path) => format!("Search {query} in {path}"),
                    None => format!("Search {query}"),
                });
            }
            _ => return None,
        }
    }
    flush(&mut reads, &mut parts);
    Some((parts.join(" · "), if all_reads { "read" } else { "search" }))
}

/// Codex rate limits as the meters the GUI shows next to the context gauge.
fn meters(limits: &Value) -> Vec<Value> {
    let mut out = vec![];
    for (key, window) in [("primary", &limits["primary"]), ("secondary", &limits["secondary"])] {
        let Some(used) = window["usedPercent"].as_f64() else { continue };
        let mins = window["windowDurationMins"].as_u64();
        let label = match mins {
            Some(m) if m % 10080 == 0 => format!("{}-week limit", m / 10080).replace("1-week", "Weekly"),
            Some(m) if m % 1440 == 0 => format!("{}-day limit", m / 1440),
            Some(m) if m % 60 == 0 => format!("{}-hour limit", m / 60),
            Some(m) => format!("{m}-minute limit"),
            None => "Usage limit".to_owned(),
        };
        let mut meter = json!({"meterId":key,"label":label,"usedPercent":used});
        if let Some(at) = window["resetsAt"].as_i64() {
            meter["resetsAtMs"] = json!(at * 1000);
        }
        out.push(meter);
    }
    out
}

pub(super) fn initialize() -> String {
    rpc(
        "initialize",
        Some(super::ID_INITIALIZE),
        json!({"clientInfo":{"name":"yaam","title":"YAAM","version":env!("CARGO_PKG_VERSION")}}),
    )
}

/// A template's approval level as Codex policy: safe reads only, edits asks
/// before leaving the workspace (the default), full never asks.
pub(super) fn thread(cwd: &str, resume: Option<&str>, approval: Option<&str>) -> String {
    let (policy, sandbox) = match approval {
        Some("safe") => ("on-request", "read-only"),
        Some("full") => ("never", "danger-full-access"),
        _ => ("on-request", "workspace-write"),
    };
    let mut params = json!({"cwd":cwd,"approvalPolicy":policy,"sandbox":sandbox});
    let method = match resume {
        Some(id) => {
            params["threadId"] = json!(id);
            "thread/resume"
        }
        None => "thread/start",
    };
    rpc(method, Some(super::ID_NEW_SESSION), params)
}

/// Pause, resume or clear the thread's goal. Resuming makes Codex start a turn.
pub(super) fn goal_request(id: i64, sid: &str, action: &str) -> Option<String> {
    Some(match action {
        "pause" => rpc("thread/goal/set", Some(id), json!({"threadId":sid,"origin":"user","status":"paused"})),
        "resume" => rpc("thread/goal/set", Some(id), json!({"threadId":sid,"origin":"user","status":"active"})),
        "clear" => rpc("thread/goal/clear", Some(id), json!({"threadId":sid})),
        _ => return None,
    })
}

pub(super) fn skills_request(id: i64, cwd: &str) -> String {
    rpc("skills/list", Some(id), json!({"cwds":[cwd]}))
}

impl Codex {
    pub fn new() -> Self {
        Self { summaries: summaries_default(), ..Default::default() }
    }

    /// Remember a subagent thread whose parent is the root or a known
    /// subagent. Returns whether it is (now) known.
    pub fn adopt(&mut self, root: &str, id: &str, parent: &str) -> bool {
        if id.is_empty() || id == root || id.len() > 200 {
            return false;
        }
        if self.children.contains_key(id) {
            return true;
        }
        if (parent != root && !self.children.contains_key(parent)) || self.children.len() >= MAX_CHILDREN {
            return false;
        }
        let number = self.children.len() + 1;
        self.children.insert(id.to_owned(), ChildThread {
            parent: (parent != root).then(|| parent.to_owned()),
            name: format!("Subagent {number}"),
            status: "pending".into(),
            peer: Box::new(Codex { summaries: self.summaries, ..Default::default() }),
            ..Default::default()
        });
        true
    }

    /// The display name of a subagent thread.
    pub fn child_name(&self, id: &str) -> Option<&str> {
        self.children.get(id).map(|c| c.name.as_str())
    }

    /// The running turn of a subagent thread, to interrupt it.
    pub fn child_turn(&self, id: &str) -> Option<&str> {
        self.children.get(id).and_then(|c| c.peer.turn.as_deref())
    }

    /// One subagent's state, and optionally one update of its own
    /// conversation, as a `child_session` update of the root thread.
    fn child_update(&self, root: &str, id: &str, update: Option<Value>) -> Inbound {
        let Some(c) = self.children.get(id) else { return Inbound::Ignored };
        let mut out = json!({"sessionUpdate":"child_session","childId":id,"parentId":c.parent,"name":c.name,
            "status":c.status,"source":"codex","canStop":c.peer.turn.is_some()});
        if let Some(role) = &c.role { out["role"] = json!(role); }
        if let Some(model) = &c.model { out["model"] = json!(model); }
        if let Some(update) = update { out["update"] = update; }
        Inbound::Notification { method: "session/update".into(), params: json!({"sessionId":root,"update":out}) }
    }

    /// A notification of a subagent thread, translated by that thread's own
    /// peer. Its turn ending sets its state; nothing of it ends the root's turn.
    fn child_notification(&mut self, method: &str, p: &Value, root: &str, id: &str) -> Inbound {
        let Some(child) = self.children.get_mut(id) else { return Inbound::Ignored };
        match method {
            "thread/status/changed" => {
                child.status = match p["status"]["type"].as_str() {
                    Some("idle") => "idle",
                    Some("systemError") => "failed",
                    Some("active") if p["status"]["activeFlags"].as_array().is_some_and(|f| !f.is_empty()) => "requires_action",
                    Some("active") => "running",
                    _ => return Inbound::Ignored,
                }.into();
                return self.child_update(root, id, None);
            }
            "thread/name/updated" => {
                if let Some(name) = p["threadName"].as_str().filter(|s| !s.is_empty()) {
                    child.name = name.chars().take(120).collect();
                }
                return self.child_update(root, id, None);
            }
            "thread/closed" => {
                child.status = "shutdown".into();
                return self.child_update(root, id, None);
            }
            "turn/started" => child.status = "running".into(),
            _ => {}
        }
        // The child's peer gates on a turn; any value works, it never answers a prompt.
        let inner = child.peer.notification(method, p, id, Some(0));
        let update = match inner {
            Inbound::Notification { params, .. } => {
                let update = params["update"].clone();
                if matches!(update["sessionUpdate"].as_str(), Some("cursor_update" | "quota_update" | "background_update")) {
                    return Inbound::Ignored;
                }
                Some(update)
            }
            Inbound::Response { result, .. } => {
                child.status = match result.as_ref().and_then(|r| r["stopReason"].as_str()) {
                    Some("end_turn") => "idle",
                    Some("cancelled") => "interrupted",
                    _ => "failed",
                }.into();
                None
            }
            _ => return Inbound::Ignored,
        };
        self.child_update(root, id, update)
    }

    /// The commands still running in background terminals.
    fn background(&self, sid: &str) -> Inbound {
        let items: Vec<Value> = self.procs.iter()
            .map(|(id, pid, command)| json!({"type":"terminal","terminalId":pid,"toolCallId":id,"title":command}))
            .collect();
        Inbound::Notification {
            method: "session/update".into(),
            params: json!({"sessionId":sid,"update":{"sessionUpdate":"background_update","background":items}}),
        }
    }

    pub fn set_skills(&mut self, result: &Value) {
        self.skills = result["data"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|entry| entry["skills"].as_array().into_iter().flatten())
            .filter(|s| s["enabled"] != false)
            .filter_map(|s| {
                let name = s["name"].as_str()?;
                let path = s["path"].as_str()?;
                let description = s["interface"]["shortDescription"]
                    .as_str()
                    .or(s["shortDescription"].as_str())
                    .or(s["description"].as_str())
                    .unwrap_or_default();
                Some((name.to_owned(), description.to_owned(), path.to_owned()))
            })
            .take(300)
            .collect();
    }

    /// The `/` menu for this thread: Codex commands, then skills.
    pub fn commands(&self) -> Value {
        let mut list: Vec<Value> = COMMANDS
            .iter()
            .map(|(name, description, hint)| json!({"name":name,"description":description,"input":{"hint":hint}}))
            .collect();
        for (name, description, _) in &self.skills {
            if !COMMANDS.iter().any(|(c, _, _)| c == name) {
                list.push(json!({"name":name,"description":format!("Skill · {description}")}));
            }
        }
        json!({"sessionUpdate":"available_commands_update","availableCommands":list})
    }

    /// `/name rest` when the prompt is a single text block starting with a
    /// known command or skill.
    fn command<'a>(&self, input: &'a Value) -> Option<(&'a str, &'a str)> {
        let items = input.as_array()?;
        let [item] = items.as_slice() else { return None };
        if item["type"] != "text" {
            return None;
        }
        let text = item["text"].as_str()?.trim_start().strip_prefix('/')?;
        let (name, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
        let known = COMMANDS.iter().any(|(c, _, _)| *c == name) || self.skills.iter().any(|(s, _, _)| s == name);
        known.then_some((name, rest.trim()))
    }

    pub fn prompt(&self, id: i64, sid: &str, input: Value) -> String {
        if let Some((name, rest)) = self.command(&input) {
            match name {
                "review" => {
                    let target = if rest.is_empty() {
                        json!({"type":"uncommittedChanges"})
                    } else {
                        json!({"type":"custom","instructions":rest})
                    };
                    return rpc("review/start", Some(id), json!({"threadId":sid,"target":target,"delivery":"inline"}));
                }
                "compact" => return rpc("thread/compact/start", Some(id), json!({"threadId":sid})),
                // Setting an active goal makes Codex start the turn itself.
                "goal" if !rest.is_empty() => {
                    return rpc("thread/goal/set", Some(id), json!({"threadId":sid,"origin":"user","objective":rest.chars().take(4000).collect::<String>()}));
                }
                "init" => return self.turn(id, sid, json!([{"type":"text","text":INIT_PROMPT}])),
                skill => {
                    if let Some((_, _, path)) = self.skills.iter().find(|(s, _, _)| s == skill) {
                        let text = format!("${skill} {rest}");
                        return self.turn(id, sid, json!([
                            {"type":"skill","name":skill,"path":path},
                            {"type":"text","text":text.trim_end()},
                        ]));
                    }
                }
            }
        }
        self.turn(id, sid, input)
    }

    fn turn(&self, id: i64, sid: &str, input: Value) -> String {
        let mut params = json!({"threadId":sid,"input":input});
        if let Some(model) = &self.model {
            params["model"] = json!(model);
        }
        if let Some(effort) = &self.effort {
            params["effort"] = json!(effort);
        }
        if self.summaries {
            params["summary"] = json!("auto");
        }
        rpc("turn/start", Some(id), params)
    }

    pub fn steer(&self, id: i64, sid: &str, input: Value) -> Result<String, String> {
        let turn = self
            .turn
            .as_deref()
            .ok_or("Wait for Codex to start the turn.")?;
        Ok(rpc(
            "turn/steer",
            Some(id),
            json!({"threadId":sid,"expectedTurnId":turn,"input":input}),
        ))
    }

    fn selected(&self) -> Option<&Value> {
        self.models
            .iter()
            .find(|m| m["value"].as_str() == self.model.as_deref())
    }

    pub fn images(&self) -> bool {
        self.selected().is_some_and(|m| m["images"] == true)
    }

    pub fn configure(&mut self, option: &str, value: &str) -> Result<(), String> {
        match option {
            "model" if self.models.iter().any(|m| m["value"] == value) => {
                self.model = Some(value.to_owned());
                self.effort = self
                    .selected()
                    .and_then(|m| m["default"].as_str())
                    .map(str::to_owned);
            }
            "effort"
                if self
                    .selected()
                    .and_then(|m| m["levels"].as_array())
                    .is_some_and(|levels| levels.iter().any(|l| l["value"] == value)) =>
            {
                self.effort = Some(value.to_owned());
            }
            _ => return Err("This model or reasoning effort is unavailable.".into()),
        }
        Ok(())
    }

    pub fn config(&self) -> Value {
        let mut options = vec![
            json!({"id":"model","name":"Model","category":"model","type":"select",
            "currentValue":self.model,"options":self.models}),
        ];
        if let Some(m) = self
            .selected()
            .filter(|m| m["levels"].as_array().is_some_and(|v| !v.is_empty()))
        {
            options.push(json!({"id":"effort","name":"Reasoning","category":"thought_level","type":"select",
                "currentValue":self.effort.as_deref().or_else(|| m["default"].as_str()),"options":m["levels"]}));
        }
        json!({"configOptions":options,"images":self.images()})
    }

    pub fn set_models(&mut self, result: &Value) {
        self.models = result["data"].as_array().into_iter().flatten()
            .filter(|m| m["hidden"] != true && m["model"].is_string())
            .map(|m| {
                let levels: Vec<_> = m["supportedReasoningEfforts"].as_array().into_iter().flatten()
                    .filter_map(|o| o["reasoningEffort"].as_str()).map(|v| json!({"value":v,"name":v})).collect();
                let images = m["inputModalities"].as_array().is_some_and(|v| v.iter().any(|t| t == "image"));
                json!({"value":m["model"],"name":m["displayName"],"levels":levels,"default":m["defaultReasoningEffort"],"images":images})
            }).collect();
    }

    pub fn notification(
        &mut self,
        method: &str,
        p: &Value,
        sid: &str,
        turn: Option<i64>,
    ) -> Inbound {
        // Account-wide, so it carries no thread.
        if method == "account/rateLimits/updated" && !sid.is_empty() {
            return Inbound::Notification {
                method: "session/update".into(),
                params: json!({"sessionId":sid,"update":{"sessionUpdate":"quota_update","meters":meters(&p["rateLimits"])}}),
            };
        }
        // MCP servers start per process, not per thread.
        if method == "mcpServer/startupStatus/updated" || method == "mcpServer/oauthLogin/completed" {
            let thread = p["threadId"].as_str();
            if thread.is_some_and(|t| t != sid && !self.children.contains_key(t)) {
                return Inbound::Ignored;
            }
            let Some(update) = mcp_notice(method, p) else { return Inbound::Ignored };
            return Inbound::Notification { method: "session/update".into(), params: json!({"sessionId":sid,"update":update}) };
        }
        if method == "thread/started" {
            let t = &p["thread"];
            if let (Some(id), Some(parent)) = (t["id"].as_str(), t["parentThreadId"].as_str()) {
                if self.adopt(sid, id, parent) {
                    let child = self.children.get_mut(id).expect("adopted");
                    if let Some(name) = t["agentNickname"].as_str().filter(|s| !s.is_empty()) {
                        child.name = name.chars().take(120).collect();
                    }
                    child.role = t["agentRole"].as_str().map(|s| s.chars().take(80).collect());
                    child.model = t["model"].as_str().map(str::to_owned);
                    child.status = "running".into();
                    return self.child_update(sid, id, None);
                }
            }
            return Inbound::Ignored;
        }
        if let Some(thread) = p["threadId"].as_str().filter(|t| *t != sid && self.children.contains_key(*t)) {
            let thread = thread.to_owned();
            return self.child_notification(method, p, sid, &thread);
        }
        if p["threadId"] != sid {
            return Inbound::Ignored;
        }
        if method == "thread/name/updated" {
            let Some(title) = p["threadName"].as_str() else { return Inbound::Ignored };
            return Inbound::Notification {
                method: "session/update".into(),
                params: json!({"sessionId":sid,"update":{"sessionUpdate":"session_info_update","title":title}}),
            };
        }
        // A background terminal can finish after its turn ended.
        if method == "item/completed" {
            if let Some(at) = self.procs.iter().position(|(id, ..)| Some(id.as_str()) == p["item"]["id"].as_str()) {
                self.procs.remove(at);
                if turn.is_none() {
                    return self.background(sid);
                }
            }
        }
        if turn.is_none() {
            return Inbound::Ignored;
        }
        let native_turn = p["turnId"].as_str().or_else(|| p["turn"]["id"].as_str());
        if self.turn.is_some() && native_turn != self.turn.as_deref() {
            return Inbound::Ignored;
        }
        let update = match method {
            "turn/started" => {
                self.turn = native_turn.map(str::to_owned);
                // The UI keeps this to rewind to before the turn (thread/revert).
                json!({"sessionUpdate":"cursor_update","cursorId":native_turn,"anchor":{"type":"user_message","position":"before"},"capabilities":{"rewind":{}}})
            }
            "turn/completed" => {
                self.turn = None;
                self.streaming.clear();
                self.output.clear();
                let t = &p["turn"];
                let reason = match t["status"].as_str() {
                    Some("completed") => "end_turn",
                    Some("interrupted") => "cancelled",
                    _ => "failed",
                };
                let error = (reason == "failed").then(|| {
                    t.get("error")
                        .cloned()
                        .unwrap_or(json!({"message":"Codex turn failed"}))
                });
                return Inbound::Response {
                    id: turn.unwrap(),
                    result: Some(json!({"stopReason":reason,"turnId":t["id"],"durationMs":t["durationMs"]})),
                    error,
                };
            }
            // Long commands (dev servers, test watchers) show output as it comes.
            "item/commandExecution/outputDelta" => {
                let Some(id) = p["itemId"].as_str() else { return Inbound::Ignored };
                let buf = self.output.entry(id.to_owned()).or_default();
                buf.push_str(p["delta"].as_str().unwrap_or_default());
                if buf.len() > OUTPUT_TAIL * 2 {
                    let cut = buf.len() - OUTPUT_TAIL;
                    let cut = (cut..buf.len()).find(|i| buf.is_char_boundary(*i)).unwrap_or(buf.len());
                    buf.drain(..cut);
                }
                json!({"sessionUpdate":"tool_call_update","toolCallId":id,"status":"in_progress",
                    "content":[{"type":"content","content":{"type":"text","text":buf.clone()}}]})
            }
            "item/agentMessage/delta" => {
                let id = p["itemId"].as_str().unwrap_or_default();
                if !id.is_empty() {
                    self.streaming.insert(id.to_owned());
                }
                let mut update = json!({"sessionUpdate":"agent_message_chunk","messageId":id,"content":{"type":"text","text":p["delta"]}});
                if self.commentary.contains(id) {
                    update["phase"] = json!("commentary");
                }
                update
            }
            // Each summary part opens with a **heading**: the status line.
            "item/reasoning/summaryTextDelta" => {
                let Some(id) = p["itemId"].as_str() else { return Inbound::Ignored };
                self.streaming.insert(id.to_owned());
                json!({"sessionUpdate":"agent_thought_chunk","messageId":format!("{id}#{}", p["summaryIndex"].as_i64().unwrap_or(0)),
                    "content":{"type":"text","text":p["delta"]}})
            }
            "item/commandExecution/terminalInteraction" => {
                let pid = p["processId"].as_str().unwrap_or_default();
                let command = self.procs.iter().find(|(_, id, _)| id == pid).map(|(.., c)| c.clone()).unwrap_or_default();
                let waiting = p["stdin"].as_str().is_none_or(str::is_empty);
                json!({"sessionUpdate":"status_update","status":if waiting {"Waiting for background terminal"} else {"Interacting with background terminal"},"detail":command})
            }
            "item/mcpToolCall/progress" => {
                json!({"sessionUpdate":"tool_call_update","toolCallId":p["itemId"],"status":"in_progress","progress":p["message"]})
            }
            "item/autoApprovalReview/started" => json!({"sessionUpdate":"status_update","status":"Reviewing approval request"}),
            "item/autoApprovalReview/completed" => json!({"sessionUpdate":"status_update","status":null}),
            "hook/started" => {
                json!({"sessionUpdate":"status_update","status":format!("Running {} hook", p["run"]["eventName"].as_str().unwrap_or("a"))})
            }
            "hook/completed" => {
                let text: Vec<&str> = p["run"]["entries"].as_array().into_iter().flatten().filter_map(|e| e["text"].as_str()).collect();
                let message = p["run"]["statusMessage"].as_str().filter(|s| !s.is_empty());
                if text.is_empty() && message.is_none() {
                    json!({"sessionUpdate":"status_update","status":null})
                } else {
                    json!({"sessionUpdate":"notice","severity":if p["run"]["status"] == "failed" {"warning"} else {"info"},
                        "title":format!("{} hook", p["run"]["eventName"].as_str().unwrap_or("Hook")),"description":message.map_or(text.join("\n"), |m| [m].into_iter().chain(text).collect::<Vec<_>>().join("\n"))})
                }
            }
            // A retried request: the TUI says "Reconnecting".
            "error" if p["willRetry"] == true => {
                json!({"sessionUpdate":"status_update","status":"Reconnecting…","detail":p["error"]["message"]})
            }
            "warning" | "configWarning" | "deprecationNotice" | "guardianWarning" => {
                let text = p["message"].as_str().or(p["summary"].as_str()).unwrap_or_default();
                if text.is_empty() { return Inbound::Ignored }
                json!({"sessionUpdate":"notice","severity":"warning","title":text})
            }
            "model/rerouted" => json!({"sessionUpdate":"notice","severity":"info",
                "title":format!("Switched from {} to {}", p["fromModel"].as_str().unwrap_or("the model"), p["toModel"].as_str().unwrap_or("another model")),
                "description":p["reason"]}),
            // The cumulative total spans many model calls. Only the last
            // request can be compared with a single context window.
            "thread/tokenUsage/updated" => json!({
                "sessionUpdate":"usage_update",
                "used":p["tokenUsage"]["last"]["totalTokens"],
                "total":p["tokenUsage"]["total"]["totalTokens"],
                "size":p["tokenUsage"]["modelContextWindow"],
            }),
            "turn/diff/updated" => json!({"sessionUpdate":"turn_diff","diff":p["diff"]}),
            // An edit's diff while Codex is still writing it.
            "item/fileChange/patchUpdated" => {
                let item = json!({"type":"fileChange","id":p["itemId"],"changes":p["changes"],"status":"inProgress"});
                match item_update(&item, false) {
                    Some(update) => update,
                    None => return Inbound::Ignored,
                }
            }
            "autoApprovalReview/strictReviewRequired" => json!({"sessionUpdate":"notice","severity":"info",
                "title":"Codex will review each remaining command of this turn before it runs"}),
            "turn/plan/updated" => {
                let entries: Vec<_> = p["plan"].as_array().into_iter().flatten().map(|s| json!({
                    "content":s["step"],"status":if s["status"]=="inProgress" {"in_progress"} else {s["status"].as_str().unwrap_or("")}
                })).collect();
                json!({"sessionUpdate":"plan","entries":entries,"explanation":p["explanation"]})
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                let id = item["id"].as_str().unwrap_or_default();
                if item["type"] == "agentMessage" && !done && item["phase"] == "commentary" {
                    self.commentary.insert(id.to_owned());
                }
                // Streamed messages and summaries already arrived as deltas.
                if matches!(item["type"].as_str(), Some("agentMessage" | "reasoning"))
                    && (!done || self.streaming.remove(id))
                {
                    if done {
                        self.commentary.remove(id);
                    }
                    return Inbound::Ignored;
                }
                // The TUI's footer counts these until their item completes.
                if item["type"] == "commandExecution" && !done
                    && item["source"].as_str().is_some_and(|s| s.starts_with("unifiedExec"))
                {
                    if let Some(pid) = item["processId"].as_str() {
                        if !self.procs.iter().any(|(i, ..)| i == id) && self.procs.len() < 32 {
                            let command = display_command(item["command"].as_str().unwrap_or_default());
                            self.procs.push((id.to_owned(), pid.to_owned(), command));
                        }
                    }
                }
                if item["type"] == "collabAgentToolCall" {
                    let sender = item["senderThreadId"].as_str().unwrap_or(sid).to_owned();
                    for id in item["receiverThreadIds"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                        self.adopt(sid, id, &sender);
                    }
                }
                match item_update(item, done) {
                    Some(mut update) => {
                        // The spawn step names its subagents the way the TUI does.
                        for c in update["children"].as_array_mut().into_iter().flatten() {
                            if let Some(child) = c["id"].as_str().and_then(|id| self.children.get(id)) {
                                c["name"] = json!(child.name);
                                if c["status"].is_null() {
                                    c["status"] = json!(child.status);
                                }
                            }
                        }
                        update
                    }
                    None => return Inbound::Ignored,
                }
            }
            _ => return Inbound::Ignored,
        };
        Inbound::Notification {
            method: "session/update".into(),
            params: json!({"sessionId":sid,"update":update}),
        }
    }
}

/// One Codex thread item as the session update the UI renders.
fn item_update(item: &Value, done: bool) -> Option<Value> {
    let kind = item["type"].as_str().unwrap_or_default();
    let id = item["id"].as_str().unwrap_or_default();
    let text = |v: &Value| json!({"type":"content","content":{"type":"text","text":v}});
    match kind {
        "agentMessage" if done => {
            let mut update = json!({"sessionUpdate":"agent_message_chunk","messageId":id,"content":{"type":"text","text":item["text"]}});
            if item["phase"] == "commentary" {
                update["phase"] = json!("commentary");
            }
            return Some(update);
        }
        // Summaries that did not stream: history, or one that came whole.
        "reasoning" if done => {
            let parts: Vec<&str> = item["summary"].as_array().into_iter().flatten()
                .filter_map(Value::as_str).filter(|s| !s.trim().is_empty()).collect();
            if parts.is_empty() {
                return None;
            }
            return Some(json!({"sessionUpdate":"agent_thought","messageId":id,"content":[{"type":"text","text":parts.join("\n\n")}]}));
        }
        "exitedReviewMode" if done => {
            return Some(json!({"sessionUpdate":"agent_message_chunk","messageId":id,"content":{"type":"text","text":item["review"]}}));
        }
        "enteredReviewMode" => {
            return (!done).then(|| json!({"sessionUpdate":"notice","severity":"info","title":"Reviewing","description":item["review"]}));
        }
        "contextCompaction" => {
            return Some(json!({"sessionUpdate":"compaction_update","compactionId":id,"status":if done {"completed"} else {"in_progress"}}));
        }
        "agentMessage" | "exitedReviewMode" | "reasoning" => return None,
        _ => {}
    }
    let mut update = json!({"sessionUpdate":"tool_call_update","toolCallId":id});
    let mut content: Vec<Value> = vec![];
    let mut locations: Vec<Value> = vec![];
    let (title, tool_kind) = match kind {
        "commandExecution" => {
            let command = display_command(item["command"].as_str().unwrap_or("Command"));
            let actions = item["commandActions"].as_array().cloned().unwrap_or_default();
            for a in actions.iter().filter(|a| a["type"] == "read") {
                if let Some(path) = a["path"].as_str() {
                    locations.push(json!({"path":path}));
                }
            }
            if !actions.is_empty() {
                update["actions"] = json!(actions.iter().take(32)
                    .map(|a| json!({"type":a["type"],"name":a["name"],"path":a["path"],"query":a["query"]}))
                    .collect::<Vec<_>>());
            }
            update["command"] = json!(command);
            content.push(text(&item["aggregatedOutput"]));
            explore_title(&actions).unwrap_or((command, "execute"))
        }
        "fileChange" => {
            let changes = item["changes"].as_array().cloned().unwrap_or_default();
            for c in &changes {
                let path = c["path"].as_str().unwrap_or_default();
                locations.push(json!({"path":path}));
                content.push(json!({"type":"diff","path":path,"changeKind":c["kind"]["type"],
                    "movePath":c["kind"]["move_path"],"patch":{"format":"git_patch","text":c["diff"]}}));
            }
            let paths: Vec<&str> = changes.iter().filter_map(|c| c["path"].as_str()).collect();
            let verb = match (changes.len(), changes.first().map(|c| c["kind"]["type"].as_str().unwrap_or(""))) {
                (1, Some("add")) => "Add",
                (1, Some("delete")) => "Delete",
                _ => "Edit",
            };
            (format!("{verb} {}", paths.join(", ")), "edit")
        }
        "mcpToolCall" => {
            let args = item["arguments"].to_string();
            let args = if args == "null" || args == "{}" { String::new() } else { args.chars().take(160).collect() };
            for c in item["result"]["content"].as_array().into_iter().flatten() {
                if let Some(t) = c["text"].as_str() {
                    content.push(text(&json!(t)));
                }
            }
            if let Some(e) = item["error"]["message"].as_str() {
                content.push(text(&json!(e)));
            }
            update["server"] = item["server"].clone();
            (format!("{}.{}({args})", item["server"].as_str().unwrap_or("mcp"), item["tool"].as_str().unwrap_or("tool")), "other")
        }
        "dynamicToolCall" => {
            for c in item["contentItems"].as_array().into_iter().flatten() {
                if let Some(t) = c["text"].as_str() {
                    content.push(text(&json!(t)));
                }
            }
            (item["tool"].as_str().unwrap_or("Tool").to_owned(), "other")
        }
        "collabAgentToolCall" | "subAgentActivity" => {
            if let Some(prompt) = item["prompt"].as_str() {
                content.push(text(&json!(prompt)));
            }
            (format!("Agent · {}", item["tool"].as_str().or(item["agentPath"].as_str()).unwrap_or("Delegated work")), "other")
        }
        "webSearch" => {
            let a = &item["action"];
            let query = item["query"].as_str().unwrap_or_default();
            let title = match a["type"].as_str() {
                Some("openPage") => format!("Open {}", a["url"].as_str().unwrap_or("page")),
                Some("findInPage") => format!("Find \"{}\" in {}", a["pattern"].as_str().unwrap_or_default(), a["url"].as_str().unwrap_or("page")),
                _ if !query.is_empty() => format!("Search the web for {query}"),
                _ => "Search the web".to_owned(),
            };
            (title, "fetch")
        }
        "plan" if done => (item["text"].as_str().unwrap_or("Plan").to_owned(), "other"),
        _ => return None,
    };
    let failed = matches!(
        item["status"].as_str(),
        Some("failed" | "declined" | "cancelled")
    ) || item["exitCode"].as_i64().is_some_and(|n| n != 0);
    let status = if !done {
        "in_progress"
    } else if failed {
        "failed"
    } else {
        "completed"
    };
    let mut children = vec![];
    for id in item["receiverThreadIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        children.push(json!({"id":id,"status":item["agentsStates"][id]["status"],"name":item["agentsStates"][id]["agentNickname"]}));
    }
    if let Some(id) = item["agentThreadId"].as_str() {
        children
            .push(json!({"id":id,"name":item["agentPath"],"status":item["kind"]}));
    }
    for (key, value) in [
        ("title", json!(title)), ("status", json!(status)), ("kind", json!(tool_kind)), ("children", json!(children)),
        ("cwd", item["cwd"].clone()), ("exitCode", item["exitCode"].clone()), ("content", json!(content)),
        ("durationMs", item["durationMs"].clone()), ("startedAtMs", item["startedAtMs"].clone()),
    ] {
        update[key] = value;
    }
    if !locations.is_empty() {
        locations.truncate(16);
        update["locations"] = json!(locations);
    }
    Some(update)
}

/// A resumed thread's earlier turns (`thread/resume` returns them) as session
/// updates, so a past conversation shows its history. Your messages come back
/// as `user_message_chunk`, which the UI accepts only from a replay.
pub(super) fn history(result: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    for turn in result["thread"]["turns"].as_array().into_iter().flatten() {
        for item in turn["items"].as_array().into_iter().flatten() {
            if item["type"] == "userMessage" {
                let text: Vec<&str> = item["content"].as_array().into_iter().flatten()
                    .filter(|c| c["type"] == "text").filter_map(|c| c["text"].as_str()).collect();
                if !text.is_empty() {
                    out.push(json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":text.join("\n")}}));
                }
            } else if let Some(update) = item_update(item, true) {
                out.push(update);
            }
        }
    }
    out
}

/// An MCP server failing to start, or a sign-in finishing, as a notice.
fn mcp_notice(method: &str, p: &Value) -> Option<Value> {
    let name = p["name"].as_str().unwrap_or("An MCP server");
    if method == "mcpServer/oauthLogin/completed" {
        return Some(if p["success"] == true {
            json!({"sessionUpdate":"notice","severity":"info","title":format!("Signed in to {name}")})
        } else {
            json!({"sessionUpdate":"notice","severity":"warning","title":format!("Signing in to {name} failed"),"description":p["error"]})
        });
    }
    if p["status"] != "failed" {
        return None;
    }
    let title = if p["failureReason"] == "reauthenticationRequired" {
        format!("{name} needs you to sign in again; its tools are unavailable")
    } else {
        format!("{name} failed to start; its tools are unavailable")
    };
    Some(json!({"sessionUpdate":"notice","severity":"warning","title":title,"description":p["error"]}))
}

/// The pieces of an MCP elicitation the UI asks with: `("acp", params)` for a
/// form, `("url", params)` for a link to open. Both answer `{action, content}`.
pub(super) fn elicitation(p: &Value) -> Option<(&'static str, Value)> {
    let server = p["serverName"].as_str().unwrap_or("An MCP server");
    match p["mode"].as_str()? {
        "url" => {
            let url = p["url"].as_str().filter(|u| u.starts_with("https://") || u.starts_with("http://"))?;
            Some(("url", json!({"message":p["message"],"url":url,"serverName":server})))
        }
        "form" | "openai/form" | "openaiForm" => {
            Some(("acp", json!({"message":p["message"],"requestedSchema":p["requestedSchema"],"serverName":server})))
        }
        _ => None,
    }
}

impl Codex {
    /// A Codex approval request as an ACP permission request, for the root
    /// thread or one of its subagents (named in the title and `_child`).
    /// A permissions request carries what it asks for in `_grant`.
    pub fn approval(&self, method: &str, p: &Value, sid: &str) -> Option<Value> {
        let thread = p["threadId"].as_str()?;
        let child = (thread != sid).then(|| self.child_name(thread)).flatten();
        if thread != sid && child.is_none() {
            return None;
        }
        let mut grant = None;
        let title = match method {
            "item/commandExecution/requestApproval" => p["command"].as_str().or(p["reason"].as_str())?.to_owned(),
            "item/fileChange/requestApproval" => p["reason"].as_str().unwrap_or("Apply file changes").to_owned(),
            "item/permissions/requestApproval" => {
                grant = Some(p["permissions"].clone());
                permissions_title(&p["permissions"], p["reason"].as_str())
            }
            _ => return None,
        };
        let title = match child {
            Some(name) => format!("{name} · {title}"),
            None => title,
        };
        let mut options = vec![];
        let offered: &[(&str, &str, &str)] = if grant.is_some() {
            &[("turn", "Allow for this turn", "allow_once"), ("session", "Allow for this conversation", "allow_always"), ("decline", "Decline", "reject_once")]
        } else {
            &[("accept", "Allow once", "allow_once"), ("decline", "Decline", "reject_once")]
        };
        for (id, label, kind) in offered {
            if grant.is_some() || p["availableDecisions"].as_array().map_or(true, |allowed| allowed.iter().any(|v| v == id)) {
                options.push(json!({"optionId":id,"name":label,"kind":kind}));
            }
        }
        let mut request = json!({"sessionId":sid,"toolCall":{"toolCallId":p["itemId"],"title":title,"cwd":p["cwd"],"path":p["grantRoot"],"reason":p["reason"]},"options":options});
        if let (Some(name), Some(thread)) = (child, Some(thread)) {
            request["_child"] = json!({"id":thread,"name":name});
        }
        if let Some(grant) = grant {
            request["_grant"] = grant;
        }
        Some(request)
    }
}

/// What a permissions request asks for, in a line.
fn permissions_title(asked: &Value, reason: Option<&str>) -> String {
    let mut parts = vec![];
    if !asked["network"].is_null() {
        parts.push("network access".to_owned());
    }
    let fs = &asked["fileSystem"];
    let paths = |key: &str| fs[key].as_array().into_iter().flatten().filter_map(Value::as_str).take(4).collect::<Vec<_>>().join(", ");
    for (key, verb) in [("write", "write to"), ("read", "read")] {
        let p = paths(key);
        if !p.is_empty() {
            parts.push(format!("{verb} {p}"));
        }
    }
    let asked = if parts.is_empty() { "extra permissions".to_owned() } else { parts.join(" and ") };
    match reason.filter(|r| !r.is_empty()) {
        Some(r) => format!("Allow {asked}? {r}"),
        None => format!("Allow {asked}?"),
    }
}

#[cfg(test)]
mod tests {

    fn sent(line: String) -> Value {
        serde_json::from_str(&line).unwrap()
    }

    fn event(peer: &mut Codex, method: &str, params: Value) -> Value {
        match peer.notification(method, &params, "t", Some(5)) {
            Inbound::Notification { params, .. } => params["update"].clone(),
            _ => Value::Null,
        }
    }

    #[test]
    fn commands_read_the_way_the_tui_shows_them() {
        assert_eq!(super::display_command(r#"/bin/zsh -lc 'ls -la && cat ./README.txt'"#), "ls -la && cat ./README.txt");
        assert_eq!(super::display_command(r#"bash -c "echo hi""#), "echo hi");
        assert_eq!(super::display_command(r#"/bin/zsh -lc 'echo '\''x'\'''"#), "echo 'x'");
        assert_eq!(super::display_command("npm test"), "npm test");
        let item = json!({"type":"commandExecution","id":"c","command":"/bin/zsh -lc 'ls && cat a.txt b.txt'","status":"completed","exitCode":0,"durationMs":40,
            "commandActions":[{"type":"listFiles","command":"ls","path":null},{"type":"read","command":"cat a.txt","name":"a.txt","path":"/p/a.txt"},{"type":"read","command":"cat b.txt","name":"b.txt","path":"/p/b.txt"}]});
        let u = super::item_update(&item, true).unwrap();
        assert_eq!(u["title"], "List . · Read a.txt, b.txt");
        assert_eq!(u["kind"], "search");
        assert_eq!(u["command"], "ls && cat a.txt b.txt");
        assert_eq!(u["locations"], json!([{"path":"/p/a.txt"},{"path":"/p/b.txt"}]));
        assert_eq!(u["durationMs"], 40);
        let plain = json!({"type":"commandExecution","id":"d","command":"/bin/zsh -lc 'npm test'","status":"inProgress",
            "commandActions":[{"type":"unknown","command":"npm test"}]});
        let u = super::item_update(&plain, false).unwrap();
        assert_eq!((u["title"].as_str(), u["kind"].as_str()), (Some("npm test"), Some("execute")));
    }

    #[test]
    fn reasoning_summaries_are_requested_and_stream_as_thoughts() {
        let mut peer = Codex { summaries: true, ..Default::default() };
        assert_eq!(sent(peer.turn(1, "t", json!([])))["params"]["summary"], "auto");
        event(&mut peer, "turn/started", json!({"threadId":"t","turn":{"id":"n"}}));
        let u = event(&mut peer, "item/reasoning/summaryTextDelta", json!({"threadId":"t","turnId":"n","itemId":"rs","summaryIndex":1,"delta":"**Inspecting the loader**"}));
        assert_eq!(u, json!({"sessionUpdate":"agent_thought_chunk","messageId":"rs#1","content":{"type":"text","text":"**Inspecting the loader**"}}));
        // the streamed item does not repeat on completion; an unstreamed one comes whole
        let done = json!({"threadId":"t","turnId":"n","item":{"type":"reasoning","id":"rs","summary":["**Inspecting the loader**"],"content":[]}});
        assert_eq!(event(&mut peer, "item/completed", done.clone()), Value::Null);
        assert_eq!(event(&mut peer, "item/completed", done)["sessionUpdate"], "agent_thought");
    }

    #[test]
    fn commentary_rate_limits_and_background_terminals() {
        let mut peer = Codex::default();
        event(&mut peer, "turn/started", json!({"threadId":"t","turn":{"id":"n"}}));
        event(&mut peer, "item/started", json!({"threadId":"t","turnId":"n","item":{"type":"agentMessage","id":"m","text":"","phase":"commentary"}}));
        let u = event(&mut peer, "item/agentMessage/delta", json!({"threadId":"t","turnId":"n","itemId":"m","delta":"Looking first."}));
        assert_eq!((u["phase"].as_str(), u["messageId"].as_str()), (Some("commentary"), Some("m")));
        let limits = event(&mut peer, "account/rateLimits/updated", json!({"rateLimits":{"primary":{"usedPercent":7,"windowDurationMins":10080,"resetsAt":100},"secondary":{"usedPercent":40,"windowDurationMins":300,"resetsAt":null}}}));
        assert_eq!(limits["meters"], json!([{"meterId":"primary","label":"Weekly limit","usedPercent":7.0,"resetsAtMs":100000},{"meterId":"secondary","label":"5-hour limit","usedPercent":40.0}]));
        let server = json!({"threadId":"t","turnId":"n","item":{"type":"commandExecution","id":"c","command":"npm run dev","status":"inProgress","source":"unifiedExecStartup","processId":"42","commandActions":[]}});
        event(&mut peer, "item/started", server);
        let wait = event(&mut peer, "item/commandExecution/terminalInteraction", json!({"threadId":"t","turnId":"n","itemId":"c","processId":"42","stdin":""}));
        assert_eq!((wait["status"].as_str(), wait["detail"].as_str()), (Some("Waiting for background terminal"), Some("npm run dev")));
        peer.notification("turn/completed", &json!({"threadId":"t","turn":{"id":"n","status":"completed"}}), "t", Some(5));
        // after the turn, the terminal's completion still updates the list
        let gone = match peer.notification("item/completed", &json!({"threadId":"t","item":{"type":"commandExecution","id":"c","status":"completed"}}), "t", None) {
            Inbound::Notification { params, .. } => params["update"].clone(),
            _ => Value::Null,
        };
        assert_eq!(gone, json!({"sessionUpdate":"background_update","background":[]}));
    }

    #[test]
    fn file_changes_keep_each_diff() {
        let item = json!({"type":"fileChange","id":"f","status":"completed","changes":[{"path":"/p/a.rs","kind":{"type":"add"},"diff":"+fn a() {}\n"}]});
        let u = super::item_update(&item, true).unwrap();
        assert_eq!(u["title"], "Add /p/a.rs");
        assert_eq!(u["content"][0]["patch"]["text"], "+fn a() {}\n");
        assert_eq!(u["content"][0]["changeKind"], "add");
    }

    #[test]
    fn resumed_thread_history_becomes_updates() {
        let result = json!({"thread":{"turns":[{"items":[
            {"type":"userMessage","id":"u","content":[{"type":"text","text":"Fix it"},{"type":"image","url":"x"}]},
            {"type":"reasoning","id":"r"},
            {"type":"commandExecution","id":"c","command":"npm test","status":"completed","exitCode":1},
            {"type":"agentMessage","id":"m","text":"Done"}
        ]}]}});
        let updates = super::history(&result);
        assert_eq!(updates.len(), 3);
        assert_eq!(updates[0], json!({"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Fix it"}}));
        assert_eq!(updates[1]["status"], "failed");
        assert_eq!(updates[1]["title"], "npm test");
        assert_eq!(updates[2]["content"]["text"], "Done");
        assert!(super::history(&json!({"thread":{}})).is_empty());
    }

    #[test]
    fn slash_commands_map_to_app_server_methods() {
        let mut peer = Codex::default();
        peer.set_skills(&json!({"data":[{"cwd":"/p","skills":[
            {"name":"deploy","description":"Ship it","path":"/s/deploy/SKILL.md","enabled":true},
            {"name":"off","description":"Disabled","path":"/s/off/SKILL.md","enabled":false},
        ]}]}));
        let names: Vec<_> = peer.commands()["availableCommands"].as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap().to_owned()).collect();
        assert_eq!(names, ["goal", "review", "compact", "init", "deploy"]);
        let text = |t: &str| json!([{"type":"text","text":t}]);
        let goal = sent(peer.prompt(7, "t", text("/goal ship the fix")));
        assert_eq!(goal["method"], "thread/goal/set");
        assert_eq!(goal["params"], json!({"threadId":"t","origin":"user","objective":"ship the fix"}));
        assert_eq!(sent(goal_request(3, "t", "pause").unwrap())["params"]["status"], "paused");
        assert_eq!(sent(goal_request(3, "t", "clear").unwrap())["method"], "thread/goal/clear");
        assert!(goal_request(3, "t", "nope").is_none());
        let review = sent(peer.prompt(7, "t", text("/review")));
        assert_eq!(review["method"], "review/start");
        assert_eq!(review["params"]["target"], json!({"type":"uncommittedChanges"}));
        let custom = sent(peer.prompt(7, "t", text("/review focus on auth")));
        assert_eq!(custom["params"]["target"], json!({"type":"custom","instructions":"focus on auth"}));
        assert_eq!(sent(peer.prompt(7, "t", text("/compact")))["method"], "thread/compact/start");
        let init = sent(peer.prompt(7, "t", text("/init")));
        assert_eq!(init["method"], "turn/start");
        assert!(init["params"]["input"][0]["text"].as_str().unwrap().contains("AGENTS.md"));
        let skill = sent(peer.prompt(7, "t", text("/deploy to staging")));
        assert_eq!(skill["params"]["input"][0], json!({"type":"skill","name":"deploy","path":"/s/deploy/SKILL.md"}));
        assert_eq!(skill["params"]["input"][1]["text"], "$deploy to staging");
        // Unknown commands, attachments and plain text pass through unchanged.
        for input in [text("/unknown x"), text("/off"), text("hello /review"),
            json!([{"type":"text","text":"/review"},{"type":"text","text":"excerpt"}])] {
            let line = sent(peer.prompt(7, "t", input.clone()));
            assert_eq!(line["method"], "turn/start");
            assert_eq!(line["params"]["input"], input);
        }
    }

    use super::*;
    #[test]
    fn usage_tracks_the_last_request_in_this_turn() {
        let mut peer = Codex::default();
        peer.notification(
            "turn/started",
            &json!({"threadId":"t","turn":{"id":"n"}}),
            "t",
            Some(5),
        );
        let usage = json!({"threadId":"t","turnId":"n","tokenUsage":{
            "last":{"totalTokens":25},"total":{"totalTokens":175},"modelContextWindow":100
        }});
        let event = peer.notification("thread/tokenUsage/updated", &usage, "t", Some(5));
        assert!(matches!(event, Inbound::Notification { params, .. }
            if params["update"] == json!({"sessionUpdate":"usage_update","used":25,"total":175,"size":100})));
        assert!(matches!(
            peer.notification("thread/tokenUsage/updated", &usage, "other", Some(5)),
            Inbound::Ignored
        ));
    }

    #[test]
    fn stream_ends_only_on_matching_completed_turn() {
        let mut peer = Codex::default();
        peer.notification(
            "turn/started",
            &json!({"threadId":"t","turn":{"id":"n"}}),
            "t",
            Some(5),
        );
        assert!(matches!(
            peer.notification(
                "turn/completed",
                &json!({"threadId":"t","turn":{"id":"old"}}),
                "t",
                Some(5)
            ),
            Inbound::Ignored
        ));
        assert!(matches!(
            peer.notification(
                "item/agentMessage/delta",
                &json!({"threadId":"t","turnId":"n","itemId":"i","delta":"Hi"}),
                "t",
                Some(5)
            ),
            Inbound::Notification { .. }
        ));
        assert!(matches!(peer.notification("item/completed",&json!({"threadId":"t","turnId":"n","item":{"id":"i","type":"agentMessage","text":"Hi"}}),"t",Some(5)),Inbound::Ignored));
        assert!(matches!(
            peer.notification(
                "turn/completed",
                &json!({"threadId":"t","turn":{"id":"n","status":"completed"}}),
                "t",
                Some(5)
            ),
            Inbound::Response {
                id: 5,
                error: None,
                ..
            }
        ));
    }
    #[test]
    fn no_unoffered_decisions() {
        let p = json!({"threadId":"t","command":"make","availableDecisions":["decline"]});
        assert!(Codex::default().approval("item/commandExecution/requestApproval", &p, "other").is_none());
        assert_eq!(
            Codex::default().approval("item/commandExecution/requestApproval", &p, "t").unwrap()["options"][0]
                ["optionId"],
            "decline"
        );
    }

    #[test]
    fn subagent_threads_stream_into_their_own_view() {
        let mut peer = Codex::default();
        // the spawn names the child; its thread announces itself
        let started = peer.notification("thread/started", &json!({"thread":{"id":"kid","parentThreadId":"t","agentNickname":"Ada","agentRole":"explorer","model":"gpt-5"}}), "t", None);
        let Inbound::Notification { params, .. } = started else { panic!("announce") };
        assert_eq!(params["sessionId"], "t");
        assert_eq!(params["update"]["sessionUpdate"], "child_session");
        assert_eq!(params["update"]["name"], "Ada");
        assert_eq!(params["update"]["role"], "explorer");
        // an unknown parent cannot introduce a thread
        assert!(matches!(peer.notification("thread/started", &json!({"thread":{"id":"x","parentThreadId":"other"}}), "t", None), Inbound::Ignored));
        // the child's turn and messages are its own, even with no root turn
        peer.notification("turn/started", &json!({"threadId":"kid","turn":{"id":"k1"}}), "t", None);
        assert_eq!(peer.child_turn("kid"), Some("k1"));
        let Inbound::Notification { params, .. } = peer.notification("item/agentMessage/delta", &json!({"threadId":"kid","turnId":"k1","itemId":"m","delta":"Found it"}), "t", None) else { panic!("delta") };
        assert_eq!(params["update"]["childId"], "kid");
        assert_eq!(params["update"]["update"]["content"]["text"], "Found it");
        assert_eq!(params["update"]["canStop"], true);
        // its turn ending sets its state, never answers the root's prompt
        let Inbound::Notification { params, .. } = peer.notification("turn/completed", &json!({"threadId":"kid","turn":{"id":"k1","status":"completed"}}), "t", None) else { panic!("end") };
        assert_eq!(params["update"]["status"], "idle");
        assert_eq!(peer.child_turn("kid"), None);
        // the spawn step shows the child's name
        peer.notification("turn/started", &json!({"threadId":"t","turn":{"id":"n"}}), "t", Some(5));
        let Inbound::Notification { params, .. } = peer.notification("item/completed", &json!({"threadId":"t","turnId":"n","item":{"type":"collabAgentToolCall","id":"c","tool":"spawnAgent","status":"completed","senderThreadId":"t","receiverThreadIds":["kid"],"agentsStates":{"kid":{"status":"running"}}}}), "t", Some(5)) else { panic!("collab") };
        assert_eq!(params["update"]["children"][0]["name"], "Ada");
    }

    #[test]
    fn subagent_and_permission_requests_reach_the_user() {
        let mut peer = Codex::default();
        peer.adopt("t", "kid", "t");
        let ask = json!({"threadId":"kid","turnId":"k","itemId":"i","command":"rm -rf build"});
        let request = peer.approval("item/commandExecution/requestApproval", &ask, "t").unwrap();
        assert_eq!(request["sessionId"], "t");
        assert_eq!(request["toolCall"]["title"], "Subagent 1 · rm -rf build");
        assert_eq!(request["_child"]["id"], "kid");
        let more = json!({"threadId":"t","turnId":"n","itemId":"p","reason":"needs the registry","permissions":{"network":{"enabled":true},"fileSystem":{"write":["/tmp/x"],"read":null}}});
        let request = peer.approval("item/permissions/requestApproval", &more, "t").unwrap();
        assert_eq!(request["toolCall"]["title"], "Allow network access and write to /tmp/x? needs the registry");
        assert_eq!(request["_grant"]["network"]["enabled"], true);
        let ids: Vec<&str> = request["options"].as_array().unwrap().iter().map(|o| o["optionId"].as_str().unwrap()).collect();
        assert_eq!(ids, ["turn", "session", "decline"]);
        // MCP elicitations: a form asks in place, a link only over http(s)
        let (source, form) = elicitation(&json!({"mode":"form","serverName":"linear","message":"Which team?","requestedSchema":{"type":"object"}})).unwrap();
        assert_eq!((source, form["serverName"].as_str()), ("acp", Some("linear")));
        assert_eq!(elicitation(&json!({"mode":"url","url":"https://x.dev/auth","message":"Sign in"})).unwrap().0, "url");
        assert!(elicitation(&json!({"mode":"url","url":"file:///etc/passwd","message":"x"})).is_none());
    }

    #[test]
    fn failing_mcp_servers_and_live_patches_show() {
        let mut peer = Codex::default();
        let Inbound::Notification { params, .. } = peer.notification("mcpServer/startupStatus/updated", &json!({"threadId":null,"name":"github","status":"failed","error":"exit 1","failureReason":null}), "t", None) else { panic!("notice") };
        assert_eq!(params["update"]["sessionUpdate"], "notice");
        assert!(params["update"]["title"].as_str().unwrap().starts_with("github failed to start"));
        assert!(matches!(peer.notification("mcpServer/startupStatus/updated", &json!({"name":"github","status":"ready"}), "t", None), Inbound::Ignored));
        peer.notification("turn/started", &json!({"threadId":"t","turn":{"id":"n"}}), "t", Some(5));
        let Inbound::Notification { params, .. } = peer.notification("item/fileChange/patchUpdated", &json!({"threadId":"t","turnId":"n","itemId":"f","changes":[{"path":"a.ts","kind":{"type":"update"},"diff":"@@ -1 +1 @@"}]}), "t", Some(5)) else { panic!("patch") };
        assert_eq!(params["update"]["toolCallId"], "f");
        assert_eq!(params["update"]["status"], "in_progress");
        assert_eq!(params["update"]["content"][0]["type"], "diff");
    }
}
