import type { Agent } from '../../core/types'

// A conversation fork shares its parent's files but does not own its worktree.
// The same also applies to a terminal opened in one of the checkout's subfolders.
export function worktreeBusy(agents: Agent[], root: string) {
  const dir = root.replace(/\/+$/, '')
  const live = agents.find(a => !a.machine && (a.status === 'running' || a.status === 'needs') &&
    (a.worktree?.root === root || a.cwd === dir || a.cwd?.startsWith(dir + '/')))
  return live ? 'Please stop session “' + live.name + '” before removing this worktree.' : ''
}
