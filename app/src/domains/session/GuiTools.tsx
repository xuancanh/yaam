import { useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { gitStatus } from '../../core/native'

/** Folder and Git summary above a GUI conversation. Refreshes between turns. */
export function GuiTools({ agent }: { agent: Agent }) {
  const [repo, setRepo] = useState('')
  const busy = !!agent.acpLive?.busy
  useEffect(() => {
    if (!agent.cwd || busy) return
    let live = true
    void gitStatus(agent.cwd).then(status => {
      if (live) setRepo((status.branch || 'detached') + (status.files.length ? ' · ' + status.files.length + ' changed' : ''))
    }).catch(() => { if (live) setRepo('') })
    return () => { live = false }
  }, [agent.cwd, busy])
  return <div className="mono" title={agent.cwd} style={{ padding: '6px 14px', borderBottom: '1px solid var(--line)', fontSize: 11.5,
    color: 'var(--mut)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
    {agent.worktree ? 'worktree · ' : ''}{repo ? repo + ' · ' : ''}{agent.cwd}
  </div>
}
