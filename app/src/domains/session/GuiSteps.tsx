// How a turn's work reads in a GUI thread. The terminal agents each have a
// way of saying what they are doing (Codex's status header and "Explored"
// block, Claude's spinner and todo list, agy's step summaries); these render
// the same things from the normalized steps, and add what a terminal cannot:
// files you can click open at the line, diffs per file, live elapsed times.
import { memo, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { AcpItem, GuiMeter } from '../../core/types'
import { Markdown, MarkdownLinks } from '../../components/Markdown'
import { ProposedChanges } from '../../components/ProposedChanges'
import { openExternal } from '../../infrastructure/native/open'
import { duration } from './gui-work'
import { StepCwd, isExplore, relative, stepDone, toolColor, tokens } from './gui-steps'

const secondary = { color: 'var(--mut)', fontSize: 12 }
const card = { background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 12, padding: '10px 12px' }

/** Seconds since `since`, ticking. */
function useElapsed(since?: number) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (since == null) return
    const t = window.setInterval(() => tick(n => n + 1), 1000)
    return () => window.clearInterval(t)
  }, [since])
  return since == null ? undefined : Date.now() - since
}

const base = (p: string) => p.split('/').filter(Boolean).at(-1) ?? p

/** Files a step touched, as chips that open in the session's Files panel. */
export function FileChips({ locations }: { locations?: AcpItem['locations'] }) {
  const links = useContext(MarkdownLinks)
  if (!locations?.length) return null
  const seen = new Set<string>()
  const unique = locations.filter(l => !seen.has(l.path + ':' + (l.line ?? '')) && seen.add(l.path + ':' + (l.line ?? '')))
  return <span className="gui-files" style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, marginLeft: 6, verticalAlign: 'middle' }}>
    {unique.slice(0, 8).map(l => {
      const label = base(l.path) + (l.line ? ':' + l.line : '')
      return links?.file
        ? <button key={l.path + l.line} className="gui-file mono" title={'Open ' + l.path + (l.line ? ' at line ' + l.line : '')}
            onClick={e => { e.stopPropagation(); e.preventDefault(); links.file!(l.path, l.line) }}>{label}</button>
        : <span key={l.path + l.line} className="gui-file mono" title={l.path}>{label}</span>
    })}
    {unique.length > 8 && <span style={{ ...secondary, fontSize: 11 }}>+{unique.length - 8}</span>}
  </span>
}

function Counts({ files }: { files?: AcpItem['files'] }) {
  if (!files?.length) return null
  const add = files.reduce((n, f) => n + f.add, 0)
  const del = files.reduce((n, f) => n + f.del, 0)
  return <span className="mono" style={{ fontSize: 11 }}>
    {add > 0 && <span style={{ color: 'var(--green)' }}> +{add}</span>}
    {del > 0 && <span style={{ color: 'var(--red-soft)' }}> −{del}</span>}
  </span>
}

/** The files an edit changed, each opening at its first changed line. */
function EditedFiles({ files }: { files: NonNullable<AcpItem['files']> }) {
  const links = useContext(MarkdownLinks)
  const cwd = useContext(StepCwd)
  return <div style={{ display: 'grid', gap: 2, marginTop: 4 }}>
    {files.map(f => <div key={f.path} className="mono" style={{ fontSize: 11.5, display: 'flex', gap: 6, alignItems: 'baseline' }}>
      <span style={{ color: 'var(--dim)', width: 52, flex: 'none' }}>{f.kind === 'add' ? 'Added' : f.kind === 'delete' ? 'Deleted' : 'Edited'}</span>
      {links?.file
        ? <button className="link-btn mono" style={{ fontSize: 11.5, color: 'var(--text2)', textAlign: 'left' }} title={'Open ' + f.path}
            onClick={() => links.file!(f.path, f.line)}>{relative(f.path, cwd)}</button>
        : <span style={{ color: 'var(--text2)' }}>{relative(f.path, cwd)}</span>}
      <Counts files={[f]} />
    </div>)}
  </div>
}

/** One step: what it did, the files it named, how long it ran, and its output
 *  or diff behind a click (open when it failed, or while a command runs). */
