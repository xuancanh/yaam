// Pairs a session's run ledger (one record per ask: prompt, outcome, files)
// with its flow timeline (each prompt, tool call and reply), so the Activity
// panel shows every ask with the actions it took. The ledger persists; the
// timeline is runtime only, so older runs keep their summary but may have no
// steps. Steps from before the first run (a resumed transcript read back)
// form turns of their own, one per prompt.
import type { SessionRun } from '../../core/types'
import type { FlowStep } from './session-flow'

export interface ActivityEntry {
  /** the run, when the ledger has one for this stretch */
  run?: SessionRun
  /** the prompt that opened a turn with no run */
  prompt?: FlowStep
  /** what happened in it: tool calls, replies, and any further prompts */
  steps: FlowStep[]
}

/** CLI timestamps and the app clock can disagree a little. */
const SKEW_MS = 2000
/** A prompt this soon before a run starts is that run's prompt: the run starts
 *  when the agent gets busy, which can trail the submit by a few seconds. */
const LEAD_MS = 15_000

const norm = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 160)

/** Every run with its steps, oldest first, after the turns that came before any run. */
export function groupActivity(runs: readonly SessionRun[], steps: readonly FlowStep[]): ActivityEntry[] {
  const ordered = [...runs].sort((a, b) => a.startedAt - b.startedAt)
  const entries: ActivityEntry[] = ordered.map(run => ({ run, steps: [] }))
  const earlier: ActivityEntry[] = []
  for (const s of steps) {
    let i = ordered.findLastIndex(r => r.startedAt - SKEW_MS <= s.at)
    if (s.type === 'prompt') {
      const next = ordered.findIndex(r => r.startedAt > s.at && r.startedAt - s.at <= LEAD_MS)
      if (next >= 0 && (i < 0 || next > i)) i = next
    }
    if (i >= 0) { entries[i].steps.push(s); continue }
    if (s.type === 'prompt') earlier.push({ prompt: s, steps: [] })
    else if (earlier.length) earlier[earlier.length - 1].steps.push(s)
    else earlier.push({ steps: [s] })
  }
  // a run's own prompt is its title, not one of its steps
  for (const e of entries) {
    const ask = e.run?.ask
    if (!ask) continue
    const own = e.steps.findIndex(s => s.type === 'prompt' && norm(s.text ?? s.label).slice(0, 80) === norm(ask).slice(0, 80))
    const first = e.steps.findIndex(s => s.type === 'prompt')
    const drop = own >= 0 ? own : first === 0 ? 0 : -1
    if (drop >= 0) e.steps.splice(drop, 1)
  }
  return [...earlier, ...entries]
}

/** The ask a run or turn answers: the ledger's copy, else the timeline's. */
export function entryAsk(e: ActivityEntry): string {
  if (e.run?.ask) return e.run.ask
  const p = e.prompt ?? e.steps.find(s => s.type === 'prompt')
  return p ? (p.text ?? p.label) : ''
}

/** The reply that closed a turn with no run: its last message. */
export function entryReply(e: ActivityEntry): string | undefined {
  if (e.run?.result) return e.run.result
  const say = e.steps.findLast(s => s.type === 'say')
  return say ? (say.text ?? say.label) : undefined
}

export const entryHasErrors = (e: ActivityEntry) => !!e.run?.errors || e.steps.some(s => s.status === 'error')
