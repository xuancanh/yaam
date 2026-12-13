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
}

pub(super) fn initialize() -> String {
    rpc(
        "initialize",
        Some(super::ID_INITIALIZE),
        json!({"clientInfo":{"name":"yaam","title":"YAAM","version":env!("CARGO_PKG_VERSION")}}),
    )
}

pub(super) fn thread(cwd: &str, resume: Option<&str>) -> String {
    let mut params = json!({"cwd":cwd,"approvalPolicy":"on-request","sandbox":"workspace-write"});
    let method = match resume {
        Some(id) => {
            params["threadId"] = json!(id);
            "thread/resume"
        }
        None => "thread/start",
    };
    rpc(method, Some(super::ID_NEW_SESSION), params)
}

impl Codex {
    pub fn prompt(&self, id: i64, sid: &str, input: Value) -> String {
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
                return Inbound::Ignored;
            }
            "turn/completed" => {
                self.turn = None;
                self.streaming.clear();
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
                let kind = item["type"].as_str().unwrap_or_default();
                if kind == "agentMessage" {
                    if !done
                        || self
                            .streaming
                            .remove(item["id"].as_str().unwrap_or_default())
                    {
                        return Inbound::Ignored;
                    }
                    json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":item["text"]}})
                } else {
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
                        "webSearch" => {
                            format!("Search · {}", item["query"].as_str().unwrap_or_default())
                        }
                        "plan" if done => item["text"].as_str().unwrap_or("Plan").to_owned(),
                        _ => return Inbound::Ignored,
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
                    json!({"sessionUpdate":"tool_call_update","toolCallId":item["id"],"title":title,"status":status,"kind":tool_kind,
                        "children":children,"cwd":item["cwd"],"exitCode":item["exitCode"],
                        "content":[{"type":"content","content":{"type":"text","text":item["aggregatedOutput"]}}]})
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
            if params["update"] == json!({"sessionUpdate":"usage_update","used":25,"size":100})));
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
