//! Full history for GUI threads. The live thread keeps only its newest items
//! in app state (they are rewritten on every streamed token); older items move
//! here, one JSON object per line in `sessions/<id>.history.jsonl`, and the
//! thread pages them back in when you scroll up.
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// Beyond this a thread stops archiving; the live window still works.
const MAX_HISTORY_BYTES: u64 = 256 * 1024 * 1024;
const MAX_PAGE_ITEMS: usize = 500;
const SUFFIX: &str = ".history.jsonl";

fn file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("invalid session id: {id}"));
    }
    Ok(dir.join(format!("{id}{SUFFIX}")))
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("sessions"))
}

fn lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Append items, one JSON object per line.
fn append(dir: &Path, id: &str, items: &[String]) -> Result<(), String> {
    let path = file(dir, id)?;
    let _guard = lock();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).append(true).read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    if len >= MAX_HISTORY_BYTES {
        return Err("thread history is full".into());
    }
    let mut out = String::new();
    // A torn earlier append must not swallow the first new line.
    if len > 0 {
        let mut last = [0u8; 1];
        f.seek(SeekFrom::Start(len - 1)).map_err(|e| e.to_string())?;
        f.read_exact(&mut last).map_err(|e| e.to_string())?;
        if last[0] != b'\n' {
            out.push('\n');
        }
    }
    for item in items {
        if item.is_empty() || item.contains('\n') {
            return Err("history items must be single-line JSON".into());
        }
        out.push_str(item);
        out.push('\n');
    }
    f.write_all(out.as_bytes()).map_err(|e| e.to_string())
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Page {
    /// Oldest first.
    items: Vec<String>,
    /// Byte offset of the first item: pass it as `before` for the page above.
    /// Zero means nothing older is left.
    start: u64,
}

/// Up to `limit` items that end before byte `before` (the file end if None).
fn read(dir: &Path, id: &str, before: Option<u64>, limit: usize) -> Result<Page, String> {
    let path = file(dir, id)?;
    let limit = limit.clamp(1, MAX_PAGE_ITEMS);
    let mut f = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Page { items: vec![], start: 0 }),
        Err(e) => return Err(e.to_string()),
    };
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    let end = before.unwrap_or(len).min(len);
    // Read backwards in growing windows until the window holds enough lines.
    let mut window: u64 = 64 * 1024;
    let (pos, buf) = loop {
        let pos = end.saturating_sub(window);
        let mut buf = vec![0u8; usize::try_from(end - pos).map_err(|e| e.to_string())?];
        f.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
        f.read_exact(&mut buf).map_err(|e| e.to_string())?;
        if pos == 0 || buf.iter().filter(|&&b| b == b'\n').count() > limit {
            break (pos, buf);
        }
        window *= 4;
    };
    // Line spans as byte offsets in the file. The first span of a window that
    // starts mid-file may be a partial line, so it is skipped.
    let mut spans = Vec::new();
    let mut at = 0usize;
    for (i, b) in buf.iter().enumerate() {
        if *b == b'\n' {
            spans.push((at, i));
            at = i + 1;
        }
    }
    if at < buf.len() {
        spans.push((at, buf.len()));
    }
    if pos > 0 && !spans.is_empty() {
        spans.remove(0);
    }
    let keep = spans.len().saturating_sub(limit);
    let spans = &spans[keep..];
    let start = spans.first().map_or(end, |(s, _)| pos + *s as u64);
    let items = spans
        .iter()
        .filter(|(s, e)| e > s)
        .map(|(s, e)| String::from_utf8_lossy(&buf[*s..*e]).into_owned())
        .collect();
    Ok(Page { items, start })
}

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Found {
    /// Items before `before` whose text contains the query.
    matches: usize,
    /// Byte offset of the newest of them, to load the history up to it.
    newest: Option<u64>,
}

/// Case-insensitive search of item text (not the JSON around it) before
/// byte `before`.
fn search(dir: &Path, id: &str, query: &str, before: Option<u64>) -> Result<Found, String> {
    let needle = query.to_lowercase();
    let mut found = Found { matches: 0, newest: None };
    if needle.is_empty() {
        return Ok(found);
    }
    let bytes = match std::fs::read(file(dir, id)?) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(found),
        Err(e) => return Err(e.to_string()),
    };
    let end = usize::try_from(before.unwrap_or(u64::MAX)).unwrap_or(usize::MAX).min(bytes.len());
    let mut at = 0usize;
    for line in bytes[..end].split(|b| *b == b'\n') {
        let start = at;
        at += line.len() + 1;
        let Ok(item) = serde_json::from_slice::<serde_json::Value>(line) else { continue };
        let mut text = item["text"].as_str().unwrap_or_default().to_lowercase();
        for child in item["children"].as_array().into_iter().flatten() {
            text.push('\n');
            text.push_str(&child["name"].as_str().unwrap_or_default().to_lowercase());
        }
        if text.contains(&needle) {
            found.matches += text.matches(&needle).count();
            found.newest = Some(start as u64);
        }
    }
    Ok(found)
}

fn remove(dir: &Path, id: &str) -> Result<(), String> {
    let path = file(dir, id)?;
    let _guard = lock();
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Delete the history of sessions not in `keep` (deleted sessions) that has
/// not been written for `idle`. The age guard spares a thread whose session
/// file failed to load this time.
fn prune(dir: &Path, keep: &std::collections::HashSet<String>, idle: std::time::Duration) -> Result<usize, String> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.to_string()),
    };
    let _guard = lock();
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(SUFFIX)) else { continue };
        if keep.contains(id) {
            continue;
        }
        let stale = entry.metadata().and_then(|m| m.modified()).ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= idle);
        if stale && std::fs::remove_file(entry.path()).is_ok() {
            removed += 1;
        }
    }
    Ok(removed)
}

