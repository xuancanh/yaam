//! `yaam`: the command line agents (and you) use to drive YAAM from a shell.
//! `~/.yaam/bin/yaam` runs this binary with `--yaam-cli`; sessions YAAM
//! launches have it on their PATH and know who they are from `$YAAM_SESSION`.
//! Every command is one tool on the local API (`POST /rpc` on the hook
//! listener, the same tools agents reach over MCP), so the CLI holds no logic
//! beyond turning arguments into a call.

use serde_json::{json, Map, Value};
use std::io::{Read, Write};

/// The guide agents read to use YAAM (`yaam skill`).
pub const SKILL: &str = include_str!("cli-skill.md");

const USAGE: &str = "yaam: drive YAAM from a shell. Run `yaam skill` for the full guide.

Your task (any session YAAM launched):
  yaam task                         the board task you work on
  yaam status [--task T] [--now N] [--next X] [--needs Y]
  yaam report <working|blocked|idle|done> [--message M] [--seq N] [--resume CMD]
  yaam ask <question>               ask the user; then stop and wait for the reply
  yaam done [summary] [--failed]    finish: exactly once, as your last step

Other sessions and the board (needs Settings > Sessions can coordinate each other):
  yaam sessions                     list sessions in your workspace
  yaam read <id> [--lines N]        a session's recent screen or transcript
  yaam prompt <id> <text> [--wait] [--timeout S]
  yaam wait <id> [--until idle|blocked|stopped|done|any] [--timeout S]
  yaam spawn <agent> [--cwd D] [--name N] [--prompt P] [--worktree] [--gui]
  yaam tasks [--column C]           board tasks in your workspace
  yaam add-task <title> [--description D] [--criteria C]... [--column C]
  yaam move-task <id> <column>
  yaam events [--since N] [--timeout S]

  yaam call <tool> [json]           any tool by name
  yaam schema                       every tool with its JSON schema
  --json                            print the raw result";

/// Split `args` into positionals and `--flag value` / `--switch` options.
fn parse(args: &[String], switches: &[&str]) -> (Vec<String>, Map<String, Value>) {
    let mut pos = vec![];
    let mut opts = Map::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if let Some(name) = a.strip_prefix("--") {
            if switches.contains(&name) {
                opts.insert(name.to_owned(), Value::Bool(true));
            } else if let Some(v) = args.get(i + 1) {
                // repeatable options collect into a list
                match opts.get_mut(name) {
                    Some(Value::Array(list)) => list.push(json!(v)),
                    Some(old) => *old = json!([old.clone(), v]),
                    None => {
                        opts.insert(name.to_owned(), json!(v));
                    }
                }
                i += 1;
            }
        } else {
            pos.push(a.clone());
        }
        i += 1;
    }
    (pos, opts)
}

fn int(v: Option<&Value>) -> Option<Value> {
    v.and_then(Value::as_str).and_then(|s| s.parse::<i64>().ok()).map(Value::from)
}

fn list(v: Option<&Value>) -> Option<Value> {
    match v {
        Some(Value::Array(a)) => Some(Value::Array(a.clone())),
        Some(Value::String(s)) => Some(json!([s])),
        _ => None,
    }
}

