// Why a session is in its state: the last decision about it, for the
// "Status" line in its details. Structured sources name themselves; screen
// rules name the rule and the line it matched. In memory only.
import { useSyncExternalStore } from 'react'

export interface StateExplanation {
  at: number
  /** who decided: a structured source, or a screen rule */
  source: 'rule' | 'hooks' | 'opencode-bus' | 'reported' | 'acp'
  verdict: 'blocked' | 'working' | 'idle'
  ruleId?: string
  note?: string
  line?: string
}

const latest = new Map<string, StateExplanation>()
const listeners = new Set<() => void>()

export function explainState(id: string, e: Omit<StateExplanation, 'at'>, now = Date.now()) {
  const old = latest.get(id)
  if (old && old.source === e.source && old.verdict === e.verdict && old.ruleId === e.ruleId && old.line === e.line) return
  latest.set(id, { ...e, at: now })
  for (const l of listeners) l()
}

export const explanationOf = (id: string) => latest.get(id)

export function forgetExplanation(id?: string) {
  if (id) latest.delete(id)
  else latest.clear()
  for (const l of listeners) l()
}

/** The live explanation for one session. */
export function useExplanation(id: string): StateExplanation | undefined {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb) } }, () => latest.get(id))
}
