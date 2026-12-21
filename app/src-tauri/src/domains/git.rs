//! Git inspection for the diff-review drawer: working-tree diffs and porcelain
//! status, scoped to a session's working directory.
use crate::util::{expand_tilde, run_bounded, BoundedOutput, GIT_OUTPUT_CAP, GIT_TIMEOUT};
use serde::Serialize;
use std::process::Command;

#[derive(Serialize)]
pub struct GitFileStatus {
    path: String,
    status: String,
    /// porcelain X column — the staged (index) state, ' ' when unstaged
    index: String,
    /// porcelain Y column — the worktree state, ' ' when fully staged
    work: String,
}

#[derive(Serialize)]
pub struct GitStatusResult {
    root: String,
    branch: String,
    files: Vec<GitFileStatus>,
}

fn parse_porcelain_status(root: String, branch: String, output: &[u8]) -> GitStatusResult {
    let mut files = Vec::new();
    let fields: Vec<&[u8]> = output.split(|b| *b == 0).filter(|field| !field.is_empty()).collect();
    let mut i = 0;
    while i < fields.len() {
        let field = fields[i];
        i += 1;
        if field.len() < 4 || field.get(2) != Some(&b' ') {
            continue;
        }
        let index = field[0] as char;
        let work = field[1] as char;
        // In porcelain -z, rename/copy records carry the destination first and
        // the source as the following NUL field. The UI wants the destination.
        if matches!(index, 'R' | 'C') || matches!(work, 'R' | 'C') {
            i = (i + 1).min(fields.len());
        }
        files.push(GitFileStatus {
            path: String::from_utf8_lossy(&field[3..]).into_owned(),
            status: String::from_utf8_lossy(&field[..2]).trim().to_string(),
            index: index.to_string(),
            work: work.to_string(),
        });
    }
    GitStatusResult {
        root,
        branch,
        files,
    }
}

/// Run one git command in `cwd` under a wall-clock timeout and output cap,
/// so a wedged git (lock contention, hung fsmonitor) errors out instead of
/// hanging the IPC call forever.
fn git_bounded(cwd: &str, args: &[&str]) -> Result<BoundedOutput, String> {
    run_bounded(
        Command::new("git").args(args).current_dir(expand_tilde(cwd)),
        GIT_TIMEOUT,
        GIT_OUTPUT_CAP,
    )
}

/// Run one git command in `cwd`, mapping failures to trimmed stderr.
fn run_git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let out = git_bounded(cwd, args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.code != Some(0) {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if err.is_empty() { stdout } else { err });
    }
    Ok(stdout)
}

/// Decode a possibly-truncated diff body, flagging the truncation up front.
fn diff_text(out: &BoundedOutput) -> String {
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    if out.truncated {
        return format!("… (output truncated)\n{text}");
    }
    text
}

const STATUS_OUTPUT_CAP: usize = 8 * 1024 * 1024;

