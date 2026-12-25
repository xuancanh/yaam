// Keeps each session's run ledger (runs.ts) in step with what the agent is
// doing. GUI threads: a run spans one protocol turn (acpLive.busy, or the next
// prompt when turns run back to back). Terminal sessions with lifecycle hooks
// (Claude): a run spans prompt-submit to Stop, named by the hook's prompt and
// ended with its last reply; an interrupt (no Stop) is read from the
// transcript, or closed by the next prompt. Terminal sessions without hooks: a
// run spans one responding stretch, named by the prompt from the CLI
// transcript or the line the user typed, and summarized from the transcript
// when there is one. Only start and end write to the store.
import type { Agent, AppState, SessionRun } from '../../core/types'
import { isDetachedAgent } from '../workspace/state'
import type { FlowStep } from './session-flow'
import { stepsFromRecord } from './session-flow'
import type { HookSignal } from './hook-signals'
import { filesFromDiff, interruptedOf, lastRun, openRun, patchLastRun, settleStaleRuns, startRun, summarizeFlow, summarizeGuiTurn, turnEndOf } from './runs'

export interface RunTrackerDeps {
  get: () => AppState
  update: (fn: (s: AppState) => AppState) => void
  subscribe: (fn: (s: AppState) => void) => () => void
  flow: (id: string) => readonly FlowStep[]
  now?: () => number
  later?: (fn: () => void, ms: number) => () => void
  /** git snapshot around terminal runs, so a run knows the files it changed */
  snapshot?: { begin: (a: Agent) => void; end: (id: string) => void }
}

export interface RunTracker {
  start(): void
  dispose(): void
  /** parsed transcript records, after the flow ring has taken them */
  onTranscript(id: string, records: Record<string, unknown>[]): void
  /** a lifecycle-hook signal, before it changes the session's state */
  onHook(id: string, sig: HookSignal): void
}

interface Seen { busy: boolean; status: string; top?: string; summary?: string; diff?: Agent['acpTurnDiff']; ask?: string }

/** Quiet output this long ends a terminal run; activity before then continues it. */
export const CLOSE_AFTER_MS = 8000
/** A run that ended this recently resumes, instead of a new untitled one, when
 *  the agent picks up again without a new ask. */
const RESUME_WINDOW_MS = 60_000
/** With hooks, Stop ends a run; this long a quiet spell ends one whose Stop never came. */
export const HOOK_CLOSE_AFTER_MS = 120_000
/** Short terminal answers (menu numbers, y/n) are replies, not asks. */
const REPLY_RE = /^\s*(\d{1,2}|y|n|yes|no|ok)\s*$/i

const eligible = (a: Agent, s: AppState) =>
  a.kind !== 'chat' && !a.archived && !a.guiDraft && !a.terminalShell && !isDetachedAgent(s, a)

const cliBusy = (a: Agent) => (a.status === 'running' || a.status === 'needs') && (!!a.responding || a.status === 'needs')

