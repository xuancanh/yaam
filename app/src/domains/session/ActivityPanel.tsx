// The session's Activity panel: every ask with what the agent did for it and
// how it ended, in one list. Each run shows its prompt, its live step while it
// works, the actions it took (tool calls, replies, further prompts) and its
// result with the files it changed. The Log tab keeps the session's durable
// event history (launches, approvals, your input, task moves).
import { useEffect, useMemo, useState } from 'react'
import type { Agent, BoardTask, SessionRun } from '../../core/types'
import { useConductorSelector } from '../../store'
import { Markdown } from '../../components/Markdown'
import { HistoryList } from '../../components/HistoryList'
import { resolveTermPath } from '../../core/terminal-links'
import { requestOpenFile } from './open-file-bus'
import { flowFor, onFlow } from './session-flow'
import type { FlowKind, FlowStep } from './session-flow'
import { guiFlow } from './gui-flow'
import { RUN_STATUS, formatDuration, liveStepOf, runFacts } from './runs'
import { jumpToFeedItem } from './RunList'
import { entryAsk, entryHasErrors, entryReply, groupActivity } from './activity-model'
import type { ActivityEntry } from './activity-model'

const KIND: Record<FlowKind, { glyph: string; color: string }> = {
  read: { glyph: '◔', color: 'var(--mut)' },
  edit: { glyph: '✎', color: 'var(--accent)' },
  run: { glyph: '›_', color: 'var(--green)' },
  search: { glyph: '⌕', color: 'var(--mut)' },
  web: { glyph: '◍', color: '#7FD1FF' },
  agent: { glyph: '◈', color: '#C77DFF' },
  plan: { glyph: '☰', color: 'var(--mut)' },
  mcp: { glyph: '⧉', color: '#7FD1FF' },
  other: { glyph: '•', color: 'var(--dim)' },
}