/// Complete working-tree diff against HEAD for a session directory.
pub fn diff(cwd: &str) -> Result<String, String> {
    let out = git_bounded(cwd, &["diff", "--no-color", "HEAD"])?;
    if out.code != Some(0) {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(diff_text(&out))
}

/// Repo root + porcelain status (paths relative to the root).
pub fn status(cwd: &str) -> Result<GitStatusResult, String> {
    let root_out = git_bounded(cwd, &["rev-parse", "--show-toplevel"])?;
    if root_out.code != Some(0) {
        return Err("not a git repository".to_string());
    }
    let root = String::from_utf8_lossy(&root_out.stdout).trim().to_string();
    let branch = run_git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap_or_default();
    // Status gets its own, much larger cap: at the 40 KB diff cap a repo with
    // ~800 changed or untracked files lost the head of the list (the parser
    // then started mid-record, and "Stage all" missed files).
    let out = crate::util::run_bounded(
        Command::new("git")
            .args(["status", "--porcelain=v1", "-z", "--untracked-files=all"])
            .current_dir(expand_tilde(cwd)),
        GIT_TIMEOUT,
        STATUS_OUTPUT_CAP,
    )?;
    if out.code != Some(0) {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    // still truncated (an enormous tree): the kept tail starts mid-record, so
    // skip to the first record boundary rather than parse garbage
    let body: &[u8] = if out.truncated {
        out.stdout.iter().position(|&b| b == 0).map(|i| &out.stdout[i + 1..]).unwrap_or(&[])
    } else {
        &out.stdout
    };
    Ok(parse_porcelain_status(root, branch, body))
}

/// Zero-context diff of one file vs HEAD — the frontend parses hunk headers
/// into added/modified line markers for the gutter.
pub fn file_diff(cwd: &str, path: &str) -> Result<String, String> {
    let out = git_bounded(cwd, &["diff", "--no-color", "-U0", "HEAD", "--", path])?;
    if out.code != Some(0) {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(diff_text(&out))
}

// Async + blocking pool for the same reason as the fs commands: a sync command
// runs on the main thread, and `git status` on a big or cold repo (or many
// untracked files) can take seconds, freezing the window on every refresh.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

/// Record the whole working tree (tracked and untracked, honoring
/// .gitignore) as a tree object. A scratch copy of the index keeps git's stat
/// cache fast and leaves the user's staging untouched.
pub fn snapshot(cwd: &str) -> Result<String, String> {
    let index = run_git(cwd, &["rev-parse", "--path-format=absolute", "--git-path", "index"])?;
    let scratch = std::env::temp_dir().join(format!(
        "yaam-snapshot-{}-{}",
        std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
    ));
    if std::path::Path::new(&index).exists() {
        std::fs::copy(&index, &scratch).map_err(|e| e.to_string())?;
    }
    let with_index = |args: &[&str]| -> Result<String, String> {
        let out = run_bounded(
            Command::new("git").args(args).current_dir(expand_tilde(cwd)).env("GIT_INDEX_FILE", &scratch),
            GIT_TIMEOUT,
            GIT_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let tree = with_index(&["add", "-A", "."]).and_then(|_| with_index(&["write-tree"]));
    let _ = std::fs::remove_file(&scratch);
    let tree = tree?;
    if tree.len() < 40 || !tree.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("git returned an invalid tree".into());
    }
    Ok(tree)
}

/// What changed between a snapshot and the working tree now.
pub fn snapshot_diff(cwd: &str, from: &str) -> Result<String, String> {
    if from.len() < 40 || !from.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Expected a snapshot id".into());
    }
    let to = snapshot(cwd)?;
    let out = git_bounded(cwd, &["diff", "--no-color", "--no-ext-diff", from, &to])?;
    if out.code != Some(0) {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(diff_text(&out))
}

#[tauri::command]
pub async fn git_snapshot(cwd: String) -> Result<String, String> {
    blocking(move || snapshot(&cwd)).await
}

#[tauri::command]
pub async fn git_snapshot_diff(cwd: String, from: String) -> Result<String, String> {
    blocking(move || snapshot_diff(&cwd, &from)).await
}

#[tauri::command]
pub async fn git_diff(cwd: String) -> Result<String, String> {
    blocking(move || diff(&cwd)).await
}

#[tauri::command]
pub async fn git_status(cwd: String) -> Result<GitStatusResult, String> {
    blocking(move || status(&cwd)).await
}

#[tauri::command]
pub async fn git_file_diff(cwd: String, path: String) -> Result<String, String> {
    blocking(move || file_diff(&cwd, &path)).await
}

/// Full-context diff of one file for the staging UI: staged (index vs HEAD)
/// or unstaged (worktree vs index).
#[tauri::command]
pub async fn git_file_diff_side(cwd: String, path: String, staged: bool) -> Result<String, String> {
    blocking(move || {
        // through diff_text so a capped diff says so (run_git dropped the
        // truncation flag and the staging view showed a silent tail)
        let out = if staged {
            git_bounded(&cwd, &["diff", "--no-color", "--cached", "--", &path])?
        } else {
            git_bounded(&cwd, &["diff", "--no-color", "--", &path])?
        };
        if out.code != Some(0) {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        // Trailing spaces and the final newline are part of the patch.
        Ok(diff_text(&out))
    })
    .await
}

#[tauri::command]
pub async fn git_stage(cwd: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let mut args = vec!["add", "--"];
        args.extend(paths.iter().map(String::as_str));
        run_git(&cwd, &args).map(|_| ())
    })
    .await
}

#[tauri::command]
pub async fn git_unstage(cwd: String, paths: Vec<String>) -> Result<(), String> {
    blocking(move || {
        let mut args = vec!["restore", "--staged", "--"];
        args.extend(paths.iter().map(String::as_str));
        run_git(&cwd, &args).map(|_| ())
    })
    .await
}

/// Commit the staged changes; returns git's one-line summary.
#[tauri::command]
pub async fn git_commit(cwd: String, message: String) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("commit message is empty".into());
    }
    blocking(move || run_git(&cwd, &["commit", "-m", &message])).await
}

#[cfg(test)]
mod tests {

    #[test]
    fn snapshot_diff_sees_one_turn_without_touching_the_index() {
        let dir = std::env::temp_dir().join(format!("yaam-snap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sh = |cmd: &str| {
            let out = std::process::Command::new("/bin/sh").args(["-c", cmd]).current_dir(&dir).output().unwrap();
            assert!(out.status.success(), "{cmd}: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).to_string()
        };
        sh("git init -q && git config user.email t@t && git config user.name t && echo one > a.txt && git add a.txt && git commit -qm init");
        sh("echo before >> a.txt && echo staged > s.txt && git add s.txt");
        let d = dir.to_str().unwrap();
        let start = super::snapshot(d).unwrap();
        sh("echo turn >> a.txt && echo fresh > new.txt && echo ignored > skip.log && echo '*.log' > .gitignore");
        let diff = super::snapshot_diff(d, &start).unwrap();
        assert!(diff.contains("+turn"), "{diff}");
        assert!(diff.contains("new.txt"), "{diff}");
        assert!(!diff.contains("+before"), "{diff}");
        assert!(!diff.contains("skip.log"), "{diff}");
        assert_eq!(sh("git diff --cached --name-only").trim(), "s.txt");
        assert!(super::snapshot_diff(d, "nope").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
    use super::parse_porcelain_status;

    /// End-to-end cover over the bounded exec path: status and diff still work
    /// against a real repository.
    #[test]
    fn status_and_diff_run_against_a_real_repo() {
        let dir = std::env::temp_dir().join(format!("yaam-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sh = |cmd: &str| {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", cmd])
                .current_dir(&dir)
                .output()
                .unwrap();
            assert!(out.status.success(), "{cmd}: {}", String::from_utf8_lossy(&out.stderr));
        };
        sh("git init -q -b main && git config user.email t@t && git config user.name t && echo hi > a.txt && git add -A && git commit -qm init");
        sh("echo more >> a.txt && echo new > b.txt");
        let cwd = dir.to_string_lossy().to_string();

        let result = super::status(&cwd).unwrap();
        assert_eq!(result.branch, "main");
        assert!(result.files.iter().any(|f| f.path == "a.txt" && f.work == "M"));
        assert!(result.files.iter().any(|f| f.path == "b.txt" && f.status == "??"));

        assert!(super::diff(&cwd).unwrap().contains("+more"));
        assert!(super::file_diff(&cwd, "a.txt").unwrap().contains("+more"));
        std::fs::write(dir.join("a.txt"), "hi\nmore  \n").unwrap();
        let patch = tauri::async_runtime::block_on(super::git_file_diff_side(
            cwd.clone(), "a.txt".to_string(), false,
        )).unwrap();
        assert!(patch.ends_with("+more  \n"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_rejects_a_non_repo() {
        let dir = std::env::temp_dir().join(format!("yaam-git-norepo-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(matches!(super::status(&dir.to_string_lossy()), Err(e) if e == "not a git repository"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_modified_staged_and_untracked_statuses() {
        let result = parse_porcelain_status(
            "/repo".to_string(),
            "main".to_string(),
            b" M src/main.rs\0A  src/new.rs\0?? notes.txt\0invalid\0",
        );

        assert_eq!(result.root, "/repo");
        let actual: Vec<_> = result
            .files
            .iter()
            .map(|file| (file.status.as_str(), file.path.as_str()))
            .collect();
        assert_eq!(
            actual,
            vec![
                ("M", "src/main.rs"),
                ("A", "src/new.rs"),
                ("??", "notes.txt"),
            ]
        );
    }

    #[test]
    fn reports_the_destination_of_a_rename() {
        let result = parse_porcelain_status(
            "/repo".to_string(),
            "main".to_string(),
            b"R  new-name.rs\0old-name.rs\0",
        );

        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].status, "R");
        assert_eq!(result.files[0].path, "new-name.rs");
    }

    #[test]
    fn preserves_spaces_newlines_and_arrow_text_in_paths() {
        let result = parse_porcelain_status(
            "/repo".to_string(),
            "main".to_string(),
            b"?? file with spaces.txt\0?? line\nbreak -> literal.txt\0",
        );

        assert_eq!(result.files[0].path, "file with spaces.txt");
        assert_eq!(result.files[1].path, "line\nbreak -> literal.txt");
    }
}
