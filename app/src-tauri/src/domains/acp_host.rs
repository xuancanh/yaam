//! GUI threads that keep working while YAAM quits or updates (experimental,
//! Settings > "Keep GUI turns running when YAAM quits"). The agent runs under a
//! small host process in its own session, which owns the agent's stdin and
//! stdout. YAAM's ACP connection talks to an attach process instead of the
//! agent: the attach relays its stdio to the host's socket. When YAAM quits,
//! the attach sees end of input and exits; the host and the agent keep going,
//! and the host holds what the agent says until YAAM attaches again, resumes
//! the session and reads the backlog (ACP v2 resumes an active session in
//! place, the way `claude-agent-acp` documents).
//!
//! Like the terminal hosts in `detach.rs`, this binary is the host and the
//! attach (`--yaam-acp-host <id>`, `--yaam-acp-attach <socket>`).

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

/// What the agent said while no app was attached, at most this many bytes.
const BACKLOG: usize = 8 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct HostSpec {
    pub id: String,
    pub command: String,
    pub cwd: String,
    pub shell: String,
    pub env: Vec<(String, String)>,
    #[serde(default)]
    pub host_pid: Option<i32>,
    #[serde(default)]
    pub agent_pid: Option<i32>,
    #[serde(default)]
    pub exit_code: Option<i32>,
}

fn dir() -> PathBuf {
    let d = PathBuf::from(crate::util::expand_tilde("~/.yaam/acp-hosts"));
    let _ = std::fs::create_dir_all(&d);
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&d, std::fs::Permissions::from_mode(0o700));
    }
    d
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 100 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub fn spec_path(id: &str) -> PathBuf {
    dir().join(format!("{id}.json"))
}

pub fn sock_path(id: &str) -> PathBuf {
    dir().join(format!("{id}.sock"))
}

fn write_spec(spec: &HostSpec) {
    let path = spec_path(&spec.id);
    let tmp = path.with_extension("json.tmp");
    if let Ok(body) = serde_json::to_string(spec) {
        if std::fs::write(&tmp, body).is_ok() {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn read_spec(id: &str) -> Option<HostSpec> {
    std::fs::read_to_string(spec_path(id)).ok().and_then(|s| serde_json::from_str(&s).ok())
}

/// Start a host for `spec` unless one is running. Returns the attach command
/// for the ACP connection, and whether it joins a host that was already
/// running (a reattach after YAAM restarted).
pub fn ensure(spec: HostSpec) -> Result<(String, bool), String> {
    if !valid_id(&spec.id) {
        return Err("invalid GUI thread id".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let sock = sock_path(&spec.id);
    let attach = format!("'{}' --yaam-acp-attach '{}'", exe.display().to_string().replace('\'', "'\\''"), sock.display().to_string().replace('\'', "'\\''"));
    if UnixStream::connect(&sock).is_ok() {
        return Ok((attach, true));
    }
    let _ = std::fs::remove_file(&sock);
    write_spec(&HostSpec { host_pid: None, agent_pid: None, exit_code: None, ..spec.clone() });
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["--yaam-acp-host", &spec.id])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid(); // its own session: outlives the app
                Ok(())
            });
        }
    }
    let mut host = cmd.spawn().map_err(|e| format!("could not start the thread host: {e}"))?;
    for _ in 0..50 {
        if UnixStream::connect(&sock).is_ok() {
            break;
        }
        if let Ok(Some(status)) = host.try_wait() {
            return Err(format!("the thread host exited before it was ready ({status})"));
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    std::thread::spawn(move || {
        let _ = host.wait();
    });
    Ok((attach, false))
}

/// End a host and its agent (the thread was stopped, put to sleep, or failed).
pub fn stop(id: &str) {
    if !valid_id(id) {
        return;
    }
    // the agent leads its own process group: end all of it. The host exits
    // on its own once its agent has.
    if let Some(pid) = read_spec(id).and_then(|s| s.agent_pid).filter(|p| *p > 1) {
        unsafe {
            libc::kill(-pid, libc::SIGTERM);
        }
    }
    let _ = std::fs::remove_file(sock_path(id));
    let _ = std::fs::remove_file(spec_path(id));
}

/// At launch: end the hosts of threads YAAM will not reattach (deleted,
/// archived or stopped while YAAM was closed). Returns the ids it ended.
#[tauri::command]
pub fn acp_hosts_prune(keep: Vec<String>) -> Vec<String> {
    let mut ended = vec![];
    if let Ok(rd) = std::fs::read_dir(dir()) {
        for e in rd.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let Some(id) = p.file_stem().and_then(|s| s.to_str()).map(str::to_owned) else { continue };
            if valid_id(&id) && !keep.contains(&id) {
                stop(&id);
                ended.push(id);
            }
        }
    }
    ended
}

/// The host: run the agent, relay one attached client at a time, keep what
/// the agent says while none is attached. Exits when the agent exits.
pub fn run_host(id: &str) -> i32 {
    let Some(mut spec) = read_spec(id) else { return 1 };
    let sock = sock_path(id);
    let _ = std::fs::remove_file(&sock);
    let Ok(listener) = UnixListener::bind(&sock) else { return 1 };
    {
        use std::os::unix::fs::PermissionsExt;
        if std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600)).is_err() {
            return 1;
        }
    }
    let mut cmd = std::process::Command::new(&spec.shell);
    cmd.args(["-lc", &format!("exec {}", spec.command)])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    for key in crate::util::PARENT_AGENT_ENV {
        cmd.env_remove(key);
    }
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }
    if !spec.cwd.is_empty() {
        cmd.current_dir(&spec.cwd);
    }
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let Ok(mut child) = cmd.spawn() else { return 1 };
    spec.host_pid = Some(std::process::id() as i32);
    spec.agent_pid = Some(child.id() as i32);
    write_spec(&spec);
    let stdin = Arc::new(Mutex::new(child.stdin.take().expect("agent stdin")));
    let stdout = child.stdout.take().expect("agent stdout");
    let client: Arc<Mutex<Option<UnixStream>>> = Arc::new(Mutex::new(None));
    let backlog: Arc<Mutex<(VecDeque<Vec<u8>>, usize)>> = Arc::new(Mutex::new((VecDeque::new(), 0)));

    // agent → client, or the backlog while nobody is attached
    {
        let (client, backlog) = (client.clone(), backlog.clone());
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::new();
            while reader.read_until(b'\n', &mut line).map(|n| n > 0).unwrap_or(false) {
                let mut slot = client.lock().unwrap_or_else(|e| e.into_inner());
                let sent = slot.as_mut().is_some_and(|s| s.write_all(&line).is_ok());
                if !sent {
                    *slot = None;
                    let mut b = backlog.lock().unwrap_or_else(|e| e.into_inner());
                    b.1 += line.len();
                    b.0.push_back(std::mem::take(&mut line));
                    while b.1 > BACKLOG {
                        match b.0.pop_front() {
                            Some(old) => b.1 -= old.len(),
                            None => break,
                        }
                    }
                }
                line.clear();
            }
        });
    }
    // clients: the newest one replaces the last, gets the backlog first
    {
        let (client, backlog, stdin) = (client.clone(), backlog.clone(), stdin.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let Ok(reader) = stream.try_clone() else { continue };
                {
                    let mut slot = client.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(old) = slot.take() {
                        let _ = old.shutdown(std::net::Shutdown::Both);
                    }
                    let mut writer = stream;
                    let mut b = backlog.lock().unwrap_or_else(|e| e.into_inner());
                    let mut ok = true;
                    while let Some(line) = b.0.pop_front() {
                        b.1 -= line.len();
                        if writer.write_all(&line).is_err() {
                            ok = false;
                            break;
                        }
                    }
                    if ok {
                        *slot = Some(writer);
                    }
                }
                let stdin = stdin.clone();
                std::thread::spawn(move || {
                    let mut lines = BufReader::new(reader);
                    let mut line = Vec::new();
                    while lines.read_until(b'\n', &mut line).map(|n| n > 0).unwrap_or(false) {
                        let mut input = stdin.lock().unwrap_or_else(|e| e.into_inner());
                        if input.write_all(&line).and_then(|_| input.flush()).is_err() {
                            break;
                        }
                        line.clear();
                    }
                });
            }
        });
    }
    let code = child.wait().ok().and_then(|s| s.code()).unwrap_or(1);
    spec.exit_code = Some(code);
    write_spec(&spec);
    let _ = std::fs::remove_file(&sock);
    if let Some(s) = client.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = s.shutdown(std::net::Shutdown::Both);
    }
    code
}

