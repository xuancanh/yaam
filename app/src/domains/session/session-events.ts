// What agents can subscribe to with `yaam events`: sessions changing state,
// tasks reported done or asking the user, cards moving. A bounded in-memory
// log with increasing sequence numbers; callers pass the last seq they saw.
// Main window only (the one that answers tool calls); never persisted.

export type SessionEventType = 'state' | 'done' | 'ask' | 'task_moved' | 'task_added' | 'spawned'

export interface SessionEvent {
  seq: number
  at: number
  type: SessionEventType
  workspace: string
  session?: string
  task?: string
  data: Record<string, unknown>
}

const MAX = 500
let log: SessionEvent[] = []
let next = 1
const waiters = new Set<() => void>()

/** Record one event and wake anyone waiting. */
export function pushSessionEvent(e: Omit<SessionEvent, 'seq' | 'at'>, now = Date.now()): SessionEvent {
  const event = { ...e, seq: next++, at: now }
  log = log.length >= MAX ? [...log.slice(-(MAX - 1)), event] : [...log, event]
  for (const wake of [...waiters]) wake()
  return event
}

/** The newest seq, so a caller can start from "now". */
export const latestSeq = () => next - 1

/** Events after `since` in `workspace`. */
export function eventsSince(workspace: string, since: number): SessionEvent[] {
  return log.filter(e => e.seq > since && e.workspace === workspace)
}

/** Events after `since`, waiting up to `timeoutMs` for the first one. */
export async function waitForEvents(workspace: string, since: number, timeoutMs: number): Promise<SessionEvent[]> {
  const now = eventsSince(workspace, since)
  if (now.length) return now
  return new Promise(resolve => {
    const done = () => {
      const found = eventsSince(workspace, since)
      if (!found.length) return
      clearTimeout(timer)
      waiters.delete(done)
      resolve(found)
    }
    const timer = setTimeout(() => { waiters.delete(done); resolve([]) }, timeoutMs)
    waiters.add(done)
  })
}

/** Tests only. */
export function resetSessionEvents() {
  log = []
  next = 1
  waiters.clear()
}
