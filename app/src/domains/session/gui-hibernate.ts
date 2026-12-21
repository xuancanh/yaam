// Idle GUI threads go to sleep: the agent process stops, the thread stays,
// and your next message (or one from Master or another session) wakes it with
// the conversation resumed. Twenty open threads no longer mean twenty agent
// processes. Only threads that can resume their conversation sleep, and never
// while anything is in flight: a turn, an approval, a question, a queued
// message, background work or an active Codex goal.
import type { Agent, AppState } from '../../core/types'
import { dispatch } from '../../core/store'
import { isDetachedAgent } from '../workspace/state'

export const DEFAULT_IDLE_MINUTES = 30

export interface HibernateDeps {
  stateRef: { current: AppState }
  subscribe: (fn: (s: AppState) => void) => () => void
  stop: (id: string, connection?: string) => Promise<void>
  markUserStopped: (id: string) => void
  now?: () => number
  /** check interval, ms */
  every?: number
}

/** True when `a` may sleep now, given when it last showed activity. */
export function canHibernate(s: AppState, a: Agent, lastActive: number, now: number): boolean {
  const minutes = s.settings?.guiHibernateMinutes ?? DEFAULT_IDLE_MINUTES
  if (!minutes || minutes <= 0) return false
  const live = a.acpLive
  return !!a.acp && a.status === 'running' && !a.archived && !a.ephemeral && !a.guiDraft
    && !!a.acpCanResume && !!a.cliSessionId && !!live?.ready && !live.busy && !live.cancelling
    && !live.pending?.length && !live.questions?.length && !live.queue?.length && !live.boot && !live.wake
    && !live.tasks?.some(t => t.state === 'running') && live.goal?.status !== 'active'
    && !isDetachedAgent(s, a) && now - lastActive >= minutes * 60_000
}

export function createGuiHibernation(deps: HibernateDeps) {
  const now = deps.now ?? Date.now
  const lastActive = new Map<string, number>()
  const seen = new Map<string, unknown[]>()
  let off: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const observe = (s: AppState) => {
    for (const a of s.agents) {
      if (!a.acp) continue
      // any change to the thread (new references from streaming included) is activity
      const mark = [a.acpFeed, a.acpLive?.busy, a.acpDraft, a.status]
      const old = seen.get(a.id)
      if (!old || old.some((v, i) => v !== mark[i])) { seen.set(a.id, mark); lastActive.set(a.id, now()) }
    }
  }
  const sweep = () => {
    const s = deps.stateRef.current
    for (const a of s.agents) {
      if (!canHibernate(s, a, lastActive.get(a.id) ?? now(), now())) continue
      dispatch(st => ({ ...st, agents: st.agents.map(x => x.id === a.id ? { ...x, acpHibernated: { at: now() } } : x) }))
      deps.markUserStopped(a.id)
      void deps.stop(a.id, a.acpLive?.connection).catch(() => {})
    }
  }
  return {
    start() {
      if (off) return
      observe(deps.stateRef.current)
      off = deps.subscribe(observe)
      timer = setInterval(sweep, deps.every ?? 60_000)
    },
    sweep,
    dispose() {
      off?.(); off = undefined
      if (timer) clearInterval(timer)
      timer = undefined
    },
  }
}

/** Wake a sleeping thread. `text`, if given, is delivered as its first
 *  message once the agent is ready (the template launch path does the same). */
export function wakeGui(id: string, resume: (id: string) => void, text?: string) {
  dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id ? { ...a, acpHibernated: undefined } : a) }))
  resume(id)
  if (text?.trim()) {
    dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id ? { ...a, acpLive: { ...a.acpLive, wake: text } } : a) }))
  }
}