/// The attach: what YAAM's ACP connection runs. Relays its stdio to the host;
/// ends with the agent's exit code, or quietly when YAAM goes away.
pub fn run_attach(sock: &str) -> i32 {
    let Ok(stream) = UnixStream::connect(sock) else { return 1 };
    let Ok(mut to_host) = stream.try_clone() else { return 1 };
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let _ = std::io::copy(&mut stdin, &mut to_host);
        // YAAM closed our input: it quit. Leave the agent to the host.
        std::process::exit(0);
    });
    let mut from_host = stream;
    let mut out = std::io::stdout().lock();
    let mut buf = [0u8; 64 * 1024];
    loop {
        match from_host.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.write_all(&buf[..n]).and_then(|_| out.flush()).is_err() {
                    return 0;
                }
            }
        }
    }
    // the host closed: the agent exited; report its code
    let id = std::path::Path::new(sock).file_stem().and_then(|s| s.to_str()).unwrap_or("");
    read_spec(id).and_then(|s| s.exit_code).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_relays_keeps_a_backlog_and_takes_a_new_client() {
        let id = format!("test-{}", std::process::id());
        // an "agent" that echoes each line back, prefixed
        let spec = HostSpec {
            id: id.clone(),
            command: "sh -c 'while IFS= read -r l; do sleep 0.3; echo \"got:$l\"; done'".into(),
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            shell: "/bin/sh".into(),
            ..Default::default()
        };
        write_spec(&spec);
        let host = std::thread::spawn({
            let id = id.clone();
            move || run_host(&id)
        });
        let sock = sock_path(&id);
        for _ in 0..50 {
            if UnixStream::connect(&sock).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let read_line = |s: &UnixStream| {
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut l = String::new();
            r.read_line(&mut l).unwrap();
            l
        };
        let mut a = UnixStream::connect(&sock).unwrap();
        a.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        a.write_all(b"one\n").unwrap();
        assert_eq!(read_line(&a), "got:one\n");
        // the first client goes away (YAAM quit); the agent keeps answering
        let mut b = UnixStream::connect(&sock).unwrap();
        b.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        b.write_all(b"two\n").unwrap();
        assert_eq!(read_line(&b), "got:two\n");
        // YAAM quits mid-answer: nobody is attached when the agent replies
        b.write_all(b"three\n").unwrap();
        drop(a);
        drop(b);
        std::thread::sleep(std::time::Duration::from_millis(700));
        // the answer waited in the backlog for the next client
        let c = UnixStream::connect(&sock).unwrap();
        c.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        assert_eq!(read_line(&c), "got:three\n");
        stop(&id);
        let _ = host.join();
        assert!(!sock.exists());
    }
}
