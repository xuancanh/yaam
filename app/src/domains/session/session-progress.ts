// How far along a session is, beyond its state: its plan or todo list (done
// of total, the active item), a percentage the program reported (OSC 7501
// progress=), what it is doing right now, and how many subagents run. Read by
// tabs, the Sidebar run list and notifications. Plans come from the GUI
// thread's feed or the plan tool calls in a terminal session's flow;
// reported percentages are runtime only.
import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { childRunning } from './child-sessions'
import { threadChildren } from './child-view'
import { latestPlan, planProgress } from './plan'
import type { PlanProgress } from './plan'
import { flowFor, onFlow } from './session-flow'
import type { FlowStep } from './session-flow'
import { liveStepOf } from './runs'

export interface SessionProgress {
  /** the current run is working */
  live: boolean
  /** plan items done, of total */
  done?: number
  total?: number
  /** 0-100: reported by the program, else done of total */
  pct?: number
  /** the plan item in progress */
  active?: string
  /** what the agent is doing this moment */
  step?: string
  /** subagents still running */
  subagents?: number
}

const reported = new Map<string, { pct: number; at: number }>()
const listeners = new Set<() => void>()

/** A program's own progress report (OSC 7501 progress=), 0-100. */
export function reportProgress(id: string, pct: number, at = Date.now()) {
  if (reported.get(id)?.pct === pct) return
  reported.set(id, { pct, at })
  for (const fn of listeners) fn()
}
export function resetReportedProgress() { reported.clear() }

/** CLI timestamps and the app clock can disagree a little. */
const SKEW_MS = 2000

export function progressOf(a: Agent, flow: readonly FlowStep[]): SessionProgress | undefined {
  const run = a.runs?.at(-1)
  const live = run?.status === 'running' || (!!a.acp && !!a.acpLive?.busy)
  const since = (run?.startedAt ?? 0) - SKEW_MS
  let plan: PlanProgress | undefined
  let current = false
  if (a.acp) {
    const feed = a.acpFeed ?? []
    const at = feed.findLastIndex(i => i.kind === 'plan')
    if (at >= 0) {
      plan = planProgress(latestPlan(feed))
      current = at > feed.findLastIndex(i => i.kind === 'user')
    }
  } else {
    const step = flow.findLast(s => s.plan)
    plan = step?.plan
    current = !!step && step.at >= since
  }
  // a plan written this run, or one still open that the agent keeps working
  const showPlan = plan && (current || (live && plan.done < plan.total)) ? plan : undefined
  const rep = reported.get(a.id)
  const pctReported = rep && live && rep.at >= since ? rep.pct : undefined
  const subagents = a.acp
    ? (live ? Object.values(threadChildren(a)).filter(childRunning).length : 0)
    : flow.filter(s => s.kind === 'agent' && s.status === 'running' && s.at >= since).length
  const step = live ? liveStepOf(a, flow, run?.startedAt) : ''
  if (!showPlan && pctReported == null && !subagents && !step) return undefined
  return {
    live,
    ...(showPlan && { done: showPlan.done, total: showPlan.total, ...(showPlan.active && { active: showPlan.active }) }),
    ...(pctReported != null ? { pct: pctReported } : showPlan && showPlan.total ? { pct: Math.round(showPlan.done / showPlan.total * 100) } : {}),
    ...(step && { step }),
    ...(subagents && { subagents }),
  }
}

/** "3/7" when there is a plan. */
export const progressCount = (p?: SessionProgress) => (p?.total ? `${p.done}/${p.total}` : '')

/** One line for a tooltip or a notification: count, the active item or step, subagents. */
export function progressLine(p?: SessionProgress): string {
  if (!p) return ''
  const parts = [
    p.total ? `${p.done}/${p.total} done` : p.pct != null ? `${p.pct}%` : '',
    p.active || p.step || '',
    p.subagents ? `${p.subagents} subagent${p.subagents === 1 ? '' : 's'} running` : '',
  ]
  return parts.filter(Boolean).join(' · ')
}

/** How far a finished stretch of work got, for a "finished" or "exited" alert. */
export function progressOutcome(p?: SessionProgress): string {
  if (!p?.total) return ''
  if ((p.done ?? 0) >= p.total) return `all ${p.total} steps done`
  return `stopped at ${p.done}/${p.total}${p.active ? ': ' + p.active : ''}`
}

/** A session's progress, re-read on new steps and reports (at most a few times a second). */
export function useProgress(agent: Agent | undefined): SessionProgress | undefined {
  const [, bump] = useState(0)
  const id = agent?.id
  useEffect(() => {
    if (!id) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = () => { timer ??= setTimeout(() => { timer = undefined; bump(n => n + 1) }, 400) }
    const off = onFlow(id, later)
    listeners.add(later)
    return () => { off(); listeners.delete(later); if (timer) clearTimeout(timer) }
  }, [id])
  return agent ? progressOf(agent, flowFor(agent.id)) : undefined
}
