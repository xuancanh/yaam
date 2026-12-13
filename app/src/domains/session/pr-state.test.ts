import { describe, expect, it } from 'vitest'
import type { PullRequest } from '../../core/native'
import { prWakeReason, summarizeChecks } from './pr-state'

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({ number: 7, title: 'Fix', url: 'https://github.com/o/r/pull/7', state: 'OPEN', isDraft: false, ...over })

describe('pull request checks', () => {
  it('counts passed, failed and running checks, skipping skipped ones', () => {
    expect(summarizeChecks([
      { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' },
      { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS' },
      { __typename: 'CheckRun', name: 'label', status: 'COMPLETED', conclusion: 'SKIPPED' },
      { __typename: 'StatusContext', context: 'vercel', state: 'ERROR' },
    ])).toEqual({ passed: 1, failed: ['test', 'vercel'], running: 1, total: 4 })
  })

  it('wakes the agent once checks settle with failures, or on requested changes', () => {
    const failing = [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' }]
    expect(prWakeReason(pr({ statusCheckRollup: [...failing, { name: 'e2e', status: 'QUEUED' }] }))).toBeUndefined()
    const wake = prWakeReason(pr({ statusCheckRollup: failing }))!
    expect(wake.key).toBe('checks:test')
    expect(wake.prompt).toContain('gh run view --log-failed')
    expect(prWakeReason(pr({ reviewDecision: 'CHANGES_REQUESTED' }))!.prompt).toContain('gh pr view --comments')
    expect(prWakeReason(pr({ state: 'MERGED', statusCheckRollup: failing }))).toBeUndefined()
  })
})
