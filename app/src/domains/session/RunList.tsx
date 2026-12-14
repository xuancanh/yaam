// The run ledger on screen: a live status line for the pane header, the
// Tasks list in the Activity panel, and compact recent-run rows for the hover
// card and Control Center. Same view for terminal sessions and GUI threads.
import { useEffect, useState } from 'react'
import type React from 'react'
import type { Agent, SessionRun } from '../../core/types'
import { useConductorSelector } from '../../store'
import { Markdown } from '../../components/Markdown'
import { resolveTermPath } from '../../core/terminal-links'
import { flowFor, onFlow } from './session-flow'
import { requestOpenFile } from './open-file-bus'
import { RUN_STATUS, formatDuration, liveStepOf, runFacts } from './runs'
import { ago } from './time-ago'

const firstLine = (s?: string) => (s ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]/g, '').split('\n').map(l => l.trim()).find(Boolean) ?? ''
const plain = (s?: string) => (s ?? '').replace(/```[\s\S]*?```/g, '[code]').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()
const clamp = (n: number) => ({ display: '-webkit-box', WebkitLineClamp: n, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' })
const stamp = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

/** Re-render each second while a run is live, and on each transcript step. */
function useTick(id: string, live: boolean) {
  const [, set] = useState(0)
  useEffect(() => {
    if (!live) return
    const t = window.setInterval(() => set(n => n + 1), 1000)
    const off = onFlow(id, () => set(n => n + 1))
    return () => { window.clearInterval(t); off() }
  }, [id, live])
}

/** The newest run and, while it is live, what the agent is doing right now. */
export function useRunNow(id: string): { agent?: Agent; run?: SessionRun; live: boolean; step: string } {
  const agent = useConductorSelector(x => x.agents.find(a => a.id === id))
  const run = agent?.runs?.at(-1)
  const live = run?.status === 'running'
  useTick(id, live)
  return { agent, run, live, step: agent && live ? liveStepOf(agent, flowFor(id), run!.startedAt) : '' }
}

function Dot({ status, size = 7 }: { status: SessionRun['status']; size?: number }) {
  return <span style={{
    width: size, height: size, borderRadius: '50%', flexShrink: 0, background: RUN_STATUS[status].color,
    animation: status === 'running' ? 'cpulse 1.4s ease-in-out infinite' : undefined,
  }} />
}

const elapsed = (r: SessionRun) => formatDuration((r.endedAt ?? Date.now()) - r.startedAt)

/** Pane header: what the session is working on and its current step, or
 *  how its last ask ended. The status pill beside it already names the state. */
export function RunTicker({ id, onOpen }: { id: string; onOpen: () => void }) {
  const { run, live, step } = useRunNow(id)
  if (!run) return <div style={{ flex: 1 }} />
  // live: the current step when it says something, else the ask
  const main = live
    ? (step && step !== 'Working' ? step : plain(run.ask) || step || 'Working')
    : firstLine(run.result) || plain(run.ask) || RUN_STATUS[run.status].label
  const when = live ? elapsed(run) : run.endedAt ? ago(run.endedAt) : ''
  return (
    <button
      className="run-ticker"
      title={`${RUN_STATUS[run.status].label}${live && step ? ' · ' + step : ''}\n${run.ask || 'Prompt not captured'}${run.result ? '\n\n' + plain(run.result).slice(0, 400) : ''}\n\nClick for all tasks`}
      onClick={e => { e.stopPropagation(); onOpen() }}
      style={{
        flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 7, margin: '0 6px', padding: '4px 8px',
        background: 'transparent', border: 'none', borderRadius: 8, cursor: 'pointer', fontSize: 11.5, textAlign: 'left',
      }}
    >
      <Dot status={run.status} />
      <span style={{ color: live ? 'var(--text2)' : 'var(--mut)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{main}</span>
      {when && <span className="mono" style={{ marginLeft: 'auto', paddingLeft: 4, fontSize: 10, color: 'var(--dim)', flexShrink: 0 }}>{when}</span>}
    </button>
  )
}

function RunRow({ agent, run, step, open, onToggle, onJump }: {
  agent: Agent; run: SessionRun; step?: string; open: boolean; onToggle: () => void; onJump?: (item: string) => void
}) {
  const st = RUN_STATUS[run.status]
  const live = run.status === 'running'
  const facts = runFacts(run)
  return (
    <div style={{ borderBottom: '1px solid var(--line-soft)', background: live ? 'var(--accent-faint)' : undefined }}>
      <button onClick={onToggle} aria-expanded={open} style={{ display: 'grid', gap: 4, width: '100%', textAlign: 'left', padding: '10px 12px', background: 'none', border: 'none', cursor: 'pointer', color: 'inherit' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 10.5 }}>
          <Dot status={run.status} />
          <span className="mono" style={{ fontSize: 9.5, fontWeight: 600, letterSpacing: .4, color: st.color }}>{st.label.toUpperCase()}</span>
          <span className="mono" style={{ color: 'var(--dim)', whiteSpace: 'nowrap', marginLeft: 'auto' }}>{stamp(run.startedAt)}{run.endedAt || live ? ' · ' + elapsed(run) : ''}</span>
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.4, color: run.ask ? 'var(--text)' : 'var(--dim)', ...(open ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word' as const } : clamp(2)) }}>
          {run.ask || 'Prompt not captured'}
        </div>
        {live && step && <div className="mono" style={{ fontSize: 11, color: 'var(--accent)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{step}</div>}
        {!open && run.result && <div style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--mut)', ...clamp(2) }}>{plain(run.result)}</div>}
        {facts.length > 0 && <div className="mono" style={{ fontSize: 10, color: run.errors ? 'var(--mut)' : 'var(--dim)' }}>{facts.join(' · ')}</div>}
      </button>
      {open && (
        <div style={{ padding: '0 12px 12px', display: 'grid', gap: 9 }}>
          {run.result && <div className="gui-prose selectable" style={{ fontSize: 12, borderLeft: `2px solid ${st.color}`, paddingLeft: 10 }}><Markdown text={run.result} /></div>}
          {!run.result && !live && <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>No reply recorded for this ask.</div>}
          {!!run.files?.length && (
            <div style={{ display: 'grid', gap: 2 }}>
              {run.files.map(f => (
                <button key={f.path} className="mono" title={`Open ${f.path}`}
                  onClick={() => requestOpenFile(agent.id, resolveTermPath(f.path, agent.cwd || ''))}
                  style={{ display: 'flex', gap: 8, alignItems: 'baseline', background: 'none', border: 'none', padding: '1px 0', cursor: 'pointer', fontSize: 10.5, color: 'var(--text2)', textAlign: 'left', minWidth: 0 }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path}</span>
                  {f.add != null && <span style={{ color: 'var(--green)' }}>+{f.add}</span>}
                  {f.del != null && <span style={{ color: 'var(--red-soft)' }}>−{f.del}</span>}
                </button>
              ))}
            </div>
          )}
          {onJump && run.item && <button className="link-btn" onClick={() => onJump(run.item!)} style={{ justifySelf: 'start', fontSize: 11, color: 'var(--accent)' }}>Show in thread ›</button>}
        </div>
      )}
    </div>
  )
}

/** Scroll a GUI thread to one of its messages. */
export function jumpToFeedItem(item: string) {
  const el = document.querySelector(`[data-feed-item="${CSS.escape(item)}"]`)
  el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

/** Every ask in a session, newest first, with what it did and how it ended. */
export function RunList({ id }: { id: string }) {
  const { agent, run: newest, step } = useRunNow(id)
  const [open, setOpen] = useState<string | null>(null)
  const runs = agent?.runs ?? []
  if (!agent || !runs.length) {
    return <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--dim)', fontSize: 12, lineHeight: 1.5 }}>
      No tasks yet. Each thing you ask this session shows here with what it did and how it ended.
    </div>
  }
  const done = runs.filter(r => r.status === 'done').length
  const time = runs.reduce((n, r) => n + (r.endedAt ? r.endedAt - r.startedAt : 0), 0)
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="mono" style={{ padding: '7px 12px', fontSize: 10, color: 'var(--dim)', borderBottom: '1px solid var(--line)' }}>
        {runs.length} ask{runs.length === 1 ? '' : 's'} · {done} done · {formatDuration(time)} working
      </div>
      {[...runs].reverse().map(r => (
        <RunRow key={r.id} agent={agent} run={r} step={r === newest ? step : undefined}
          open={open === r.id} onToggle={() => setOpen(o => o === r.id ? null : r.id)}
          onJump={agent.acp ? jumpToFeedItem : undefined} />
      ))}
    </div>
  )
}

/** A few recent runs as one-liners, for the hover card. */
export function RecentRuns({ id, limit = 3, skipNewest }: { id: string; limit?: number; skipNewest?: boolean }) {
  const runs = useConductorSelector(x => x.agents.find(a => a.id === id)?.runs)
  const list = (runs ?? []).slice(0, skipNewest ? -1 : undefined).slice(-limit).reverse()
  if (!list.length) return null
  return (
    <div style={{ display: 'grid', gap: 4 }}>
      <span className="mono" style={{ fontSize: 9, letterSpacing: .55, color: 'var(--dim)' }}>EARLIER</span>
      {list.map(r => (
        <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, fontSize: 11 }}>
          <Dot status={r.status} size={6} />
          <span style={{ flex: 1, minWidth: 0, color: 'var(--text2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{plain(r.ask) || 'Prompt not captured'}</span>
          <span className="mono" style={{ fontSize: 9.5, color: 'var(--dim)', flexShrink: 0 }}>{r.endedAt ? ago(r.endedAt) : ''}</span>
        </div>
      ))}
    </div>
  )
}

/** Task / Now / Last for one session, from its run ledger alone. */
export function RunBrief({ id }: { id: string }) {
  const { run, live, step } = useRunNow(id)
  const runs = useConductorSelector(x => x.agents.find(a => a.id === id)?.runs)
  const finished = live ? runs?.findLast(r => r.status !== 'running') : run
  type Row = [string, React.ReactNode, string]
  const rows: Row[] = run ? [
    ['TASK', plain(run.ask) || 'Prompt not captured', 'var(--accent)'],
    ...(live ? [['NOW', `${step || 'Working'} · ${elapsed(run)}`, 'var(--text2)'] as Row] : []),
    ...(finished ? [['LAST', <>
      <span style={{ color: RUN_STATUS[finished.status].color }}>{RUN_STATUS[finished.status].label}{finished.endedAt ? ' ' + ago(finished.endedAt) : ''}</span>
      {finished.result ? ' · ' + firstLine(finished.result) : ''}
    </>, 'var(--text2)'] as Row] : []),
  ] : [['NOW', 'Nothing asked yet', 'var(--dim)']]
  return (
    <div style={{ display: 'grid', gap: 6, background: 'var(--bg)', border: '1px solid var(--line-soft)', borderRadius: 9, padding: '9px 10px' }}>
      {rows.map(([label, value, color]) => (
        <div key={label} style={{ display: 'grid', gridTemplateColumns: '38px minmax(0, 1fr)', gap: 7, alignItems: 'start' }}>
          <span className="mono" style={{ fontSize: 8.5, letterSpacing: .55, color: 'var(--faint)', paddingTop: 1 }}>{label}</span>
          <span style={{ minWidth: 0, fontSize: 11.5, lineHeight: 1.38, color, ...clamp(2) }}>{value}</span>
        </div>
      ))}
    </div>
  )
}

/** The latest asks across sessions, newest first: what got done, and where. */
export function RecentWork({ agents, onOpen, limit = 12 }: { agents: Agent[]; onOpen: (id: string) => void; limit?: number }) {
  const rows = agents.flatMap(a => (a.runs ?? []).map(r => ({ a, r })))
    .sort((x, y) => (y.r.endedAt ?? Date.now()) - (x.r.endedAt ?? Date.now()))
    .slice(0, limit)
  if (!rows.length) return null
  return (
    <div style={{ background: 'var(--panel)', border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden' }}>
      {rows.map(({ a, r }) => (
        <button key={r.id} onClick={() => onOpen(a.id)} title={r.result ? plain(r.result).slice(0, 400) : undefined}
          style={{ display: 'grid', gridTemplateColumns: '10px minmax(90px, 160px) minmax(0, 1fr) auto', gap: 10, alignItems: 'center', width: '100%', textAlign: 'left', padding: '9px 13px', background: 'none', border: 'none', borderBottom: '1px solid var(--line-soft)', cursor: 'pointer', color: 'inherit' }}>
          <Dot status={r.status} />
          <span style={{ fontSize: 11.5, color: 'var(--mut)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.name}</span>
          <span style={{ minWidth: 0, display: 'grid', gap: 2 }}>
            <span style={{ fontSize: 12, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{plain(r.ask) || 'Prompt not captured'}</span>
            {r.result && <span style={{ fontSize: 11, color: 'var(--dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{firstLine(r.result)}</span>}
          </span>
          <span className="mono" style={{ fontSize: 10, color: r.status === 'running' ? 'var(--accent)' : 'var(--dim)', whiteSpace: 'nowrap' }}>
            {r.status === 'running' ? 'working · ' + elapsed(r) : `${r.endedAt ? ago(r.endedAt) : RUN_STATUS[r.status].label.toLowerCase()} · ${elapsed(r)}`}
          </span>
        </button>
      ))}
    </div>
  )
}
