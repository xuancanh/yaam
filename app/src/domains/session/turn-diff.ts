// What one GUI turn changed: snapshot the working tree when the turn starts,
// diff against it when the turn ends. Works for every agent, including edits
// made through shell commands, and never touches the user's git index.
import type { Agent } from '../../core/types'
import { dispatch, useAppStore } from '../../core/store'
import { gitSnapshot, gitSnapshotDiff, isTauri } from '../../core/native'
import { splitUnifiedDiff } from './diff-split'

const DIFF_CAP = 400_000
const bases = new Map<string, Promise<string | undefined>>()
const listeners = new Map<string, Set<() => void>>()

export function beginTurnDiff(agent: Pick<Agent, 'id' | 'cwd' | 'machine'>) {
  if (!isTauri || !agent.cwd?.startsWith('/') || agent.machine) return
  bases.set(agent.id, gitSnapshot(agent.cwd).catch(() => undefined))
}

export async function endTurnDiff(id: string) {
  const base = bases.get(id)
  bases.delete(id)
  const from = await base
  const cwd = useAppStore.getState().agents.find(a => a.id === id)?.cwd
  if (!from || !cwd) return
  const diff = await gitSnapshotDiff(cwd, from).catch(() => undefined)
  if (diff == null) return
  const files = splitUnifiedDiff(diff).length
  dispatch(s => ({
    ...s,
    agents: s.agents.map(a => a.id === id ? { ...a, acpTurnDiff: { at: Date.now(), diff: diff.slice(0, DIFF_CAP), files } } : a),
  }))
  if (files) for (const fn of listeners.get(id) ?? []) fn()
}

/** Called after a turn that changed files, once its diff is ready. */
export function onTurnChanges(id: string, fn: () => void): () => void {
  const set = listeners.get(id) ?? new Set()
  set.add(fn)
  listeners.set(id, set)
  return () => { set.delete(fn) }
}

// "Review changes" on a turn asks the Changes panel to show that turn: an
// open panel switches now, a closed one picks it up when it mounts.
const reviewRequests = new Set<string>()
const reviewers = new Map<string, () => void>()
export function requestTurnReview(id: string) {
  const open = reviewers.get(id)
  if (open) open()
  else reviewRequests.add(id)
}
export function takeTurnReview(id: string) { return reviewRequests.delete(id) }
export function onTurnReview(id: string, fn: () => void): () => void {
  reviewers.set(id, fn)
  return () => { if (reviewers.get(id) === fn) reviewers.delete(id) }
}
