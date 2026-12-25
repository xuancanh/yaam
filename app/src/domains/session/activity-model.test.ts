import { describe, expect, it } from 'vitest'
import type { SessionRun } from '../../core/types'
import type { FlowStep } from './session-flow'
import { entryAsk, entryReply, groupActivity } from './activity-model'

const run = (id: string, ask: string, startedAt: number, endedAt?: number): SessionRun =>
  ({ id, ask, startedAt, endedAt, status: endedAt ? 'done' : 'running' })
const step = (id: string, type: FlowStep['type'], label: string, at: number): FlowStep => ({ id, type, label, at, ...(type === 'tool' && { kind: 'run', status: 'ok' }) })

describe('groupActivity', () => {
  it('puts each step under the run it happened in, without repeating the run prompt', () => {
    const runs = [run('r1', 'fix the bug', 10_000, 20_000), run('r2', 'add tests', 30_000)]
    const steps = [
      step('p1', 'prompt', 'fix the bug', 9_000),
      step('t1', 'tool', 'npm test', 12_000),
      step('s1', 'say', 'Fixed.', 19_000),
      step('p2', 'prompt', 'add tests', 25_000),
      step('t2', 'tool', 'vitest', 31_000),
    ]
    const groups = groupActivity(runs, steps)
    expect(groups.map(g => [g.run?.id, g.steps.map(s => s.id)])).toEqual([
      ['r1', ['t1', 's1']],
      ['r2', ['t2']],
    ])
  })

  it('turns steps from before the first run into turns of their own', () => {
    const steps = [
      step('p0', 'prompt', 'old ask', 1_000),
      step('t0', 'tool', 'ls', 1_500),
      step('s0', 'say', 'Here.', 2_000),
    ]
    const groups = groupActivity([run('r1', 'new ask', 100_000)], steps)
    expect(groups).toHaveLength(2)
    expect(entryAsk(groups[0])).toBe('old ask')
    expect(entryReply(groups[0])).toBe('Here.')
    expect(groups[0].steps.map(s => s.id)).toEqual(['t0', 's0'])
  })

  it('shows a second prompt merged into one run as a step', () => {
    const groups = groupActivity([run('r1', 'first', 10_000)], [
      step('p1', 'prompt', 'first', 10_000), step('p2', 'prompt', 'also do this', 12_000),
    ])
    expect(groups[0].steps.map(s => s.id)).toEqual(['p2'])
  })
})
