// Runtime ingestion of tailed CLI transcripts (native `transcript-lines`).
// Two jobs today: keep a small ring of parsed transcript events per session
// for structured consumers (episode memory, adoption, richer status — later
// roadmap phases), and mark a session as responding when assistant events
// stream — a backup for the hook signal that also covers resumed sessions.
import type { AppState } from '../../core/types'
import { dispatch } from '../../core/store'
import { onTranscriptLines } from '../../core/native'
import type { TranscriptLinesEvent } from '../../core/native'
import { dropFlow, ingestFlow, resetFlows } from './session-flow'

const RING_CAP = 100

const rings = new Map<string, Record<string, unknown>[]>()

/** Recent parsed transcript events for one session, oldest first. */
export function transcriptEventsFor(id: string): readonly Record<string, unknown>[] {
  return rings.get(id) ?? []
}

/** Drop a session's transcript ring (archive/delete). */
export function dropTranscriptEvents(id: string): void {
  rings.delete(id)
  dropFlow(id)
}

/** Test/teardown helper. */
export function resetTranscriptEvents(): void {
  rings.clear()
  resetFlows()
}

export interface TranscriptEventsDeps {
  stateRef: { current: AppState }
  /** event subscription; defaults to the native bridge (injectable for tests) */
  subscribe?: (cb: (e: TranscriptLinesEvent) => void) => () => void
  /** new (not backfilled) records, after the flow ring has taken them */
  onRecords?: (id: string, records: Record<string, unknown>[]) => void
}

/** Apply one batch of transcript lines (exported for tests). */
export function applyTranscriptLines(deps: TranscriptEventsDeps, e: TranscriptLinesEvent): void {
  const agent = deps.stateRef.current.agents.find(a => a.id === e.agent)
  if (!agent || agent.archived) return
  let sawActivity = false
  const ring = rings.get(e.agent) ?? []
  const fresh: Record<string, unknown>[] = []
  for (const line of e.lines) {
    let ev: unknown
    try { ev = JSON.parse(line) } catch { continue }
    if (!ev || typeof ev !== 'object') continue
    const rec = ev as Record<string, unknown>
    // claude transcripts stream `assistant` entries; codex rollouts stream
    // `response_item`/`event_msg` — all mean the agent is actively working
    if (!e.backfill && (rec.type === 'assistant' || rec.type === 'response_item' || rec.type === 'event_msg')) sawActivity = true
    ring.push(rec)
    fresh.push(rec)
  }
  ingestFlow(e.agent, fresh)
  if (!e.backfill && fresh.length) deps.onRecords?.(e.agent, fresh)
  if (ring.length > RING_CAP) ring.splice(0, ring.length - RING_CAP)
  rings.set(e.agent, ring)
  if (sawActivity && agent.status === 'running' && !agent.responding) {
    dispatch(s => ({
      ...s,
      agents: s.agents.map(a => (a.id === e.agent && !a.responding ? { ...a, responding: true } : a)),
    }))
  }
}

/** Subscribe to transcript batches; returns an unsubscribe function. */
export function attachTranscriptEvents(deps: TranscriptEventsDeps): () => void {
  const subscribe = deps.subscribe ?? onTranscriptLines
  return subscribe(e => applyTranscriptLines(deps, e))
}
