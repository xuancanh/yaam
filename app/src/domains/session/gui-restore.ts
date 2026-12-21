// GUI threads that were connected when YAAM quit come back on the next
// launch: the agent restarts and reloads its conversation where it can.
// Stopping a thread (or its agent ending) clears the mark, so only threads
// the user left running return.
import type { AppState } from '../../core/types'
import { useAppStore } from '../../core/store'
import { acpHostsPrune } from '../../infrastructure/native/acp'

export function threadsToRestore(s: Pick<AppState, 'agents' | 'settings' | 'detachedWorkspaces'>): string[] {
  if (s.settings.guiRestore === false) return []
  const detached = new Set(s.detachedWorkspaces ?? [])
  return s.agents
    .filter(a => a.acp && a.acpWasOpen && !a.archived && !a.guiDraft && !a.machine && a.status !== 'running' && !detached.has(a.workspaceId ?? ''))
    .slice(0, 12)
    .map(a => a.id)
}

/** Once boot finishes, resume the threads that were open at quit. Agents
 *  still running under a host (Keep GUI turns running) for any other thread
 *  are ended first, so nothing lingers. */
export function restoreThreadsOnBoot(resume: (id: string) => void, pruneHosts: (keep: string[]) => Promise<unknown> = acpHostsPrune): () => void {
  let done = false
  const run = (s: AppState) => {
    if (done || s.bootStatus !== 'ready') return
    done = true
    const ids = threadsToRestore(s)
    void pruneHosts(ids).finally(() => { for (const id of ids) resume(id) })
  }
  run(useAppStore.getState())
  const off = useAppStore.subscribe(s => { run(s); if (done) off() })
  return off
}
