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
    streaming: HashSet<String>,
    /// Enabled skills from skills/list: (name, description, SKILL.md path).
    skills: Vec<(String, String, String)>,
    /// Live output of running commands, by item id: the tail the UI shows.
    output: std::collections::HashMap<String, String>,
}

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
        if p["threadId"] != sid || turn.is_none() {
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
                    result: Some(json!({"stopReason":reason,"turnId":t["id"]})),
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
                if let Some(id) = p["itemId"].as_str() {
                    self.streaming.insert(id.to_owned());
                }
                json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":p["delta"]}})
            }
            // The cumulative total spans many model calls. Only the last
            // request can be compared with a single context window.
            "thread/tokenUsage/updated" => json!({
                "sessionUpdate":"usage_update",
                "used":p["tokenUsage"]["last"]["totalTokens"],
                "total":p["tokenUsage"]["total"]["totalTokens"],
                "size":p["tokenUsage"]["modelContextWindow"],
            }),
            "turn/diff/updated" => json!({"sessionUpdate":"turn_diff","diff":p["diff"]}),
            "turn/plan/updated" => {
                let entries: Vec<_> = p["plan"].as_array().into_iter().flatten().map(|s| json!({
                    "content":s["step"],"status":if s["status"]=="inProgress" {"in_progress"} else {s["status"].as_str().unwrap_or("")}
                })).collect();
                json!({"sessionUpdate":"plan","entries":entries})
            }
            "item/started" | "item/completed" => {
                let item = &p["item"];
                let done = method == "item/completed";
                // Streamed messages already arrived as deltas.
                if item["type"] == "agentMessage"
                    && (!done || self.streaming.remove(item["id"].as_str().unwrap_or_default()))
                {
                    return Inbound::Ignored;
                }
                match item_update(item, done) {
                    Some(update) => update,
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
    match kind {
        "agentMessage" if done => {
            return Some(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":item["text"]}}));
        }
        "exitedReviewMode" if done => {
            return Some(json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":item["review"]}}));
        }
        "agentMessage" | "exitedReviewMode" => return None,
        _ => {}
    }
    let title = match kind {
        "commandExecution" => {
            item["command"].as_str().unwrap_or("Command").to_owned()
        }
        "fileChange" => format!(
            "Edit {}",
            item["changes"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|c| c["path"].as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ),
        "mcpToolCall" | "dynamicToolCall" => {
            item["tool"].as_str().unwrap_or("Tool").to_owned()
        }
        "collabAgentToolCall" | "subAgentActivity" => format!(
            "Agent · {}",
            item["tool"]
                .as_str()
                .or(item["agentPath"].as_str())
                .unwrap_or("Delegated work")
        ),
        "contextCompaction" => "Compact context".to_owned(),
        "webSearch" => {
            format!("Search · {}", item["query"].as_str().unwrap_or_default())
        }
        "plan" if done => item["text"].as_str().unwrap_or("Plan").to_owned(),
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
    let tool_kind = match kind {
        "commandExecution" => "execute",
        "fileChange" => "edit",
        "webSearch" => "fetch",
        _ => "other",
    };
    let update = json!({"sessionUpdate":"tool_call_update","toolCallId":item["id"],"title":title,"status":status,"kind":tool_kind,
        "children":children,"cwd":item["cwd"],"exitCode":item["exitCode"],
        "content":[{"type":"content","content":{"type":"text","text":item["aggregatedOutput"]}}]});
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

pub(super) fn approval(method: &str, p: &Value, sid: &str) -> Option<Value> {
    if p["threadId"] != sid {
        return None;
    }
    let title = match method {
        "item/commandExecution/requestApproval" => p["command"].as_str().or(p["reason"].as_str())?,
        "item/fileChange/requestApproval" => p["reason"].as_str().unwrap_or("Apply file changes"),
        _ => return None,
    };
    let mut options = vec![];
    for (id, label, kind) in [
        ("accept", "Allow once", "allow_once"),
        ("decline", "Decline", "reject_once"),
    ] {
        if p["availableDecisions"]
            .as_array()
            .map_or(true, |allowed| allowed.iter().any(|v| v == id))
        {
            options.push(json!({"optionId":id,"name":label,"kind":kind}));
        }
    }
    Some(
        json!({"sessionId":sid,"toolCall":{"toolCallId":p["itemId"],"title":title,"cwd":p["cwd"],"path":p["grantRoot"],"reason":p["reason"]},"options":options}),
    )
}

#[cfg(test)]
mod tests {

    fn sent(line: String) -> Value {
        serde_json::from_str(&line).unwrap()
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
        assert!(approval("item/commandExecution/requestApproval", &p, "other").is_none());
        assert_eq!(
            approval("item/commandExecution/requestApproval", &p, "t").unwrap()["options"][0]
                ["optionId"],
            "decline"
        );
    }
}