export const Step = memo(function Step({ item }: { item: AcpItem }) {
  const cwd = useContext(StepCwd)
  const running = !stepDone(item)
  const elapsed = useElapsed(running ? item.started : undefined)
  const execute = item.tool === 'execute'
  const label = relative(item.text || 'Tool call', cwd)
  const command = item.command && relative(item.command, cwd)
  const time = running ? elapsed : item.ms
  const body = !!(item.detail || item.diffs?.length || (item.files?.length ?? 0) > 1)
  const head = <>
    <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: 3, marginRight: 8, verticalAlign: 'middle', background: toolColor(item.status),
      animation: running ? 'cpulse 1.1s ease-in-out infinite' : undefined }} />
    <span className={execute && !item.command ? 'mono' : undefined} style={{ color: 'var(--text2)' }}>{execute && !item.command ? '$ ' : ''}{label}</span>
    {command && command !== label && <span className="mono" style={{ color: 'var(--dim)', fontSize: 11 }}> $ {command.length > 120 ? command.slice(0, 119) + '…' : command}</span>}
    <Counts files={item.files} />
    {item.exitCode ? <span style={{ color: 'var(--red-soft)' }}> · exit {item.exitCode}</span> : null}
    {time != null && time >= 1000 && <span style={{ color: 'var(--dim)' }}> · {duration(time)}</span>}
    {running && item.progress && <span style={{ color: 'var(--dim)' }}> · {item.progress}</span>}
    {!item.files?.length && <FileChips locations={item.locations} />}
  </>
  if (!body) return <div className="gui-step-row" style={secondary}>{head}</div>
  const open = item.status === 'failed' || (running && execute && !!item.detail)
  return <details className="gui-step" style={secondary} open={open || undefined}>
    <summary style={{ cursor: 'pointer' }}>{head}</summary>
    {(item.files?.length ?? 0) > 1 && <EditedFiles files={item.files!} />}
    {item.diffs?.length ? <ProposedChanges changes={item.diffs.map(d => ({ path: d.path, patch: d.patch }))} /> : null}
    {item.detail && <pre className="mono" style={{ ...card, padding: '8px 10px', marginTop: 6, fontSize: 11.5, whiteSpace: 'pre-wrap', maxHeight: 240, overflow: 'auto' }}>{item.detail}</pre>}
  </details>
})

/** Reads, searches and listings in a row, as one "Explored" block: the
 *  question the agent was answering matters more than each command. */
export function Explored({ items }: { items: AcpItem[] }) {
  const cwd = useContext(StepCwd)
  const running = items.some(i => !stepDone(i))
  const files = new Set(items.flatMap(i => (i.actions?.filter(a => a.type === 'read').map(a => a.path ?? a.name ?? '') ?? []).concat(
    i.tool === 'read' && !i.actions ? i.locations?.map(l => l.path) ?? [] : []))).size
  const searches = items.reduce((n, i) => n + (i.actions?.filter(a => a.type !== 'read').length ?? (i.tool === 'search' ? 1 : 0)), 0)
  const recap = [files && files + ' file' + (files === 1 ? '' : 's'), searches && searches + ' search' + (searches === 1 ? '' : 'es')].filter(Boolean).join(', ')
  return <details className="gui-step" style={secondary}>
    <summary style={{ cursor: 'pointer' }}>
      <span style={{ color: 'var(--text2)' }}>{running ? 'Exploring' : 'Explored'}</span>{recap && ' · ' + recap}
    </summary>
    <div style={{ display: 'grid', gap: 3, marginTop: 4, paddingLeft: 12 }}>
      {items.map(i => <div key={i.id}><span style={{ color: 'var(--dim)' }}>└ </span>{relative(i.text, cwd)}<FileChips locations={i.locations} /></div>)}
    </div>
  </details>
}

/** Steps with consecutive explores folded into one block. */
export function FoldedSteps({ items, render }: { items: AcpItem[]; render: (item: AcpItem) => ReactNode }) {
  const out: ReactNode[] = []
  for (let i = 0; i < items.length; i++) {
    if (!isExplore(items[i])) { out.push(render(items[i])); continue }
    let j = i
    while (j + 1 < items.length && isExplore(items[j + 1])) j++
    out.push(j > i ? <Explored key={items[i].id} items={items.slice(i, j + 1)} /> : render(items[i]))
    i = j
  }
  return <>{out}</>
}

/** A plan as a checklist, with the agent's note on what changed. */
export function PlanCard({ item, compact }: { item: AcpItem; compact?: boolean }) {
  if (item.markdown) return <div style={{ ...card, ...secondary }}>
    <div style={{ color: 'var(--text2)', fontWeight: 600, marginBottom: 4 }}>Plan</div>
    <div className="gui-prose" style={{ color: 'var(--text2)', fontSize: 13 }}><Markdown text={item.text} /></div>
  </div>
  const entries = item.text.split('\n').filter(Boolean).map(l => ({ done: l.startsWith('✓ '), now: l.startsWith('→ '), text: l.replace(/^(✓|→|○) /, '') }))
  const done = entries.filter(e => e.done).length
  const list = <div style={{ display: 'grid', gap: 3, marginTop: 6 }}>
    {item.explanation && <div style={{ color: 'var(--text2)', marginBottom: 2 }}>{item.explanation}</div>}
    {entries.map((e, i) => <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'baseline' }}>
      <span aria-hidden style={{ width: 12, flex: 'none', textAlign: 'center', color: e.done ? 'var(--green)' : e.now ? 'var(--accent)' : 'var(--dim)' }}>{e.done ? '✓' : e.now ? '●' : '○'}</span>
      <span style={{ color: e.now ? 'var(--text)' : e.done ? 'var(--mut)' : 'var(--text2)', textDecoration: e.done ? 'line-through' : undefined,
        textDecorationColor: 'var(--line2)' }}>{e.text}</span>
      <span className="sr-only">{e.done ? ' (done)' : e.now ? ' (in progress)' : ''}</span>
    </div>)}
  </div>
  const summary = <><span style={{ color: 'var(--text2)', fontWeight: 600 }}>Plan</span> · {done} of {entries.length} done</>
  if (compact) return <details className="gui-work" style={secondary}><summary style={{ cursor: 'pointer' }}>{summary}</summary>{list}</details>
  return <div style={{ ...card, ...secondary }}>{summary}{list}</div>
}

