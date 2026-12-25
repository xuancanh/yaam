import { beforeEach, describe, expect, it } from 'vitest'
import type { AcpItem, Agent } from '../../core/types'
import { planFromTool, planProgress } from './plan'
import { describeTool } from './session-flow'
import type { FlowStep } from './session-flow'
import { progressCount, progressLine, progressOf, progressOutcome, reportProgress, resetReportedProgress } from './session-progress'

beforeEach(() => resetReportedProgress())

const todos = (...s: string[]) => ({ todos: s.map((status, i) => ({ content: `step ${i + 1}`, activeForm: `Doing step ${i + 1}`, status })) })
const agent = (over: Partial<Agent> = {}) => ({ id: 'a', name: 'A', status: 'running', runs: [{ id: 'r', ask: 'go', startedAt: 10_000, status: 'running' }], ...over }) as unknown as Agent

describe('plans', () => {
  it('reads Claude todo lists and Codex plans', () => {
    expect(planProgress(planFromTool('TodoWrite', todos('completed', 'in_progress', 'pending')))).toEqual({ done: 1, total: 3, active: 'Doing step 2' })
    expect(planProgress(planFromTool('update_plan', { plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'completed' }] }))).toEqual({ done: 2, total: 2 })
    expect(describeTool('TodoWrite', todos('completed', 'pending'))).toMatchObject({ kind: 'plan', label: 'updated the todo list · 1/2', plan: { done: 1, total: 2 } })
  })
})

describe('progressOf', () => {
  const planStep = (at: number, ...s: string[]): FlowStep => ({ id: 'p' + at, at, type: 'tool', ...describeTool('TodoWrite', todos(...s)) })

  it('shows a terminal session\'s todo list while its run works', () => {
    const p = progressOf(agent({ responding: true }), [planStep(11_000, 'completed', 'completed', 'in_progress', 'pending')])
    expect(p).toMatchObject({ live: true, done: 2, total: 4, pct: 50, active: 'Doing step 3' })
    expect(progressCount(p)).toBe('2/4')
    expect(progressLine(p)).toBe('2/4 done · Doing step 3')
  })

  it('ignores a finished plan from an earlier run, keeps an open one the agent continues', () => {
    expect(progressOf(agent(), [planStep(1_000, 'completed', 'completed')])?.total).toBeUndefined()
    expect(progressOf(agent(), [planStep(1_000, 'completed', 'pending')])).toMatchObject({ done: 1, total: 2 })
  })

  it('reads a GUI thread\'s plan for its current turn', () => {
    const feed: AcpItem[] = [{ id: 'u', kind: 'user', text: 'go' }, { id: 'p', kind: 'plan', text: '✓ one\n→ two\nthree' }]
    expect(progressOf(agent({ acp: true, acpFeed: feed, acpLive: { busy: true } } as Partial<Agent>), [])).toMatchObject({ done: 1, total: 3, active: 'two' })
  })

  it('prefers the percentage the program reported', () => {
    reportProgress('a', 70, 12_000)
    expect(progressOf(agent(), [planStep(11_000, 'completed', 'pending')])?.pct).toBe(70)
  })

  it('says how far finished work got', () => {
    expect(progressOutcome({ live: false, done: 3, total: 3 })).toBe('all 3 steps done')
    expect(progressOutcome({ live: false, done: 1, total: 3, active: 'Writing tests' })).toBe('stopped at 1/3: Writing tests')
    expect(progressOutcome(undefined)).toBe('')
  })
})
