//! ACP preview. Foreground activity and insertion receipts are independent.
//! The rest of YAAM consumes the same terminal event as a v1 prompt response.
use super::{json, Inbound, Value};

#[derive(Default)]
pub(super) struct Peer {
    running: bool,
    waiting: bool,
    idle: Option<Value>,
    error: Option<Value>,
    pub initial: Option<Value>,
    children: std::collections::HashMap<String, Child>,
    pub buffered: Vec<Value>,
}

pub(super) fn capabilities(init: &Value, servers: &mut [Value]) -> Result<Value, &'static str> {
    let session = &init["capabilities"]["session"];
    if !session.is_object() {
        return Err("The agent does not support ACP v2 sessions.");
    }
    for server in servers {
        if server.get("type").is_none() {
            server["type"] = json!("stdio");
        }
        let kind = server["type"].as_str().unwrap_or("");
        if !matches!(kind, "http" | "stdio") || !session["mcp"][kind].is_object() {
            return Err("Unsupported MCP transport. Deselect the server and restart.");
        }
    }
    Ok(
        json!({"promptCapabilities":{"image":session["prompt"]["image"].is_object()},
        "mcpCapabilities":{"http":session["mcp"]["http"].is_object()},"sessionCapabilities":{"resume":{}}}),
    )
}

#[derive(Default)]
struct Child {
    parent: String,
    name: String,
    status: String,
    tools: Vec<(String, String, String)>,
    /// Tool calls seen in all, beyond the last few kept.
    steps: usize,
    /// What the parent asked, and what the child reported back.
    prompt: String,
    report: String,
}

impl Peer {
    fn path(&self, sid: &str) -> Vec<String> {
        let mut labels = vec![];
        let mut child = self.children.get(sid);
        while let Some(c) = child {
            labels.push(c.name.clone());
            if labels.len() == 12 {
                break;
            }
            child = self.children.get(&c.parent);
        }
        labels.reverse();
        labels
    }

