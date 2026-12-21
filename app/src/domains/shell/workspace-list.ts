import { useConductorSelector, shallowEqualIgnoringOutput } from '../../store'
import { rollupByWorkspace } from '../session/attention-rollup'

/** Workspaces this window can switch to, and what waits in each. */
export function useWorkspaces() {
  const s = useConductorSelector(x => ({ workspaces: x.workspaces, activeWorkspace: x.activeWorkspace, agents: x.agents, detachedWorkspaces: x.detachedWorkspaces, archivedCount: x.archivedWorkspaces?.length ?? 0 }), shallowEqualIgnoringOutput)
  const rollup = rollupByWorkspace(s)
  // Detached workspaces live in their own window: not switchable from here.
  const detached = s.detachedWorkspaces ?? []
  const visible = s.workspaces.filter(w => !detached.includes(w.id))
  // What waits in OTHER workspaces: the active one already flashes its tabs.
  const elsewhere = { blocked: 0, unseen: 0 }
  for (const [id, r] of rollup) if (id !== s.activeWorkspace && !detached.includes(id)) { elsewhere.blocked += r.blocked; elsewhere.unseen += r.unseen }
  const countFor = (id: string) => s.agents.filter(a => !a.archived && (a.workspaceId ?? s.activeWorkspace) === id).length
  return { ...s, rollup, visible, elsewhere, countFor, active: s.workspaces.find(w => w.id === s.activeWorkspace) }
}

