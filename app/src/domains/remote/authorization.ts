import type { AppState } from '../../core/types'
import type { RemoteCommand } from '../../core/native'

/** Canonical authorization roots represented in the active phone snapshot. */
export function remoteFileRoots(s: AppState): string[] {
  const roots = s.agents
    .filter(a => !a.archived && (a.workspaceId ?? s.activeWorkspace) === s.activeWorkspace)
    .map(a => a.worktree?.workdir ?? a.cwd)
    .filter((p): p is string => !!p?.startsWith('/'))
    .map(p => p.replace(/\/+$/, ''))
  return [...new Set(roots)].sort((a, b) => b.length - a.length)
}

/** Return the active root that lexically contains `path`; native reads still
 *  receive this root so Rust performs the canonical/symlink-safe check. */
export function authorizedRemoteRoot(s: AppState, path: string): string | undefined {
  if (!path.startsWith('/')) return undefined
  return remoteFileRoots(s).find(root => path === root || path.startsWith(`${root}/`))
}

/** Paired devices may only act on entities represented in the active snapshot. */
export function remoteCommandAllowed(s: AppState, command: RemoteCommand): boolean {
  if (command.kind.startsWith('rpc_')) return true // each RPC authorizes its payload separately
  if (command.kind === 'master_send') return true
  const agents = s.agents.filter(a => !a.archived && (a.workspaceId ?? s.activeWorkspace) === s.activeWorkspace)
  const agent = agents.find(a => a.id === command.id)
  const task = s.tasks.find(t => t.id === command.id && !t.archived)
  switch (command.kind) {
    case 'workspace_switch':
      // any existing workspace — a detached one is RECLAIMED by the switch
      // action (its satellite closes first), never driven by two windows
      if (!(s.workspaces ?? []).some(w => w.id === command.id)) return false
      if (!command.agent_id) return true
      // A notification confirms one transition. Reject a late tap if the desktop
      // switched again or a window would close without the warning on the phone.
      if (s.activeWorkspace !== command.text || (!command.ok && (s.detachedWorkspaces ?? []).includes(command.id))) return false
      return s.agents.some(a => a.id === command.agent_id && a.acp && !a.archived &&
        (a.workspaceId ?? s.activeWorkspace) === command.id)
    case 'chat_new':
      return (s.durableAgents ?? []).some(d => d.id === command.id && !d.archived)
    case 'chat_send':
      return agent?.kind === 'chat'
    case 'task_chat':
    case 'task_start':
      return !!task
    // releasing a view only drops a desktop-side listener or refits a pane:
    // always allowed, so an archived or deleted session's leftovers go away
    case 'session_unwatch':
    case 'session_blur':
      return true
    case 'session_watch':
      return !!agent && agent.kind !== 'chat'
    case 'session_input':
    case 'session_key':
    case 'session_scroll':
    case 'session_click':
    case 'session_focus':
    case 'session_stop':
    case 'session_resume':
    case 'prompt_answer':
    case 'prompt_approve':
    case 'prompt_deny':
      return !!agent && agent.kind !== 'chat' && !agent.acp
    case 'approve_master':
      return s.pendingToolApprovals.some(p => p.id === command.id)
    case 'approve_chat': {
      const chat = agents.find(a => a.id === command.agent_id && a.kind === 'chat')
      return !!chat?.chatLog?.some(m => m.id === command.id && m.approval === 'pending')
    }
    case 'chat_reply': {
      // quick-reply chip: only text the assistant actually proposed on that message
      const chat = agents.find(a => a.id === command.agent_id && a.kind === 'chat')
      return !!chat?.chatLog?.some(m => m.id === command.id && m.suggestions?.includes(command.text))
    }
    case 'chat_rate': {
      const chat = agents.find(a => a.id === command.agent_id && a.kind === 'chat')
      return !!chat?.chatLog?.some(m => m.id === command.id && m.role === 'assistant')
    }
    default:
      return false
  }
}
