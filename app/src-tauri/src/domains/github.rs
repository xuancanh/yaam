//! Pull request status through the user's own `gh` CLI, run in their login
//! shell so PATH and auth match their terminal. Nothing here is interpolated
//! into a command line: the shell script is fixed and inputs are positional.
use crate::util::run_bounded;
use serde_json::Value;
use std::process::Command;
use std::time::Duration;

const FIELDS: &str = "number,title,url,state,isDraft,reviewDecision,statusCheckRollup,headRefName,mergeStateStatus";

fn shell_or_default(shell: &str) -> String {
    if shell.is_empty() || !shell.bytes().all(|b| b.is_ascii_alphanumeric() || b"/_-.".contains(&b)) {
        "zsh".into()
    } else {
        shell.into()
    }
}

fn gh(cwd: &str, shell: &str, script: &str, args: &[&str], timeout: Duration) -> Result<(Option<i32>, String, String), String> {
    let mut cmd = Command::new(shell_or_default(shell));
    cmd.args(["-lc", script, "yaam"]).args(args).current_dir(cwd);
    let out = run_bounded(&mut cmd, timeout, 2 * 1024 * 1024)?;
    Ok((
        out.code,
        String::from_utf8_lossy(&out.stdout).trim().to_string(),
        String::from_utf8_lossy(&out.stderr).trim().to_string(),
    ))
}

fn missing(code: Option<i32>, stderr: &str) -> Option<String> {
    if code == Some(127) || stderr.contains("command not found: gh") {
        return Some("Install the GitHub CLI (gh) and run gh auth login to see pull requests.".into());
    }
    if stderr.contains("gh auth login") {
        return Some("Run gh auth login in a terminal to see pull requests.".into());
    }
    None
}

/// The pull request for the folder's current branch, or null when there is none.
#[tauri::command]
pub async fn github_pr(cwd: String, shell: String) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (code, stdout, stderr) = gh(&cwd, &shell, r#"gh pr view --json "$1""#, &[FIELDS], Duration::from_secs(30))?;
        if let Some(msg) = missing(code, &stderr) {
            return Err(msg);
        }
        if code != Some(0) {
            // Not a GitHub checkout, or nothing pushed yet: no card, not an error.
            if ["no pull requests found", "not a git repository", "no git remotes", "none of the git remotes", "could not determine"]
                .iter()
                .any(|m| stderr.contains(m))
            {
                return Ok(None);
            }
            return Err(stderr.lines().last().unwrap_or("gh pr view failed").to_string());
        }
        serde_json::from_str(&stdout).map(Some).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Push the current branch and open a pull request filled from its commits.
#[tauri::command]
pub async fn github_pr_create(cwd: String, shell: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (code, stdout, stderr) = gh(
            &cwd,
            &shell,
            "git push -u origin HEAD && gh pr create --fill",
            &[],
            Duration::from_secs(180),
        )?;
        if let Some(msg) = missing(code, &stderr) {
            return Err(msg);
        }
        if code != Some(0) {
            return Err(stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("Could not open the pull request").to_string());
        }
        Ok(stdout.lines().rev().find(|l| l.starts_with("https://")).unwrap_or(&stdout).to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    #[test]
    fn explains_a_missing_or_signed_out_gh() {
        assert!(super::missing(Some(127), "").unwrap().contains("Install the GitHub CLI"));
        assert!(super::missing(Some(1), "To get started with GitHub CLI, please run:  gh auth login").unwrap().contains("gh auth login"));
        assert!(super::missing(Some(1), "no pull requests found").is_none());
        assert_eq!(super::shell_or_default("bash; rm"), "zsh");
    }
}
