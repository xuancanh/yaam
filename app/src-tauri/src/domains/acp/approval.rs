// OpenCode and DeepSeek Harness may send an empty input or just a call ID
// for approval. Keep only display fields from this turn, never file contents.
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Inputs(HashMap<String, (String, String, Value)>);

impl Inputs {
    pub fn update(&mut self, update: &Value) {
        let Some(id) = update["toolCallId"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 1024)
        else {
            return;
        };
        match update["sessionUpdate"].as_str() {
            Some("tool_call") => {
                self.0.remove(id);
            }
            Some("tool_call_update") => {}
            _ => return,
        }
        if matches!(
            update["status"].as_str(),
            Some("completed" | "failed" | "cancelled")
        ) {
            self.0.remove(id);
            return;
        }
        let kind = update["kind"].as_str().unwrap_or_default();
        let title = update["title"].as_str().unwrap_or_default();
        if self.0.get(id).is_some_and(|(k, t, _)| {
            (!kind.is_empty() && k != kind) || (!title.is_empty() && title != t)
        }) {
            self.0.remove(id);
        }
        let Some(raw) = update.get("rawInput") else {
            return;
        };
        self.0.remove(id);
        if self.0.len() >= 64 || title.len() > 512 {
            return;
        }
        let fields = match (kind, title) {
            ("execute", _) | ("other", "bash") => {
                ["command", "cwd", "sandbox_permissions", "justification"]
            }
            ("other", "write" | "edit" | "read") => {
                ["file_path", "cwd", "sandbox_permissions", "justification"]
            }
            _ => return,
        };
        if raw[fields[0]].as_str().map_or(true, str::is_empty) {
            return;
        }
        let mut input = json!({});
        for field in fields {
            if let Some(s) = raw[field].as_str() {
                if s.len() > 64 * 1024 {
                    return;
                }
                input[field] = json!(s);
            }
        }
        self.0
            .insert(id.to_owned(), (kind.to_owned(), title.to_owned(), input));
    }

    pub fn enrich(&mut self, tool: &mut Value) {
        let Some((kind, title, input)) =
            tool["toolCallId"].as_str().and_then(|id| self.0.remove(id))
        else {
            return;
        };
        if tool["kind"].as_str().is_some_and(|k| k != kind)
            || tool["title"].as_str().is_some_and(|t| t != title)
            || !(tool["rawInput"].is_null()
                || tool["rawInput"].as_object().is_some_and(|v| v.is_empty()))
        {
            return;
        }
        if tool["title"].is_null() && !title.is_empty() {
            tool["title"] = json!(title);
        }
        tool["rawInput"] = input;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovers_only_the_file_target_and_access_for_an_id_only_request() {
        let mut inputs = Inputs::default();
        inputs.update(&json!({"sessionUpdate":"tool_call","title":"write","toolCallId":"a","kind":"other","rawInput":{
            "file_path":"src/app.ts","content":"private","sandbox_permissions":"workspace-write","justification":"Save the edit"
        }}));
        let mut request = json!({"toolCallId":"a"});
        inputs.enrich(&mut request);
        assert_eq!(
            request,
            json!({"toolCallId":"a","title":"write","rawInput":{
                "file_path":"src/app.ts","sandbox_permissions":"workspace-write","justification":"Save the edit"
            }})
        );
    }

    #[test]
    fn fills_an_empty_execution_request_once_for_the_matching_call() {
        let mut commands = Inputs::default();
        commands.update(&json!({"sessionUpdate":"tool_call_update","toolCallId":"a","kind":"execute","rawInput":{"command":"npm test","other":"private"}}));
        let empty = json!({"toolCallId":"a","kind":"execute","rawInput":{}});
        let mut other = json!({"toolCallId":"b","kind":"execute"});
        commands.enrich(&mut other);
        assert!(other["rawInput"].is_null());
        let mut first = empty.clone();
        commands.enrich(&mut first);
        assert_eq!(first["rawInput"], json!({"command":"npm test"}));
        let mut second = empty.clone();
        commands.enrich(&mut second);
        assert_eq!(second, empty);
    }

    #[test]
    fn never_reuses_completed_or_replaced_inputs_or_overrides_the_request() {
        let mut commands = Inputs::default();
        for next in [
            json!({"sessionUpdate":"tool_call_update","status":"completed"}),
            json!({"sessionUpdate":"tool_call"}),
            json!({"sessionUpdate":"tool_call_update","rawInput":{}}),
            json!({"sessionUpdate":"tool_call_update","kind":"edit"}),
            json!({"sessionUpdate":"tool_call_update","rawInput":{"command":"x".repeat(65537)}}),
            Value::Null,
        ] {
            commands.update(&json!({"sessionUpdate":"tool_call","toolCallId":"a","kind":"execute","rawInput":{"command":"old"}}));
            let mut tool = json!({"toolCallId":"a","kind":"execute"});
            if next.is_null() {
                tool["rawInput"] = json!({"command":"actual"});
            } else {
                let mut update = next;
                update["toolCallId"] = json!("a");
                commands.update(&update);
            }
            let before = tool.clone();
            commands.enrich(&mut tool);
            assert_eq!(tool, before);
        }
    }
}
