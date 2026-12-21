// Native ACP events belong to the session even when no pane is mounted.
// Conversation history and the composer draft persist. Pending decisions
// and readiness belong to the live process.
import { readQuestion } from './gui-question'
import type { AcpDecision, AcpItem, Agent, AppState, EscOption, GuiAttachment, GuiDraft, GuiOption, GuiPromptContext, GuiTask } from '../../core/types'
import { dispatch, useAppStore } from '../../core/store'
import { isDetachedAgent } from '../workspace/state'
import { acpCancel, acpModel, acpRespondPermission, onAcpEvent } from '../../core/native'
import { pickMode, pickModel } from './gui-template'
import type { AcpEvent } from '../../core/native'
import { checkAttachments, prepareGuiPrompt } from './gui-context'
import { mkId } from '../../shared/id'
import { terminalUpdates } from './acp-terminal'
import { markHookNeedsFlag } from './needs-provenance'
import { noteTyping } from '../../core/typing'
import { applyChildSession } from './child-sessions'
import { meters, piTerminal, planEntries, stepActions, stepDiffs, stepLocations, stepTitle, thoughtTitle, turnUsage } from './acp-shape'

const str = (v: unknown): string => typeof v === 'string' ? v : ''
const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {}
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : []
// Preserve the final answer when a provider streams past the display limit.
// Keep both edges stable across repeated appends and avoid splitting UTF-16 pairs.
const messageGap = '\n\n… middle omitted …\n\n'
function boundedMessage(text: string) {
  const limit = 32_768
  if (text.length <= limit) return text
  const head = text.slice(0, limit / 2).replace(/[\uD800-\uDBFF]$/, '')
  const tail = text.slice(-(limit / 2 - messageGap.length)).replace(/^[\uDC00-\uDFFF]/, '')
  return head + messageGap + tail
}

const clip = (text: string, max = 32_768) => text.length <= max ? text : text.slice(0, max) + '…'

export interface AcpEventsDeps {
  stateRef: { current: AppState }
  terminals?: ReturnType<typeof terminalUpdates>
  setNeedsInput: (id: string, question: string, options?: EscOption[]) => void
  clearNeeds: (id: string, choice?: string) => void
  armResponseWatch?: (id: string) => void
  onFinish?: (id: string, summary: string) => void
  /** A turn began or ended: bracket it with working-tree snapshots. */
  onTurnStart?: (agent: Agent) => void
  onTurnEnd?: (id: string) => void
  sendQueued?: (id: string, prompt: string, context?: GuiPromptContext) => Promise<void>
  /** close a one-shot session once its turn ends */
  stop?: (id: string, connection?: string) => Promise<void>
  handoff?: {
    listening: () => void
    boundary: (id: string, closing: boolean) => void
    route: (id: string, deliver: () => void) => void
  }
  subscribe?: (cb: (e: AcpEvent) => void) => () => void
}

function change(id: string, update: (a: Agent) => Agent) {
  dispatch(s => ({ ...s, agents: s.agents.map(a => a.id === id ? update(a) : a) }))
}

let guiWaker: ((id: string, text?: string) => void) | undefined
/** How promptGui wakes a sleeping thread (set once the resume action exists). */
export function setGuiWaker(fn: (id: string, text?: string) => void) { guiWaker = fn }

export function patchGui(id: string, patch: Agent['acpLive']) {
  change(id, a => ({ ...a, acpLive: { ...a.acpLive, ...patch } }))
}

/** Prompt a GUI session from outside its composer: Master, quick prompts,
 * suggestions and addons. A running turn queues the text as the composer does,
 * where a CLI session would take the typed line. */
export function promptGui(id: string, text: string, send: (id: string, text: string) => Promise<void>): Promise<void> {
  const target = useAppStore.getState().agents.find(a => a.id === id)
  if (target?.guiDraft) return Promise.reject(new Error('This thread has not started. Type its first message in the thread.'))
  // a sleeping thread wakes and takes the message once it is back
  if (target?.acpHibernated && target.status === 'idle' && guiWaker) { guiWaker(id, text); return Promise.resolve() }
  const live = target?.acpLive
  if (!live?.busy) return send(id, text)
  const queue = live.queue ?? []
  if (queue.length >= 5) return Promise.reject(new Error('The message queue is full. Wait for the current turn to finish.'))
  patchGui(id, { queue: [...queue, text] })
  return Promise.resolve()
}

/** Stop the running turn and send this message as soon as it has stopped.
 *  The message waits first in the queue, so nothing is lost if the agent
 *  never confirms the cancel: it stays there to send or edit. */
export async function interruptGui(id: string, entry: string | GuiDraft): Promise<void> {
  const live = useAppStore.getState().agents.find(a => a.id === id)?.acpLive
  if (!live?.busy || live.turnId == null) throw new Error('Nothing is running to interrupt.')
  change(id, a => ({ ...a, acpLive: { ...a.acpLive, queue: [entry, ...(a.acpLive?.queue ?? [])], interruptSend: true, queuePaused: false } }))
  if (!live.cancelling) await acpCancel(id, live.turnId)
}

export function addGuiContext(agent: Agent, items: GuiAttachment[], replaced?: string) {
  const current = useAppStore.getState().agents.find(a => a.id === agent.id)
  if (!current?.acpLive?.ready || current.acpLive.connection !== agent.acpLive?.connection || current.cwd !== agent.cwd) return
  const before = current.acpLive.context ?? []
  const context = replaced ? before.flatMap(i => i.id === replaced ? items : [i]) : [...before, ...items]
  checkAttachments(context, !!current.acpLive.images)
  patchGui(agent.id, { context, error: undefined })
}

export function guiError(id: string, err: unknown) {
  patchGui(id, { error: String(err) })
}

export function setGuiDraft(id: string, text: string) {
  noteTyping(id)
  // Typing your own message drops the predicted one, as Claude's terminal does.
  change(id, a => ({ ...a, acpDraft: text, ...(text && a.acpLive?.suggestion && { acpLive: { ...a.acpLive, suggestion: undefined } }) }))
}

export function reviewInterrupted(agent: Agent, index: number, restore: boolean) {
  const entries = agent.acpLive?.interruptedQueue
  if (!entries?.[index]) return
  change(agent.id, a => {
    if (a.archived || a.acpLive?.interruptedQueue !== entries) return a
    if (restore && (a.acpDraft || a.acpLive.context?.length)) return a
    return {
      ...a,
      ...(restore && { acpDraft: entries[index].text }),
      acpLive: { ...a.acpLive, interruptedQueue: entries.filter((_, i) => i !== index) },
    }
  })
}

