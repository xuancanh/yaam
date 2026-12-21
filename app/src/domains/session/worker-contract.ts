// The worker contract: how a session tells YAAM it finished, needs the user,
// or what state it is in, instead of YAAM inferring it from the screen.
//
// - task_done: exactly once per board task. Wakes the task's watcher (or
//   Master for a session with no task) with the result, so verification starts
//   on the report rather than on a quiet terminal.
// - task_ask: the question goes to the needs-you queue and the phone; the
//   agent ends its turn and the answer arrives as its next message.
// - report_state: working, blocked, idle or done, ordered by `seq`, with an
//   optional resume command. Shared by the MCP/CLI tool and the terminal
//   escape sequences (OSC 7501/7577) that agents print.
import type { Agent, AppState, BoardTask } from '../../core/types'
import { dispatch } from '../../core/store'
import { applySessionSignal } from './hook-events'
import { markStructuredSignal } from './signal-sources'
import { pushSessionEvent } from './session-events'
import { wsOf } from './mcp-peer'

export interface WorkerDeps {
  stateRef: { current: AppState }
  applyAgentStatus: (sid: string, task?: string, summary?: string, nextAction?: string, actionNeeded?: string) => void
  taskForSession: (sessionId: string) => { task: BoardTask; workspaceId?: string } | undefined
  setNeedsInput: (id: string, question: string) => void
  clearNeeds: (id: string) => void
  /** wake a task's watcher with a note */
  wakeWatcher?: (taskId: string, note: string) => void
  /** tell Master about a session with no board task */
  masterEvent?: (note: string, agentId?: string) => void
}

type Result = Record<string, unknown>
const text = (t: string): Result => ({ content: [{ type: 'text', text: t }] })
const fail = (t: string): Result => ({ content: [{ type: 'text', text: t }], isError: true })
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

const patchAgent = (id: string, patch: Partial<Agent>) =>
  dispatch(s => ({ ...s, agents: s.agents.map(a => (a.id === id ? { ...a, ...patch } : a)) }))

export function taskDone(deps: WorkerDeps, agent: Agent, args: Record<string, unknown>): Result {
  const located = deps.taskForSession(agent.id)
  const taskId = located?.task.id
  // Exactly once per task: a second report would wake the watcher twice.
  if (taskId && agent.workerDone?.taskId === taskId) {
    return fail(`You already reported this task ${agent.workerDone.result === 'failed' ? 'failed' : 'done'}. YAAM has it; nothing more to do.`)
  }
  const result = str(args.result) === 'failed' ? 'failed' : 'ok'
  const summary = clip(str(args.summary) || (result === 'ok' ? 'Done' : 'Failed'), 1000)
  const artifacts = Array.isArray(args.artifacts) ? args.artifacts.map(str).filter(Boolean).slice(0, 20) : []
  patchAgent(agent.id, { workerDone: { ...(taskId && { taskId }), result, summary, ...(artifacts.length && { artifacts }), at: Date.now() } })
  deps.applyAgentStatus(agent.id, undefined, summary, result === 'ok' ? 'done' : 'failed')
  markStructuredSignal(agent.id, 'reported')
  const ws = wsOf(deps.stateRef.current, agent)
  pushSessionEvent({ type: 'done', workspace: ws, session: agent.id, ...(taskId && { task: taskId }), data: { name: agent.name, result, summary, artifacts } })
  const note = `${agent.name} reported the task ${result === 'ok' ? 'done' : 'failed'}: ${summary}${artifacts.length ? `\nArtifacts: ${artifacts.join(', ')}` : ''}`
  if (taskId) deps.wakeWatcher?.(taskId, note + '\nVerify the result against the acceptance criteria before moving the card.')
  else deps.masterEvent?.(note, agent.id)
  return text(taskId ? 'Reported. The task watcher will verify your work against the acceptance criteria.' : 'Reported to YAAM.')
}

export function taskAsk(deps: WorkerDeps, agent: Agent, args: Record<string, unknown>): Result {
  const question = clip(str(args.question), 1000)
  if (!question) return fail('question is required')
  deps.setNeedsInput(agent.id, question)
  deps.applyAgentStatus(agent.id, undefined, undefined, undefined, question)
  const located = deps.taskForSession(agent.id)
  pushSessionEvent({ type: 'ask', workspace: wsOf(deps.stateRef.current, agent), session: agent.id, ...(located && { task: located.task.id }), data: { name: agent.name, question } })
  if (located) deps.wakeWatcher?.(located.task.id, `${agent.name} asks the user: ${question}`)
  return text('Your question is with the user (desktop and phone). Stop now and end your turn: the answer arrives as your next message.')
}

export type ReportedState = 'working' | 'blocked' | 'idle' | 'done'

/** Highest seq applied per session: a late report never overrides a newer one. */
const lastSeq = new Map<string, number>()

export function reportState(deps: WorkerDeps, agent: Agent, report: { state: string; message?: string; seq?: number; resume?: string }): Result {
  const state = report.state as ReportedState
  if (!['working', 'blocked', 'idle', 'done'].includes(state)) return fail('state must be working, blocked, idle or done')
  if (typeof report.seq === 'number' && Number.isFinite(report.seq)) {
    const last = lastSeq.get(agent.id)
    if (last != null && report.seq <= last) return text('ignored: an equal or newer report was already applied')
    lastSeq.set(agent.id, report.seq)
  }
  markStructuredSignal(agent.id, 'reported')
  const resume = clip(str(report.resume), 2000)
  if (resume && resume !== agent.reportedResume) patchAgent(agent.id, { reportedResume: resume })
  const message = clip(str(report.message), 300)
  const sig = state === 'working' ? { kind: 'turn-start' as const }
    : state === 'blocked' ? { kind: 'needs' as const, question: message || 'Waiting for you' }
    : { kind: 'turn-end' as const }
  // a working report after a blocked one means the user answered
  if (state === 'working' && agent.status === 'needs') deps.clearNeeds(agent.id)
  applySessionSignal(deps, agent, sig)
  if (message && state !== 'blocked') deps.applyAgentStatus(agent.id, undefined, message)
  if (state !== 'working') {
    pushSessionEvent({ type: 'state', workspace: wsOf(deps.stateRef.current, agent), session: agent.id, data: { name: agent.name, state, ...(message && { message }) } })
  }
  return text(`state recorded: ${state}`)
}

/** Tests and session teardown. */
export function forgetReportedState(id?: string) {
  if (id) lastSeq.delete(id)
  else lastSeq.clear()
}
