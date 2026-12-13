// Pull request status through the user's gh CLI (desktop only).
import { invoke } from '@tauri-apps/api/core'
import { isTauri } from './base'

export interface PrCheck { __typename?: string; name?: string; context?: string; status?: string; conclusion?: string; state?: string; detailsUrl?: string; targetUrl?: string }
export interface PullRequest {
  number: number; title: string; url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean
  reviewDecision?: string; mergeStateStatus?: string; headRefName?: string
  statusCheckRollup?: PrCheck[]
}

/** The pull request for the folder's branch, or null when there is none. */
export async function githubPr(cwd: string, shell: string): Promise<PullRequest | null> {
  if (!isTauri) throw new Error('Pull requests need the desktop app')
  return await invoke<PullRequest | null>('github_pr', { cwd, shell })
}

/** Push the branch and open a pull request from its commits; returns its URL. */
export async function githubPrCreate(cwd: string, shell: string): Promise<string> {
  if (!isTauri) throw new Error('Pull requests need the desktop app')
  return await invoke<string>('github_pr_create', { cwd, shell })
}
