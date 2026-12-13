// GUI threads that were connected when YAAM quit come back on the next
// launch: the agent restarts and reloads its conversation where it can.
// Stopping a thread (or its agent ending) clears the mark, so only threads
// the user left running return.
import type { AppState } from '../../core/types'
import { useAppStore } from '../../core/store'

export function threadsToRestore(s: Pick<AppState, 'agents' | 'settings' | 'detachedWorkspaces'>): string[] {
  if (s.settings.guiRestore === false) return []
  const detached = new Set(s.detachedWorkspaces ?? [])
  return s.agents
    .filter(a => a.acp && a.acpWasOpen && !a.archived && !a.guiDraft && !a.machine && a.status !== 'running' && !detached.has(a.workspaceId ?? ''))
    .slice(0, 12)
    .map(a => a.id)
}

/** Once boot finishes, resume the threads that were open at quit. */
export function restoreThreadsOnBoot(resume: (id: string) => void): () => void {
  let done = false
  const run = (s: AppState) => {
    if (done || s.bootStatus !== 'ready') return
    done = true
    for (const id of threadsToRestore(s)) resume(id)
  }
  run(useAppStore.getState())
  const off = useAppStore.subscribe(s => { run(s); if (done) off() })
  return off
}
