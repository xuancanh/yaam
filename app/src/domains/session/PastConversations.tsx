import { useEffect, useMemo, useRef, useState } from 'react'
import type { Agent } from '../../core/types'
import { acpListSessions, type PastSession } from '../../core/native'
import { useActions } from '../../store'
import { Icon } from '../../components/ui'
import { ago } from './time-ago'

const sameDir = (a?: string, b?: string) => !!a && !!b && a.replace(/\/+$/, '') === b.replace(/\/+$/, '')

/** The agent's past conversations; choosing one continues it in this thread. */
export function PastConversations({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const { resumeConversation } = useActions()
  const [rows, setRows] = useState<PastSession[]>()
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [here, setHere] = useState(true)
  const [archived, setArchived] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus()
    let live = true
    acpListSessions(agent.id, agent.cwd).then(r => { if (live) setRows(r) }, e => { if (live) setError(String(e).replace(/^Error: /, '')) })
    return () => { live = false }
  }, [agent.id, agent.cwd])
  const shown = useMemo(() => (rows ?? [])
    .filter(r => archived || !r.archived)
    .filter(r => !here || !r.cwd || sameDir(r.cwd, agent.cwd))
    .filter(r => !query.trim() || r.title.toLowerCase().includes(query.trim().toLowerCase())), [rows, here, archived, query, agent.cwd])
  return <div role="dialog" aria-label="Past conversations" onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
    style={{ position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', width: 'min(560px, calc(100% - 32px))', maxHeight: '70%', zIndex: 6,
      display: 'flex', flexDirection: 'column', background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 12, boxShadow: 'var(--shadow-float)' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>
      <input ref={input} aria-label="Search past conversations" placeholder={'Search ' + agent.name + ' conversations'} value={query} onChange={e => setQuery(e.target.value)}
        style={{ flex: 1, fontSize: 13, background: 'transparent', border: 'none', outline: 'none', color: 'var(--text)' }} />
      <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--mut)', cursor: 'pointer' }}>
        <input type="checkbox" checked={here} onChange={e => setHere(e.target.checked)} /> This folder
      </label>
      {rows?.some(r => r.archived) && <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11.5, color: 'var(--mut)', cursor: 'pointer' }}>
        <input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} /> Archived
      </label>}
      <button className="icon-btn" aria-label="Close" onClick={onClose} style={{ width: 24, height: 24, borderRadius: 6 }}>
        <Icon size={11} stroke={2} paths={['M6 6l12 12', 'M18 6L6 18']} />
      </button>
    </div>
    <div style={{ overflow: 'auto', padding: 6 }}>
      {error && <div style={{ padding: 10, fontSize: 12.5, color: 'var(--red-soft)' }}>{error}</div>}
      {!error && !rows && <div style={{ padding: 10, fontSize: 12.5, color: 'var(--dim)' }}>Loading…</div>}
      {rows && !shown.length && <div style={{ padding: 10, fontSize: 12.5, color: 'var(--dim)' }}>{rows.length ? 'No match.' : 'No past conversations.'}</div>}
      {shown.map(r => {
        const current = r.id === agent.cliSessionId
        return <button key={r.id} className="palette-item" disabled={current} onClick={() => { onClose(); void resumeConversation(agent.id, r.id) }}
          style={{ width: '100%', display: 'grid', gridTemplateColumns: '1fr auto', gap: 2, textAlign: 'left', padding: '8px 10px', borderRadius: 8, border: 'none',
            background: 'transparent', cursor: current ? 'default' : 'pointer', color: 'var(--text)' }}>
          <span style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.title}
            {r.worktree && <span className="gui-badge" style={{ marginLeft: 6 }} title="Ran in a git worktree the agent made">worktree</span>}
            {r.archived && <span className="gui-badge" style={{ marginLeft: 6 }}>archived</span>}</span>
          <span style={{ fontSize: 11, color: 'var(--dim)' }}>{current ? 'current' : ago(r.updatedAt)}</span>
          {!here && r.cwd && !sameDir(r.cwd, agent.cwd) && <span className="mono" style={{ gridColumn: '1 / -1', fontSize: 10.5, color: 'var(--dim)' }}>{r.cwd}</span>}
        </button>
      })}
    </div>
  </div>
}
