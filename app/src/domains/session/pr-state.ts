// Reading a pull request's checks the way a person would, and the messages
// that hand a failure back to the agent.
import type { PrCheck, PullRequest } from '../../core/native'

export interface CheckSummary { passed: number; failed: string[]; running: number; total: number }

const FAILED = /^(FAILURE|ERROR|TIMED_OUT|CANCELLED|ACTION_REQUIRED|STARTUP_FAILURE)$/
const PENDING = /^(PENDING|QUEUED|IN_PROGRESS|WAITING|REQUESTED|EXPECTED)$/

export function summarizeChecks(checks: PrCheck[] | undefined): CheckSummary {
  const out: CheckSummary = { passed: 0, failed: [], running: 0, total: 0 }
  for (const c of checks ?? []) {
    const name = c.name || c.context || 'check'
    const result = c.__typename === 'StatusContext' ? c.state ?? '' : c.status === 'COMPLETED' ? c.conclusion ?? '' : c.status ?? ''
    if (result === 'SKIPPED' || result === 'NEUTRAL') continue
    out.total++
    if (FAILED.test(result)) out.failed.push(name)
    else if (PENDING.test(result)) out.running++
    else out.passed++
  }
  return out
}

export function fixChecksPrompt(pr: Pick<PullRequest, 'number' | 'url'>, failed: string[]) {
  return `CI failed on pull request #${pr.number} (${pr.url}): ${failed.join(', ')}.\n` +
    'Run `gh pr checks` and `gh run view --log-failed` to read the failures, fix the cause, run the relevant tests locally, then commit and push.'
}

export function reviewChangesPrompt(pr: Pick<PullRequest, 'number' | 'url'>) {
  return `A reviewer requested changes on pull request #${pr.number} (${pr.url}).\n` +
    'Run `gh pr view --comments` to read the review, address each point, then commit and push. Reply to anything you disagree with instead of changing it.'
}

/** What a watched pull request should wake the agent for, if anything. */
export function prWakeReason(pr: PullRequest): { key: string; prompt: string } | undefined {
  if (pr.state !== 'OPEN') return
  const checks = summarizeChecks(pr.statusCheckRollup)
  if (checks.failed.length && !checks.running) {
    return { key: 'checks:' + [...checks.failed].sort().join('|'), prompt: fixChecksPrompt(pr, checks.failed) }
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') return { key: 'review:' + pr.number, prompt: reviewChangesPrompt(pr) }
}
