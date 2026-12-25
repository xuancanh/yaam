// The run ledger: one record per ask in a session (what was asked, what the
// agent did, how it ended). Pure helpers here; run-tracker.ts feeds them from
// GUI protocol events, CLI transcripts, hooks and terminal input.
import type { AcpItem, Agent, SessionRun } from '../../core/types'
import { mkId } from '../../shared/id'
import type { FlowKind, FlowStep } from './session-flow'
import { splitUnifiedDiff } from './diff-split'

/** Runs kept per session. Older ones fall off; the transcript keeps the rest. */
export const RUNS_KEPT = 100
const ASK_CAP = 600
const RESULT_CAP = 1500
const FILES_KEPT = 40

export const clipText = (s: string, n: number) => {
  const t = s.trim()
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
}

export function lastRun(a: Pick<Agent, 'runs'>): SessionRun | undefined {
  return a.runs?.at(-1)
}

export function openRun(a: Pick<Agent, 'runs'>): SessionRun | undefined {
  const run = lastRun(a)
  return run?.status === 'running' ? run : undefined
}

export function startRun(runs: SessionRun[] | undefined, init: { ask?: string; at: number; item?: string }): SessionRun[] {
  const run: SessionRun = { id: mkId('run'), ask: clipText(init.ask ?? '', ASK_CAP), startedAt: init.at, status: 'running', ...(init.item && { item: init.item }) }
  return [...(runs ?? []), run].slice(-RUNS_KEPT)
}

/** Patch the newest run. A no-op (same array) when there is none. */
export function patchLastRun(runs: SessionRun[] | undefined, patch: Partial<SessionRun>): SessionRun[] | undefined {
  if (!runs?.length) return runs
  const last = runs[runs.length - 1]
  const next = { ...last, ...patch }
  if (next.ask) next.ask = clipText(next.ask, ASK_CAP)
  if (next.result) next.result = clipText(next.result, RESULT_CAP)
  return [...runs.slice(0, -1), next]
}

/** Close an interrupted run left `running` by a quit or crash. */
export function settleStaleRuns(runs: SessionRun[] | undefined): SessionRun[] | undefined {
  const last = runs?.at(-1)
  return last?.status === 'running' ? patchLastRun(runs, { status: 'stopped' }) : runs
}

export interface RunSummary {
  steps: number
  errors: number
  files: { path: string }[]
  result?: string
}