function sessionControls(params?: Record<string, unknown>): GuiOption[] {
  const controls = list(params?.configOptions).map(record).flatMap<GuiOption>(o => {
    const id = str(o.configId ?? o.id)
    if (id && o.configId && o.type === 'boolean' && typeof o.currentValue === 'boolean') {
      return [{ id, label: str(o.name) || id, boolean: true, current: String(o.currentValue),
        options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }] }]
    }
    if (!id || o.category === 'model' || id === 'model' || (o.type && o.type !== 'select')) return []
    const options = list(o.options).map(record).flatMap(v => v.options ? list(v.options).map(record) : [v])
      .map(v => ({ value: str(v.value), name: str(v.name) || str(v.value) })).filter(v => v.value)
    if (!options.length) return []
    return [{ id, reasoning: o.category === 'thought_level', label: str(o.name) || id, current: str(o.currentValue), options }]
  })
  const modes = record(params?.modes)
  if (!list(params?.configOptions).length && modes.availableModes) {
    const options = list(modes.availableModes).map(record).map(v => ({ value: str(v.id), name: str(v.name) || str(v.id) })).filter(v => v.value)
    if (options.length) controls.push({ id: '__legacy_mode', label: 'Mode', current: str(modes.currentModeId), options })
  }
  return controls
}

function modelConfig(params: Record<string, unknown> | undefined) {
  const option = list(params?.configOptions).map(record).find(o => o.category === 'model' || (o.configId ?? o.id) === 'model')
  const legacy = record(params?.models)
  const opts = list(option?.options ?? legacy.availableModels).map(record).flatMap(o => o.options ? list(o.options).map(record) : [o])
  const recommended = airRecommended(option)
  const options = opts.map(o => ({ value: str(o.value ?? o.modelId), name: str(o.name ?? o.value ?? o.modelId),
    ...((recommended ? str(o.value ?? o.modelId) === recommended : airRecommended(o) === str(o.value ?? o.modelId)) && { recommended: true }) })).filter(o => o.value)
  if (options.length) return { id: str(option?.configId ?? option?.id) || 'model', current: str(option?.currentValue ?? legacy.currentModelId), options }
}

/** The value an agent recommends for a config option (Claude's AIR
 *  `recommendedValue`, on the option or on one of its values). */
function airRecommended(o: Record<string, unknown> | undefined): string {
  const v = record(record(record(o?._meta).jetbrains).air).recommendedValue
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''
}

const NOTICE_ACTIONS: Record<string, string> = {
  retry: 'Retry the last message.', new_session: 'Start a new thread.', login: 'Sign in again with the agent’s CLI.',
  reauthenticate: 'Sign in again with the agent’s CLI.', upgrade: 'Update the agent.', wait: 'Wait a moment, then retry.',
}

/** The user message a replay is still adding chunks to, per thread. */
const replayUser = new Map<string, string>()

/** A turn's end can overtake the last chunks of its answer (OpenCode ends the
 *  prompt while chunks are still on the wire). Those land before the end. */
const LATE_TAIL_MS = 2000

const textOf = (old: AcpItem, item: AcpItem, replace: boolean): AcpItem => {
  const text = replace ? item.text : boundedMessage(old.text + item.text)
  return { ...old, text, ...(old.kind === 'thought' && { title: thoughtTitle(text) }) }
}

function append(a: Agent, item: AcpItem, replace = false, replaceOutput = false): Agent {
  const feed = a.acpFeed ?? []
  const last = feed.at(-1)
  const boundary = feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')
  if (item.kind === 'thought') item = { ...item, title: thoughtTitle(item.text) }
  if ((item.kind === 'assistant' || item.kind === 'thought') && item.callId) {
    const at = feed.findLastIndex(i => i.kind === item.kind && i.callId === item.callId)
    const late = at >= 0 && boundary === feed.length - 1 && at === boundary - 1 && feed[boundary].kind === 'notice'
      && feed[boundary].callId !== 'foreground' && Date.now() - (feed[boundary].at ?? 0) < LATE_TAIL_MS
    if (at > boundary || late) {
      const next = feed.slice()
      next[at] = textOf(feed[at], item, replace)
      return { ...a, acpFeed: next }
    }
  }
  if ((item.kind === 'assistant' || item.kind === 'thought') && last?.kind === item.kind && !item.callId && !last.callId && last.phase === item.phase && last.parent === item.parent) {
    return { ...a, acpFeed: [...feed.slice(0, -1), textOf(last, item, false)] }
  }
  // An id-less tail right after the turn ended belongs to the answer before it.
  const before = feed.at(-2)
  if (item.kind === 'assistant' && !item.callId && !item.parent && last?.kind === 'notice' && last.callId !== 'foreground' && before?.kind === 'assistant'
      && !before.callId && !before.parent && Date.now() - (last.at ?? 0) < LATE_TAIL_MS) {
    return { ...a, acpFeed: [...feed.slice(0, -2), textOf(before, item, false), last] }
  }
  if (item.kind === 'tool' || item.kind === 'plan') {
    // A provider can reuse call IDs across turns. Never rewrite old history.
    const index = feed.findLastIndex(i => i.kind === item.kind && i.callId === item.callId)
    if (index > feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')) {
      const old = feed[index]
      const next = feed.slice()
      next[index] = { ...old, text: item.text || old.text, status: item.status || old.status, detail: replaceOutput ? item.detail : item.detail || old.detail,
        children: item.children ?? old.children, exitCode: item.exitCode ?? old.exitCode, tool: item.tool ?? old.tool, parent: item.parent ?? old.parent,
        command: item.command ?? old.command, locations: item.locations ?? old.locations, actions: item.actions ?? old.actions,
        files: item.files ?? old.files, diffs: item.diffs ?? old.diffs, ms: item.ms ?? old.ms, started: old.started ?? item.started,
        progress: item.status === 'completed' || item.status === 'failed' ? undefined : item.progress ?? old.progress,
        explanation: item.explanation ?? old.explanation, markdown: item.markdown ?? old.markdown }
      return { ...a, acpFeed: next }
    }
  }
  const stamped = item.at == null && ['user', 'notice', 'error'].includes(item.kind) ? { ...item, at: Date.now() } : item
  return { ...a, acpFeed: [...feed.slice(-199), stamped], acpHistoryClipped: a.acpHistoryClipped || feed.length >= 200 || undefined }
}

