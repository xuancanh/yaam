// A session's plan as a list of steps: a GUI thread's latest plan item, or the
// todo list / plan a terminal agent wrote with its tool (Claude's TodoWrite,
// Codex's update_plan). Progress views read done/total and the active step.
import type { AcpItem } from '../../core/types'

export type PlanState = 'done' | 'active' | 'todo'
export interface PlanStep { text: string; state: PlanState }
export interface PlanProgress { done: number; total: number; active?: string }

/** A GUI thread's newest plan: "✓ " done, "→ " active, anything else to do. */
export function latestPlan(feed: AcpItem[]): PlanStep[] | undefined {
  const plan = feed.findLast(i => i.kind === 'plan')
  if (!plan) return undefined
  const steps = plan.text.split('\n').filter(Boolean).map(line => {
    const mark = line.slice(0, 2)
    return { text: line.slice(2), state: mark === '✓ ' ? 'done' : mark === '→ ' ? 'active' : 'todo' } as const
  })
  return steps.length ? steps : undefined
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const STATE: Record<string, PlanState> = { completed: 'done', done: 'done', in_progress: 'active', active: 'active', pending: 'todo' }

/** The plan a tool call writes, when it is a plan tool. */
export function planFromTool(name: string, input: Record<string, unknown>): PlanStep[] | undefined {
  const n = name.toLowerCase()
  if (n === 'todowrite' && Array.isArray(input.todos)) {
    return (input.todos as Record<string, unknown>[]).map(t => {
      const state = STATE[str(t.status)] ?? 'todo'
      // Claude's activeForm says what it is doing ("Running the tests")
      return { text: (state === 'active' && str(t.activeForm)) || str(t.content), state }
    })
  }
  if (n === 'update_plan' && Array.isArray(input.plan)) {
    return (input.plan as Record<string, unknown>[]).map(t => ({ text: str(t.step), state: STATE[str(t.status)] ?? 'todo' }))
  }
  return undefined
}

export function planProgress(steps: PlanStep[] | undefined): PlanProgress | undefined {
  if (!steps?.length) return undefined
  const active = steps.find(s => s.state === 'active')?.text
  return { done: steps.filter(s => s.state === 'done').length, total: steps.length, ...(active && { active }) }
}