/** Something that happened during the turn: compaction, a hook, a retry, a
 *  notice from the agent. Quiet unless it needs you. */
export function EventRow({ item }: { item: AcpItem }) {
  const warn = item.severity === 'warning'
  const head = <>
    <span aria-hidden style={{ color: warn ? 'var(--amber)' : 'var(--dim)', marginRight: 6 }}>{warn ? '⚠' : '◆'}</span>
    <span style={{ color: warn ? 'var(--text2)' : undefined }}>{item.text}</span>
    {item.url && <button className="link-btn" style={{ marginLeft: 8, fontSize: 12, color: 'var(--accent)' }}
      onClick={e => { e.preventDefault(); void openExternal(item.url!) }}>Open</button>}
  </>
  return item.detail
    ? <details className="gui-event" style={secondary} open={warn || undefined}><summary style={{ cursor: 'pointer' }}>{head}</summary>
        <div style={{ whiteSpace: 'pre-wrap', marginTop: 4, paddingLeft: 18, maxHeight: 240, overflow: 'auto' }}>{item.detail}</div>
      </details>
    : <div className="gui-event gui-step-row" style={secondary}>{head}</div>
}

const turnStarts = new Map<string, number>()

/** The live line under a working thread, like the terminals' status line:
 *  what the agent is doing (its latest thought heading), the step it is on
 *  and for how long, the turn's time, and roughly how much it has written. */
export function ActivityLine({ turn, label, heading, step, stepSince, status, written }: {
  turn: string; label: string; heading?: string; step?: string; stepSince?: number; status?: { text: string; detail?: string }; written?: number
}) {
  // Survives remounts, such as an approval card hiding the line mid-turn.
  if (!turnStarts.has(turn)) {
    if (turnStarts.size > 50) turnStarts.clear()
    turnStarts.set(turn, Date.now())
  }
  const total = useElapsed(turnStarts.get(turn)) ?? 0
  const stepFor = useElapsed(stepSince)
  const now = status?.text ?? step
  const sep = <span style={{ color: 'var(--dim)' }}>{' · '}</span>
  return <span role="status" className="gui-activity" style={{ ...secondary, display: 'block', lineHeight: 1.6 }}>
    <span className="gui-shimmer" style={{ fontWeight: 500 }}>{heading ?? label}</span>
    {now && <>{sep}<span style={{ color: 'var(--text2)', display: 'inline-block', maxWidth: '56ch', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'bottom' }}
      title={status?.detail ?? now}>{now}{status?.detail ? ' · ' + status.detail : ''}</span>
      {!status && stepFor != null && stepFor >= 3000 && <span style={{ color: 'var(--dim)' }}>{' (' + duration(stepFor) + ')'}</span>}</>}
    {sep}<span>{duration(total)}</span>
    {!!written && written >= 50 && <>{sep}<span title="Estimated from the text streamed this turn">↓ ~{tokens(written)} tokens</span></>}
    {sep}<span style={{ color: 'var(--dim)' }}>Esc to stop</span>
  </span>
}

const short = (label: string) => label
  .replace(/^(\d+)-hour limit$/i, '$1h').replace(/^weekly limit$/i, 'week').replace(/^(\d+)-day limit$/i, '$1d')
  .replace(/ limit$/i, '')

/** Plan and rate limits, next to the context gauge. Quiet until they matter. */
export function LimitMeters({ limits }: { limits?: GuiMeter[] }) {
  if (!limits?.length) return null
  return <>{limits.filter(m => m.used != null || m.status === 'exceeded' || m.status === 'warning').map(m => {
    const high = m.status === 'exceeded' || (m.used ?? 0) >= 90
    const warm = !high && (m.status === 'warning' || (m.used ?? 0) >= 75)
    const reset = m.resetsAt ? ' · resets ' + new Date(m.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : ''
    return <span key={m.id} title={m.label + (m.used != null ? ' · ' + Math.round(m.used) + '% used' : '') + (m.status === 'exceeded' ? ' · reached' : '') + reset}
      style={{ color: high ? 'var(--red-soft)' : warm ? 'var(--amber)' : undefined }}>
      {short(m.label)} {m.status === 'exceeded' ? 'reached' : Math.round(m.used ?? 0) + '%'}
    </span>
  })}</>
}

