//! Agent-reported state in the terminal stream, the protocols Herdr uses:
//! OSC 7501 (a program states its status; parsed in the frontend, it needs no
//! secret) and OSC 7577 (a program states the command that resumes it).
//! A resume command is something YAAM may run later, so 7577 reports are
//! authenticated: each session gets `OSC7577_TOKEN`, and a report must carry
//! `mac = sha256(body ":" token)` and a time within a minute of now. Output
//! that merely scrolls past (a log, a `cat` of a file) cannot forge one.

use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A secret kept in `~/.yaam/osc-secret` (owner only), so tokens survive app
/// restarts: a detached session keeps the token it was started with.
fn secret() -> String {
    let path = std::path::PathBuf::from(crate::util::expand_tilde("~/.yaam/osc-secret"));
    if let Ok(s) = std::fs::read_to_string(&path) {
        let s = s.trim().to_owned();
        if s.len() >= 32 {
            return s;
        }
    }
    let mut raw = [0u8; 32];
    let _ = getrandom::getrandom(&mut raw);
    let s = hex(&raw);
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&path, &s).is_ok() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
    s
}

/// The session's `OSC7577_TOKEN`.
pub fn token(id: &str) -> String {
    token_with(&secret(), id)
}

fn token_with(secret: &str, id: &str) -> String {
    let mut h = Sha256::new();
    h.update(secret.as_bytes());
    h.update(b":");
    h.update(id.as_bytes());
    hex(&h.finalize())[..32].to_owned()
}

fn mac(body: &[u8], token: &str) -> String {
    let mut h = Sha256::new();
    h.update(body);
    h.update(b":");
    h.update(token.as_bytes());
    hex(&h.finalize())
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Resume {
    /// true: the program says it can no longer be resumed
    pub clear: bool,
    pub argv: Vec<String>,
    pub cwd: Option<String>,
}

fn decode(text: &str) -> Option<String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(text)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(text))
        .ok()?;
    let s = String::from_utf8(bytes).ok()?;
    (!s.chars().any(char::is_control)).then_some(s)
}

/// A program name or absolute path, never a flag or a relative path.
fn command(text: &str) -> bool {
    let path = std::path::Path::new(text);
    path.is_absolute() || (!text.is_empty() && !text.starts_with('-') && !text.contains('/'))
}

/// Check and parse one OSC 7577 body (`pid=..:time=..:argv=..:mac=..`).
pub fn verify(body: &str, token: &str, now: u64) -> Option<Resume> {
    let end = body.len().checked_sub(":mac=".len() + 64)?;
    let (signed, suffix) = body.split_at(end);
    let sent = suffix.strip_prefix(":mac=")?;
    let expected = mac(signed.as_bytes(), token);
    if sent.bytes().zip(expected.bytes()).fold(0u8, |d, (a, b)| d | (a ^ b)) != 0 {
        return None;
    }
    let mut seen = std::collections::HashSet::new();
    let (mut argv, mut cwd, mut clear, mut time) = (None, None, false, None);
    for pair in signed.split(':') {
        let (key, value) = pair.split_once('=')?;
        if !seen.insert(key) {
            return None;
        }
        match key {
            "time" => time = value.parse::<u64>().ok(),
            "pid" | "need" => {}
            "clear" => clear = value == "1",
            "argv" => {
                let args = value.split(',').map(decode).collect::<Option<Vec<_>>>()?;
                if args.is_empty() || args.len() > 64 || !command(&args[0]) {
                    return None;
                }
                argv = Some(args);
            }
            "cwd" => {
                let dir = decode(value)?;
                if !std::path::Path::new(&dir).is_absolute() {
                    return None;
                }
                cwd = Some(dir);
            }
            _ => return None,
        }
    }
    if now.abs_diff(time?) > 60 || (clear && argv.is_some()) {
        return None;
    }
    if clear {
        return Some(Resume { clear: true, argv: vec![], cwd: None });
    }
    Some(Resume { clear: false, argv: argv?, cwd })
}

/// Verify a resume report a session printed. None when it is not authentic.
#[tauri::command]
pub fn osc_resume_verify(id: String, body: String) -> Option<Resume> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).ok()?.as_secs();
    verify(&body, &token(&id), now)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed(fields: &str, token: &str) -> String {
        format!("{fields}:mac={}", mac(fields.as_bytes(), token))
    }

    #[test]
    fn matches_herdr_published_report() {
        // From herdr-core's resume protocol tests: same MAC construction.
        let body = "pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1";
        let r = verify(body, "dummy-token-replace-me", 1795543200).unwrap();
        assert_eq!(r, Resume { clear: false, argv: vec!["lazygit".into()], cwd: Some("/home/user/src/project".into()) });
    }

    #[test]
    fn rejects_forged_stale_and_unsafe_reports() {
        let t = "tok";
        let ok = signed("pid=5:time=1000:argv=Y2xhdWRl,LS1yZXN1bWU=,YWJj", t);
        assert_eq!(verify(&ok, t, 1000).unwrap().argv, ["claude", "--resume", "abc"]);
        assert!(verify(&ok, "other", 1000).is_none());
        assert!(verify(&ok, t, 1061).is_none());
        // a flag or relative path as the program
        assert!(verify(&signed("pid=5:time=1000:argv=LWU=", t), t, 1000).is_none());
        assert!(verify(&signed("pid=5:time=1000:argv=Li94", t), t, 1000).is_none());
        assert!(verify(&signed("pid=5:time=1000:argv=Yg==:cwd=cmVs", t), t, 1000).is_none());
        assert!(verify(&signed("pid=5:time=1000:argv=Yg==:argv=Yg==", t), t, 1000).is_none());
        assert_eq!(verify(&signed("pid=5:time=1000:clear=1", t), t, 1000).unwrap().clear, true);
        assert_ne!(token_with("s", "a"), token_with("s", "b"));
    }
}