/// Called by `remove_session` so a deleted thread takes its history with it.
pub fn remove_for(app: &AppHandle, id: &str) -> Result<(), String> {
    remove(&dir(app)?, id)
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn thread_history_append(app: AppHandle, id: String, items: Vec<String>) -> Result<(), String> {
    blocking(move || append(&dir(&app)?, &id, &items)).await
}

#[tauri::command]
pub async fn thread_history_read(app: AppHandle, id: String, before: Option<u64>, limit: usize) -> Result<Page, String> {
    blocking(move || read(&dir(&app)?, &id, before, limit)).await
}

#[tauri::command]
pub async fn thread_history_search(app: AppHandle, id: String, query: String, before: Option<u64>) -> Result<Found, String> {
    blocking(move || search(&dir(&app)?, &id, &query, before)).await
}

#[tauri::command]
pub async fn thread_history_clear(app: AppHandle, id: String) -> Result<(), String> {
    blocking(move || remove(&dir(&app)?, &id)).await
}

#[tauri::command]
pub async fn thread_history_prune(app: AppHandle, keep: Vec<String>) -> Result<usize, String> {
    const IDLE: std::time::Duration = std::time::Duration::from_secs(14 * 24 * 3600);
    blocking(move || prune(&dir(&app)?, &keep.into_iter().collect(), IDLE)).await
}

#[cfg(test)]
mod tests {
    use super::{append, file, prune, read, remove, search};
    use std::path::PathBuf;

    fn temp(label: &str) -> PathBuf {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let p = std::env::temp_dir().join(format!("yaam-history-{label}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&p);
        p
    }

    fn items(range: std::ops::Range<usize>) -> Vec<String> {
        range.map(|i| format!("{{\"id\":\"i{i}\"}}")).collect()
    }

    #[test]
    fn pages_back_from_the_end() {
        let dir = temp("pages");
        append(&dir, "s1", &items(0..5)).unwrap();
        append(&dir, "s1", &items(5..12)).unwrap();
        let last = read(&dir, "s1", None, 5).unwrap();
        assert_eq!(last.items, items(7..12));
        let mid = read(&dir, "s1", Some(last.start), 5).unwrap();
        assert_eq!(mid.items, items(2..7));
        let first = read(&dir, "s1", Some(mid.start), 5).unwrap();
        assert_eq!(first.items, items(0..2));
        assert_eq!(first.start, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pages_across_window_boundaries() {
        let dir = temp("windows");
        let big: Vec<String> = (0..400).map(|i| format!("{{\"id\":\"i{i}\",\"text\":\"{}\"}}", "x".repeat(400))).collect();
        append(&dir, "s", &big).unwrap();
        let mut before = None;
        let mut seen = Vec::new();
        loop {
            let page = read(&dir, "s", before, 120).unwrap();
            seen.splice(0..0, page.items);
            if page.start == 0 { break }
            before = Some(page.start);
        }
        assert_eq!(seen, big);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repairs_a_torn_line_and_rejects_bad_input() {
        let dir = temp("torn");
        append(&dir, "s", &items(0..2)).unwrap();
        {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().append(true).open(file(&dir, "s").unwrap()).unwrap();
            f.write_all(b"{\"id\":\"to").unwrap();
        }
        append(&dir, "s", &items(2..3)).unwrap();
        let page = read(&dir, "s", None, 10).unwrap();
        assert_eq!(page.items, [items(0..2), vec!["{\"id\":\"to".into()], items(2..3)].concat());
        assert!(append(&dir, "s", &["a\nb".into()]).is_err());
        assert!(append(&dir, "../x", &items(0..1)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn searches_item_text_and_finds_the_newest_match() {
        let dir = temp("search");
        let lines: Vec<String> = ["Fix the Login bug", "kind of thing", "login works now", "unrelated"]
            .iter().enumerate().map(|(i, t)| format!("{{\"id\":\"i{i}\",\"kind\":\"user\",\"text\":\"{t}\"}}")).collect();
        append(&dir, "s", &lines).unwrap();
        let all = search(&dir, "s", "LOGIN", None).unwrap();
        assert_eq!(all.matches, 2);
        let page = read(&dir, "s", None, 2).unwrap();
        assert_eq!(all.newest, Some(page.start));
        // the JSON key "kind" is not item text
        assert_eq!(search(&dir, "s", "kind", None).unwrap().matches, 1);
        let older = search(&dir, "s", "login", Some(page.start)).unwrap();
        assert_eq!((older.matches, older.newest), (1, Some(0)));
        assert_eq!(search(&dir, "none", "x", None).unwrap(), super::Found { matches: 0, newest: None });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_history_reads_empty_and_prune_keeps_live_sessions() {
        let dir = temp("prune");
        assert!(read(&dir, "none", None, 10).unwrap().items.is_empty());
        append(&dir, "keep", &items(0..1)).unwrap();
        append(&dir, "gone", &items(0..1)).unwrap();
        std::fs::write(dir.join("gone.json"), "{}").unwrap();
        let keep = ["keep".to_string()].into_iter().collect();
        assert_eq!(prune(&dir, &keep, std::time::Duration::from_secs(3600)).unwrap(), 0);
        assert_eq!(prune(&dir, &keep, std::time::Duration::ZERO).unwrap(), 1);
        assert!(file(&dir, "keep").unwrap().exists());
        assert!(dir.join("gone.json").exists());
        remove(&dir, "keep").unwrap();
        remove(&dir, "keep").unwrap();
        assert!(!file(&dir, "keep").unwrap().exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