/// One CLI invocation as a tool call: (tool, arguments). Err is a usage message.
pub fn to_call(args: &[String]) -> Result<(String, Value), String> {
    let (cmd, rest) = args.split_first().ok_or_else(|| USAGE.to_owned())?;
    let (pos, o) = parse(rest, &["wait", "failed", "worktree", "gui", "json"]);
    let need = |n: usize, what: &str| if pos.len() < n { Err(format!("usage: yaam {cmd} {what}")) } else { Ok(()) };
    let joined = |from: usize| pos[from.min(pos.len())..].join(" ");
    let mut a = Map::new();
    let mut set = |k: &str, v: Option<Value>| {
        if let Some(v) = v {
            a.insert(k.to_owned(), v);
        }
    };
    let s = |k: &str| o.get(k).cloned();
    let tool = match cmd.as_str() {
        "task" => "get_task",
        "status" => {
            set("task", s("task"));
            set("summary", s("now"));
            set("next_action", s("next"));
            set("action_needed", s("needs"));
            "report_status"
        }
        "report" => {
            need(1, "<working|blocked|idle|done> [--message M] [--seq N] [--resume CMD]")?;
            set("state", Some(json!(pos[0])));
            set("message", s("message"));
            set("seq", int(o.get("seq")));
            set("resume", s("resume"));
            "report_state"
        }
        "ask" => {
            need(1, "<question>")?;
            set("question", Some(json!(joined(0))));
            "task_ask"
        }
        "done" => {
            set("summary", (!pos.is_empty()).then(|| json!(joined(0))));
            set("result", Some(json!(if o.contains_key("failed") { "failed" } else { "ok" })));
            "task_done"
        }
        "sessions" => "list_sessions",
        "read" => {
            need(1, "<session id> [--lines N]")?;
            set("session_id", Some(json!(pos[0])));
            set("lines", int(o.get("lines")));
            "read_session"
        }
        "prompt" => {
            need(2, "<session id> <text> [--wait] [--timeout S]")?;
            set("session_id", Some(json!(pos[0])));
            set("text", Some(json!(joined(1))));
            set("wait", o.get("wait").cloned());
            set("timeout_sec", int(o.get("timeout")));
            "prompt_session"
        }
        "wait" => {
            need(1, "<session id> [--until idle|blocked|stopped|done|any] [--timeout S]")?;
            set("session_id", Some(json!(pos[0])));
            set("until", s("until"));
            set("timeout_sec", int(o.get("timeout")));
            "wait_for_session"
        }
        "spawn" => {
            need(1, "<agent> [--cwd D] [--name N] [--prompt P] [--worktree] [--gui]")?;
            set("agent", Some(json!(pos[0])));
            set("cwd", s("cwd"));
            set("name", s("name"));
            set("prompt", s("prompt"));
            set("worktree", o.get("worktree").cloned());
            set("gui", o.get("gui").cloned());
            "spawn_session"
        }
        "tasks" => {
            set("column", s("column"));
            "list_tasks"
        }
        "add-task" => {
            need(1, "<title> [--description D] [--criteria C]... [--column C]")?;
            set("title", Some(json!(joined(0))));
            set("description", s("description"));
            set("criteria", list(o.get("criteria")));
            set("column", s("column"));
            "add_task"
        }
        "move-task" => {
            need(2, "<task id> <column>")?;
            set("task_id", Some(json!(pos[0])));
            set("column", Some(json!(pos[1])));
            "move_task"
        }
        "events" => {
            set("since", int(o.get("since")));
            set("timeout_sec", int(o.get("timeout")));
            "events"
        }
        "call" => {
            need(1, "<tool> [json arguments]")?;
            let body = if pos.len() > 1 { serde_json::from_str::<Value>(&joined(1)).map_err(|e| format!("arguments are not JSON: {e}"))? } else { json!({}) };
            return Ok((pos[0].clone(), body));
        }
        "schema" => "schema",
        other => return Err(format!("unknown command `{other}`\n\n{USAGE}")),
    };
    Ok((tool.to_owned(), Value::Object(a)))
}

/// Where the running YAAM listens. Debug builds use their own file, like the
/// listener does, so a dev build's CLI talks to the dev app.
fn listener() -> Result<(u16, String), String> {
    let name = if cfg!(debug_assertions) { "hook-listener-dev.json" } else { "hook-listener.json" };
    // YAAM_LISTENER_FILE points elsewhere (a tunnel to another machine, tests)
    let path = std::env::var_os("YAAM_LISTENER_FILE").map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(crate::util::expand_tilde("~/.yaam")).join(name));
    let raw = std::fs::read_to_string(&path).map_err(|_| "YAAM is not running (no listener file). Start the YAAM app.".to_string())?;
    let v: Value = serde_json::from_str(&raw).map_err(|_| "unreadable listener file".to_string())?;
    let port = v["port"].as_u64().and_then(|p| u16::try_from(p).ok()).ok_or("listener file has no port")?;
    let token = v["token"].as_str().ok_or("listener file has no token")?.to_owned();
    Ok((port, token))
}

/// A minimal HTTP/1.1 POST to the loopback listener: no client library, and
/// the listener always answers with a sized JSON body.
fn post(port: u16, token: &str, body: &Value, timeout_secs: u64) -> Result<Value, String> {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(3))
        .map_err(|_| "YAAM is not answering. Is the app running?".to_string())?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(timeout_secs)));
    let payload = body.to_string();
    let request = format!(
        "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|e| format!("no answer from YAAM: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("malformed answer from YAAM")?;
    let status = head.split_whitespace().nth(1).unwrap_or("");
    if status == "401" {
        return Err("YAAM refused the token. Restart the YAAM app.".into());
    }
    serde_json::from_str(body).map_err(|_| format!("unexpected answer from YAAM (HTTP {status})"))
}