const plain = (s?: string) => (s ?? '').replace(/```[\s\S]*?```/g, '[code]').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()
const clamp = (n: number) => ({ display: '-webkit-box', WebkitLineClamp: n, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' })
const stamp = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
const elapsed = (r: SessionRun) => formatDuration((r.endedAt ?? Date.now()) - r.startedAt)
/** steps shown per run before "show all" */
const STEP_PAGE = 60

type Tab = 'runs' | 'log'
const tabCache = new Map<string, Tab>()

/** The session's timeline: GUI threads read their own feed, terminals the
 *  transcript and hook ring; re-read on every new step. */
function useFlow(agent: Agent): readonly FlowStep[] {
  const [, bump] = useState(0)
  useEffect(() => agent.acp ? undefined : onFlow(agent.id, () => bump(n => n + 1)), [agent.id, agent.acp])
  const feed = useConductorSelector(x => agent.acp ? x.agents.find(a => a.id === agent.id)?.acpFeed : undefined)
  const ring = agent.acp ? undefined : flowFor(agent.id)
  // the ring is mutated in place; its length is the change signal
  return useMemo(() => agent.acp ? guiFlow(feed ?? []) : [...(ring ?? [])], [agent.acp, feed, ring, ring?.length]) // eslint-disable-line react-hooks/exhaustive-deps
}

/** Tick each second while a run is live (elapsed time, current step). */
function useLiveTick(live: boolean) {
  const [, set] = useState(0)
  useEffect(() => {
    if (!live) return
    const t = window.setInterval(() => set(n => n + 1), 1000)
    return () => window.clearInterval(t)
  }, [live])
}

function Dot({ status }: { status?: SessionRun['status'] }) {
  return <span style={{
    width: 7, height: 7, borderRadius: '50%', flexShrink: 0, background: status ? RUN_STATUS[status].color : 'var(--line3)',
    animation: status === 'running' ? 'cpulse 1.4s ease-in-out infinite' : undefined,
  }} />
}

function StepRow({ step, agent }: { step: FlowStep; agent: Agent }) {
  if (step.type === 'prompt') {
    return (
      <div style={{ display: 'flex', gap: 7, padding: '4px 8px', margin: '2px 0', borderRadius: 6, background: 'var(--accent-faint)', fontSize: 11.5 }}>
        <span style={{ color: 'var(--accent)', fontWeight: 700, flexShrink: 0 }}>you</span>
        <span title={step.text} style={{ flex: 1, minWidth: 0, ...clamp(2) }}>{step.label}</span>
      </div>
    )
  }
  if (step.type === 'say') {
    return <div title={step.text} style={{ padding: '2px 8px 2px 25px', fontSize: 11.5, color: 'var(--text2)', ...clamp(3) }}>{step.label}</div>
  }
  const k = KIND[step.kind ?? 'other']
  const color = step.status === 'error' ? 'var(--red-soft)' : 'var(--text)'
  return (
    <div className="activity-step" data-status={step.status}>
      <span className="activity-step-dot" />
      <span className="mono" style={{ width: 17, flexShrink: 0, color: k.color, fontSize: 10.5 }}>{k.glyph}</span>
      {step.path ? (
        <button className="mono activity-step-label" title={`${step.tool} · ${step.path} (open in Files)`} style={{ color, cursor: 'pointer' }}
          onClick={() => requestOpenFile(agent.id, resolveTermPath(step.path!, agent.cwd || ''))}>
          {step.label}
        </button>
      ) : (
        <span className="mono activity-step-label" title={`${step.tool}: ${step.label}`} style={{ color }}>{step.label}</span>
      )}
      <span style={{ fontSize: 9.5, color: 'var(--faint)', flexShrink: 0 }}>{step.tool}</span>
    </div>
  )
}

function EntryCard({ agent, entry, live, step, open, onToggle, errorsOnly }: {
  agent: Agent; entry: ActivityEntry; live: boolean; step?: string; open: boolean; onToggle: () => void; errorsOnly: boolean
}) {
  const run = entry.run
  const [all, setAll] = useState(false)
  const ask = entryAsk(entry)
  const reply = entryReply(entry)
  const st = run ? RUN_STATUS[run.status] : undefined
  const facts = run ? runFacts(run) : [`${entry.steps.filter(s => s.type === 'tool').length} steps`]
  const actions = errorsOnly ? entry.steps.filter(s => s.status === 'error') : entry.steps
  const shown = all ? actions : actions.slice(-STEP_PAGE)
  const at = run?.startedAt ?? entry.prompt?.at ?? entry.steps[0]?.at
  return (
    <div className="activity-entry" data-live={live || undefined}>
      <button className="activity-entry-head" onClick={onToggle} aria-expanded={open}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 10.5 }}>
          <Dot status={run?.status} />
          <span className="mono" style={{ fontSize: 9.5, fontWeight: 600, letterSpacing: .4, color: st?.color ?? 'var(--dim)' }}>{st ? st.label.toUpperCase() : 'EARLIER'}</span>
          <span className="mono" style={{ color: 'var(--dim)', whiteSpace: 'nowrap', marginLeft: 'auto' }}>
            {at ? stamp(at) : ''}{run && (run.endedAt || live) ? ' · ' + elapsed(run) : ''}
          </span>
        </div>
        <div style={{ fontSize: 12.5, lineHeight: 1.4, color: ask ? 'var(--text)' : 'var(--dim)', ...(open ? { whiteSpace: 'pre-wrap', wordBreak: 'break-word' as const } : clamp(2)) }}>
          {ask || 'Prompt not captured'}
        </div>
        {live && step && <div className="mono" style={{ fontSize: 11, color: 'var(--accent)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{step}</div>}
        {!open && reply && <div style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--mut)', ...clamp(2) }}>{plain(reply)}</div>}
        {facts.length > 0 && <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{facts.join(' · ')}</div>}
      </button>
      {open && (
        <div style={{ padding: '0 12px 12px', display: 'grid', gap: 9 }}>
          {actions.length > 0 && (
            <div>
              <div className="activity-label">ACTIONS</div>
              {actions.length > shown.length && (
                <button className="link-btn" onClick={() => setAll(true)} style={{ fontSize: 11, color: 'var(--accent)', margin: '2px 0 4px' }}>
                  Show {actions.length - shown.length} earlier
                </button>
              )}
              {shown.map(s => <StepRow key={s.id} step={s} agent={agent} />)}
            </div>
          )}
          {!actions.length && run && !live && (
            <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              {run.steps ? 'The step-by-step record is kept until YAAM restarts.' : 'No actions recorded for this ask.'}
            </div>
          )}
          {reply && !live && (
            <div>
              <div className="activity-label">RESULT</div>
              <div className="gui-prose selectable" style={{ fontSize: 12, borderLeft: `2px solid ${st?.color ?? 'var(--line2)'}`, paddingLeft: 10 }}><Markdown text={reply} /></div>
            </div>
          )}
          {!reply && run && !live && <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>No reply recorded for this ask.</div>}
          {!!run?.files?.length && (
            <div>
              <div className="activity-label">FILES</div>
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
            </div>
          )}
          {agent.acp && run?.item && <button className="link-btn" onClick={() => jumpToFeedItem(run.item!)} style={{ justifySelf: 'start', fontSize: 11, color: 'var(--accent)' }}>Show in thread ›</button>}
        </div>
      )}
    </div>
  )
}

/** The board task this session works, above its runs. */
function TaskCard({ task }: { task: BoardTask }) {
  return (
    <div style={{ display: 'grid', gap: 3, padding: '9px 12px', borderBottom: '1px solid var(--line)', background: 'var(--bg3)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
        <span className="mono" style={{ fontSize: 9, letterSpacing: .6, color: 'var(--accent)' }}>TASK</span>
        <span className="mono" style={{ fontSize: 9.5, color: task.awaitingUser ? 'var(--amber)' : 'var(--dim)', marginLeft: 'auto' }}>
          {task.awaitingUser ? 'waiting on you' : task.col}
        </span>
      </div>
      <div style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--text)', ...clamp(2) }}>{task.title}</div>
    </div>
  )
}

export function ActivityPanel({ agent, task }: { agent: Agent; task?: BoardTask }) {
  const [tab, setTabState] = useState<Tab>(tabCache.get(agent.id) ?? 'runs')
  const setTab = (t: Tab) => { tabCache.set(agent.id, t); setTabState(t) }
  const runs = useConductorSelector(x => x.agents.find(a => a.id === agent.id)?.runs)
  const history = useConductorSelector(x => x.agents.find(a => a.id === agent.id)?.history)
  const live = useConductorSelector(x => x.agents.find(a => a.id === agent.id))
  const steps = useFlow(agent)
  const entries = useMemo(() => groupActivity(runs ?? [], steps), [runs, steps])
  const newest = runs?.at(-1)
  const running = newest?.status === 'running'
  useLiveTick(running)
  const step = running && live ? liveStepOf(live, flowFor(agent.id), newest.startedAt) : ''
  const [errorsOnly, setErrorsOnly] = useState(false)
  // the live run starts open; one the user opened or closed stays that way
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const keyOf = (e: ActivityEntry, i: number) => e.run?.id ?? e.prompt?.id ?? `t${i}`

  const errors = entries.filter(entryHasErrors).length
  const shown = (errorsOnly ? entries.filter(entryHasErrors) : entries).slice().reverse()
  const done = (runs ?? []).filter(r => r.status === 'done').length
  const time = (runs ?? []).reduce((n, r) => n + (r.endedAt ? r.endedAt - r.startedAt : 0), 0)
  const chat = agent.kind === 'chat'

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {task && <TaskCard task={task} />}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: '1px solid var(--line)' }}>
        {!chat && (
          <div className="seg" role="tablist" aria-label="Activity view">
            <button role="tab" aria-selected={tab === 'runs'} onClick={() => setTab('runs')}>Runs</button>
            <button role="tab" aria-selected={tab === 'log'} onClick={() => setTab('log')}>Log</button>
          </div>
        )}
        {tab === 'runs' && !chat && runs?.length ? (
          <span className="mono" style={{ fontSize: 10, color: 'var(--dim)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {runs.length} ask{runs.length === 1 ? '' : 's'} · {done} done · {formatDuration(time)}
          </span>
        ) : null}
        <div style={{ flex: 1 }} />
        {tab === 'runs' && errors > 0 && (
          <button onClick={() => setErrorsOnly(v => !v)} aria-pressed={errorsOnly}
            style={{ fontSize: 10.5, fontWeight: 700, padding: '2px 8px', borderRadius: 99, cursor: 'pointer', border: '1px solid var(--red-soft)', background: errorsOnly ? 'var(--red-soft)' : 'transparent', color: errorsOnly ? '#1a0505' : 'var(--red-soft)' }}>
            {errors} with errors
          </button>
        )}
      </div>
      <div className="selectable" style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
        {tab === 'log' || chat ? (
          <HistoryList entries={history} emptyHint="No activity yet. Launches, your input, approvals, file changes and task moves appear here." />
        ) : !shown.length ? (
          <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--dim)', fontSize: 12, lineHeight: 1.5 }}>
            {errorsOnly ? 'No errors.' : 'Nothing asked yet. Each prompt shows here with the actions the agent took and how it ended.'}
          </div>
        ) : shown.map((e, i) => {
          const key = keyOf(e, i)
          const isLive = !!e.run && e.run === newest && running
          const open = toggled[key] ?? (isLive || (i === 0 && !running && !!e.run && Date.now() - (e.run.endedAt ?? 0) < 10 * 60_000))
          return (
            <EntryCard key={key} agent={agent} entry={e} live={isLive} step={isLive ? step : undefined} errorsOnly={errorsOnly}
              open={open} onToggle={() => setToggled(t => ({ ...t, [key]: !open }))} />
          )
        })}
      </div>
    </div>
  )
}