/** `append` for a feed that is not the thread's own (a subagent's). */
function appendFeed(feed: AcpItem[], item: AcpItem, replace: boolean, replaceOutput: boolean): AcpItem[] {
  return append({ acpFeed: feed } as Agent, item, replace, replaceOutput).acpFeed ?? feed
}

/** Load a subagent's earlier conversation (Codex child threads) into its feed.
 *  `seed` names a child the thread's steps know but no update reported yet. */
export function applyChildHistory(id: string, childId: string, updates: unknown[], seed?: { name?: string; status?: string; source?: 'acp' | 'codex' | 'opencode' }) {
  change(id, a => {
    let children = a.acpLive?.children
    const existing = children?.[childId]
    if (!existing) children = applyChildSession(children, { childId, parentId: null, ...seed }, { item: updateItem, append: appendFeed, key: mkId('acp') })
    // a history replaces what the live feed had: it is the whole conversation
    if (updates.length && children?.[childId]) children = { ...children, [childId]: { ...children[childId], feed: [] } }
    for (const raw of updates.slice(-2000)) {
      const update = record(raw)
      if (!str(update.sessionUpdate)) continue
      children = applyChildSession(children, { childId, update }, { item: updateItem, append: appendFeed, key: mkId('acp') })
    }
    return children === a.acpLive?.children ? a : { ...a, acpLive: { ...a.acpLive, children } }
  })
}

/** Fold one async_task_* update into the task list (newest 30 kept). */
export function applyTask(tasks: GuiTask[], update: Record<string, unknown>): GuiTask[] {
  const id = clip(str(update.asyncTaskId), 200)
  if (!id) return tasks
  const old = tasks.find(t => t.id === id)
  const fields = {
    ...(str(update.name) && { name: clip(str(update.name), 200) }),
    ...(str(update.taskType) && { type: clip(str(update.taskType), 40) }),
    ...(str(update.description) && { description: clip(str(update.description), 500) }),
    ...(str(update.summary) && { summary: clip(str(update.summary), 1000) }),
    ...(str(update.lastToolName) && { lastTool: clip(str(update.lastToolName), 80) }),
    ...(str(update.outputFilePath) && { outputFile: clip(str(update.outputFilePath), 1024) }),
    ...(str(update.toolCallId) && { toolCallId: clip(str(update.toolCallId), 128) }),
    ...(typeof update.canStop === 'boolean' && { canStop: update.canStop }),
    ...(str(update.state) && { state: clip(str(update.state), 40) }),
  }
  const next: GuiTask = { ...(old ?? { id, name: 'Background task', state: 'running' }), ...fields, at: Date.now() }
  return [...tasks.filter(t => t.id !== id), next].slice(-30)
}

function updateItem(update: Record<string, unknown>, id: string): AcpItem | undefined {
  switch (update.sessionUpdate) {
    case 'agent_message':
    case 'agent_thought': {
      if (update.content === undefined || !str(update.messageId)) break
      const text = list(update.content).map(block => str(record(block).text)).join('')
      return { id, kind: update.sessionUpdate === 'agent_message' ? 'assistant' : 'thought', callId: str(update.messageId), text: boundedMessage(text) }
    }
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const text = str(record(update.content).text)
      // Pi sends its own notices (retries, compaction, extension messages) as message text.
      const notify = record(record(record(update._meta).piAcp).notify)
      if (text && update.sessionUpdate === 'agent_message_chunk' && Object.keys(notify).length) {
        return { id, kind: 'event', text: clip(text.trim(), 2000), severity: str(notify.level) === 'error' || str(notify.level) === 'warning' ? 'warning' : 'info' }
      }
      // A Claude subagent's words (ACP v1) carry the task call they belong to.
      const parent = str(record(record(update._meta).claudeCode).parentToolUseId)
      if (text) return { id, ...(str(update.messageId) ? { callId: str(update.messageId) } : {}), kind: update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'thought', text: boundedMessage(text),
        ...(update.phase === 'commentary' && { phase: 'commentary' as const }), ...(parent && { parent: clip(parent, 128) }) }
      break
    }
    case 'child_update':
    case 'tool_call':
    case 'tool_call_update': {
      const detail = list(update.content).map(part => {
        const block = record(part)
        if (block.type === 'diff') {
          const patch = record(block.patch)
          return patch.format === 'git_patch' ? str(patch.text) : str(block.path) || list(block.changes).map(c => str(record(c).path)).join('\n')
        }
        return str(record(block.content).text)
      }).filter(Boolean).join('\n')
      const todo = update.sessionUpdate !== 'child_update' && planEntries(update)
      if (todo && todo.length) return planItem(id, todo, '')
      const { title, command } = stepTitle(update)
      const changes = stepDiffs(update)
      const locations = stepLocations(update)
      const claude = record(record(update._meta).claudeCode)
      const elapsed = record(claude.toolResponse).elapsedTimeSeconds
      const ms = typeof update.durationMs === 'number' ? update.durationMs : typeof elapsed === 'number' ? elapsed * 1000 : undefined
      const pi = piTerminal(update)
      const exitCode = typeof update.exitCode === 'number' ? update.exitCode : pi?.exitCode
      return {
        id, kind: 'tool', callId: str(update.toolCallId) || id,
        text: clip(title, 512), status: str(update.status), ...(str(update.kind) && { tool: clip(str(update.kind), 24) }),
        ...(command && { command }),
        ...(str(claude.parentToolUseId) && { parent: clip(str(claude.parentToolUseId), 128) }),
        detail: clip([str(update.cwd), changes ? '' : detail].filter(Boolean).join('\n'), 4096),
        exitCode,
        ...(locations.length && { locations }),
        ...(stepActions(update) && { actions: stepActions(update) }),
        ...(changes && { files: changes.files, diffs: changes.diffs }),
        ...(ms != null && Number.isFinite(ms) && ms >= 0 && { ms: Math.round(ms) }),
        ...(typeof update.startedAtMs === 'number' ? { started: update.startedAtMs } : str(update.status) === 'in_progress' || str(update.status) === 'pending' ? { started: Date.now() } : {}),
        ...(str(update.progress) && { progress: clip(str(update.progress), 200) }),
        children: update.children ? list(update.children).slice(0, 32).map(record).map(c => ({
          id: str(c.id), name: clip(str(c.name), 380), status: str(c.status),
          tools: list(c.tools).slice(-24).map(record).map(t => ({ name: clip(str(t.name), 128), status: clip(str(t.status), 40) })),
          ...(typeof c.steps === 'number' && { steps: c.steps }),
          ...(str(c.prompt) && { prompt: clip(str(c.prompt), 4000) }),
          ...(str(c.report) && { report: clip(str(c.report), 4000) }),
        })).filter(c => c.id) : undefined,
      }
    }
    case 'plan_update':
    case 'plan': {
      const plan = record(update.plan)
      // A plan to approve (Claude's plan mode) is a document, not a checklist.
      if (plan.type === 'markdown' && str(plan.content)) return { id, kind: 'plan', text: clip(str(plan.content), 16_000), markdown: true }
      return planItem(id, planEntries(update) ?? [], str(update.explanation))
    }
  }
}