/// How long to wait for an answer: waiting tools get their timeout plus slack.
fn timeout_for(tool: &str, args: &Value) -> u64 {
    let wait = args["timeout_sec"].as_u64().unwrap_or(120).clamp(1, 600);
    match tool {
        "wait_for_session" | "events" => wait + 15,
        "prompt_session" if args["wait"] == true => wait + 15,
        "spawn_session" => 45,
        _ => 20,
    }
}

/// Run the CLI; returns the process exit code.
pub fn main(args: Vec<String>) -> i32 {
    match args.first().map(String::as_str) {
        None | Some("help" | "--help" | "-h") => {
            println!("{USAGE}");
            return 0;
        }
        Some("skill") => {
            print!("{SKILL}");
            return 0;
        }
        _ => {}
    }
    let raw = args.iter().any(|a| a == "--json");
    let (tool, arguments) = match to_call(&args) {
        Ok(call) => call,
        Err(usage) => {
            eprintln!("{usage}");
            return 2;
        }
    };
    let (port, token) = match listener() {
        Ok(l) => l,
        Err(e) => {
            eprintln!("yaam: {e}");
            return 3;
        }
    };
    let session = std::env::var("YAAM_SESSION").unwrap_or_default();
    let body = json!({ "tool": tool, "arguments": arguments, "session": session });
    let result = match post(port, &token, &body, timeout_for(&tool, &arguments)) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("yaam: {e}");
            return 3;
        }
    };
    if raw {
        println!("{}", serde_json::to_string_pretty(&result).unwrap_or_default());
        return if result["isError"] == true { 1 } else { 0 };
    }
    let text: Vec<&str> = result["content"].as_array().into_iter().flatten().filter_map(|c| c["text"].as_str()).collect();
    if result["isError"] == true {
        eprintln!("yaam: {}", text.join("\n"));
        return 1;
    }
    if text.is_empty() {
        println!("{}", serde_json::to_string_pretty(&result).unwrap_or_default());
    } else {
        println!("{}", text.join("\n"));
    }
    0
}

/// Where agents look for user-level skills: Claude Code and Codex.
fn skill_paths() -> Vec<std::path::PathBuf> {
    ["~/.claude/skills/yaam/SKILL.md", "~/.codex/skills/yaam/SKILL.md"]
        .iter()
        .map(|p| std::path::PathBuf::from(crate::util::expand_tilde(p)))
        .collect()
}

/// Whether the yaam skill is installed and current for each agent.
#[tauri::command]
pub fn cli_skill_status() -> Vec<serde_json::Value> {
    skill_paths()
        .into_iter()
        .map(|p| {
            let current = std::fs::read_to_string(&p).ok().map(|t| t == SKILL);
            json!({ "path": p.to_string_lossy(), "installed": current.is_some(), "current": current == Some(true) })
        })
        .collect()
}

/// Install (or update) the yaam skill for Claude Code and Codex. Writes only
/// the `yaam` skill folder; other skills are untouched.
#[tauri::command]
pub fn cli_skill_install() -> Result<Vec<String>, String> {
    let mut written = vec![];
    for p in skill_paths() {
        if let Some(dir) = p.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        }
        std::fs::write(&p, SKILL).map_err(|e| format!("{}: {e}", p.display()))?;
        written.push(p.to_string_lossy().into_owned());
    }
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(line: &str) -> (String, Value) {
        to_call(&line.split(' ').map(str::to_owned).collect::<Vec<_>>()).unwrap()
    }

    #[test]
    fn commands_become_tool_calls() {
        assert_eq!(call("done fixed the loader"), ("task_done".into(), json!({"summary":"fixed the loader","result":"ok"})));
        assert_eq!(call("done --failed"), ("task_done".into(), json!({"result":"failed"})));
        assert_eq!(call("prompt s1 run the tests --wait --timeout 60"), ("prompt_session".into(),
            json!({"session_id":"s1","text":"run the tests","wait":true,"timeout_sec":60})));
        assert_eq!(call("report blocked --seq 4 --resume claude --message approve"), ("report_state".into(),
            json!({"state":"blocked","seq":4,"resume":"claude","message":"approve"})));
        assert_eq!(call("add-task Fix login --criteria tests --criteria lint"), ("add_task".into(),
            json!({"title":"Fix login","criteria":["tests","lint"]})));
        assert_eq!(call("spawn codex --worktree --prompt go"), ("spawn_session".into(), json!({"agent":"codex","prompt":"go","worktree":true})));
        assert_eq!(call("call get_task {}"), ("get_task".into(), json!({})));
        assert!(to_call(&["prompt".into()]).unwrap_err().contains("usage"));
        assert!(to_call(&["nope".into()]).unwrap_err().contains("unknown command"));
    }
}
