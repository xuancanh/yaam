import type { AppState, Workspace, WorkspaceData, Agent } from '../../core/types'
import type { WindowRole } from '../../core/window-role'
import { terminalUpdates, type TerminalHandoff } from '../../domains/session/acp-terminal'
import { MASTER_GREETING } from '../../core/data'
import { applyScoped, emptyScoped } from '../../domains/workspace/state'

export interface WorkspaceHandoff {
  workspace: Workspace
  data: WorkspaceData
  agents: Agent[]
  terminals?: TerminalHandoff
}

export function captureWorkspace(s: AppState, id: string): WorkspaceHandoff | undefined {
  const workspace = s.workspaces.find(w => w.id === id)
  if (!workspace || !s.detachedWorkspaces?.includes(id)) return
  return { workspace, data: s.workspaceData[id] ?? emptyScoped(MASTER_GREETING), agents: s.agents.filter(a => a.workspaceId === id) }
}

// The on-disk copy can predate the workspace itself. Live state never passes
// through hydration, which quite deliberately clears process handles.
export function receiveWorkspace(s: AppState, snapshot: WorkspaceHandoff): AppState {
  const { workspace, data, agents } = snapshot
  // Session files and the main partition commit independently. If a session
  // reached disk first, hydration put it in the default workspace. Replace
  // that stale copy by ID too, or selectors keep reading the idle duplicate.
  const incoming = agents.filter(a => a.workspaceId === workspace.id)
  const ids = new Set(incoming.map(a => a.id))
  const workspaceData = { ...s.workspaceData }
  delete workspaceData[workspace.id]
  return applyScoped({
    ...s, workspaceData, satelliteReady: true, activeWorkspace: workspace.id, view: 'workspace',
    workspaces: [...s.workspaces.filter(w => w.id !== workspace.id), workspace],
    agents: [...s.agents.filter(a => a.workspaceId !== workspace.id && !ids.has(a.id)), ...incoming],
  }, data)
}

// Native sends the same ordered boundary to both webviews. Only the incoming
// owner defers events between this marker and arrival of the targeted snapshot.
// Include unknown session IDs: the sending window may just have launched one.
export function createWindowHandoff(role: WindowRole, state: () => AppState) {
  const away = new Set<string>()
  const waiting = new Map<string, Array<() => void>>()
  let listening!: () => void
  const ready = new Promise<void>(resolve => { listening = resolve })
  const satellite = role.kind === 'workspace' ? role.workspaceId : undefined
  if (satellite) away.add(satellite)
  return {
    ready, listening, terminals: terminalUpdates(),
    outgoing: (_workspace: string) => {},
    boundary(id: string, closing: boolean) {
      if (satellite ? satellite !== id : !state().detachedWorkspaces?.includes(id)) return
      if (closing === !!satellite) {
        away.add(id)
        this.outgoing(id)
      } else {
        waiting.set(id, [])
      }
    },
    receive(id: string) {
      const callbacks = waiting.get(id)
      waiting.delete(id)
      away.delete(id)
      for (const callback of callbacks ?? []) callback()
    },
    route(agentId: string, deliver: () => void) {
      const agent = state().agents.find(a => a.id === agentId)
      const ws = agent?.workspaceId
      if (satellite && ws && ws !== satellite) return
      if (waiting.size) {
        for (const [id, queue] of waiting) {
          if (!ws || ws === id) queue.push(() => {
            if (state().agents.some(a => a.id === agentId && a.workspaceId === id)) deliver()
          })
        }
        if (!ws || waiting.has(ws)) return
      }
      if (ws && !away.has(ws)) deliver()
      else if (!ws && agent && !satellite) deliver()
    },
  }
}
export type WindowHandoff = ReturnType<typeof createWindowHandoff>
