//! Use an isolated index and object directory for an actual three-way merge
//! calculation, including uncommitted and new worktree files. No refs move.
use super::{git, load_info, WorktreeInfo, WorktreeRepo};
use crate::util::{run_bounded, GIT_OUTPUT_CAP, GIT_TIMEOUT};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) struct Plan {
    pub source: String,
    pub tip: String,
    pub tree: String,
    files: usize,
}

fn check_repo(work: &Path, repo: &WorktreeRepo) -> Result<Plan, String> {
    let source = Path::new(&repo.source);
    let current = git(source, &["symbolic-ref", "--short", "HEAD"])
        .or_else(|_| git(source, &["rev-parse", "HEAD"]))?;
    if current != repo.base_ref {
        return Err(format!(
            "Source branch changed. Expected {}.",
            repo.base_ref
        ));
    }
    if git(work, &["symbolic-ref", "--short", "HEAD"])? != repo.branch {
        return Err("Isolation branch changed.".into());
    }
    if git(source, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok()
        || git(work, &["rev-parse", "--verify", "MERGE_HEAD"]).is_ok()
        || !git(source, &["ls-files", "-u"])?.is_empty()
        || !git(work, &["ls-files", "-u"])?.is_empty()
    {
        return Err("Resolve the existing merge first.".into());
    }
    let src = git(source, &["rev-parse", "HEAD"])?;
    let tip = git(work, &["rev-parse", "HEAD"])?;
    let objects = git(
        work,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ],
    )?;
    let tmp = std::env::temp_dir().join(format!(
        "yaam-check-{}",
        crate::domains::remote::rand_token(20)?
    ));
    let mut options = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        options.mode(0o700);
    }
    options.create(&tmp).map_err(|e| e.to_string())?;
    let scratch = Scratch(tmp);
    let staged = scratch.0.join("objects");
    fs::create_dir(&staged).map_err(|e| e.to_string())?;
    let run = |args: &[&str]| -> Result<String, String> {
        let out = run_bounded(
            Command::new("git")
                .args([
                    "-c",
                    "core.hooksPath=/dev/null",
                    "-c",
                    "core.fsmonitor=false",
                    "-c",
                    "commit.gpgSign=false",
                    "-c",
                    "user.name=YAAM",
                    "-c",
                    "user.email=preview@localhost",
                ])
                .args(args)
                .current_dir(work)
                .env("GIT_INDEX_FILE", scratch.0.join("index"))
                .env("GIT_OBJECT_DIRECTORY", &staged)
                .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", &objects),
            GIT_TIMEOUT,
            GIT_OUTPUT_CAP,
        )?;
        if out.truncated {
            return Err("Merge preview too large.".into());
        }
        let result = if args.contains(&"-z") {
            String::from_utf8(out.stdout).map_err(|_| "Cannot preview a non-UTF-8 path.")?
        } else {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        if out.code != Some(0) {
            if args.first() == Some(&"merge-tree") && out.code == Some(1) {
                return Err(format!(
                    "Merge conflict · {}",
                    result
                        .lines()
                        .skip(1)
                        .take_while(|l| !l.is_empty())
                        .take(12)
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
            return Err(String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(512)
                .collect());
        }
        Ok(result)
    };
    // A force-added file can be ignored by an index built solely from HEAD.
    // Start with an independent copy of the isolation branch's actual index.
    let index = git(
        work,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    )?;
    match fs::symlink_metadata(&index) {
        Ok(meta) if meta.is_file() => {
            fs::copy(index, scratch.0.join("index")).map_err(|e| e.to_string())?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            run(&["read-tree", &tip])?;
        }
        _ => return Err("Cannot read the isolated Git index.".into()),
    }
    run(&["add", "-A", "--", "."])?;
    let tree = run(&["write-tree"])?;
    let proposed = run(&["commit-tree", &tree, "-p", &tip, "-m", "Merge preview"])?;
    let merged = run(&["merge-tree", "--write-tree", "--name-only", &src, &proposed])?;
    let files = run(&["diff", "--name-only", "-z", &src, &merged])?;
    let files = files.split('\0').filter(|p| !p.is_empty()).count();
    if files > 0 || git(work, &["rev-list", "--count", &format!("{src}..{tip}")])? != "0" {
        check_index(source)?;
        // Git's read-tree dry run can allow a locally ignored file to be
        // overwritten. Check additions (including rename targets) explicitly.
        let additions = run(&[
            "diff",
            "--no-renames",
            "--diff-filter=A",
            "--name-only",
            "-z",
            &src,
            &merged,
        ])?;
        for name in additions.split('\0').filter(|p| !p.is_empty()) {
            let mut path = source.to_path_buf();
            for part in Path::new(name).components() {
                let std::path::Component::Normal(part) = part else {
                    return Err("Invalid path in proposed changes.".into());
                };
                path.push(part);
                match fs::symlink_metadata(&path) {
                    Ok(meta) if meta.is_dir() && path != source.join(name) => {}
                    Ok(_) => {
                        return Err(format!(
                            "Local changes overlap in {name}. Resolve these first."
                        ))
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Err(e) => return Err(e.to_string()),
                }
            }
        }
        // Check the actual source index and working tree without writing either.
        let out = run_bounded(
            Command::new("git")
                .args([
                    "--no-optional-locks",
                    "-c",
                    "core.fsmonitor=false",
                    "read-tree",
                    "--dry-run",
                    "-m",
                    "-u",
                    &src,
                    &merged,
                ])
                .current_dir(source)
                .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", &staged),
            GIT_TIMEOUT,
            GIT_OUTPUT_CAP,
        )?;
        if out.code != Some(0) {
            let detail: String = String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(512)
                .collect();
            return Err(format!(
                "Local changes or checkout restrictions prevent integration. {}",
                detail.trim()
            ));
        }
    }
    Ok(Plan {
        source: src,
        tip,
        tree,
        files,
    })
}

pub(super) fn check_index(source: &Path) -> Result<(), String> {
    git(source, &["diff", "--cached", "--quiet", "HEAD", "--"])
        .map(|_| ())
        .map_err(|_| "Check staged changes in the source checkout before merging.".into())
}

pub(super) fn plan(info: &WorktreeInfo) -> Result<Vec<Plan>, String> {
    info.repos
        .iter()
        .map(|repo| {
            let name = &repo.name;
            check_repo(&Path::new(&info.root).join(name), repo).map_err(|e| format!("{name} · {e}"))
        })
        .collect()
}

pub(super) fn check(info: &WorktreeInfo) -> Result<Vec<String>, String> {
    Ok(info
        .repos
        .iter()
        .zip(plan(info)?)
        .map(|(repo, p)| {
            format!(
                "{} · {} files to integrate · source {} · no conflicts detected",
                repo.name,
                p.files,
                &p.source[..8]
            )
        })
        .collect())
}

#[tauri::command]
pub async fn worktree_check(root: String) -> Result<Vec<String>, String> {
    crate::util::blocking(move || check(&load_info(&root)?)).await
}