function planItem(id: string, entries: { status: string; content: string }[], explanation: string): AcpItem {
  const text = entries.slice(0, 40).map(({ status, content }) =>
    (status === 'completed' ? '✓ ' : status === 'in_progress' ? '→ ' : '○ ') + content).join('\n')
  return { id, kind: 'plan', text: clip(text, 4096), ...(explanation.trim() && { explanation: clip(explanation.trim(), 1000) }) }
}

/** Compaction summaries stream in chunks before the compaction completes. */
const compactions = new Map<string, string>()
/** Session token total when a turn began (Codex reports only the running total). */
const turnBase = new Map<string, number>()

// A diff is provider-supplied evidence, not a verified disk state. Never
// present a truncated proposal as the full change or infer a missing side.
function proposalFor(tool: Record<string, unknown>): AcpDecision['proposal'] {
  const diffs = list(tool.content).map(record).filter(block => block.type === 'diff')
  if (!diffs.length) return
  if (diffs.length > 8) return null
  let left = 65536
  const changes = []
  for (const diff of diffs) {
    const path = str(diff.path)
    const patch = record(diff.patch)
    if (patch.format === 'git_patch' && str(patch.text)) {
      left -= path.length + str(patch.text).length
      changes.push({ path, patch: str(patch.text) })
    } else {
      if (!path || typeof diff.newText !== 'string' || (diff.oldText != null && typeof diff.oldText !== 'string')) return null
      left -= path.length + str(diff.oldText).length + diff.newText.length
      changes.push({ path, before: diff.oldText == null ? undefined : str(diff.oldText), after: diff.newText })
    }
    if (left < 0) return null
  }
  return changes
}

function showDecision(deps: AcpEventsDeps, id: string, decision: AcpDecision) {
  markHookNeedsFlag(id)
  deps.setNeedsInput(id, decision.question, decision.options.map(({ num, label, kind }) => ({ num, label: kind.endsWith('_always') ? label + ' · persistent' : label })))
}

/** Generic approval must never grant persistent access. Missing rejection
 * maps to ACP cancellation, never to a positional fallback. */
export function deliverAcpAnswer(id: string, choice: number | 'approve' | 'deny', expectedId?: unknown): boolean {
  const result = submitAcpAnswer(id, choice, expectedId)
  if (!result) return false
  void result.catch(() => {}) // submitAcpAnswer surfaces the failure in the pane
  return true
}

/** Remote callers also need the result of the native write. */
export function submitAcpAnswer(id: string, choice: number | 'approve' | 'deny', expectedId?: unknown) {
  const pending = useAppStore.getState().agents.find(a => a.id === id)?.acpLive?.pending ?? []
  const decision = pending[0]
  if (!decision || decision.sending || (expectedId !== undefined && expectedId !== decision.requestId)) return false
  const opt = decision.options.find(o => typeof choice === 'number' ? o.num === choice
    : o.kind === (choice === 'approve' ? 'allow_once' : 'reject_once'))
  if (!opt && choice !== 'deny') {
    guiError(id, 'Select an explicit permission option in the session.')
    return false
  }
  patchGui(id, { error: undefined, pending: [{ ...decision, sending: true }, ...pending.slice(1)] })
  return acpRespondPermission(id, decision.requestId, opt?.optionId).catch(err => {
    const live = useAppStore.getState().agents.find(a => a.id === id)?.acpLive
    if (live?.pending?.[0]?.requestId === decision.requestId) {
      patchGui(id, { error: String(err), pending: [decision, ...(live?.pending ?? []).slice(1)] })
    }
    throw err
  })
}

