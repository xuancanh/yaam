import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { gitStatus } from '../../core/native'

/** Folder and Git summary above a GUI conversation. Refreshes between turns;
 * the change count opens the review panel. */
export function GuiTools({ agent, changesOpen, toggleChanges }: { agent: Agent; changesOpen?: boolean; toggleChanges?: () => void }) {
  const [repo, setRepo] = useState<{ branch: string; changed: number }>()
  const busy = !!agent.acpLive?.busy
  useEffect(() => {
    if (!agent.cwd || busy) return
    let live = true
    void gitStatus(agent.cwd).then(status => {
      if (live) setRepo({ branch: status.branch || 'detached', changed: status.files.length })
    }).catch(() => { if (live) setRepo(undefined) })
    return () => { live = false }
  }, [agent.cwd, busy])
  return <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 14px', borderBottom: '1px solid var(--line)', fontSize: 11.5, color: 'var(--mut)', minWidth: 0 }}>
    <span title={agent.cwd} style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
      {agent.worktree ? 'worktree · ' : ''}{repo ? repo.branch + ' · ' : ''}{agent.cwd}
    </span>
    {!!repo?.changed && toggleChanges && <button className="open-btn" aria-pressed={changesOpen} onClick={toggleChanges}
      title={changesOpen ? 'Hide changes' : 'Review the changes in this folder'}
      style={{ flex: 'none', padding: '2px 9px', fontSize: 11.5, color: changesOpen ? 'var(--accent)' : 'var(--amber)' }}>
      {repo.changed} changed
    </button>}
  </div>
}
