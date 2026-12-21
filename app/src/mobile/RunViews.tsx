// The desktop's run ledger on the phone: what an agent is doing now, how its
// last ask ended, and every recent ask with its result. Plus the GUI thread's
// work recap, so a run of tool calls reads as one line like on the desktop.
import { useEffect, useState } from 'react'
import { Markdown } from '../components/Markdown'
import type { RemoteRun, RemoteSnapshot } from '../domains/remote/snapshot'
import type { RemoteGui } from '../domains/remote/gui-snapshot'
import { workSummary, turnEndLabel } from '../domains/session/gui-work'
import type { AcpItem } from '../core/types'

type SessionRow = RemoteSnapshot['sessions'][number]

const STATUS: Record<RemoteRun['status'], { label: string; tone: string }> = {
  running: { label: 'Working', tone: 'running' },
  done: { label: 'Done', tone: 'done' },
  stopped: { label: 'Stopped', tone: 'stopped' },
  failed: { label: 'Failed', tone: 'failed' },
}

export const plainLine = (s?: string) =>
  (s ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]/g, '').split('\n').map(l => l.trim()).find(Boolean) ?? ''

export function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

export function since(t: number): string {
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`
}

/** A clock that ticks once a second while mounted. */
function useTick(on: boolean) {
  const [, set] = useState(0)
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => set(n => n + 1), 1000)
    return () => clearInterval(t)
  }, [on])
}

export function Elapsed({ from }: { from: number }) {
  useTick(true)
  return <>{span(Date.now() - from)}</>
}

const facts = (r: RemoteRun) => [
  r.steps ? `${r.steps} step${r.steps === 1 ? '' : 's'}` : '',
  r.files ? `${r.files} file${r.files === 1 ? '' : 's'}` : '',
  r.errors ? `${r.errors} failed` : '',
  r.cost && r.cost >= 0.005 ? `$${r.cost.toFixed(2)}` : '',
].filter(Boolean)

/** Card body for an agent: the live step and ask, or how the last ask ended. */
export function CardWork({ s }: { s: SessionRow }) {
  const run = s.runs?.at(-1)
  if (!run) return s.summary ? <span className="aline">{s.summary}</span> : null
  if (run.status === 'running') {
    return (
      <span className="awork">
        <span className="anow"><span className="rdot running" />{s.now || 'Working'}<span className="atime"> · <Elapsed from={run.startedAt} /></span></span>
        {run.ask && <span className="aask2">{run.ask}</span>}
      </span>
    )
  }
  const st = STATUS[run.status]
  return (
    <span className="awork">
      <span className={`alast ${st.tone}`}><span className={`rdot ${st.tone}`} />{st.label}{run.endedAt ? ' ' + since(run.endedAt) : ''}<span className="atime">{run.ask ? ' · ' + run.ask : ''}</span></span>
      {(run.result || s.summary) && <span className="aline">{plainLine(run.result) || s.summary}</span>}
    </span>
  )
}

/** The session's current ask under the header; opens the task list. */
export function RunStrip({ s, onOpen }: { s: SessionRow; onOpen: () => void }) {
  const run = s.runs?.at(-1)
  if (!run) return null
  const live = run.status === 'running'
  const st = STATUS[run.status]
  return (
    <button className="runstrip" onClick={onOpen} aria-label="Show tasks">
      <span className={`rdot ${st.tone}`} />
      <span className="rsmain">
        <span className="rsnow">{live ? s.now || 'Working' : `${st.label}${run.endedAt ? ' ' + since(run.endedAt) : ''}`}</span>
        <span className="rsask">{live ? run.ask : plainLine(run.result) || run.ask}</span>
      </span>
      <span className="rstime">{live ? <Elapsed from={run.startedAt} /> : `${s.runs!.length} task${s.runs!.length === 1 ? '' : 's'}`}</span>
      <span className="rschev">›</span>
    </button>
  )
}

function RunItem({ r, now }: { r: RemoteRun; now?: string }) {
  const [open, setOpen] = useState(false)
  const st = STATUS[r.status]
  const f = facts(r)
  const live = r.status === 'running'
  return (
    <div className={`runitem ${st.tone}`}>
      <button className="rihead" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        <span className="rimeta">
          <span className={`rdot ${st.tone}`} />
          <b>{st.label}</b>
          <span>{new Date(r.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · {live ? <Elapsed from={r.startedAt} /> : r.endedAt ? span(r.endedAt - r.startedAt) : ''}</span>
        </span>
        <span className={`riask${open ? ' open' : ''}`}>{r.ask || 'Prompt not captured'}</span>
        {live && now && <span className="rinow">{now}</span>}
        {!open && r.result && <span className="riresult">{plainLine(r.result)}</span>}
        {f.length > 0 && <span className="rifacts">{f.join(' · ')}</span>}
      </button>
      {open && r.result && <div className="ribody botbody"><Markdown text={r.result} /></div>}
    </div>
  )
}

/** Bottom sheet with the session's recent asks, newest first. */
export function TasksSheet({ s, onClose }: { s: SessionRow; onClose: () => void }) {
  const runs = [...(s.runs ?? [])].reverse()
  return (
    <>
      <div className="sheetveil" onClick={onClose} />
      <div className="sheet" role="dialog" aria-label={`Tasks in ${s.name}`}>
        <div className="sheethead">
          <span className="stitle" style={{ fontFamily: 'inherit' }}>Tasks · {s.name}</span>
          <button className="sclose" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="sheetbody">
          {runs.length ? runs.map((r, i) => <RunItem key={r.id} r={r} now={i === 0 ? s.now : undefined} />) : <div className="empty">No tasks yet.</div>}
          {runs.length >= 8 && <div className="guinote" style={{ textAlign: 'center', marginTop: 10 }}>Older tasks are on the desktop.</div>}
        </div>
      </div>
    </>
  )
}

// ---- GUI conversation work recap ----

type GuiRow = NonNullable<NonNullable<SessionRow['gui']>['history']>['items'][number]

/** Tool calls and plan updates fold into a recap; a call that ran subagents
 *  stays on its own so its subagents show. */
export const isWorkRow = (r: GuiRow) => (r.kind === 'tool' && !r.children?.length) || r.kind === 'plan'
const failed = (r: GuiRow) => r.status === 'failed' || !!r.exitCode
const finished = (r: GuiRow) => r.status === 'completed' || failed(r)

/** Consecutive tool calls fold into one group; everything else stands alone. */
export function groupGuiRows(items: GuiRow[]): GuiRow[][] {
  const out: GuiRow[][] = []
  for (const r of items) {
    const last = out.at(-1)
    if (last && isWorkRow(r) && isWorkRow(last[0])) last.push(r)
    else out.push([r])
  }
  return out
}

/** "Ran 2 commands · Read 1 file", with the running step while it works. */
export function GuiWork({ rows, live }: { rows: GuiRow[]; live: boolean }) {
  const bad = rows.filter(failed).length
  const current = live ? rows.findLast(r => r.kind === 'tool' && !finished(r)) : undefined
  return (
    <details className="guiwork" open={false}>
      <summary>
        {current && <span className="rdot running" />}
        <span className="gwsum">{workSummary(rows as AcpItem[])}</span>
        {bad > 0 && <span className="gwbad"> · {bad} failed</span>}
        {current && <span className="gwnow">{current.text}</span>}
      </summary>
      <div className="gwlist">
        {rows.map(r => (
          <div key={r.id} className={`gwrow${failed(r) ? ' failed' : ''}`}>
            <span className={`rdot ${failed(r) ? 'failed' : finished(r) ? 'done' : 'running'}`} />
            <span className="gwtext">{r.kind === 'plan' ? 'Updated the plan' : r.text}{r.exitCode ? ` · exit ${r.exitCode}` : ''}
              {r.files?.length ? <span className="gwcount"> +{r.files.reduce((n, f) => n + f.add, 0)} −{r.files.reduce((n, f) => n + f.del, 0)}</span> : null}</span>
          </div>
        ))}
      </div>
    </details>
  )
}

/** The line that closes a turn on the phone, like the desktop's. */
export function turnEnd(row: GuiRow, rows: GuiRow[]): string {
  const i = rows.indexOf(row)
  const start = rows.slice(0, i).findLast(r => r.kind === 'user')
  const used = row.usage?.total
  return turnEndLabel(row.text, start?.at, row.at) + (used ? ' · ' + (used >= 1000 ? (used / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : used) + ' tokens' : '')
}

type RemoteSubagent = NonNullable<RemoteGui['subagents']>[number]

/** The thread's subagents on the phone: what each is doing; a tap shows its last steps. */
export function Subagents({ list }: { list: RemoteSubagent[] }) {
  const running = list.filter(c => c.running).length
  return <div className="guinote subagents" aria-label="Subagents">
    <div style={{ fontWeight: 600, marginBottom: 4 }}>Subagents · {running ? running + ' running' : list.length}</div>
    {list.map(c => <details key={c.id} style={{ marginLeft: c.depth * 12 }}>
      <summary style={{ paddingBlock: 7 }}>
        <span className={'subdot' + (c.running ? ' live' : c.status === 'failed' ? ' failed' : '')} aria-hidden /> {c.name} · {c.status}
        {c.meta && <span style={{ display: 'block', opacity: .7, fontSize: '0.9em' }}>{c.meta}</span>}
        {c.step && <span style={{ display: 'block', opacity: .8, fontSize: '0.9em' }}>{c.step}</span>}
      </summary>
      {c.recent.length ? c.recent.map(i => <div key={i.id} style={{ paddingBlock: 2, fontSize: '0.92em' }}>
        {i.kind === 'tool' ? (i.status === 'failed' ? '✗ ' : i.status === 'completed' ? '✓ ' : '› ') : i.kind === 'user' ? 'Task · ' : ''}{i.text.slice(0, 300)}
      </div>) : !c.report && <div style={{ opacity: .7 }}>No steps reported yet.</div>}
      {c.report && <div className="botbody"><Markdown text={c.report} /></div>}
    </details>)}
  </div>
}
