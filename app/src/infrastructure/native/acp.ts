// Native bridge for ACP (Agent Client Protocol) sessions: the Rust peer
// spawns the agent over stdio, runs the handshake, and forwards protocol
// traffic as `acp-event`s. Browser build: no-ops.
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { GuiMcpServer } from '../../domains/session/gui-mcp'
import type { GuiPromptContext } from '../../core/types'
import { isTauri } from './base'

/** One forwarded protocol event for a session. */
export interface AcpEvent {
  connection?: string
  agent: string
  draftLength?: number
  hadContext?: boolean
  retainPermissions?: boolean
  protocol?: string
  workspace?: string
  closing?: boolean
  kind: 'window' | 'ready' | 'activity' | 'steered' | 'cancelling' | 'written' | 'prompt' | 'answered' | 'update' | 'permission' | 'question' | 'response' | 'error' | 'config' | 'warning'
  source?: string
  option?: string
  images?: boolean
  steering?: boolean
  /** A resumed conversation's earlier turns, sent before `ready`. */
  replay?: boolean
  mcp?: string[]
  resumed?: boolean
  canResume?: boolean
  /** answered: the agent settled the request itself (Codex serverRequest/resolved) */
  resolved?: boolean
  text?: string
  optionId?: string
  sessionId?: string
  requestId?: unknown
  id?: number
  params?: Record<string, unknown>
  result?: Record<string, unknown> | null
  error?: Record<string, unknown> | null
  stage?: string
}

export async function guiInstalled(executable: string, shell: string): Promise<boolean> {
  return invoke('gui_installed', { executable, shell })
}

/** npm-install a known ACP adapter in the login shell. Rust holds the allowlist. */
export async function guiInstall(executable: string, shell: string): Promise<void> {
  await invoke('gui_install', { executable, shell })
}

/** Spawn an ACP agent for a session and run the handshake. */
export async function acpStart(agent: string, command: string, cwd: string, shell?: string, options?: { connection: string; resume?: string; history?: boolean; codex?: boolean; mcpServers?: GuiMcpServer[]; approval?: 'safe' | 'edits' | 'full'; remote?: boolean; persist?: boolean; suggestions?: boolean }): Promise<void> {
  if (!isTauri) throw new Error('ACP sessions require the desktop app')
  await invoke('acp_start', { agent, command, cwd, shell: shell || null, ...options })
}

/** End the hosts of GUI threads that will not reattach (see acp_host.rs). */
export async function acpHostsPrune(keep: string[]): Promise<string[]> {
  if (!isTauri) return []
  return invoke<string[]>('acp_hosts_prune', { keep }).catch(() => [])
}

export async function acpModel(agent: string, option: string, model: string, boolean?: boolean): Promise<void> {
  await invoke('acp_model', { agent, option, model, boolean })
}

/** Send one prompt turn (updates stream back as events). */
export async function acpPrompt(agent: string, text: string, context?: GuiPromptContext): Promise<void> {
  if (!isTauri) throw new Error('ACP requires the desktop app')
  await invoke('acp_prompt', { agent, text, context })
}

export async function acpSteer(agent: string, expectedTurn: number, text: string, context?: GuiPromptContext): Promise<void> {
  await invoke('acp_steer', { agent, expectedTurn, text, context })
}

/** Cancel the in-flight turn. */
export async function acpCancel(agent: string, expectedTurn?: number): Promise<void> {
  if (!isTauri) return
  await invoke('acp_cancel', { agent, expectedTurn })
}

// The backend atomically checks the live peer and outstanding cancellation.
// Never use a session-only stop for a confirmation that can outlive a turn.
export async function endCancellingAgent(agent: string, connection: string, cancellingTurn: number): Promise<void> {
  await invoke('acp_stop', { agent, connection, cancellingTurn })
}

/** Answer a pending permission request; omit optionId to respond cancelled. */
export async function acpRespondPermission(agent: string, requestId: unknown, optionId?: string): Promise<void> {
  if (!isTauri) return
  await invoke('acp_respond_permission', { agent, requestId, optionId: optionId ?? null })
}

/** Kill the agent process and forget the session. */
export async function acpStop(agent: string, connection?: string): Promise<void> {
  if (!isTauri) return
  await invoke('acp_stop', { agent, connection }).catch(() => {})
}

/** Subscribe to forwarded protocol events; returns an unsubscribe function. */
export function onAcpEvent(cb: (e: AcpEvent) => void, listening?: () => void): () => void {
  if (!isTauri) return () => {}
  let alive = true
  let unlisten = () => {}
  listen<AcpEvent>('acp-event', e => cb(e.payload)).then(fn => {
    if (alive) { unlisten = fn; listening?.() }
    else fn()
  })
  return () => { alive = false; unlisten() }
}

/** Stop one background task the agent reported. */
export async function acpTaskStop(agent: string, task: string): Promise<void> {
  await invoke('acp_task_stop', { agent, task })
}

/** Answer a question the agent asked; null declines. */
export async function acpAnswerQuestion(agent: string, request: number, answer: Record<string, unknown> | null): Promise<void> {
  await invoke('acp_answer_question', { agent, request, answer })
}

/** Drop the conversation from one earlier message on (files stay as they are). */
export async function acpRewind(agent: string, target: string): Promise<void> {
  await invoke('acp_rewind', { agent, target })
}

export interface PastSession { id: string; title: string; updatedAt?: string | number | null; cwd?: string; worktree?: boolean; archived?: boolean }

/** Past conversations the running agent can resume, newest first. */
export async function acpListSessions(agent: string, cwd?: string): Promise<PastSession[]> {
  return await invoke<PastSession[]>('acp_list_sessions', { agent, cwd: cwd ?? null })
}

/** Pause, resume or clear a Codex thread's goal. */
export async function acpGoal(agent: string, action: 'pause' | 'resume' | 'clear'): Promise<void> {
  await invoke('acp_goal', { agent, action })
}

/** A subagent's earlier conversation as session updates (Codex child threads).
 *  ACP children have none to read: their live feed is all there is. */
export async function acpChildHistory(agent: string, child: string): Promise<unknown[]> {
  return await invoke<unknown[]>('acp_child_history', { agent, child })
}

/** Stop one subagent: ACP session/cancel on the child, Codex turn/interrupt on its thread. */
export async function acpChildStop(agent: string, child: string): Promise<void> {
  await invoke('acp_child_stop', { agent, child })
}

/** Stop one background item the agent listed (ACP v2 terminal/cancel, tool_call/cancel). */
export async function acpBackgroundStop(agent: string, target: { toolCallId?: string; terminalId?: string; sessionId?: string }): Promise<void> {
  await invoke('acp_background_stop', { agent, ...target })
}

/** Fork the conversation; resolves to the new session (or Codex thread) id. */
export async function acpFork(agent: string): Promise<string> {
  return await invoke<string>('acp_fork', { agent })
}

/** Tell the agent the thread's new name, so its own session list matches. */
export async function acpSetTitle(agent: string, title: string): Promise<void> {
  await invoke('acp_set_title', { agent, title })
}
