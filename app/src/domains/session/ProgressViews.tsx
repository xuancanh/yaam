// Progress beside a session's name: a slim bar and a "3/7" count on its tab,
// and a bar with the active item on its Sidebar row. Only drawn when the
// session has something to show beyond its state (session-progress.ts).
import type { Agent } from '../../core/types'
import { progressCount, progressLine, useProgress } from './session-progress'

/** Inside a tab button (which must be position: relative): count + bottom bar. */
export function TabProgress({ agent }: { agent: Agent }) {
  const p = useProgress(agent)
  if (!p || (p.pct == null && !p.subagents)) return null
  const count = progressCount(p)
  return <>
    {count && <span className="mono tab-progress-count" title={progressLine(p)}>{count}</span>}
    {p.pct != null && (
      <span className="tab-progress" aria-hidden data-live={p.live || undefined}>
        <span style={{ width: `${Math.max(4, p.pct)}%` }} />
      </span>
    )}
  </>
}

/** A Sidebar row's progress line: bar, count, and what it is on now. */
export function RowProgress({ agent }: { agent: Agent }) {
  const p = useProgress(agent)
  if (!p) return null
  const count = progressCount(p) || (p.pct != null ? `${p.pct}%` : '')
  const now = p.active || p.step
  return (
    <div className="row-progress" title={progressLine(p)}>
      {p.pct != null && <span className="row-progress-bar" data-live={p.live || undefined}><span style={{ width: `${Math.max(4, p.pct)}%` }} /></span>}
      {count && <span className="mono" style={{ color: 'var(--text2)', flexShrink: 0 }}>{count}</span>}
      {now && <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: p.live ? 'var(--mut2)' : 'var(--dim)' }}>{now}</span>}
      {!!p.subagents && <span className="mono" style={{ color: '#C77DFF', flexShrink: 0, marginLeft: 'auto' }}>◈ {p.subagents}</span>}
    </div>
  )
}
