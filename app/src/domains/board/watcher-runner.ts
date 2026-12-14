// Per-task watcher LLM loop: a "mini Master" that owns one kanban task — moves
// it across columns, steers/spawns its one-shot worker sessions, and chats with
// the user in the task thread. Extracted from the provider; operates on the
// stable refs/callbacks in `ctx`.
import type { MutableRefObject } from 'react'
import type { Agent, AppState, BoardCol, EventType, NotifKind, TaskChatMsg } from '../../core/types'
import type { ApiMessage } from '../../master'
import { buildMonitorCfg, hasCreds } from '../../master'
import { callApiStream } from '../../llm/client'
import type { ApiResponse, LlmConfig } from '../../llm/client'
import { runWatcherTurn } from './watcher'
import type { WatcherExec } from './watcher'
import { enqueueWatcherNote } from './watcher-notes'
import { isAltScreen, readScreen } from '../../core/terminals'
import { sendLineToSession } from '../session/command'
import { findTaskInState, updateLocatedTask } from './task-state'
import type { AbortRegistry } from '../../core/abort-registry'
import { isAbortError } from '../../core/abort-registry'
import { mkId } from '../../shared/id'
import { formatHits, memoryDigest, searchMemory, wsMemory } from '../master/assistant-memory'
import { calibrationNote, recordDecision } from '../master/harness-stats'
import { createTaskActivity, withActivityTargets } from '../activity/history'
import { untrustedBlock } from '../../llm/untrusted'

/** Total one-shot sessions a watcher may spawn for one task before it must
 *  stop and ask the user. The concurrent cap (3) doesn't bound SEQUENTIAL
 *  respawns — a watcher that keeps misjudging exits would otherwise burn money
 *  in a respawn loop. Runtime-only by design: an app restart resets the count,
 *  which is acceptable since the cap's job is to stop a hot loop, not to keep
 *  a permanent ledger. Reset rule: a user reply in the task thread (a
 *  `[user message]` note) zeroes the count — that reply IS the explicit
 *  approval for further attempts. */
export const TASK_SPAWN_BUDGET = 5

/** Per-task spawn-budget state: sessions spawned so far + whether the user was
 *  already told the budget is exhausted (so repeat refusals don't spam). */
export interface SpawnBudget {
  used: number
  notified: boolean
}

export interface WatcherCtx {
  stateRef: MutableRefObject<AppState>
  dispatch: (f: (s: AppState) => AppState) => void
  histories: Map<string, ApiMessage[]>
  busy: Set<string>
  queue: Map<string, string[]>
  /** per-task spawn counts enforcing TASK_SPAWN_BUDGET (runtime-only) */
  spawns: Map<string, SpawnBudget>
  /** per-task cancellation — aborted when the task is deleted */
  aborts: AbortRegistry
  taskSessions: MutableRefObject<Map<string, { taskId: string; workspaceId: string }>>
  applyAgentStatus: (sid: string, task?: string, summary?: string, nextAction?: string, actionNeeded?: string) => void
  pushTaskChat: (taskId: string, role: TaskChatMsg['role'], text: string) => void
  logEvent: (type: EventType, agentId: string | null, text: string) => void
  notify: (kind: NotifKind, title: string, detail: string, agentId: string | null) => void
  fireAddonHook: (hook: 'onTaskMoved', event: Record<string, unknown>) => void
  spawnTaskSession: (taskId: string, extra?: string) => string | null
}

/** Stream the watcher's in-flight reply into `taskStreams[taskId]` so the task
 *  chat shows text as it is generated (like the main chat pane), throttled so
 *  token-rate deltas don't flood the store. Returns the transport for
 *  runWatcherTurn plus a `clear` for when the turn settles. */
export function makeStreamingCall(ctx: Pick<WatcherCtx, 'dispatch'>, taskId: string) {
  let buf = ''
  let lastPush = 0
  let trailer: ReturnType<typeof setTimeout> | null = null
  const set = (text: string | null) =>
    ctx.dispatch(s => {
      const cur = s.taskStreams ?? {}
      if (text === null) {
        if (!(taskId in cur)) return s
        const { [taskId]: _drop, ...rest } = cur
        return { ...s, taskStreams: rest }
      }
      return { ...s, taskStreams: { ...cur, [taskId]: text } }
    })
  const flush = () => { lastPush = Date.now(); set(buf) }
  const call = (cfg: LlmConfig, system: string, messages: ApiMessage[], tools: unknown[], signal?: AbortSignal): Promise<ApiResponse> => {
    if (trailer) {
      clearTimeout(trailer)
      trailer = null
    }
    buf = '' // each round streams a fresh assistant turn
    return callApiStream(cfg, system, messages, tools, (text, channel) => {
      if (channel === 'thinking') return
      buf += text
      if (Date.now() - lastPush >= 80) flush()
      else if (!trailer) trailer = setTimeout(() => { trailer = null; flush() }, 90)
    }, signal)
  }
  return { call, clear: () => { if (trailer) clearTimeout(trailer); trailer = null; set(null) } }
}