/** What a GUI turn did: the feed after its prompt, up to the next one. */
export function summarizeGuiTurn(feed: AcpItem[], from: number): RunSummary & { status: SessionRun['status'] } {
  const rest = feed.slice(Math.max(0, from + 1))
  const next = rest.findIndex(i => i.kind === 'user')
  const slice = next < 0 ? rest : rest.slice(0, next)
  const tools = slice.filter(i => i.kind === 'tool')
  const files = new Set<string>()
  for (const t of tools) {
    if (t.tool !== 'edit' && t.tool !== 'delete' && t.tool !== 'move' && !/^(edit|write|create|apply)/i.test(t.text)) continue
    const m = /^(?:edit|write|create|delete|move)\s+`?([^\s`,]+\.[\w]+)`?/i.exec(t.text)
    if (m) files.add(m[1])
  }
  const end = slice.findLast(i => i.kind === 'error' || i.kind === 'notice')
  const status: SessionRun['status'] = end?.kind === 'error' ? 'failed' : /cancel/i.test(end?.text ?? '') ? 'stopped' : 'done'
  const reply = slice.findLast(i => i.kind === 'assistant')?.text
  return {
    steps: tools.length,
    errors: tools.filter(t => t.status === 'failed' || (t.exitCode != null && t.exitCode !== 0)).length,
    files: [...files].slice(0, FILES_KEPT).map(path => ({ path })),
    result: reply ? clipText(reply, RESULT_CAP) : end?.kind === 'error' ? clipText(end.text, RESULT_CAP) : undefined,
    status,
  }
}

/** What a CLI turn did: transcript steps since it started. */
export function summarizeFlow(steps: readonly FlowStep[], since: number): RunSummary {
  // transcript timestamps come from the CLI; allow a little clock skew
  const slice = steps.filter(s => s.at >= since - 2000)
  const tools = slice.filter(s => s.type === 'tool')
  const files = new Set<string>()
  for (const t of tools) if (t.kind === 'edit' && t.path) files.add(t.path)
  const say = slice.findLast(s => s.type === 'say')
  return {
    steps: tools.length,
    errors: tools.filter(t => t.status === 'error').length,
    files: [...files].slice(0, FILES_KEPT).map(path => ({ path })),
    result: say ? clipText(say.text ?? say.label, RESULT_CAP) : undefined,
  }
}

/** Per-file line counts from a unified diff. */
export function filesFromDiff(diff: string): { path: string; add: number; del: number }[] {
  return splitUnifiedDiff(diff).slice(0, FILES_KEPT).map(f => {
    let add = 0, del = 0
    for (const line of f.diff.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) add++
      else if (line.startsWith('-') && !line.startsWith('---')) del++
    }
    return { path: f.path, add, del }
  })
}

/** Claude writes this line when you interrupt a turn (Esc); no Stop hook fires then. */
export function interruptedOf(rec: Record<string, unknown>): boolean {
  if (rec.type !== 'user') return false
  const content = (rec.message as { content?: unknown } | undefined)?.content
  const texts = typeof content === 'string' ? [content]
    : Array.isArray(content) ? (content as { type?: unknown; text?: unknown }[]).filter(b => b.type === 'text').map(b => String(b.text ?? '')) : []
  return texts.some(t => t.trim().startsWith('[Request interrupted'))
}

/** Codex rollouts mark the end of a turn; Claude transcripts don't (hooks do). */
export function turnEndOf(rec: Record<string, unknown>): 'done' | 'stopped' | undefined {
  if (rec.type !== 'event_msg') return undefined
  const type = (rec.payload as { type?: unknown } | undefined)?.type
  return type === 'task_complete' ? 'done' : type === 'turn_aborted' ? 'stopped' : undefined
}

const VERB: Record<FlowKind, string> = {
  read: 'Reading', edit: 'Editing', run: 'Running', search: 'Searching', web: 'Fetching',
  agent: 'Subagent ·', plan: 'Planning', mcp: 'Calling', other: 'Using',
}

/** What a running session is doing this moment, in a few words. */
export function liveStepOf(a: Pick<Agent, 'acp' | 'acpFeed' | 'acpLive' | 'responding' | 'status'>, flow: readonly FlowStep[], since?: number): string {
  if (a.acp) {
    if (!a.acpLive?.busy) return ''
    if (a.acpLive.pending?.length) return 'Waiting for your approval'
    if (a.acpLive.questions?.length) return 'Waiting for your answer'
    if (a.acpLive.status?.text) return a.acpLive.status.text
    const feed = a.acpFeed ?? []
    const start = feed.findLastIndex(i => i.kind === 'user')
    const turn = feed.slice(start + 1)
    const last = turn.findLast(i => i.kind !== 'plan' && i.kind !== 'event')
    // The newest thought heading is what the agent says it is doing (Codex,
    // Gemini, agy); it stays the status through the steps that follow.
    const heading = turn.findLast(i => i.kind === 'thought' && i.title)?.title
    if (!last) return 'Thinking'
    if (last.kind === 'tool') return ['completed', 'failed'].includes(last.status ?? '') ? heading ?? 'Thinking' : last.text || 'Using a tool'
    if (last.kind === 'thought') return last.title ?? heading ?? 'Thinking'
    if (last.kind === 'assistant') return 'Writing the reply'
    return 'Working'
  }
  if (a.status === 'needs') return 'Waiting for you'
  if (!a.responding) return ''
  const last = since == null ? undefined : flow.findLast(s => s.at >= since - 2000)
  if (last?.type === 'tool') return last.status === 'running' ? `${VERB[last.kind ?? 'other']} ${last.label}` : 'Thinking'
  if (last?.type === 'say') return 'Writing the reply'
  return 'Working'
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** Short one-line facts for a run: steps, files, errors, cost. */
export function runFacts(r: SessionRun): string[] {
  return [
    r.steps ? `${r.steps} step${r.steps === 1 ? '' : 's'}` : '',
    r.files?.length ? `${r.files.length} file${r.files.length === 1 ? '' : 's'}` : '',
    r.errors ? `${r.errors} failed` : '',
    r.cost && r.cost >= 0.005 ? `$${r.cost.toFixed(2)}` : '',
  ].filter(Boolean)
}

export const RUN_STATUS: Record<SessionRun['status'], { label: string; color: string }> = {
  running: { label: 'Working', color: 'var(--accent)' },
  done: { label: 'Done', color: 'var(--green)' },
  stopped: { label: 'Stopped', color: 'var(--amber)' },
  failed: { label: 'Failed', color: 'var(--red-soft)' },
}

/** The first non-empty line of a markdown reply, without markup. */
export const firstLine = (s?: string) =>
  (s ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]/g, '').split('\n').map(l => l.trim()).find(Boolean) ?? ''

/** One line on what the newest ask produced, for a "finished" alert: the
 *  agent's last reply, else the ask itself. */
export function finishedLine(a: Pick<Agent, 'acp' | 'acpFeed' | 'runs'>, flow: readonly FlowStep[]): string {
  const run = a.runs?.at(-1)
  let reply: string | undefined
  if (a.acp) {
    const feed = a.acpFeed ?? []
    reply = feed.slice(feed.findLastIndex(i => i.kind === 'user') + 1).findLast(i => i.kind === 'assistant')?.text
  } else if (run) reply = summarizeFlow(flow, run.startedAt).result
  return clipText(firstLine(reply) || (run?.ask ? 'Done: ' + run.ask : ''), 200)
}