export function createRunTracker(deps: RunTrackerDeps): RunTracker {
  const now = deps.now ?? Date.now
  const later = deps.later ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t) })
  const seen = new Map<string, Seen>()
  const refs = new Map<string, Agent>()
  const asks = new Map<string, { text: string; at: number }>()
  const costAt = new Map<string, number>()
  const closing = new Map<string, () => void>()
  const namedByTranscript = new Set<string>()
  /** sessions whose hooks report prompts: their runs follow the hooks */
  const hooked = new Set<string>()
  let off: (() => void) | undefined

  const agent = (id: string) => deps.get().agents.find(a => a.id === id)
  const setRuns = (id: string, fn: (runs: SessionRun[] | undefined, a: Agent) => SessionRun[] | undefined) =>
    deps.update(s => {
      let changed = false
      const agents = s.agents.map(a => {
        if (a.id !== id) return a
        const next = fn(a.runs, a)
        if (next === a.runs) return a
        changed = true
        return { ...a, runs: next }
      })
      return changed ? { ...s, agents } : s
    })
  const spent = (a: Agent) => {
    const from = costAt.get(a.id)
    costAt.delete(a.id)
    const d = from == null ? 0 : a.cost - from
    return d > 0 ? { cost: d } : {}
  }

  // ---- GUI threads ----
  const startGui = (a: Agent) => {
    const feed = a.acpFeed ?? []
    const at = feed.findLastIndex(i => i.kind === 'user' || (i.kind === 'notice' && i.callId === 'foreground'))
    const item = feed[at]
    const ask = item?.kind === 'user' ? item.text : a.acpLive?.goal?.objective || item?.text || ''
    costAt.set(a.id, a.cost)
    setRuns(a.id, runs => startRun(settleStaleRuns(runs), { ask, at: now(), item: item?.id }))
  }
  const finishGui = (a: Agent) => {
    const run = openRun(a)
    if (!run) return
    const feed = a.acpFeed ?? []
    let from = run.item ? feed.findIndex(i => i.id === run.item) : -1
    if (from < 0) from = feed.findLastIndex(i => i.kind === 'user')
    const sum = summarizeGuiTurn(feed, from)
    const extra = spent(a)
    setRuns(a.id, runs => openRun({ runs }) ? patchLastRun(runs, {
      status: sum.status, endedAt: now(), steps: sum.steps, errors: sum.errors,
      files: sum.files.length ? sum.files : undefined, result: sum.result, ...extra,
    }) : runs)
  }

  // ---- terminal sessions ----
  const noteAsk = (id: string, text: string, fromTranscript: boolean) => {
    const a = agent(id)
    if (!a || !text.trim() || REPLY_RE.test(text)) return
    const run = openRun(a)
    // the ask names the run it started; a transcript's copy beats typed text
    if (run && now() - run.startedAt < 30_000 && (!run.ask || (fromTranscript && !namedByTranscript.has(run.id)))) {
      if (fromTranscript) namedByTranscript.add(run.id)
      setRuns(id, runs => patchLastRun(runs, { ask: text }))
    } else if (!run) asks.set(id, { text, at: now() })
  }
  const beginCli = (a: Agent) => {
    const last = lastRun(a)
    const pending = asks.get(a.id)
    const fresh = pending && pending.at >= (last?.endedAt ?? 0) - 1000 && now() - pending.at < 10 * 60_000 ? pending : undefined
    asks.delete(a.id)
    if (!fresh && last?.status === 'done' && last.endedAt && now() - last.endedAt < RESUME_WINDOW_MS) {
      setRuns(a.id, runs => patchLastRun(runs, { status: 'running', endedAt: undefined }))
      return
    }
    costAt.set(a.id, a.cost)
    deps.snapshot?.begin(a)
    setRuns(a.id, runs => startRun(settleStaleRuns(runs), { ask: fresh?.text, at: now() }))
  }
  const finishCli = (id: string, status: SessionRun['status'], endedAt: number, reply?: string) => {
    closing.get(id)?.()
    closing.delete(id)
    const a = agent(id)
    const run = a && openRun(a)
    if (!a || !run) return
    const sum = summarizeFlow(deps.flow(id), run.startedAt)
    const extra = spent(a)
    setRuns(id, runs => openRun({ runs }) ? patchLastRun(runs, {
      status, endedAt, steps: sum.steps || undefined, errors: sum.errors || undefined,
      files: sum.files.length ? sum.files : undefined, result: reply ?? sum.result ?? run.result, ...extra,
    }) : runs)
    deps.snapshot?.end(id)
  }

  /** A hooked session submitted a prompt: it names a run that just began,
   *  otherwise it closes the open run (no Stop came: interrupted) and starts one. */
  const promptCli = (id: string, prompt: string | undefined) => {
    const a = agent(id)
    if (!a) return
    const run = openRun(a)
    if (run && now() - run.startedAt < 3000 && !namedByTranscript.has(run.id)) {
      namedByTranscript.add(run.id)
      if (prompt) setRuns(id, runs => patchLastRun(runs, { ask: prompt }))
      return
    }
    if (run) finishCli(id, 'stopped', now())
    asks.delete(id)
    const cur = agent(id) ?? a
    costAt.set(id, cur.cost)
    deps.snapshot?.begin(cur)
    setRuns(id, runs => startRun(settleStaleRuns(runs), { ask: prompt, at: now() }))
    const started = lastRun(agent(id) ?? cur)
    if (started) namedByTranscript.add(started.id)
  }

  const track = (a: Agent, s: AppState) => {
    const prev = seen.get(a.id)
    const busy = a.acp ? !!a.acpLive?.busy : cliBusy(a)
    const top = a.history?.[0]?.id
    const ask = a.acp ? a.acpFeed?.findLast(i => i.kind === 'user')?.id : undefined
    const cur: Seen = { busy, status: a.status, top, summary: a.summary, diff: a.acpTurnDiff, ask }
    seen.set(a.id, cur)
    // first sighting (hydration, a new session): a run still marked running
    // from before a quit has an unknown outcome
    if (!prev) {
      if (!busy && a.runs?.at(-1)?.status === 'running') setRuns(a.id, settleStaleRuns)
      return
    }
    if (!eligible(a, s)) return

    if (a.acpTurnDiff && a.acpTurnDiff !== prev.diff) {
      const run = lastRun(a)
      const diff = a.acpTurnDiff
      if (run && diff.at >= run.startedAt) setRuns(a.id, runs => patchLastRun(runs, { files: diff.files ? filesFromDiff(diff.diff) : undefined }))
    }

    if (a.acp) {
      if (busy && !prev.busy) startGui(a)
      else if (!busy && prev.busy) finishGui(a)
      // a queued message sent as the turn ended: busy never dropped in between
      else if (busy && ask && prev.ask && ask !== prev.ask && openRun(a)?.item !== ask) { finishGui(a); startGui(agent(a.id) ?? a) }
      return
    }

    if (hooked.has(a.id)) {
      const live = a.status === 'running' || a.status === 'needs'
      if ((prev.status === 'running' || prev.status === 'needs') && !live) {
        finishCli(a.id, a.status === 'error' ? 'failed' : a.ephemeral ? 'done' : 'stopped', now())
        return
      }
      // runs start on a prompt and end on Stop; busy edges only guard a lost Stop
      if (busy && !prev.busy) { closing.get(a.id)?.(); closing.delete(a.id) }
      else if (!busy && prev.busy && openRun(a)) {
        const endedAt = now()
        closing.get(a.id)?.()
        closing.set(a.id, later(() => { closing.delete(a.id); finishCli(a.id, 'done', endedAt) }, HOOK_CLOSE_AFTER_MS))
      }
      return
    }

    if (top !== prev.top) {
      for (const e of a.history ?? []) {
        if (e.id === prev.top) break
        if (e.kind === 'send' && e.detail?.trim()) { noteAsk(a.id, e.detail, false); break }
      }
    }
    const live = a.status === 'running' || a.status === 'needs'
    const wasLive = prev.status === 'running' || prev.status === 'needs'
    if (wasLive && !live) {
      finishCli(a.id, a.status === 'error' ? 'failed' : a.ephemeral ? 'done' : 'stopped', now())
      return
    }
    if (busy && !prev.busy) {
      const pending = closing.get(a.id)
      if (pending) { pending(); closing.delete(a.id) }
      else if (!openRun(a)) beginCli(agent(a.id) ?? a)
    } else if (!busy && prev.busy && openRun(a)) {
      const endedAt = now()
      closing.get(a.id)?.()
      closing.set(a.id, later(() => { closing.delete(a.id); finishCli(a.id, 'done', endedAt) }, CLOSE_AFTER_MS))
    }
    // no transcript: the monitor's digest is the best account of the result
    if (a.summary && a.summary !== prev.summary) {
      const run = lastRun(a)
      if (run && run.status !== 'running' && !run.result && run.endedAt && now() - run.endedAt < 180_000) {
        setRuns(a.id, runs => patchLastRun(runs, { result: a.summary }))
      }
    }
  }

  const onState = (s: AppState) => {
    for (const a of s.agents) {
      if (refs.get(a.id) === a) continue
      refs.set(a.id, a)
      track(a, s)
    }
  }

  return {
    start() {
      if (off) return
      off = deps.subscribe(onState)
      onState(deps.get())
    },
    dispose() {
      off?.(); off = undefined
      for (const cancel of closing.values()) cancel()
      closing.clear(); seen.clear(); refs.clear(); asks.clear(); costAt.clear(); namedByTranscript.clear(); hooked.clear()
    },
    onHook(id, sig) {
      const a = agent(id)
      if (!a || a.acp || !eligible(a, deps.get())) return
      if (sig.kind === 'turn-start') {
        hooked.add(id)
        promptCli(id, sig.prompt)
      } else if (sig.kind === 'turn-end' && hooked.has(id)) {
        if (openRun(a)) finishCli(id, 'done', now(), sig.message)
      } else if (sig.kind === 'activity' && hooked.has(id)) {
        closing.get(id)?.(); closing.delete(id)
      }
    },
    onTranscript(id, records) {
      const a = agent(id)
      if (!a || a.acp || !eligible(a, deps.get())) return
      let said = false
      for (const rec of records) {
        const end = turnEndOf(rec) ?? (interruptedOf(rec) ? 'stopped' : undefined)
        if (end) { finishCli(id, end, now()); continue }
        for (const step of stepsFromRecord(rec).steps) {
          // a hooked session's prompt already named its run
          if (step.type === 'prompt') { if (!hooked.has(id)) noteAsk(id, step.text ?? step.label, true); said = false }
          else if (step.type === 'say') said = true
        }
      }
      // the final reply can land after the run closed (hooks beat the tail)
      const cur = agent(id)
      const run = cur && lastRun(cur)
      if (said && run && run.status !== 'running' && run.endedAt && now() - run.endedAt < 60_000) {
        const result = summarizeFlow(deps.flow(id), run.startedAt).result
        if (result && result !== run.result) setRuns(id, runs => patchLastRun(runs, { result }))
      }
    },
  }
}
