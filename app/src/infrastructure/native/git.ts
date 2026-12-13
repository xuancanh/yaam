// Git adapter: porcelain status (+ repo root) and working-tree diffs for a
// session's directory. Desktop only.
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './base'
import { expectArray, expectObject } from './validate'

export interface GitStatusResult {
  root: string
  /** current branch ('' when detached/unknown) */
  branch: string
  files: {
    path: string
    status: string
    /** porcelain X column — staged (index) state, ' ' when unstaged */
    index: string
    /** porcelain Y column — worktree state, ' ' when fully staged */
    work: string
  }[]
}

/** Read porcelain git status plus the repository root for a session directory. */
export async function gitStatus(cwd: string): Promise<GitStatusResult> {
  if (!isTauri) throw new Error('git requires the desktop app')
  const raw = await invoke('git_status', { cwd })
  const obj = expectObject(raw, ['root', 'files'], 'gitStatus')
  expectArray(obj.files, 'gitStatus.files')
  return obj as unknown as GitStatusResult
}

/** Return the working-tree diff for one repository-relative file. */
export async function gitFileDiff(cwd: string, path: string): Promise<string> {
  if (!isTauri) throw new Error('git requires the desktop app')
  return await invoke<string>('git_file_diff', { cwd, path })
}

/** Return the complete working-tree diff for a session directory. */
export async function gitDiff(cwd: string): Promise<string> {
  if (!isTauri) throw new Error('git diff requires the desktop app')
  return await invoke<string>('git_diff', { cwd })
}

/** One file's full-context diff: staged (index vs HEAD) or unstaged (worktree vs index). */
export async function gitFileDiffSide(cwd: string, path: string, staged: boolean): Promise<string> {
  if (!isTauri) throw new Error('git requires the desktop app')
  return await invoke<string>('git_file_diff_side', { cwd, path, staged })
}

/** Stage files (git add). */
export async function gitStage(cwd: string, paths: string[]): Promise<void> {
  if (!isTauri) throw new Error('git requires the desktop app')
  await invoke('git_stage', { cwd, paths })
}

/** Unstage files (git restore --staged). */
export async function gitUnstage(cwd: string, paths: string[]): Promise<void> {
  if (!isTauri) throw new Error('git requires the desktop app')
  await invoke('git_unstage', { cwd, paths })
}

/** Commit the staged changes; resolves to git's summary line. */
export async function gitCommit(cwd: string, message: string): Promise<string> {
  if (!isTauri) throw new Error('git requires the desktop app')
  return await invoke<string>('git_commit', { cwd, message })
}

/** Record the working tree (tracked and untracked) as a git tree id, without touching the index. */
export async function gitSnapshot(cwd: string): Promise<string> {
  if (!isTauri) throw new Error('git requires the desktop app')
  return await invoke<string>('git_snapshot', { cwd })
}

/** The diff from a snapshot to the working tree now. */
export async function gitSnapshotDiff(cwd: string, from: string): Promise<string> {
  if (!isTauri) throw new Error('git requires the desktop app')
  return await invoke<string>('git_snapshot_diff', { cwd, from })
}