    // Only a known parent can introduce a child. Child updates cannot
    // complete the parent turn or append text to the parent's transcript.
    pub fn child(&mut self, root: &str, params: &Value) -> Option<Value> {
        let source = params["sessionId"].as_str()?;
        if source != root && !self.children.contains_key(source) {
            return None;
        }
        let update = &params["update"];
        let kind = update["sessionUpdate"].as_str()?;
        let id = if kind == "session_message" {
            let text: String = update["content"].as_array().into_iter().flatten()
                .filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n").chars().take(4000).collect();
            let sender = update["senderSessionId"].as_str().filter(|s| self.children.contains_key(*s));
            let recipient = update["recipientSessionId"].as_str().filter(|s| self.children.contains_key(*s));
            match (sender, recipient) {
                (Some(child), _) => {
                    self.children.get_mut(child)?.report = text;
                    child
                }
                (None, Some(child)) => {
                    self.children.get_mut(child)?.prompt = text;
                    child
                }
                _ => return None,
            }
        } else if kind == "subagent_update" {
            let sid = update["sessionId"].as_str()?;
            if sid == root
                || sid.is_empty()
                || sid.len() > 512
                || self.children.len() >= 128 && !self.children.contains_key(sid)
            {
                return None;
            }
            let number = self.children.len() + 1;
            let child = self
                .children
                .entry(sid.to_owned())
                .or_insert_with(|| Child {
                    parent: source.to_owned(),
                    name: format!("Subagent {number}"),
                    ..Default::default()
                });
            if child.parent != source {
                return None;
            }
            if let Some(title) = update["title"].as_str().filter(|s| !s.is_empty()) {
                child.name = title.chars().take(120).collect();
            }
            if let Some(state) = update.get("state") {
                child.status = state["state"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .take(40)
                    .collect();
            }
            sid
        } else {
            let child = self.children.get_mut(source)?;
            match kind {
                "state_update" => {
                    child.status = update["state"].as_str()?.chars().take(40).collect()
                }
                "tool_call_update" => {
                    let tool = update["toolCallId"].as_str()?;
                    if tool.len() > 512 {
                        return None;
                    }
                    let idx = child.tools.iter().position(|t| t.0 == tool);
                    if idx.is_none() {
                        child.steps += 1;
                    }
                    let mut row = idx
                        .map(|i| child.tools.remove(i))
                        .unwrap_or_else(|| (tool.to_owned(), "Tool".to_string(), "".to_string()));
                    if let Some(title) = update["title"].as_str() {
                        row.1 = title.chars().take(128).collect();
                    }
                    if let Some(status) = update["status"].as_str() {
                        row.2 = status.chars().take(40).collect();
                    }
                    child.tools.push(row);
                    if child.tools.len() > 24 {
                        child.tools.remove(0);
                    }
                }
                _ => return None,
            }
            source
        };
        let c = self.children.get(id)?;
        let tools = c
            .tools
            .iter()
            .map(|(_, title, status)| json!({"name":title,"status":status}))
            .collect::<Vec<_>>();
        Some(
            json!({"sessionId":root,"update":{"sessionUpdate":"child_update","toolCallId":format!("child:{id}"),
            "title":"Delegated work","children":[{"id":id,"name":self.path(id).join(" › "),"status":c.status,"tools":tools,
                "steps":c.steps,"prompt":c.prompt,"report":c.report}]}}),
        )
    }

    pub fn address_permission(&self, root: &str, params: &mut Value) -> bool {
        let Some(id) = params["sessionId"].as_str() else {
            return false;
        };
        if id == root {
            return true;
        }
        if !self.children.contains_key(id) {
            return false;
        }
        params["title"] = json!(format!(
            "{} · {}",
            self.path(id).join(" › "),
            params["title"].as_str().unwrap_or("Permission requested")
        ));
        params["sessionId"] = json!(root);
        true
    }

    pub fn start(&mut self) {
        self.waiting = true;
        self.running = false;
        self.idle = None;
        self.error = None;
    }

    pub fn activity(&mut self, id: i64, state: &Value) -> Inbound {
        match state["state"].as_str() {
            Some("running" | "requires_action") => {
                self.running = true;
                self.idle = None;
            }
            Some("idle") if self.running || state["stopReason"].is_string() => {
                self.running = false;
                self.idle = Some(state.clone());
            }
            _ => return Inbound::Ignored,
        }
        self.finish(id)
    }

    pub fn accepted(&mut self, id: i64, result: Option<Value>, error: Option<Value>) -> Inbound {
        if !self.waiting {
            return Inbound::Ignored;
        }
        self.waiting = false;
        if error.is_some() {
            self.error = error;
        } else if !result
            .as_ref()
            .is_some_and(|r| r["messageId"].as_str().is_some_and(|s| !s.is_empty()))
        {
            self.error = Some(
                json!({"message":"Missing ACP v2 insertion receipt. Check history before retrying."}),
            );
        }
        self.finish(id)
    }

    fn finish(&mut self, id: i64) -> Inbound {
        if self.running || self.waiting || (self.idle.is_none() && self.error.is_none()) {
            return Inbound::Ignored;
        }
        let result = self.idle.take();
        let error = self.error.take().or_else(|| {
            result
                .as_ref()
                .and_then(|s| s.get("error"))
                .filter(|e| e.is_object())
                .cloned()
        });
        Inbound::Response { id, result, error }
    }
}

pub fn active(update: &Value) -> bool {
    matches!(
        update["state"].as_str(),
        Some("running" | "requires_action")
    )
}

pub fn permission(params: &mut Value) -> bool {
    let subject = &params["subject"];
    let mut tool = match subject["type"].as_str() {
        Some("command") if subject["command"].is_string() && subject["cwd"].is_string() => {
            json!({"rawInput":{"command":subject["command"]},"cwd":subject["cwd"]})
        }
        Some("tool_call") if subject["toolCall"].is_object() => subject["toolCall"].clone(),
        None if subject.is_null() => json!({}),
        _ => return false,
    };
    if let Some(title) = params["title"].as_str() {
        tool["title"] = json!(title);
    }
    if !tool["title"].is_string() {
        return false;
    }
    if let Some(description) = params["description"].as_str() {
        tool["reason"] = json!(description);
    }
    params["toolCall"] = tool;
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subagent_prompt_and_report_join_its_card() {
        let mut p = Peer::default();
        p.child("root", &json!({"sessionId":"root","update":{"sessionUpdate":"subagent_update","sessionId":"kid","title":"Explore","state":{"state":"running"}}})).unwrap();
        let ask = p.child("root", &json!({"sessionId":"kid","update":{"sessionUpdate":"session_message","senderSessionId":"root","recipientSessionId":"kid","content":[{"type":"text","text":"Find the loader"}]}})).unwrap();
        assert_eq!(ask["update"]["children"][0]["prompt"], "Find the loader");
        let reply = p.child("root", &json!({"sessionId":"root","update":{"sessionUpdate":"session_message","senderSessionId":"kid","recipientSessionId":"root","content":[{"type":"text","text":"It is in src/load.ts"}]}})).unwrap();
        assert_eq!(reply["update"]["children"][0]["report"], "It is in src/load.ts");
        // a message between unknown sessions is not ours to show
        assert!(p.child("root", &json!({"sessionId":"root","update":{"sessionUpdate":"session_message","recipientSessionId":"other","content":[]}})).is_none());
    }

    #[test]
    fn nested_children_cannot_move_or_finish_the_parent() {
        let mut p = Peer::default();
        let announce = |parent: &str, id: &str| json!({"sessionId":parent,"update":{"sessionUpdate":"subagent_update","sessionId":id,"title":id,"state":{"state":"running"}}});
        assert!(p.child("root", &announce("other", "child")).is_none());
        p.child("root", &announce("root", "first")).unwrap();
        p.child("root", &announce("first", "second")).unwrap();
        assert!(p.child("root", &announce("root", "second")).is_none());
        assert!(p.child("root", &announce("second", "root")).is_none());
        let call = json!({"sessionId":"second","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","title":"Test","status":"completed","content":"private"}});
        let row = p.child("root", &call).unwrap();
        assert!(!row.to_string().contains("private"));
        assert_eq!(row["update"]["children"][0]["name"], "first › second");
        let idle = p.child("root",&json!({"sessionId":"second","update":{"sessionUpdate":"state_update","state":"idle"}})).unwrap();
        assert_eq!(idle["update"]["sessionUpdate"], "child_update");
        assert_eq!(idle["update"]["children"][0]["tools"][0]["name"], "Test");
        let mut request = json!({"sessionId":"second","title":"Allow?"});
        assert!(p.address_permission("root", &mut request));
        assert_eq!(request["title"], "first › second · Allow?");
        assert!(!p.address_permission("root", &mut json!({"sessionId":"other"})));
    }

