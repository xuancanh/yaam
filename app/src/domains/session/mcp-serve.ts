// Dispatcher for the manager tools spawned sessions call over MCP (native
// `mcp-serve-call`). The Rust listener answers protocol plumbing; actual tool
// behavior lives here because the frontend owns tasks and agents. Two tools
// today: report_status (the agent self-reports Task/Now/Next — deterministic
// where the monitor LLM had to infer from screen text) and get_task (re-read
// the board contract before claiming completion).
import type { AppState, BoardTask } from '../../core/types'
import { mcpServeRespond, onMcpServeCall } from '../../core/native'
import type { McpServeCall } from '../../core/native'
import { markStructuredSignal } from './signal-sources'
import { PEER_TOOLS, applyPeerCall } from './mcp-peer'
import type { PeerDeps } from './mcp-peer'
import { reportState, taskAsk, taskDone } from './worker-contract'
import type { WorkerDeps } from './worker-contract'

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

const text = (t: string): Record<string, unknown> => ({ content: [{ type: 'text', text: t }] })
const errorResult = (t: string): Record<string, unknown> => ({ content: [{ type: 'text', text: t }], isError: true })

export interface McpServeDeps {
  stateRef: { current: AppState }
  applyAgentStatus: (sid: string, task?: string, summary?: string, nextAction?: string, actionNeeded?: string) => void
  taskForSession: (sessionId: string) => { task: BoardTask } | undefined
  /** event subscription; defaults to the native bridge (injectable for tests) */
  subscribe?: (cb: (e: McpServeCall) => void) => () => void
  /** peer-coordination tools (list/read/prompt/wait/spawn); absent = refused */
  peer?: Omit<PeerDeps, 'stateRef'>
  /** the worker contract (task_done, task_ask, report_state); absent = refused */
  worker?: Omit<WorkerDeps, 'stateRef' | 'applyAgentStatus' | 'taskForSession'>
}

/** Answer one manager-tool call (exported for tests). */
export function applyMcpServeCall(deps: McpServeDeps, e: McpServeCall): Record<string, unknown> {
  const agent = e.agent ? deps.stateRef.current.agents.find(a => a.id === e.agent && !a.archived) : undefined
  if (!agent) return errorResult('unknown session — this tool is only available to sessions YAAM launched')
  // a session calling manager tools is feeding us structured signals
  markStructuredSignal(agent.id, 'hooks')
  switch (e.name) {
    case 'report_status': {
      const a = e.arguments
      deps.applyAgentStatus(agent.id, str(a.task), str(a.summary), str(a.next_action), str(a.action_needed))
      return text('status recorded')
    }
    case 'get_task': {
      const located = deps.taskForSession(agent.id)
      if (!located) return text('No board task is linked to this session.')
      const t = located.task
      const criteria = (t.criteria ?? []).map(c => `- ${c}`).join('\n')
      return text([
        `Title: ${t.title}`,
        `Column: ${t.col}`,
        t.description ? `Description:\n${t.description}` : '',
        criteria ? `Acceptance criteria:\n${criteria}` : '',
      ].filter(Boolean).join('\n\n'))
    }
    case 'task_done':
    case 'task_ask':
    case 'report_state': {
      if (!deps.worker) return errorResult('YAAM cannot take this report in this window')
      const w: WorkerDeps = { ...deps.worker, stateRef: deps.stateRef, applyAgentStatus: deps.applyAgentStatus, taskForSession: deps.taskForSession }
      const a = e.arguments ?? {}
      if (e.name === 'task_done') return taskDone(w, agent, a)
      if (e.name === 'task_ask') return taskAsk(w, agent, a)
      return reportState(w, agent, { state: typeof a.state === 'string' ? a.state : '', message: typeof a.message === 'string' ? a.message : undefined,
        seq: typeof a.seq === 'number' ? a.seq : undefined, resume: typeof a.resume === 'string' ? a.resume : undefined })
    }
    default:
      return errorResult(`unknown tool: ${e.name ?? '(none)'}`)
  }
}

/** Tools that change state: only the main window answers them, so a
 *  satellite never applies a report twice. */
const MAIN_ONLY = new Set(['task_done', 'task_ask', 'report_state'])

/** Answer any manager-tool call, including the async peer tools. */
export async function answerMcpServeCall(deps: McpServeDeps, e: McpServeCall): Promise<Record<string, unknown> | null> {
  if (e.name && MAIN_ONLY.has(e.name) && !deps.worker) return null
  if (!e.name || !PEER_TOOLS.has(e.name)) return applyMcpServeCall(deps, e)
  // every window hears the call; only the one holding peer deps (main) answers,
  // so a satellite can never double-send a prompt
  if (!deps.peer) return null
  const caller = e.agent ? deps.stateRef.current.agents.find(a => a.id === e.agent && !a.archived) : undefined
  if (!caller) return errorResult('unknown session — this tool is only available to sessions YAAM launched')
  try {
    return await applyPeerCall({ ...deps.peer, stateRef: deps.stateRef }, caller, e.name, e.arguments ?? {})
  } catch (err) {
    return errorResult(`peer tool failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** Subscribe to manager-tool calls and answer them; returns an unsubscribe fn. */
export function attachMcpServe(deps: McpServeDeps): () => void {
  const subscribe = deps.subscribe ?? onMcpServeCall
  return subscribe(e => { void answerMcpServeCall(deps, e).then(r => { if (r) void mcpServeRespond(e.callId, r) }) })
}