/** Serialize watcher turns per task; each turn re-reads task/session state. */
export async function runWatcherLoop(ctx: WatcherCtx, taskId: string, note: string) {
  const st = ctx.stateRef.current.settings
  const isUserMessage = note.startsWith('[user message]') || note.startsWith('[review]')
  // a reply in the task thread is explicit approval for more attempts —
  // reset the spawn budget (see TASK_SPAWN_BUDGET)
  if (note.startsWith('[user message]')) ctx.spawns.delete(taskId)
  if (!(st.masterEnabled && hasCreds(st))) {
    // never go silent on a human: say WHY there is no reply
    if (isUserMessage && findTaskInState(ctx.stateRef.current, taskId)) {
      ctx.pushTaskChat(taskId, 'system',
        'The watcher cannot reply — enable the Master Brain and set credentials in Settings → Master Brain.')
    }
    return
  }
  if (!findTaskInState(ctx.stateRef.current, taskId)) return
  if (ctx.busy.has(taskId)) {
    // collapse redundant progress notes; keep discrete events (see watcher-notes)
    ctx.queue.set(taskId, enqueueWatcherNote(ctx.queue.get(taskId) ?? [], note))
    return
  }
  ctx.busy.add(taskId)
  const runSignal = ctx.aborts.signal(taskId)
  try {
    let pending: string[] = [note]
    while (pending.length) {
      const current = pending.join('\n\n')
      pending = []
      // Re-read the task after every tool call so watcher decisions see current state.
      const getTask = () => findTaskInState(ctx.stateRef.current, taskId)?.task
      // Every session ever attached to this task (committed state + fast launch bindings), spawn order.
      const getAgents = () => {
        const t = getTask()
        const bound = Array.from(ctx.taskSessions.current.entries())
          .filter(([, binding]) => binding.taskId === taskId)
          .map(([sid]) => sid)
        const ids = [...new Set([...(t?.agentIds ?? []), ...(t?.agentId ? [t.agentId] : []), ...bound])]
        return ids
          .map(sid => ctx.stateRef.current.agents.find(a => a.id === sid))
          .filter((a): a is Agent => !!a)
      }
      // Primary target for steering: the most recent live session, else the most recent.
      const primaryAgent = () => {
        const all = getAgents()
        return all.filter(a => a.status === 'running' || a.status === 'needs').pop() ?? all[all.length - 1]
      }
      if (!getTask()) break
      let history = ctx.histories.get(taskId)
      if (!history) {
        history = []
        ctx.histories.set(taskId, history)
      }
      const exec: WatcherExec = {
        moveTask: col => {
          const valid: BoardCol[] = ['backlog', 'progress', 'review', 'done', 'failed']
          if (!valid.includes(col as BoardCol)) return `invalid column "${col}"`
          const t = getTask()
          if (!t) return 'task no longer exists'
          if (t.col === col) return `already in ${col}`
          const event = createTaskActivity(ctx.stateRef.current, taskId, {
            category: 'lifecycle', actor: 'watcher', kind: 'move', text: `Watcher moved ${t.col} → ${col}`,
          }, t.agentId ?? undefined)
          ctx.dispatch(s2 => withActivityTargets(
            updateLocatedTask(s2, taskId, x => ({ ...x, col: col as BoardCol })),
            event,
            { taskId, sessionId: t.agentId ?? undefined },
          ))
          ctx.pushTaskChat(taskId, 'system', `Watcher moved the task to ${col}`)
          ctx.fireAddonHook('onTaskMoved', { taskId, title: t.title, col, from: t.col })
          ctx.logEvent(col === 'failed' ? 'escalate' : 'edit', t.agentId, `Watcher moved “${t.title.slice(0, 40)}” to ${col}`)
          if (col === 'review') ctx.notify('done', 'Ready for review', t.title.slice(0, 60), t.agentId)
          if (col === 'done') ctx.notify('done', 'Task done', t.title.slice(0, 60), t.agentId)
          if (col === 'failed') ctx.notify('escalate', 'Task failed', t.title.slice(0, 60), t.agentId)
          return `moved to ${col}`
        },
        updateNote: (n, next) => {
          const a = primaryAgent()
          const event = createTaskActivity(ctx.stateRef.current, taskId, {
            category: 'work', actor: 'watcher', kind: 'progress', text: n.slice(0, 140),
          }, a?.id)
          ctx.dispatch(s2 => withActivityTargets(
            updateLocatedTask(s2, taskId, x => ({ ...x, watcherNote: n.slice(0, 140), watcherNext: next.slice(0, 140) || undefined })),
            event,
            { taskId, sessionId: a?.id, coalesce: true },
          ))
          // mirror onto the live worker's status card — the watcher IS its
          // monitor. When the task is not waiting on the user, a fresh note is
          // authoritative: clear any stale action_needed instead of keeping it
          // forever (nothing else manages that field for task sessions).
          const t = getTask()
          if (a && t && (a.status === 'running' || a.status === 'needs')) {
            ctx.applyAgentStatus(a.id, t.title.slice(0, 60), n.slice(0, 140), next.slice(0, 140), t.awaitingUser ? undefined : '')
          }
          return 'note updated'
        },
        sendToSession: (text, session) => {
          const live = getAgents().filter(a => a.status === 'running' || a.status === 'needs')
          const a = session
            ? live.find(x => x.name === session || x.id === session)
            : live[live.length - 1]
          if (!a) return session ? `no live session named "${session}"` : 'no live session attached to this task'
          sendLineToSession(a.id, text)
          const event = createTaskActivity(ctx.stateRef.current, taskId, {
            category: 'action', actor: 'watcher', kind: 'send',
            text: `Watcher instructed ${a.name}`, detail: text.slice(0, 300),
          }, a.id)
          ctx.dispatch(s2 => withActivityTargets(s2, event, { taskId, sessionId: a.id }))
          ctx.pushTaskChat(taskId, 'system', `Watcher → ${a.name}: ${text.slice(0, 120)}`)
          return `sent to "${a.name}"`
        },
        askUser: q => {
          const t = getTask()
          ctx.pushTaskChat(taskId, 'watcher', q)
          ctx.dispatch(s2 => updateLocatedTask(s2, taskId, x => ({ ...x, awaitingUser: true })))
          // mirror the ask onto the live worker's card so the Runs rail and
          // remote show WHAT is needed, not just that something is
          const a = primaryAgent()
          if (a && (a.status === 'running' || a.status === 'needs')) {
            ctx.applyAgentStatus(a.id, undefined, undefined, 'Continue after the user answers', q.slice(0, 140))
          }
          ctx.notify('escalate', `Task “${(t?.title ?? '').slice(0, 40)}” needs you`, q.slice(0, 90), t?.agentId ?? null)
          return 'asked — the user will reply in the task chat'
        },
        checkSession: () => {
          const all = getAgents().slice(-4)
          if (!all.length) return 'no session is attached to this task — spawn one with spawn_session if work is needed'
          return all.map(a => {
            const alive = a.status === 'running' || a.status === 'needs'
            const screen = isAltScreen(a.id) ? readScreen(a.id) : (a.log ?? []).slice(-20).map(l => l.x)
            const tail = screen.filter(l => l.trim()).slice(-12).join('\n')
            return [
              `session "${a.name}" · status: ${a.status} — process ${alive ? 'STILL RUNNING (not finished)' : 'exited'}`,
              a.ephemeral ? 'kind: one-shot — it exits by itself when done; while running it prints little or nothing' : 'kind: interactive',
              a.launchedAt ? `runtime: ${Math.round((Date.now() - a.launchedAt) / 1000)}s` : '',
              a.summary ? `last summary: ${a.summary}` : '',
              `latest output:\n${tail ? untrustedBlock(tail, a.name) : '(no output yet)'}`,
            ].filter(Boolean).join('\n')
          }).join('\n\n---\n\n')
        },
        spawnSession: extra => {
          const t = getTask()
          if (!t) return 'task no longer exists'
          const live = getAgents().filter(a => a.status === 'running' || a.status === 'needs')
          if (live.length >= 3) return 'refused: 3 sessions are already running for this task — steer or stop one instead'
          const budget = ctx.spawns.get(taskId) ?? { used: 0, notified: false }
          if (budget.used >= TASK_SPAWN_BUDGET) {
            ctx.spawns.set(taskId, budget)
            if (!budget.notified) {
              budget.notified = true
              ctx.pushTaskChat(taskId, 'system',
                `Spawn budget exhausted — this task has already burned through ${TASK_SPAWN_BUDGET} one-shot sessions without converging, so the watcher will not spawn more on its own. ` +
                'Reply in this thread to reset the budget and explicitly approve further attempts.')
              ctx.logEvent('escalate', t.agentId ?? null, `Watcher spawn budget exhausted for “${t.title.slice(0, 40)}”`)
            }
            return `refused: spawn budget exhausted (${TASK_SPAWN_BUDGET} sessions already spawned for this task) — do NOT retry on your own; ` +
              'the user has been told in the task chat that further attempts need their explicit approval (a reply resets the budget)'
          }
          const sid = ctx.spawnTaskSession(taskId, extra || undefined)
          if (!sid) return 'failed to spawn (no enabled agent type, or the launch was rejected)'
          budget.used += 1
          ctx.spawns.set(taskId, budget)
          const name = ctx.stateRef.current.agents.find(a => a.id === sid)?.name ?? sid
          return `spawned one-shot session "${name}" — its output digests will come to you; it exits by itself when done`
        },
        suggestActions: list => {
          const t = getTask()
          if (!t) return 'task no longer exists'
          const suggestions = list.map(x => ({ id: mkId('sg'), label: x.label, send: x.send }))
          ctx.dispatch(s2 => {
            const next = updateLocatedTask(s2, taskId, x => ({
              ...x,
              chat: [...(x.chat ?? []), { id: mkId('tc'), role: 'watcher' as const, text: 'One-click options:', at: Date.now(), suggestions }],
            }))
            return {
              ...next,
              harnessLog: recordDecision(next.harnessLog, {
                role: 'watcher', kind: 'suggestion', taskId,
                text: suggestions.map(x => x.label).join(' · ').slice(0, 160),
              }),
            }
          })
          return `${suggestions.length} one-click option(s) shown in the task chat`
        },
        memoryLookup: query => {
          const state = ctx.stateRef.current
          return formatHits(searchMemory(wsMemory(state, findTaskInState(state, taskId)?.workspaceId), query))
        },
      }
      const stream = makeStreamingCall(ctx, taskId)
      try {
        const curState = ctx.stateRef.current
        const workspaceId = findTaskInState(curState, taskId)?.workspaceId
        const reply = await runWatcherTurn(buildMonitorCfg(st), getTask, getAgents, current, history, exec, runSignal, stream.call, {
          memoryDigest: memoryDigest(wsMemory(curState, workspaceId), ['preferences', 'patterns', 'corrections']),
          calibration: calibrationNote(curState.harnessLog, 'watcher'),
          custom: curState.settings.assistantPrompts?.watcher,
        })
        stream.clear()
        if (reply) {
          ctx.pushTaskChat(taskId, 'watcher', reply)
          const a = primaryAgent()
          const summary = reply.replace(/\s+/g, ' ').trim()
          const event = createTaskActivity(ctx.stateRef.current, taskId, {
            category: 'work', actor: 'watcher', kind: 'progress',
            text: summary.slice(0, 140),
            detail: reply.length > 140 ? reply.slice(0, 800) : undefined,
          }, a?.id)
          ctx.dispatch(s2 => withActivityTargets(s2, event, { taskId, sessionId: a?.id }))
        }
        else if (isUserMessage) {
          ctx.pushTaskChat(taskId, 'system', 'The watcher acted with tools but wrote no reply — ask again if you need details.')
        }
      } catch (e) {
        stream.clear()
        // the task was deleted mid-turn — stop quietly, don't report an error
        if (isAbortError(e) || runSignal.aborted) { pending = []; break }
        const msg = e instanceof Error ? e.message : String(e)
        ctx.logEvent('escalate', null, `Watcher error: ${msg}`)
        // surface the failure where the user is looking — a silent watcher
        // reads as "the chat is broken"
        ctx.pushTaskChat(taskId, 'system', `Watcher error: ${msg.slice(0, 300)}`)
      }
      pending = ctx.queue.get(taskId) ?? []
      ctx.queue.delete(taskId)
    }
  } finally {
    const released = ctx.aborts.clear(taskId, runSignal)
    if (released || !ctx.aborts.has(taskId)) ctx.busy.delete(taskId)
  }
}
