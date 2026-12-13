import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { gitStatus } from '../../core/native'

/** Branch and changed-file count for a GUI session's folder. Refreshes between turns. */
export function useRepoStatus(agent: Pick<Agent, 'cwd' | 'acpLive' | 'guiDraft' | 'machine'>) {
  const [repo, setRepo] = useState<{ cwd: string; branch: string; changed: number }>()
  const busy = !!agent.acpLive?.busy
  const cwd = agent.guiDraft || agent.machine ? undefined : agent.cwd
  useEffect(() => {
    if (!cwd || busy) return
    let live = true
    void gitStatus(cwd).then(status => {
      if (live) setRepo({ cwd, branch: status.branch || 'detached', changed: status.files.length })
    }).catch(() => { if (live) setRepo(undefined) })
    return () => { live = false }
  }, [cwd, busy])
  return repo?.cwd === cwd ? repo : undefined
}

/** "3 changed" in the pane header: opens the review panel. */
export function ChangedButton({ changed, open, onToggle }: { changed: number; open: boolean; onToggle: () => void }) {
  return <button className="open-btn" aria-pressed={open} onClick={e => { e.stopPropagation(); onToggle() }}
    title={open ? 'Hide changes' : 'Review the changes in this folder'}
    style={{ flex: 'none', padding: '3px 10px', fontSize: 11.5, borderRadius: 7, color: open ? 'var(--accent)' : 'var(--amber)' }}>
    {changed} changed
  </button>
}