    #[test]
    fn idle_and_insertion_can_arrive_in_either_order() {
        for early in [false, true] {
            let mut p = Peer::default();
            p.start();
            let idle = json!({"state":"idle","stopReason":"end_turn"});
            let receipt = json!({"messageId":"m"});
            assert!(matches!(
                p.activity(3, &json!({"state":"idle"})),
                Inbound::Ignored
            ));
            assert!(matches!(
                p.activity(3, &json!({"state":"running"})),
                Inbound::Ignored
            ));
            assert!(matches!(
                p.activity(3, &json!({"state":"requires_action"})),
                Inbound::Ignored
            ));
            let done = if early {
                assert!(matches!(p.activity(3, &idle), Inbound::Ignored));
                p.accepted(3, Some(receipt), None)
            } else {
                assert!(matches!(
                    p.accepted(3, Some(receipt), None),
                    Inbound::Ignored
                ));
                p.activity(3, &idle)
            };
            assert!(matches!(
                done,
                Inbound::Response {
                    id: 3,
                    result: Some(_),
                    error: None
                }
            ));
            assert!(matches!(p.accepted(3, None, None), Inbound::Ignored));
        }
    }
    #[test]
    fn interrupted_work_waits_for_idle_and_rejections_finish_without_work() {
        let mut p = Peer::default();
        p.start();
        p.activity(4, &json!({"state":"running"}));
        assert!(matches!(
            p.accepted(4, None, Some(json!({"code":-32800}))),
            Inbound::Ignored
        ));
        assert!(matches!(
            p.activity(4, &json!({"state":"idle","stopReason":"cancelled"})),
            Inbound::Response { error: Some(_), .. }
        ));
        p.start();
        assert!(matches!(
            p.accepted(5, None, Some(json!({"code":-32602}))),
            Inbound::Response { error: Some(_), .. }
        ));
    }
    #[test]
    fn capabilities_require_session_and_explicit_mcp_support() {
        let mut servers = vec![json!({"name":"test","command":"tool"})];
        assert!(capabilities(&json!({}), &mut []).is_err());
        assert!(capabilities(&json!({"capabilities":{"session":{}}}), &mut servers).is_err());
        let caps = capabilities(
            &json!({"capabilities":{"session":{"prompt":{"image":{}},"mcp":{"stdio":{}}}}}),
            &mut servers,
        )
        .unwrap();
        assert_eq!(servers[0]["type"], "stdio");
        assert_eq!(caps["promptCapabilities"]["image"], true);
        assert_eq!(
            super::super::reconnect_method(&caps),
            Some("session/resume")
        );
    }
    #[test]
    fn decisions_retain_command_context_and_decline_unknown_subjects() {
        let mut p = json!({"title":"Allow?","subject":{"type":"command","command":"npm test","cwd":"/repo"}});
        assert!(permission(&mut p));
        assert_eq!(p["toolCall"]["rawInput"]["command"], "npm test");
        assert!(!permission(
            &mut json!({"title":"Allow?","subject":{"type":"future"}})
        ));
    }
}