export function applyAcpEvent(deps: AcpEventsDeps, e: AcpEvent): void {
  const agent = deps.stateRef.current.agents.find(a => a.id === e.agent)
  if (!agent?.acp || agent.archived || (agent.status !== 'running' && agent.status !== 'needs')) return
  if (e.connection && e.connection !== agent.acpLive?.connection) return
  if (!deps.handoff && isDetachedAgent(deps.stateRef.current, agent)) return
  const id = agent.id
  if (e.kind === 'response' && e.id != null && agent.acpLive?.turnId != null && e.id !== agent.acpLive.turnId) return
  if (e.kind === 'response' && e.id != null && agent.acpLive?.turnId === e.id && !agent.acpLive.busy) return
  const pending = agent.acpLive?.pending ?? []
  const key = mkId('acp')
  switch (e.kind) {
    case 'ready': {
      // A template or task launch carries its first prompt until the agent is
      // ready; a thread woken from sleep carries the message that woke it.
      const boot = e.resumed ? agent.acpLive?.wake : agent.acpLive?.boot
      const model = modelConfig(e.params)
      const controls = sessionControls(e.params)
      // A template's model and approval land before its first message.
      const settings = e.resumed ? [] : [
        ...(() => { const v = pickModel(model, agent.acpLive?.bootModel); return v && model ? [{ option: model as GuiOption, value: v }] : [] })(),
        ...(() => { const m = pickMode(controls, agent.acpLive?.bootApproval); return m ? [m] : [] })(),
      ]
      change(id, a => ({
        ...(a.acpFeed?.length ? append(a, { id: key, kind: 'notice', text: e.resumed ? 'Conversation resumed' : 'New session · Previous messages are history only' }) : a),
        cliSessionId: e.sessionId, acpCanResume: !!e.canResume, acpWasOpen: true, acpLive: { ready: true, interruptedQueue: a.acpLive?.interruptedQueue, connection: e.connection ?? key, protocol: e.protocol, model, controls, images: !!e.images, steering: !!e.steering, mcp: e.mcp },
      }))
      void (async () => {
        for (const { option, value } of settings) await acpModel(id, option.id, value, option.boolean).catch(err => guiError(id, err))
        if (boot && deps.sendQueued) await deps.sendQueued(id, boot)
      })().catch(err => guiError(id, err))
      break
    }
    case 'warning':
      guiError(id, str(record(e.error).message))
      break
    case 'config': {
      const old = agent.acpLive?.model
      if (e.error) {
        patchGui(id, { changingModel: false, error: str(e.error.message) || 'The agent rejected this setting.' })
        break
      }
      const complete = agent.acpLive?.protocol === 'ACP v2' && Array.isArray(e.params?.configOptions)
      const model = modelConfig(e.params) ?? (complete ? undefined : (old && e.text && (!e.option || old.id === e.option) ? { ...old, current: e.text } : old))
      const controls = Array.isArray(e.params?.configOptions) ? sessionControls(e.params)
        : agent.acpLive?.controls?.map(o => o.id === e.option && e.text ? { ...o, current: e.text } : o)
      patchGui(id, { changingModel: false, model, controls, error: undefined,
        ...(model?.current !== old?.current ? { usage: undefined } : {}),
        images: typeof e.params?.images === 'boolean' ? e.params.images : agent.acpLive?.images })
      break
    }
    case 'steered':
      if (agent.acpLive?.turnId === e.id) change(id, a => ({
        ...append(a, { id: key, kind: 'correction', text: clip(e.text ?? ''), at: Date.now() }),
        acpLive: { ...a.acpLive, error: undefined },
      }))
      break
    case 'cancelling':
      if (agent.acpLive?.turnId !== e.id) return
      if (pending.length) deps.clearNeeds(id, 'Cancelled')
      patchGui(id, { cancelling: true, pending: [] })
      break
    case 'written':
      if (agent.acpLive?.busy && agent.acpLive.turnId === e.id && agent.acpLive.delivery === 'queued') patchGui(id, { delivery: 'written' })
      break
    case 'activity':
      if (agent.acpLive?.busy) break
      turnBase.set(id, agent.used ?? 0)
      deps.armResponseWatch?.(id)
      change(id, a => ({
        ...append(a, { id: key, kind: 'notice', text: e.text || 'Agent resumed work', callId: 'foreground' }),
        responding: true,
        acpLive: { ...a.acpLive, busy: true, turnId: e.id, delivery: 'responding' },
      }))
      break
    case 'prompt':
      if (e.id != null && e.id === agent.acpLive?.turnId) return
      turnBase.set(id, agent.used ?? 0)
      deps.armResponseWatch?.(id)
      deps.onTurnStart?.(agent)
      change(id, a => ({
        ...append(a, { id: key, kind: 'user', text: clip(e.text ?? ''), hadContext: e.hadContext, draftLength: e.draftLength ?? undefined }),
        responding: true, attention: false,
        acpLive: { ...a.acpLive, busy: true, turnId: e.id, delivery: 'queued', error: undefined, suggestion: undefined },
      }))
      break
    case 'update': {
      const update = { ...record(e.params?.update) }
      if (update.sessionUpdate === 'usage_update') {
        const { used, size } = update
        if (typeof used === 'number' && Number.isSafeInteger(used) && used >= 0 &&
            typeof size === 'number' && Number.isSafeInteger(size) && size > 0) {
          patchGui(id, { usage: { used, size, lastRequest: agent.typeId === 'codex-app-server' } })
        }
        // Real figures replace the estimate: Claude reports the session's cost,
        // Codex the session's total tokens.
        const cost = record(update.cost).amount
        const total = update.total
        if ((typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) || (typeof total === 'number' && Number.isSafeInteger(total) && total >= 0)) {
          change(id, a => ({
            ...a,
            ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 && { cost }),
            ...(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 && { used: total }),
          }))
        }
        break
      }
      if (update.sessionUpdate === 'child_session') {
        change(id, a => {
          const children = applyChildSession(a.acpLive?.children, update, { item: updateItem, append: appendFeed, key })
          return children === a.acpLive?.children ? a : { ...a, acpLive: { ...a.acpLive, children } }
        })
        break
      }
      if (update.sessionUpdate === 'prompt_suggestions_update') {
        const first = record(list(update.suggestions)[0])
        const text = list(first.prompt).map(b => str(record(b).text)).join('').trim() || str(first.text).trim()
        patchGui(id, { suggestion: text && !agent.acpLive?.busy ? clip(text, 2000) : undefined })
        break
      }
      // A point before a user message that the agent can rewind to: it belongs
      // to the newest message that has none yet.
      if (update.sessionUpdate === 'goal_update') {
        const g = record(update.goal)
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
        patchGui(id, { goal: str(g.objective) ? {
          objective: clip(str(g.objective), 4000), status: clip(str(g.status), 40), tokensUsed: num(g.tokensUsed),
          tokenBudget: typeof g.tokenBudget === 'number' ? g.tokenBudget : null, timeUsedSeconds: num(g.timeUsedSeconds),
        } : undefined })
        break
      }
      if (update.sessionUpdate === 'cursor_update') {
        const anchor = record(update.anchor)
        const cursor = clip(str(update.cursorId), 200)
        if (!cursor || anchor.type !== 'user_message' || anchor.position !== 'before' || !record(update.capabilities).rewind) break
        change(id, a => {
          const feed = a.acpFeed ?? []
          if (feed.some(i => i.rewind === cursor)) return a
          const at = feed.findLastIndex(i => i.kind === 'user')
          if (at < 0 || feed[at].rewind) return a
          const next = feed.slice()
          next[at] = { ...feed[at], rewind: cursor }
          return { ...a, acpFeed: next }
        })
        break
      }
      if (typeof update.sessionUpdate === 'string' && update.sessionUpdate.startsWith('async_task_')) {
        patchGui(id, { tasks: applyTask(agent.acpLive?.tasks ?? [], update) })
        break
      }
      if (update.sessionUpdate === 'available_commands_update') {
        const seen = new Set<string>()
        const commands = list(update.availableCommands).slice(0, 500).map(record).flatMap(command => {
          const name = str(command.name)
          if (!/^[\p{L}\p{N}_.:-]{1,128}$/u.test(name) || seen.has(name)) return []
          seen.add(name)
          return [{ name, description: clip(str(command.description), 300), hint: clip(str(record(command.input).hint), 120) }]
        })
        patchGui(id, { commands })
        break
      }
      if (update.sessionUpdate === 'turn_diff') break
      if (update.sessionUpdate === 'status_update') {
        const text = clip(str(update.status), 120)
        patchGui(id, { status: text ? { text, ...(str(update.detail) && { detail: clip(str(update.detail), 300) }) } : undefined })
        break
      }
      if (update.sessionUpdate === 'quota_update') {
        const next = meters(update)
        if (!next.length) break
        const old = agent.acpLive?.limits ?? []
        patchGui(id, { limits: [...old.filter(m => !next.some(n => n.id === m.id)), ...next].slice(-8) })
        break
      }
      if (update.sessionUpdate === 'session_info_update') {
        const title = clip(str(update.title).trim(), 120)
        if (!title || title === agent.acpLive?.title) break
        change(id, a => ({
          ...a,
          // The agent's title names the thread until you name it yourself.
          ...(a.nameIsDefault && { name: title, short: title.slice(0, 2).toUpperCase() }),
          acpLive: { ...a.acpLive, title },
        }))
        break
      }
      if (update.sessionUpdate === 'background_update') {
        const feed = agent.acpFeed ?? []
        const tasks = list(update.background).slice(0, 30).map(record).flatMap((b): GuiTask[] => {
          const ref = str(b.toolCallId) || str(b.terminalId) || str(b.sessionId)
          if (!ref) return []
          const call = feed.findLast(i => i.kind === 'tool' && (i.callId === b.toolCallId || i.callId === b.terminalId))
          const child = agent.acpLive?.children?.[str(b.sessionId)] ?? feed.flatMap(i => i.children ?? []).find(c => c.id === b.sessionId)
          const name = str(b.title) || call?.command || call?.text || child?.name || (b.type === 'subagent' ? 'Subagent' : b.type === 'terminal' ? 'Terminal' : 'Background task')
          // Stoppable when the agent says so (ACP v2 terminal/cancel, tool_call/cancel, a child's session/cancel).
          const stop = b.cancel === true ? (str(b.terminalId) ? { terminalId: clip(str(b.terminalId), 200) } : str(b.toolCallId) ? { toolCallId: clip(str(b.toolCallId), 200) } : { sessionId: clip(str(b.sessionId), 512) }) : undefined
          return [{ id: clip(ref, 200), name: clip(name, 200), type: str(b.type) || 'terminal', state: 'running', canStop: !!stop, ...(stop && { stop }), ...(call && { toolCallId: call.callId }), at: Date.now() }]
        })
        patchGui(id, { tasks })
        break
      }
      if (update.sessionUpdate === 'compaction_summary_chunk') {
        const key = str(update.compactionId)
        if (key) compactions.set(key, clip((compactions.get(key) ?? '') + str(record(update.content).text), 16_000))
        break
      }
      if (update.sessionUpdate === 'compaction_update') {
        const cid = str(update.compactionId)
        const status = str(update.status)
        if (status === 'in_progress' || status === 'pending' || status === 'started') {
          patchGui(id, { status: { text: 'Compacting context' } })
          break
        }
        const summary = str(update.summary) || compactions.get(cid) || ''
        compactions.delete(cid)
        const failed = status === 'failed' || !!update.error
        change(id, a => ({
          ...append(a, { id: key, kind: 'event', text: failed ? 'Compaction failed' : 'Context compacted', severity: failed ? 'warning' : 'info',
            ...((summary || str(record(update.error).message)) && { detail: clip(summary || str(record(update.error).message), 16_000) }) }),
          acpLive: { ...a.acpLive, status: undefined },
        }))
        break
      }
      if (update.sessionUpdate === 'notice') {
        const title = clip(str(update.title) || str(update.message), 300)
        if (!title) break
        const url = str(update.url)
        // What a structured failure suggests doing next, in words.
        const hint = list(update.actions).map(str).map(v => NOTICE_ACTIONS[v]).filter(Boolean).join(' ')
        const detail = [str(update.description), hint].filter(Boolean).join('\n')
        change(id, a => append(a, { id: key, kind: 'event', text: title, severity: str(update.severity) === 'warning' || str(update.severity) === 'error' ? 'warning' : 'info',
          ...(detail && { detail: clip(detail, 4000) }), ...(/^https?:\/\//.test(url) && { url }) }))
        break
      }
      if (update.sessionUpdate === 'plan_removed') {
        change(id, a => {
          const feed = a.acpFeed ?? []
          const boundary = feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')
          const at = feed.findLastIndex(i => i.kind === 'plan')
          return at > boundary ? { ...a, acpFeed: feed.filter((_, i) => i !== at) } : a
        })
        break
      }
      if (update.sessionUpdate === 'session_message' || update.sessionUpdate === 'subagent_update' || update.sessionUpdate === 'state_update') break
      // Pi streams shell output in `_meta.terminal_output`, not tool content.
      const pi = piTerminal(update)
      if (pi?.output && str(update.toolCallId)) {
        const feed = agent.acpFeed ?? []
        const start = feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')
        const existing = feed.slice(start + 1).findLast(i => i.kind === 'tool' && i.callId === update.toolCallId)
        const combined = (existing?.detail ?? '') + pi.output
        update.content = [{ type: 'content', content: { text: combined.length > 4096 ? '…' + combined.slice(-4095) : combined } }]
      }
      if (update.sessionUpdate === 'config_option_update') {
        const model = modelConfig(update) ?? (agent.acpLive?.protocol === 'ACP v2' ? undefined : agent.acpLive?.model)
        patchGui(id, { model, controls: sessionControls(update),
          ...(model?.current !== agent.acpLive?.model?.current ? { usage: undefined } : {}) })
        break
      }
      if (update.sessionUpdate === 'current_mode_update') {
        patchGui(id, { controls: agent.acpLive?.controls?.map(o => o.id === '__legacy_mode' ? { ...o, current: str(update.currentModeId) } : o) })
        break
      }
      if (update.sessionUpdate === 'tool_call_content_chunk' && str(update.toolCallId)) {
        const feed = agent.acpFeed ?? []
        const start = feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')
        const existing = feed.slice(start + 1).findLast(i => i.kind === 'tool' && i.callId === update.toolCallId)
        const block = record(update.content)
        const text = str(record(block.content).text) || str(block.text)
        if (!text) break
        const combined = (existing?.detail ?? '') + text
        const clipped = combined.length > 4096
        update.sessionUpdate = 'tool_call_update'
        update.partialOutput = clipped || existing?.detail?.startsWith('…')
        update.content = [{ type: 'content', content: { text: clipped ? '…' + combined.slice(-4095) : combined } }]
      }
      if (e.replay) {
        // History of a resumed conversation: just the items, no live state.
        if (update.sessionUpdate === 'user_message_chunk') {
          const blocks = Array.isArray(update.content) ? update.content : [update.content]
          const text = blocks.map(block => str(record(block).text)).join('')
          if (!text) break
          change(id, a => {
            const last = a.acpFeed?.at(-1)
            if (last?.kind === 'user' && last.id === replayUser.get(id)) {
              return { ...a, acpFeed: [...a.acpFeed!.slice(0, -1), { ...last, text: boundedMessage(last.text + text) }] }
            }
            replayUser.set(id, key)
            return append(a, { id: key, kind: 'user', text: boundedMessage(text) })
          })
          break
        }
        const item = updateItem(update, key)
        if (item) change(id, a => append(a, item, update.sessionUpdate === 'agent_message' || update.sessionUpdate === 'agent_thought', Array.isArray(update.content)))
        break
      }
      const terminal = agent.acpLive?.connection && deps.terminals?.(agent.acpLive.connection, update)
      const item = updateItem(terminal || update, key)
      // A status like "Reconnecting" lasts until the agent shows its next step.
      const status = item && item.kind !== 'event' && agent.acpLive?.status?.text !== 'Compacting context' ? undefined : agent.acpLive?.status
      if (item) change(id, a => ({
        ...append(a, item, update.sessionUpdate === 'agent_message' || update.sessionUpdate === 'agent_thought', !!terminal || Array.isArray(update.content)),
        acpLive: { ...a.acpLive, delivery: 'responding', status },
        // Late/background updates must not reopen an already finished turn.
        responding: a.acpLive?.ready ? !!a.acpLive.busy : true,
      }))
      break
    }
    case 'permission': {
      if (e.requestId == null || pending.some(d => d.requestId === e.requestId)) return
      const options = list(e.params?.options).map((raw, i) => {
        const o = record(raw)
        return { num: i + 1, optionId: str(o.optionId), label: str(o.name) || str(o.kind) || 'Option ' + (i + 1), kind: str(o.kind) }
      }).filter(o => o.optionId)
      const question = 'Permission needed · ' + (str(record(e.params?.toolCall).title) || 'tool call')
      const tool = record(e.params?.toolCall)
      const raw = record(tool.rawInput)
      const feed = agent.acpFeed ?? []
      const boundary = feed.findLastIndex(i => i.kind === 'user' || i.kind === 'notice' || i.kind === 'error')
      // The call the agent asks about, for agents that send only its id (dsh, OpenCode's bash).
      const call = str(tool.toolCallId)
        ? feed.slice(boundary + 1).findLast(i => i.kind === 'tool' && i.callId === tool.toolCallId) : undefined
      const details = [call?.text, call?.command, tool.cwd, tool.path, tool.reason, raw.command, raw.path, raw.file_path, raw.filepath, raw.cwd,
        str(raw.sandbox_permissions) && 'Requested access · ' + str(raw.sandbox_permissions), raw.justification, ...list(tool.locations).map(l => record(l).path)]
        .map(str).filter(v => v && !question.includes(v))
      const detail = [...new Set(details)].join('\n')
      // OpenCode sends an edit's diff in its input. null means too large to show.
      const shown = proposalFor(tool)
      const proposal = shown !== undefined ? shown : str(raw.diff) && str(raw.filepath) ? [{ path: str(raw.filepath), patch: str(raw.diff).slice(0, 65536) }] : undefined
      const from = clip(str(record(e.params?._child).name), 120)
      const decision = { requestId: e.requestId, question: question === 'Permission needed · tool call' && call?.text ? 'Permission needed · ' + call.text : question, options, detail, proposal, ...(from && { from }) }
      patchGui(id, { pending: [...pending, decision], delivery: 'responding' })
      if (!pending.length) showDecision(deps, id, decision)
      break
    }
    case 'question': {
      const question = readQuestion(Number(e.requestId), str(e.source), record(e.params))
      if (!question || !Number.isSafeInteger(question.requestId)) return
      patchGui(id, { questions: [...(agent.acpLive?.questions ?? []).filter(q => q.requestId !== question.requestId), question] })
      const asks = question.message || question.fields[0]?.title || (question.url ? 'Open a link to continue' : 'The agent has a question')
      deps.setNeedsInput(id, (question.from ? question.from + ' asks · ' : question.server ? question.server + ' asks · ' : '') + asks)
      break
    }
    case 'answered': {
      const open = agent.acpLive?.questions ?? []
      if (open.some(q => q.requestId === e.requestId)) {
        const rest = open.filter(q => q.requestId !== e.requestId)
        patchGui(id, { questions: rest.length ? rest : undefined })
        if (!rest.length && !pending.length) deps.clearNeeds(id, e.resolved ? 'Settled by the agent' : 'Answered')
        return
      }
      const decision = pending.find(d => d.requestId === e.requestId)
      if (!decision) return
      const rest = pending.filter(d => d !== decision)
      const label = decision.options.find(o => o.optionId === e.optionId)?.label ?? (e.resolved ? 'Settled by the agent' : 'Cancelled')
      change(id, a => ({
        ...append(a, { id: key, kind: 'decision', text: decision.question + ' · ' + label }),
        acpLive: { ...a.acpLive, pending: rest, error: undefined },
      }))
      if (decision === pending[0]) {
        deps.clearNeeds(id, label)
        if (rest.length) showDecision(deps, id, rest[0])
      }
      break
    }
    case 'response':
    case 'error': {
      const failed = !!e.error || e.kind === 'error' || e.result?.stopReason === 'failed'
      const auth = e.error?.code === -32000 || e.error?.code === 401
      const text = auth ? 'Sign-in required. Check the agent account or credentials on desktop.'
        : failed ? (e.stage ? e.stage + ' · ' : '') + (str(record(e.error).message) || 'Agent request failed')
        : (str(e.result?.stopReason) || 'turn finished').replaceAll('_', ' ')
      if (pending.length && !e.retainPermissions) deps.clearNeeds(id, 'Request expired')
      const start = (agent.acpFeed ?? []).findLastIndex(item => item.kind === 'user' || (item.kind === 'notice' && item.callId === 'foreground'))
      const summary = guiTranscript(agent, 40, start)
      const prompt = agent.acpFeed?.[start]
      // A resumed background turn has no local prompt. Never suggest repeating
      // an earlier turn or only part of a clipped instruction.
      const retryOf = failed && e.kind === 'response' && agent.acpLive?.busy && prompt?.kind === 'user'
        && prompt.text.length <= 32_768 && prompt.text.trim() ? prompt.id : undefined
      const queued = agent.acpLive?.queue ?? []
      // "Interrupt and send" put its message first and cancelled the turn:
      // the cancelled turn's end is the moment to send it
      const forced = !!(agent.acpLive?.interruptSend && e.kind === 'response' && !e.retainPermissions && queued.length && deps.sendQueued)
      const sendNext = forced || !!(!e.retainPermissions && queued.length && !agent.acpLive?.queuePaused && !agent.acpLive?.cancelling && !failed && e.result?.stopReason === 'end_turn' && deps.sendQueued)
      const result = record(e.result)
      let usage = turnUsage(result)
      const base = turnBase.get(id)
      if (!usage && agent.typeId === 'codex-app-server' && base != null && (agent.used ?? 0) > base) usage = { total: (agent.used ?? 0) - base }
      turnBase.delete(id)
      // An agent that ends the turn with nothing to show (OpenCode on a failed
      // model call) would otherwise look like it finished.
      const silent = !failed && e.kind === 'response' && result.stopReason === 'end_turn' && start >= 0
        && !(agent.acpFeed ?? []).slice(start + 1).some(i => ['assistant', 'tool', 'plan', 'thought'].includes(i.kind))
        && !usage?.output
      if (silent) change(id, a => append(a, { id: key + 'e', kind: 'event', severity: 'warning', text: 'The agent ended the turn without a reply',
        detail: 'Its model call may have failed. Check the model and its credentials in the agent itself.' }))
      change(id, a => ({
        ...append(a, { id: key, retryOf, authRequired: auth || undefined, kind: failed ? 'error' : 'notice', text: text === 'end turn' ? 'Turn finished' : text,
          ...(usage && { usage }) }),
        responding: false,
        acpCanResume: a.typeId === 'codex-app-server' && e.kind === 'response' && !failed ? true : a.acpCanResume,
        acpLive: { ...a.acpLive, busy: false, cancelling: false, interruptSend: undefined, status: undefined, pending: e.retainPermissions ? pending : [], ...(!e.retainPermissions && { questions: undefined }), sendingQueued: sendNext, queuePaused: !!queued.length && !sendNext, ...(e.kind === 'error' ? { ready: false, error: text } : {}) },
        log: [...a.log.slice(-199), { t: failed ? 'err' : 'out', x: clip(summary + '\n' + text, 4000) }],
      }))
      if (e.kind === 'response') deps.onFinish?.(id, clip(summary + '\n' + text, 8000))
      deps.onTurnEnd?.(id)
      // A one-shot session ends with its turn, like `codex exec`. The exit
      // handler reads `finished` as the outcome instead of a user stop.
      if (e.kind === 'response' && agent.ephemeral && e.result?.stopReason !== 'cancelled' && !e.retainPermissions && !queued.length && deps.stop) {
        patchGui(id, { finished: failed ? 'failed' : 'ok' })
        // Let a reply's last chunks, which can trail the turn's end, land first.
        const stop = deps.stop
        setTimeout(() => void stop(id, agent.acpLive?.connection).catch(err => guiError(id, err)), 400)
      }
      if (sendNext) {
        const first = queued[0]
        const delivery = typeof first === 'string' ? deps.sendQueued!(id, first)
          : prepareGuiPrompt(agent, first, () => deps.stateRef.current).then(({ text, context }) => {
            if (deps.stateRef.current.agents.find(a => a.id === id)?.acpLive?.queue !== queued) throw new Error('Queue changed.')
            return deps.sendQueued!(id, text, context)
          })
        void delivery.then(() => {
          change(id, a => a.acpLive?.queue === queued
            ? { ...a, acpLive: { ...a.acpLive, queue: queued.slice(1), sendingQueued: false } } : a)
        }).catch(err => {
          if (deps.stateRef.current.agents.find(a => a.id === id)?.acpLive?.queue === queued) {
            patchGui(id, { sendingQueued: false, queuePaused: true, error: String(err) })
          }
        })
      }
      break
    }
  }
}

export function guiTranscript(agent: Agent, count = 40, start = 0) {
  return (agent.acpFeed ?? []).slice(Math.max(0, start)).filter(i => i.kind !== 'thought')
    .slice(-count).map(i => [i.kind, i.status, i.exitCode != null ? 'exit ' + i.exitCode : '', i.text,
      ...((i.children ?? []).map(c => [c.id, c.name, c.status].join(' ')))].filter(Boolean).join(' · ')).join('\n').slice(-12000)
}

// Coalesce adjacent text deltas only. Flush before a tool, decision or turn
// boundary so the order on screen matches the wire.
export function attachAcpEvents(deps: AcpEventsDeps): () => void {
  deps = { ...deps, terminals: deps.terminals ?? terminalUpdates() }
  let queued: AcpEvent | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const deliver = (event: AcpEvent) => {
    if (deps.handoff) deps.handoff.route(event.agent, () => applyAcpEvent(deps, event))
    else applyAcpEvent(deps, event)
  }
  const flush = () => {
    clearTimeout(timer)
    if (queued) deliver(queued)
    queued = undefined
  }
  const receive = (e: AcpEvent) => {
    if (e.kind === 'window') {
      flush()
      if (e.workspace) deps.handoff?.boundary(e.workspace, !!e.closing)
      return
    }
    const update = record(e.params?.update)
    if (e.kind !== 'update' || !['agent_message_chunk', 'agent_thought_chunk'].includes(str(update.sessionUpdate))) {
      flush()
      deliver(e)
      return
    }
    const prev = record(queued?.params?.update)
    if (queued && e.agent === queued.agent && e.connection === queued.connection && update.sessionUpdate === prev.sessionUpdate && update.messageId === prev.messageId) {
      const text = str(record(prev.content).text) + str(record(update.content).text)
      queued = { ...e, params: { update: { ...update, content: { text: boundedMessage(text) } } } }
      return
    }
    flush()
    queued = e
    timer = setTimeout(flush, 40)
  }
  const off = deps.subscribe ? deps.subscribe(receive) : onAcpEvent(receive, deps.handoff?.listening)
  return () => { off(); flush() }
}
