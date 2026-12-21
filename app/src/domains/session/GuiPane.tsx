import { createContext, memo, useContext, useId, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import type { AcpItem, Agent } from '../../core/types'
import { useActions, useConductorSelector } from '../../store'
import { guiSandboxStatus } from './sandbox'
import { failedPrompt } from './gui-retry'
import { InterruptedQueue, WaitingForStop } from './GuiInterruption'
import { GuiRecovery } from './GuiRecovery'
import { useAppStore } from '../../core/store'
import { GuiInput, type GuiAction } from './GuiInput'
import { GuiLookButton } from './GuiLookMenu'
import { ThreadRail } from './ThreadRail'
import { QuestionCard } from './QuestionCard'
import { ThreadFind } from './ThreadFind'
import { PastConversations } from './PastConversations'
import { onThreadFind } from './thread-find'
import { PreviewPanel } from './PreviewPanel'
import { detectServers } from './dev-servers'
import { offerPreview, usePreview } from './preview-state'
import { requestTurnReview } from './turn-diff'
import { guiSurfaceProps, useGuiLook } from './gui-look'
import { GuiContext } from './GuiContext'
import { draftLabel, prepareGuiPrompt } from './gui-context'
import { acpCancel, acpGoal, acpModel, acpRewind, acpSteer } from '../../core/native'
import { setGuiSelection } from '../../core/terminals'
import { ProposedChanges } from '../../components/ProposedChanges'
import { Markdown } from '../../components/Markdown'
import { Icon } from '../../components/ui'
import { deliverAcpAnswer, guiError, interruptGui, patchGui, setGuiDraft } from './acp-events'
import { wakeGui } from './gui-hibernate'
import { failedItem, turnEndLabel, workSummary } from './gui-work'
import { ActivityLine, EventRow, FoldedSteps, LimitMeters, PlanCard, Step } from './GuiSteps'
import { StepCwd, liveActivity, stepDone, toolColor, tokens, withoutHeading } from './gui-steps'
import { readThreadHistory, searchThreadHistory } from './thread-history'
import { closeChildView, openChildView, threadChildren, useElapsed, useOpenChild } from './child-view'
import { childRunning, childTokens } from './child-sessions'
import { acpChildHistory, acpChildStop } from '../../core/native'
import { applyChildHistory } from './acp-events'
import type { GuiChild } from '../../core/types'

/** Opens a subagent's conversation over the thread (set by the pane). */
const OpenChild = createContext<((childId: string) => void) | undefined>(undefined)

const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } as const
const card = { background: 'var(--panel)', border: '1px solid var(--line2)', borderRadius: 12, padding: '10px 12px' }
const secondary = { color: 'var(--mut)', fontSize: 12 }
const column = { width: '100%', maxWidth: 'var(--gui-width)', margin: '0 auto', minWidth: 0 }
const button = { flex: 'none', padding: '5px 11px', fontSize: 12 }
const select = { ...button, maxWidth: 180, padding: '4px 8px', color: 'var(--text2)', background: 'transparent', border: '1px solid transparent', borderRadius: 8 }
const round = { flex: 'none', width: 30, height: 30, borderRadius: 15, display: 'grid', placeItems: 'center', padding: 0 } as const

function ToolTitle({ item }: { item: AcpItem }) {
  return <>
    <span style={{ display: 'inline-block', width: 6, height: 6, borderRadius: 3, marginRight: 8, verticalAlign: 'middle', background: toolColor(item.status) }} />
    <span className="mono" style={{ color: 'var(--text2)' }}>{item.text || 'Tool call'}</span>
    {item.exitCode ? <span style={{ color: 'var(--red-soft)' }}> · exit {item.exitCode}</span> : null}
  </>
}

function UserBubble({ id, text, onEdit }: { id?: string; text: string; onEdit?: () => void }) {
  return <div className="gui-user" data-feed-item={id} style={{ position: 'relative', alignSelf: 'flex-end', maxWidth: '85%', whiteSpace: 'pre-wrap', marginTop: 10, padding: '10px 15px',
    background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 18, borderBottomRightRadius: 6, color: 'var(--text)' }}>{text}
    {onEdit && <button className="link-btn gui-edit" onClick={onEdit} title="Edit this message and continue from here"
      style={{ position: 'absolute', left: -44, bottom: 6, fontSize: 11.5, color: 'var(--mut)' }}>Edit</button>}
  </div>
}

const Item = memo(function Item({ item, name, compact, onEdit }: { item: AcpItem; name: string; compact?: boolean; onEdit?: (item: AcpItem) => void }) {
  const openChild = useContext(OpenChild)
  switch (item.kind) {
    case 'correction':
      return <>
        <UserBubble id={item.id} text={item.text} />
        <span style={{ alignSelf: 'flex-end', marginTop: -2, fontSize: 11, color: 'var(--dim)' }}>Sent during the turn · read at its next step</span>
      </>
    case 'user':
      return <UserBubble id={item.id} text={item.text} onEdit={onEdit && item.rewind ? () => onEdit(item) : undefined} />
    case 'assistant':
      // Commentary between steps reads quieter than the answer.
      return item.phase === 'commentary'
        ? <div className="gui-prose gui-commentary" aria-label={name + ' commentary'} style={{ color: 'var(--mut)', fontSize: '0.92em' }}><Markdown text={item.text} /></div>
        : <div className="gui-prose" aria-label={name}><Markdown text={item.text} /></div>
    case 'thought':
      return <details className="gui-step gui-thought" style={secondary}><summary style={{ cursor: 'pointer' }}>{item.title ?? 'Thinking'}</summary>
        <div style={{ paddingLeft: 12, marginTop: 4 }}><Markdown text={item.title ? withoutHeading(item.text, item.title) : item.text} /></div></details>
    case 'event':
      return <EventRow item={item} />
    case 'tool': {
      const open = item.status === 'failed'
      if (item.children?.length) return <details className="gui-step" style={secondary} open={!['completed', 'failed'].includes(item.status ?? '') || open}>
        <summary style={{ cursor: 'pointer' }}><ToolTitle item={item} /> · {item.children.length === 1 ? item.children[0].name || 'Subagent' : item.children.length + ' subagents'}</summary>
        {item.children.map(child => <div key={child.id} style={{ marginTop: 6, paddingLeft: 12, borderLeft: '2px solid var(--line2)', display: 'grid', gap: 3 }}>
          <div><span style={{ color: 'var(--text2)' }}>{child.name || 'Subagent'}</span> · {child.status || 'running'}
            {(child.steps ?? child.tools?.length ?? 0) > 0 && ' · ' + (child.steps ?? child.tools!.length) + ' step' + ((child.steps ?? child.tools!.length) === 1 ? '' : 's')}
            {openChild && <button className="link-btn" style={{ marginLeft: 8, fontSize: 12, color: 'var(--accent)' }} onClick={() => openChild(child.id)}>Open</button>}</div>
          {child.prompt && <details className="gui-step"><summary style={{ cursor: 'pointer' }}>Task</summary><div style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>{child.prompt}</div></details>}
          {child.tools?.map((tool, i) => <div key={i} className="mono"><span style={{ color: toolColor(tool.status) }}>●</span> {tool.name}</div>)}
          {child.report && <div className="gui-prose" style={{ ...card, color: 'var(--text2)', fontSize: 13 }}><Markdown text={child.report} /></div>}
        </div>)}
      </details>
      // Gemini (and OpenCode without child sessions) run a subagent as a
      // "think" tool call that reports only when it finishes.
      if (item.tool === 'think' && item.text && !/^(thinking|think)\b/i.test(item.text)) return <details className="gui-step gui-subagent" style={secondary} open={item.status === 'failed'}>
        <summary style={{ cursor: 'pointer' }}><ToolTitle item={{ ...item, text: 'Subagent · ' + item.text }} />
          {!['completed', 'failed'].includes(item.status ?? '') && <span> · reports when it finishes</span>}</summary>
        {item.detail && <div className="gui-prose" style={{ ...card, color: 'var(--text2)', fontSize: 13, marginTop: 6 }}><Markdown text={item.detail} /></div>}
      </details>
      return <Step item={item} />
    }
    case 'plan':
      return <PlanCard item={item} compact={compact && !item.markdown} />
    case 'error':
      return <div role="alert" style={{ color: 'var(--red-soft)', fontSize: 13 }}>{item.text}</div>
    default:
      return <div style={{ ...secondary, textAlign: 'center', color: 'var(--dim)' }}>{item.text}</div>
  }
})

function Key({ n }: { n: number }) {
  return n < 10 ? <span aria-hidden className="mono" style={{ opacity: .55, marginRight: 6, fontSize: 11 }}>{n}</span> : null
}

function liveStep(item: AcpItem) {
  if (item.kind === 'thought') return item.title ?? 'Thinking'
  return stepDone(item) ? undefined : (item.text || 'Working') + (item.progress ? ' · ' + item.progress : '')
}

/** One turn's tool calls and thinking, folded to a recap. The answer, plans,
 * delegation, approvals and errors stay outside it. */
const Work = memo(function Work({ items, live, name, open }: { items: AcpItem[]; live: boolean; name: string; open: boolean }) {
  const failed = items.filter(failedItem).length
  const step = live ? liveStep(items.at(-1)!) : undefined
  return <details className="gui-work" style={secondary} open={open}>
    <summary style={{ cursor: 'pointer', color: step ? 'var(--text2)' : undefined }}>
      {step ? <><span style={{ color: 'var(--text2)' }}>{step}</span><span style={{ color: 'var(--dim)' }}>{' · ' + workSummary(items)}</span></> : workSummary(items)}
      {failed > 0 && <span style={{ color: 'var(--red-soft)' }}> · {failed} failed</span>}
    </summary>
    <div style={{ display: 'grid', gap: 6, marginTop: 6, paddingLeft: 12, borderLeft: '2px solid var(--line2)' }}>
      <FoldedSteps items={items} render={item => <Item key={item.id} item={item} name={name} />} />
    </div>
  </details>
})

type Steps = 'summary' | 'all' | 'hidden'
const STEPS: [Steps, string][] = [['summary', 'Summary'], ['all', 'All steps'], ['hidden', 'Answers only']]

/** How much tool work the transcript shows. Ctrl+O cycles it, as in Claude Code. */
function StepsControl({ value, onChange }: { value: Steps; onChange: (v: Steps) => void }) {
  return <div role="radiogroup" aria-label="Show steps" style={{ display: 'flex', gap: 2, background: 'var(--bg)', border: '1px solid var(--line)', borderRadius: 8, padding: 2 }}>
    {STEPS.map(([v, label]) => <button key={v} role="radio" aria-checked={value === v} title={'Show ' + label.toLowerCase() + ' · Ctrl+O cycles'}
      onClick={() => onChange(v)}
      style={{ border: 'none', borderRadius: 6, padding: '2px 8px', fontSize: 11, cursor: 'pointer',
        background: value === v ? 'var(--panel3)' : 'transparent', color: value === v ? 'var(--text2)' : 'var(--mut)' }}>{label}</button>)}
  </div>
}

const workItem = (i: AcpItem) => i.kind === 'thought' || (i.kind === 'tool' && !i.children?.length)

/** Closes a turn: how long it took, and a way into the diff when it edited files. */
function TurnEnd({ item, started, edited, onReview }: { item: AcpItem; started?: number; edited: number; onReview?: () => void }) {
  return <div className="gui-turn-end" style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--dim)', fontSize: 12 }}>
    <span style={{ flex: 1, height: 1, background: 'var(--line)' }} />
    <span>{turnEndLabel(item.text, started, item.at)}{item.usage?.total ? ' · ' + tokens(item.usage.total) + ' tokens' : ''}</span>
    {edited > 0 && onReview && <button className="link-btn" onClick={onReview} style={{ fontSize: 12, color: 'var(--accent)' }}>Review {edited} changed file{edited > 1 ? 's' : ''}</button>}
    <span style={{ flex: 1, height: 1, background: 'var(--line)' }} />
  </div>
}

/** A subagent: its task call, with the tool calls it made folded inside and
 * its current step on the line while it runs. */
const Subagent = memo(function Subagent({ item, steps, name, onOpen }: { item: AcpItem; steps: AcpItem[]; name: string; onOpen?: () => void }) {
  const running = !['completed', 'failed'].includes(item.status ?? '')
  const tools = steps.filter(s => s.kind === 'tool')
  const current = running ? tools.findLast(s => !['completed', 'failed'].includes(s.status ?? '')) ?? tools.at(-1) : undefined
  const failed = steps.filter(failedItem).length
  return <details className="gui-work gui-subagent" style={secondary}>
    <summary style={{ cursor: 'pointer' }}>
      <span style={{ display: 'inline-block', width: 7, height: 7, borderRadius: 4, marginRight: 7, verticalAlign: 'middle', background: toolColor(item.status),
        animation: running ? 'cpulse 1.1s ease-in-out infinite' : undefined }} />
      <span style={{ color: 'var(--text2)', fontWeight: 600 }}>{item.text || 'Subagent'}</span>
      <span> · {tools.length} step{tools.length === 1 ? '' : 's'}</span>
      {current && <span className="mono"> · {current.text}</span>}
      {failed > 0 && <span style={{ color: 'var(--red-soft)' }}> · {failed} failed</span>}
      {onOpen && <button className="link-btn" style={{ marginLeft: 8, fontSize: 12, color: 'var(--accent)' }} onClick={e => { e.preventDefault(); onOpen() }}>Open</button>}
    </summary>
    <div style={{ display: 'grid', gap: 6, marginTop: 6, paddingLeft: 12, borderLeft: '2px solid var(--line2)' }}>
      {item.detail && <div style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>{item.detail}</div>}
      {steps.map(step => <Item key={step.id} item={step} name={name} />)}
    </div>
  </details>
})

const Transcript = memo(function Transcript({ feed: all, name, busy, onReview, steps, railPlan, lastTurnFiles, onEdit }: { feed: AcpItem[]; name: string; busy: boolean; onReview?: () => void; steps: Steps; railPlan: boolean; lastTurnFiles: number; onEdit?: (item: AcpItem) => void }) {
  const openChild = useContext(OpenChild)
  // Calls a subagent made render inside it, not in the main flow.
  const calls = new Set(all.filter(i => i.kind === 'tool').map(i => i.callId))
  const nested = new Map<string, AcpItem[]>()
  for (const i of all) if (i.parent && calls.has(i.parent)) nested.set(i.parent, [...(nested.get(i.parent) ?? []), i])
  const feed = nested.size ? all.filter(i => !(i.parent && calls.has(i.parent))) : all
  const work = (i: AcpItem) => workItem(i) && !nested.has(i.callId ?? '')
  const groups: AcpItem[][] = []
  for (const item of feed) {
    const last = groups.at(-1)
    if (last && work(item) && work(last[0])) last.push(item)
    else groups.push([item])
  }
  let started: number | undefined
  const lastEnd = feed.findLast(i => i.kind === 'notice')?.id
  return groups.map((group, index) => {
    const first = group[0]
    if (first.kind === 'user') started = first.at
    if (first.kind === 'notice' && started != null && first.at != null) {
      // Only the latest turn has a snapshot diff to show.
      const end = <TurnEnd key={first.id} item={first} started={started} edited={first.id === lastEnd && !busy ? lastTurnFiles : 0} onReview={onReview} />
      started = undefined
      return end
    }
    const sub = nested.get(first.callId ?? '')
    if (sub) return steps === 'hidden' ? null : <Subagent key={first.id} item={first} steps={sub} name={name} onOpen={openChild && first.callId ? () => openChild(first.callId!) : undefined} />
    if (work(first) && steps === 'hidden') return null
    if (work(first) && steps === 'all') return <FoldedSteps key={first.id} items={group} render={item => <Item key={item.id} item={item} name={name} />} />
    return group.length < 2 || !work(first)
      ? <Item key={first.id} item={first} name={name} compact={railPlan && first.kind === 'plan'} onEdit={busy ? undefined : onEdit} />
      : <Work key={first.id} items={group} live={busy && index === groups.length - 1} name={name} open={false} />
  })
})

/** What Find needs from the earlier-messages list: how far history is
 *  loaded, and a way to load it up to a byte offset. */
export interface EarlierHandle {
  /** Byte offset of the oldest loaded item: undefined when none are loaded,
   *  0 when everything is. */
  loadedFrom: () => number | undefined
  loadThrough: (offset: number) => Promise<void>
}

/** Older items of a long thread, paged in from its history file as you
 *  scroll up. They render read-only above the live window. */
function EarlierMessages({ id, feed, scroller, name, steps, railPlan, handle }: {
  id: string; feed: AcpItem[]; scroller: React.RefObject<HTMLDivElement | null>; name: string; steps: Steps; railPlan: boolean
  handle: React.RefObject<EarlierHandle | null>
}) {
  const [older, setOlder] = useState<AcpItem[]>([])
  const [state, setState] = useState<'more' | 'loading' | 'done' | 'failed'>('more')
  // Read synchronously by Find and by back-to-back page loads.
  const cursor = useRef<number | undefined>(undefined)
  const busy = useRef<Promise<void> | null>(null)
  const anchor = useRef<number | null>(null)
  const sentinel = useRef<HTMLButtonElement>(null)
  const page = () => {
    if (cursor.current === 0) return Promise.resolve()
    busy.current ??= (async () => {
      setState('loading')
      try {
        const got = await readThreadHistory(id, cursor.current)
        const el = scroller.current
        // Keep what you are reading in place while items land above it.
        anchor.current = el ? el.scrollHeight - el.scrollTop : null
        cursor.current = got.start
        setOlder(o => [...got.items.filter(i => !o.some(x => x.id === i.id)), ...o])
        setState(got.start > 0 ? 'more' : 'done')
      } catch {
        setState('failed')
        throw new Error('history')
      } finally {
        busy.current = null
      }
    })()
    return busy.current
  }
  const load = () => { void page().catch(() => {}) }
  useEffect(() => {
    handle.current = {
      loadedFrom: () => cursor.current,
      loadThrough: async offset => {
        while (cursor.current === undefined || cursor.current > offset) await page()
      },
    }
    return () => { handle.current = null }
  })
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && anchor.current != null) el.scrollTop = el.scrollHeight - anchor.current
    anchor.current = null
  }, [older, scroller])
  // While you read, the live window keeps moving items into history behind
  // what was loaded. Fetch them so nothing goes missing in between.
  const head = feed[0]?.id
  useEffect(() => {
    if (!older.length || !head) return
    let live = true
    void readThreadHistory(id, undefined, 500).then(got => {
      if (!live) return
      setOlder(o => {
        const last = o.at(-1)?.id
        const at = got.items.findIndex(i => i.id === last)
        const fresh = (at >= 0 ? got.items.slice(at + 1) : got.items).filter(i => !o.some(x => x.id === i.id))
        return fresh.length ? [...o, ...fresh] : o
      })
    }, () => {})
    return () => { live = false }
  }, [head, id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = sentinel.current
    if (!el || state !== 'more' || typeof IntersectionObserver === 'undefined') return
    const seen = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) load() }, { root: scroller.current, rootMargin: '200px 0px 0px 0px' })
    seen.observe(el)
    return () => seen.disconnect()
  })
  const live = new Set(feed.map(i => i.id))
  const shown = older.filter(i => !live.has(i.id))
  return <>
    {state === 'done' && !shown.length && <div style={{ ...secondary, textAlign: 'center' }}>Earlier messages from before YAAM kept thread history are not available.</div>}
    {(state === 'more' || state === 'loading') && <button ref={sentinel} className="open-btn" disabled={state === 'loading'} onClick={load}
      style={{ alignSelf: 'center', padding: '4px 12px', borderRadius: 14, fontSize: 12 }}>
      {state === 'loading' ? 'Loading earlier messages…' : 'Show earlier messages'}
    </button>}
    {state === 'failed' && <button className="open-btn" onClick={() => { setState('more') }} style={{ alignSelf: 'center', padding: '4px 12px', borderRadius: 14, fontSize: 12, color: 'var(--red-soft)' }}>
      Could not load earlier messages · Retry
    </button>}
    {shown.length > 0 && <Transcript feed={shown} name={name} busy={false} steps={steps} railPlan={railPlan} lastTurnFiles={0} />}
  </>
}

/** A local coding thread in the regular Work pane. File review and a separate
 * shell stay available through the surrounding pane, including in splits. */
/** A subagent's own conversation, over the thread: read-only, live while it
 *  runs, with what it is, how long it has taken and a way to stop it. */
function SubagentView({ agent, child, steps, onClose }: { agent: Agent; child: GuiChild; steps: Steps; onClose: () => void }) {
  const running = childRunning(child)
  const elapsed = useElapsed(child, running)
  const [loading, setLoading] = useState(false)
  const [stopping, setStopping] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => { box.current?.focus() }, [child.id])
  // A Codex child thread can be read whole; an ACP child only streams.
  useEffect(() => {
    if (child.source !== 'codex' || child.feed.length) return
    let live = true
    setLoading(true)
    acpChildHistory(agent.id, child.id)
      .then(updates => { if (live) applyChildHistory(agent.id, child.id, updates) })
      .catch(() => {})
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [agent.id, child.id, child.source, child.feed.length])
  useEffect(() => {
    const el = scroller.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [child.feed])
  const tokensUsed = childTokens(child)
  const canStop = running && (child.canStop || child.source === 'codex')
  const stop = () => {
    setStopping(true)
    acpChildStop(agent.id, child.id).catch(err => guiError(agent.id, err)).finally(() => setStopping(false))
  }
  const meta = [child.role, child.model, child.description && child.description !== child.role ? child.description : undefined].filter(Boolean).join(' · ')
  const reported = child.report && !child.feed.some(i => i.kind === 'assistant' && i.text.trim() === child.report!.trim())
  return <div ref={box} role="dialog" aria-label={'Subagent ' + child.name} tabIndex={-1} className="gui-child-view"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
    style={{ position: 'absolute', inset: 0, zIndex: 7, display: 'flex', flexDirection: 'column', background: 'var(--gui-bg, var(--bg))', outline: 'none' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px clamp(12px, 3%, 30px)', borderBottom: '1px solid var(--line)', background: 'var(--panel)' }}>
      <button className="icon-btn" aria-label="Back to the thread" title="Back to the thread (Esc)" onClick={onClose} style={{ width: 26, height: 26, borderRadius: 7, flex: 'none' }}>
        <Icon size={14} stroke={2} paths={['M15 6l-6 6 6 6']} />
      </button>
      <span style={{ width: 8, height: 8, borderRadius: 4, flex: 'none', background: child.status === 'failed' ? 'var(--red-soft)' : running ? 'var(--accent)' : 'var(--green)',
        animation: running ? 'cpulse 1.1s ease-in-out infinite' : undefined }} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: 600, fontSize: 13.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{child.name}</div>
        <div style={{ ...secondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {[meta || 'Subagent', child.status, elapsed, tokensUsed ? tokens(tokensUsed) + ' tokens' : undefined].filter(Boolean).join(' · ')}
        </div>
      </div>
      {canStop && <button className="deny-btn" style={button} disabled={stopping} onClick={stop}>{stopping ? 'Stopping…' : 'Stop'}</button>}
    </div>
    <div ref={scroller} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50 }}
      style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '16px clamp(12px, 3%, 30px)' }}>
      <div className="selectable" style={{ ...column, display: 'flex', flexDirection: 'column', gap: 14, fontSize: 'var(--gui-size)', fontFamily: 'var(--gui-font)', lineHeight: 1.65 }}>
        {child.prompt && !child.feed.some(i => i.kind === 'user') && <details className="gui-step" style={secondary} open={!child.feed.length}>
          <summary style={{ cursor: 'pointer' }}>Task from {agent.name}</summary>
          <div style={{ whiteSpace: 'pre-wrap', marginTop: 6, color: 'var(--text2)' }}>{child.prompt}</div>
        </details>}
        <StepCwd.Provider value={agent.cwd ?? ''}>
          <Transcript feed={child.feed} name={child.name} busy={running} steps={steps === 'hidden' ? 'summary' : steps} railPlan={false} lastTurnFiles={0} />
        </StepCwd.Provider>
        {reported && <div className="gui-prose" aria-label={child.name + ' report'} style={{ ...card, color: 'var(--text2)' }}><Markdown text={child.report!} /></div>}
        {!child.feed.length && !reported && <div role="status" style={{ ...secondary, textAlign: 'center' }}>
          {loading ? 'Loading its conversation…' : running ? 'Waiting for its first step…' : 'Nothing to show from this subagent.'}
        </div>}
      </div>
    </div>
  </div>
}

export function GuiPane({ agent: initial, active, toggleChanges, changesOpen, openShell }: {
  agent: Agent; active: boolean; toggleChanges: () => void; changesOpen: boolean; openShell?: () => void
}) {
  const { sendPrompt, updateSettings, newThread, sideThread, resume, forkThread } = useActions()
  const steps = useConductorSelector(s => s.settings.guiSteps) ?? 'summary'
  const look = useGuiLook()
  const rail = useConductorSelector(s => s.settings.guiRail) ?? true
  const cycleSteps = () => updateSettings({ guiSteps: STEPS[(STEPS.findIndex(([v]) => v === steps) + 1) % STEPS.length][0] })
  const agent = useConductorSelector(s => s.agents.find(a => a.id === initial.id)) ?? initial
  const { id, acpLive: live, status } = agent
  const feed = agent.acpFeed ?? []
  const activity = useMemo(() => liveActivity(agent.acpFeed ?? []), [agent.acpFeed])
  const pending = live?.pending ?? []
  const decision = pending[0]
  const stopped = status === 'idle' || status === 'error'
  // asleep: the agent stopped while idle; the composer stays and wakes it
  const sleeping = status === 'idle' && !!agent.acpHibernated
  const ready = !stopped && live?.ready
  const busy = !!live?.busy && !stopped
  const [reading, setReading] = useState(false)
  const [sending, setSending] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const attachments = live?.context ?? []
  const draft = agent.acpDraft ?? ''
  const queue = live?.queue ?? []
  const retry = !busy && !decision ? failedPrompt(feed) : undefined
  const auth = !busy && feed.at(-1)?.authRequired
  const settings = [...(live?.model ? [live.model] : []), ...(live?.controls ?? [])]
  const sandbox = guiSandboxStatus(agent)
  // The diff already names its files.
  const detail = decision?.detail?.split('\n').filter(l => !decision.proposal?.some(c => c.path === l || l.endsWith('/' + c.path))).join('\n')
  const text = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const earlier = useRef<EarlierHandle | null>(null)
  const requestDescription = useId()
  const permission = useRef<HTMLDivElement>(null)
  const requestId = decision?.requestId
  const answers = decision ? [...decision.options.map(o => o.num), ...(decision.options.some(o => o.kind === 'reject_once') ? [] : ['deny' as const])] : []
  // After answering from the keyboard, move focus to the next request or back
  // to the composer. Never land on a fresh Allow button under a held Enter.
  useLayoutEffect(() => {
    if (!active || stopped) return
    const at = document.activeElement
    if (at && at !== document.body && !permission.current?.contains(at)) return
    if (requestId != null) permission.current?.focus()
    else text.current?.focus({ preventScroll: true })
  }, [active, stopped, requestId])
  const follow = useRef(true)
  const blocked = reading || !!live?.cancelling || (!ready && !sleeping) || !!decision || sending || !!live?.changingModel || !!live?.sendingQueued || !draft.trim()
  const disabled = blocked || (busy && (queue.length >= 5 || !!live?.queuePaused))
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    if (initial.acpLive?.scroll != null) {
      follow.current = false
      el.scrollTop = initial.acpLive.scroll
    }
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight
    })
    resize?.observe(el)
    return () => {
      resize?.disconnect()
      patchGui(id, { scroll: follow.current ? undefined : el.scrollTop })
    }
    // Only restore when this keyed pane mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])
  useEffect(() => {
    const el = scroller.current
    if (follow.current && el) el.scrollTop = el.scrollHeight
  }, [agent.acpFeed])
  /** Enter while the agent works: into the running turn when the agent reads
   *  messages at its next step, else into the queue for after the turn.
   *  'interrupt' stops the turn and sends this as soon as it has stopped. */
  const submit = async (mode: 'send' | 'queue' | 'interrupt' = 'send') => {
    const steer = mode === 'send' && busy && !!live?.steering
    if (mode === 'interrupt' ? blocked || !busy : steer ? blocked || live?.turnId == null : disabled) return
    const pendingDraft = { text: draft.trim(), attachments }
    if (sleeping) {
      // wake the agent; the text goes as its first message once it is back
      // (attachments wait in the composer until it is ready)
      wakeGui(id, sid => resume(sid), attachments.length ? undefined : pendingDraft.text)
      if (!attachments.length) setGuiDraft(id, '')
      return
    }
    // Codex goal controls act on the goal, not as a message.
    const goalAction = agent.typeId === 'codex-app-server' && /^\/goal\s+(pause|resume|clear)\s*$/i.exec(pendingDraft.text)?.[1]?.toLowerCase()
    if (goalAction && !attachments.length) {
      try { await acpGoal(id, goalAction as 'pause' | 'resume' | 'clear'); setGuiDraft(id, '') } catch (err) { guiError(id, err) }
      return
    }
    const unchanged = () => {
      const current = useAppStore.getState().agents.find(a => a.id === id)
      return current && current.acpLive?.connection === live?.connection && current.acpDraft === agent.acpDraft && current.acpLive?.context === live?.context
    }
    const clear = () => {
      if (!unchanged()) return
      setGuiDraft(id, '')
      patchGui(id, { context: undefined })
      setContextOpen(false)
    }
    if (mode === 'interrupt') {
      try { await interruptGui(id, attachments.length ? pendingDraft : pendingDraft.text); clear() } catch (err) { guiError(id, err) }
      return
    }
    if (busy && !steer) {
      patchGui(id, { queue: [...queue, attachments.length ? pendingDraft : pendingDraft.text] })
      clear()
      return
    }
    setSending(true)
    follow.current = true
    try {
      // Editing an earlier message: drop it and everything after, then send.
      if (editing?.rewind && !steer) {
        await acpRewind(id, editing.rewind)
        const cut = (useAppStore.getState().agents.find(a => a.id === id)?.acpFeed ?? []).findIndex(i => i.id === editing.id)
        if (cut >= 0) useAppStore.setState(st => ({ agents: st.agents.map(a => a.id === id ? { ...a, acpFeed: (a.acpFeed ?? []).slice(0, cut) } : a) }))
        setEditing(undefined)
      }
      const prepared = attachments.length ? await prepareGuiPrompt(agent, pendingDraft, useAppStore.getState) : undefined
      if (!unchanged()) throw new Error('The draft changed. Review it before sending.')
      if (steer) {
        if (live?.turnId == null) throw new Error('No active turn.')
        try {
          await acpSteer(id, live.turnId, prepared?.text ?? pendingDraft.text, prepared?.context)
        } catch (err) {
          // the turn ended as the message went out: send it as a new turn
          if (!String(err).includes('turn-ended')) throw err
          if (!await (prepared ? sendPrompt(id, prepared.text, undefined, prepared.context) : sendPrompt(id, pendingDraft.text))) return
        }
        clear()
      } else if (await (prepared ? sendPrompt(id, prepared.text, undefined, prepared.context) : sendPrompt(id, pendingDraft.text))) {
        clear()
      }
    } catch (err) { guiError(id, err) }
    finally {
      setSending(false)
      text.current?.focus()
    }
  }
  const stop = () => void acpCancel(id, live?.turnId).catch(err => {
    const now = useAppStore.getState().agents.find(a => a.id === id)?.acpLive
    if (now?.busy && now.connection === live?.connection && now.turnId === live?.turnId) guiError(id, err)
  })
  const removeQueued = (index: number) => patchGui(id, { queue: queue.filter((_, i) => i !== index), queuePaused: queue.length > 1 && live?.queuePaused })
  const last = agent.log.at(-1)
  const error = live?.error ?? (stopped && (last?.t === 'err' || status === 'error') ? last?.x : undefined)
  // Turn progress shows under the transcript; this is only connection state.
  const state = decision || busy ? '' : auth ? 'Sign-in required' : ready ? '' : error ? 'Not connected' : 'Connecting…'
  // A new thread reads like a blank page: greeting and composer centered
  // together, docking to the bottom after the first message.
  // The opening message of a new thread waits here until the agent is ready.
  const boot = !feed.length && !stopped ? live?.boot : undefined
  const empty = !feed.length && !stopped && !boot
  const preview = usePreview(id)
  // A server the agent started in this turn opens once beside the thread.
  const fresh = useMemo(() => detectServers(feed.slice(feed.findLastIndex(i => i.kind === 'user') + 1)), [feed])
  // Only while the turn runs or just after, never for an old thread reopened.
  const endedAt = feed.at(-1)?.kind === 'notice' ? feed.at(-1)?.at : undefined
  useEffect(() => {
    if (ready && !agent.machine && fresh[0] && (busy || (endedAt != null && Date.now() - endedAt < 60_000))) offerPreview(id, fresh[0])
  }, [id, ready, busy, endedAt, fresh])
  const [editing, setEditing] = useState<AcpItem>()
  const [finding, setFinding] = useState(false)
  const [past, setPast] = useState(false)
  useEffect(() => onThreadFind(id, () => setFinding(true)), [id])
  const startEdit = (item: AcpItem) => {
    if (draft.trim() && draft !== item.text) { guiError(id, 'Clear the current draft first.'); return }
    setEditing(item)
    setGuiDraft(id, item.text)
    text.current?.focus()
  }
  const reviewTurn = () => { requestTurnReview(id); if (!changesOpen) toggleChanges() }
  const composerActions: GuiAction[] = [
    { name: 'new', description: 'New thread with this agent in this folder', run: () => { newThread(agent.worktree?.base ?? agent.cwd, agent.typeId) } },
    { name: 'resume', description: 'Continue one of this agent’s past conversations here', run: () => setPast(true) },
    { name: 'side', description: 'Ask a side question in a new thread beside this one', run: () => { sideThread(id) } },
    ...(ready ? [{ name: 'fork', description: 'Copy this conversation into a new thread beside it', run: () => { void forkThread(id) } }] : []),
    { name: 'diff', description: changesOpen ? 'Hide the changes panel' : 'Review the changes in this folder', run: toggleChanges },
    ...(settings.length ? [{ name: 'model', description: 'Change the model or mode', run: () => document.getElementById(id + '-setting-0')?.focus() }] : []),
  ]
  const [away, setAway] = useState(false)
  const openId = useOpenChild(id)
  const children = useMemo(() => threadChildren(agent), [agent])
  const openChild = useMemo(() => (childId: string) => {
    // A Codex child a step names, before any update of its own: start it from the step.
    if (!threadChildren(useAppStore.getState().agents.find(a => a.id === id) ?? agent)[childId]) {
      const named = (agent.acpFeed ?? []).flatMap(i => i.children ?? []).find(c => c.id === childId)
      applyChildHistory(id, childId, [], { name: named?.name || 'Subagent', status: named?.status || 'completed', source: agent.typeId === 'codex-app-server' ? 'codex' : 'acp' })
    }
    openChildView(id, childId)
  }, [id, agent])
  const shownChild = openId ? children[openId] : undefined
  return (
    <div {...guiSurfaceProps(agent.paneTheme ? { ...look, theme: agent.paneTheme } : look)} role="region" aria-label={agent.name + ' in ' + agent.cwd}
      onKeyDown={e => {
        if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'o') { e.preventDefault(); cycleSteps() }
        if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); setFinding(true) }
      }}>
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
      {past && <PastConversations agent={agent} onClose={() => { setPast(false); text.current?.focus() }} />}
      {shownChild && <OpenChild.Provider value={openChild}><SubagentView agent={agent} child={shownChild} steps={steps} onClose={() => { closeChildView(id); text.current?.focus() }} /></OpenChild.Provider>}
      {finding && <ThreadFind root={scroller} onClose={() => { setFinding(false); text.current?.focus() }} earlier={agent.acpHistoryClipped ? {
        search: async query => {
          const from = earlier.current?.loadedFrom()
          return from === 0 ? { matches: 0, newest: null } : searchThreadHistory(id, query, from)
        },
        reveal: async offset => { await earlier.current?.loadThrough(offset) },
      } : undefined} />}
      <div ref={scroller} onMouseUp={() => setGuiSelection(id, window.getSelection()?.toString().trim() ?? '')} onScroll={e => {
        const el = e.currentTarget
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 50
        if (away === follow.current) setAway(!follow.current)
      }} style={{ ...(empty ? { flex: 'none', marginTop: 'auto' } : { flex: 1 }), minHeight: 0, overflow: 'auto', padding: '20px clamp(12px, 3%, 30px)', display: 'flex', flexDirection: 'column' }}>
        <div className="selectable" style={{ ...column, display: 'flex', flexDirection: 'column', gap: 14, fontSize: 'var(--gui-size)', fontFamily: 'var(--gui-font)', lineHeight: 1.65, marginBlock: feed.length || boot ? 0 : 'auto' }}>
          {!feed.length && !boot && <div style={{ textAlign: 'center' }}>
            <div className="grotesk" style={{ fontSize: 22, fontWeight: 600 }}>{status === 'error' ? 'The agent stopped' : stopped ? 'Session ended' : 'What should we build?'}</div>
            <div style={{ ...secondary, marginTop: 4 }}>{agent.name} in {agent.cwd?.split('/').filter(Boolean).at(-1) ?? agent.cwd}</div>
          </div>}
          {agent.acpHistoryClipped && <EarlierMessages key={id + ':' + (agent.cliSessionId ?? '')} id={id} feed={feed} scroller={scroller} name={agent.name} steps={steps} railPlan={rail} handle={earlier} />}
          <OpenChild.Provider value={openChild}><StepCwd.Provider value={agent.cwd ?? ''}><Transcript feed={feed} name={agent.name} busy={busy} onReview={reviewTurn} steps={steps} railPlan={rail} onEdit={startEdit} lastTurnFiles={agent.acpTurnDiff?.files ?? 0} /></StepCwd.Provider></OpenChild.Provider>
          {boot && <>
            <UserBubble text={boot} />
            <span role="status" style={{ ...secondary, color: 'var(--accent)' }}>Starting {agent.name}…</span>
          </>}
          {busy && !decision && (live?.cancelling
            ? <span role="status" style={{ ...secondary, color: 'var(--accent)' }}>Stopping…</span>
            : <ActivityLine key={live?.turnId} turn={id + ':' + live?.connection + ':' + live?.turnId} label={live?.delivery === 'queued' ? 'Sending' : 'Working'}
                status={live?.status} {...activity} />)}
        </div>
        {away && <button className="open-btn gui-latest" onClick={() => {
          const el = scroller.current
          if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
          follow.current = true
          setAway(false)
        }} style={{ position: 'sticky', bottom: 4, alignSelf: 'center', marginTop: 8, padding: '5px 14px', borderRadius: 16, fontSize: 12, boxShadow: '0 4px 16px rgba(0,0,0,.3)', display: 'flex', alignItems: 'center', gap: 6 }}>
          <Icon size={13} stroke={2} paths={['M12 5v14', 'M19 12l-7 7-7-7']} /> Latest
        </button>}
      </div>
      <div style={{ padding: '6px clamp(12px, 3%, 30px) 12px', maxHeight: '70%', overflow: 'auto', marginBottom: empty ? 'auto' : undefined }}>
        <div style={{ ...column, containerType: 'inline-size', containerName: 'gui-composer', display: 'grid', gap: 8 }}>
          {error && feed.at(-1)?.text !== error && <div role="alert" style={{ color: 'var(--red-soft)', fontSize: 12.5 }}>{error}</div>}
          {(auth || retry) && <div style={{ ...row, ...secondary }}>
            <span style={{ flex: '1 1 200px' }}>{auth ? 'Sign in with the agent’s CLI, then retry.' : 'The turn failed. It may have left partial changes.'}</span>
            {auth && openShell && <button style={button} className="open-btn" onClick={openShell}>Open terminal</button>}
            {retry && <button style={button} className="open-btn" disabled={!!draft || !!attachments.length || reading || sending}
              title={draft || attachments.length ? 'Clear the current draft first' : retry.hadContext ? 'Attachments are not restored' : undefined}
              onClick={() => {
                const current = useAppStore.getState().agents.find(a => a.id === id)
                if (!current || current.acpDraft || current.acpLive?.context?.length ||
                  current.acpLive?.busy || failedPrompt(current.acpFeed ?? [])?.id !== retry.id) return
                setGuiDraft(id, retry.text)
                text.current?.focus()
              }}>Edit and retry</button>}
          </div>}
          <InterruptedQueue agent={agent} onRestore={() => text.current?.focus()} />
          {busy && live?.cancelling && <WaitingForStop key={JSON.stringify([live.connection, live.turnId])} agent={agent} />}
          {sleeping && <div role="status" style={{ ...secondary, marginBottom: 6 }}>Asleep to save resources · your next message wakes it with the conversation intact</div>}
          {stopped && !sleeping ? <GuiRecovery key={id} agent={agent} /> : <>
            {!decision && live?.questions?.[0] && <QuestionCard key={live.questions[0].requestId} agentId={id} question={live.questions[0]}
              onDone={() => text.current?.focus()} />}
            {decision && <div ref={permission} role="group" tabIndex={-1} aria-label="Permission request" aria-describedby={requestDescription}
              onKeyDown={e => {
                if (e.key === 'Escape') { e.stopPropagation(); text.current?.focus(); return }
                // Digits, as in the agents' own TUIs. Never Enter: it may still be held from the composer.
                const pick = answers[Number(e.key) - 1]
                if (pick && !e.metaKey && !e.ctrlKey && !e.altKey && !decision.sending) { e.preventDefault(); deliverAcpAnswer(id, pick, decision.requestId) }
              }}
              style={{ ...card, borderColor: 'var(--accent-border)', outline: 'none' }}>
              <div id={requestDescription}>
                {decision.from && <div style={{ ...secondary, fontWeight: 600, marginBottom: 2 }}>From {decision.from}</div>}
                <div role="alert" style={{ fontWeight: 600, fontSize: 13.5 }}>
                  {decision.question}{pending.length > 1 && <span style={{ ...secondary, fontWeight: 400 }}> · 1 of {pending.length}</span>}
                </div>
                {detail && <div className="mono" style={{ ...secondary, whiteSpace: 'pre-wrap', marginTop: 4 }}>{detail}</div>}
              </div>
              {decision.proposal === null && <div role="status" style={{ ...secondary, color: 'var(--amber)', marginTop: 6 }}>Edit too large to preview. Check it in Review changes after allowing.</div>}
              {decision.proposal && <ProposedChanges key={String(decision.requestId)} changes={decision.proposal} />}
              <div style={{ ...row, marginTop: 8 }}>
                {decision.options.map((o, i) => <button key={o.optionId} className={o.kind === 'allow_once' ? 'approve-btn' : o.kind.startsWith('allow') ? 'open-btn' : 'deny-btn'}
                  style={{ ...button, whiteSpace: 'normal' }} aria-keyshortcuts={String(i + 1)}
                  disabled={decision.sending} onClick={() => deliverAcpAnswer(id, o.num, decision.requestId)}><Key n={i + 1} />{o.label}</button>)}
                {!decision.options.some(o => o.kind === 'reject_once') && <button className="deny-btn" style={button} disabled={decision.sending}
                  aria-keyshortcuts={String(decision.options.length + 1)} onClick={() => deliverAcpAnswer(id, 'deny', decision.requestId)}><Key n={decision.options.length + 1} />Deny</button>}
              </div>
            </div>}
            {queue.length > 0 && <div style={{ ...card, ...secondary, padding: '8px 10px' }}>
              {live?.interruptSend ? 'Sends once the turn stops' : busy && !live?.queuePaused ? 'Queued' : 'Queue paused'}
              {queue.map((value, index) => <div key={index} style={{ ...row, marginTop: 4, flexWrap: 'nowrap' }}>
                <span style={{ flex: 1, minWidth: 0, color: 'var(--text2)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{typeof value === 'string' ? value : draftLabel(value)}</span>
                <button className="open-btn" style={button} disabled={live?.sendingQueued || !!draft || !!attachments.length} onClick={() => {
                  removeQueued(index)
                  if (typeof value !== 'string') patchGui(id, { context: value.attachments })
                  setGuiDraft(id, typeof value === 'string' ? value : value.text)
                  text.current?.focus()
                }}>Edit</button>
                <button className="open-btn" style={button} aria-label="Remove queued message" disabled={live?.sendingQueued} onClick={() => removeQueued(index)}>×</button>
              </div>)}
            </div>}
            {editing && <div role="status" style={{ ...row, ...secondary, padding: '0 4px' }}>
              <span style={{ flex: 1, color: 'var(--accent)' }}>Editing an earlier message. Sending drops it and everything after; files stay as they are.</span>
              <button className="link-btn" style={{ fontSize: 12, color: 'var(--mut)' }} onClick={() => { setEditing(undefined); setGuiDraft(id, '') }}>Cancel</button>
            </div>}
            <div className="gui-composer" style={{ ...card, padding: '6px 8px 8px', borderRadius: 16, minWidth: 0 }}>
              <GuiContext agent={agent} open={contextOpen} disabled={sending || !ready} />
              <GuiInput agent={agent} field={text} sending={sending} loading={reading} onReading={setReading} onSubmit={() => void submit()} onForce={busy ? () => void submit('interrupt') : undefined}
                onEscape={busy && !live?.cancelling ? stop : undefined} actions={composerActions} />
              <div style={{ ...row, gap: 6 }}>
                <button className="icon-btn" style={round} aria-expanded={contextOpen} aria-label="Attach" title="Attach files, images or output · @ for project files"
                  disabled={sending || !ready} onClick={() => setContextOpen(!contextOpen)}>
                  <Icon size={15} paths={['M12 5v14', 'M5 12h14']} />
                </button>
                {settings.map((option, index) => <select key={option.id} id={id + '-setting-' + index} aria-label={option.label || 'Model'} title={option.label || 'Model'} className="select-field gui-chip" style={select}
                  disabled={!!decision || busy || sending || live?.changingModel} value={option.current} onChange={e => {
                    patchGui(id, { changingModel: true })
                    void acpModel(id, option.id, e.target.value, option.boolean).catch(err => {
                      if (useAppStore.getState().agents.find(a => a.id === id)?.acpLive?.connection === live?.connection)
                        patchGui(id, { error: String(err), changingModel: false })
                    })
                  }}>
                  {!option.options.some(o => o.value === option.current) && <option value={option.current}>{option.current || 'Default'}</option>}
                  {option.options.map(o => <option key={o.value} value={o.value}>{option.boolean ? option.label + ' ' + o.name.toLowerCase() : o.name + (o.recommended ? ' · Recommended' : '')}</option>)}
                </select>)}
                {decision && <button className="open-btn" style={button} onClick={() => permission.current?.focus()}>Review request ↑</button>}
                {state && <span role="status" style={{ ...secondary, whiteSpace: 'nowrap' }}>{state}</span>}
                <span style={{ flex: 1 }} />
                {busy && !!draft.trim() && <button className="open-btn" style={button} title="Stop the current turn and send this now (⌘Enter)"
                  disabled={blocked} onClick={() => void submit('interrupt')}>Interrupt</button>}
                {busy && !!draft.trim() && (live?.steering
                  ? <button className="open-btn" style={button} title="The agent reads it at its next step, without stopping (Enter)"
                    disabled={blocked || live.turnId == null} onClick={() => void submit()}>Send</button>
                  : <button className="open-btn" style={button} title="Sends when the current turn ends (Enter)"
                    disabled={disabled} onClick={() => void submit('queue')}>Queue</button>)}
                {busy
                  ? <button className="icon-btn" aria-label="Stop" title="Stop (Esc)" style={{ ...round, background: 'var(--text)', color: 'var(--bg)' }}
                    disabled={live?.cancelling} onClick={stop}><svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor"><rect width="10" height="10" rx="2" /></svg></button>
                  : <button className="icon-btn" aria-label="Send" title="Send (Enter) · Shift+Enter for a new line"
                    style={{ ...round, background: disabled ? 'var(--line2)' : 'var(--accent)', color: disabled ? 'var(--mut)' : '#1a1405' }}
                    disabled={disabled} onClick={() => void submit()}><Icon size={15} stroke={2.2} paths={['M12 19V5', 'M5 12l7-7 7 7']} /></button>}
              </div>
            </div>
            {<div style={{ ...row, ...secondary, gap: 10, padding: '0 4px', fontSize: 11.5 }}>
              {feed.length > 0 && <StepsControl value={steps} onChange={v => updateSettings({ guiSteps: v })} />}
              <GuiLookButton id={id} />
              <span style={{ flex: 1 }} />
              {sandbox.active && <span>{sandbox.label}</span>}
              <LimitMeters limits={live?.limits} />
              {live?.usage && <span title={live.usage.used.toLocaleString() + ' / ' + live.usage.size.toLocaleString() + ' tokens'}
                style={{ color: live.usage.used >= live.usage.size * .9 ? 'var(--amber)' : undefined }}>
                {Math.round(live.usage.used / live.usage.size * 100)}% context
              </span>}
            </div>}
          </>}
        </div>
      </div>
    </div>
    {preview && <PreviewPanel id={id} url={preview} />}
    {rail
      ? <ThreadRail agent={agent} onPast={() => setPast(true)} onSide={() => sideThread(id)} onFork={() => void forkThread(id)} onReview={() => { if (!changesOpen) toggleChanges() }} onReviewTurn={reviewTurn} onHide={() => updateSettings({ guiRail: false })} />
      : <button className="icon-btn gui-rail-toggle" aria-label="Show session details" title="Show session details"
          onClick={() => updateSettings({ guiRail: true })}
          style={{ position: 'absolute', top: 8, right: 10, width: 26, height: 26, borderRadius: 7 }}>
          <Icon size={14} stroke={1.7} paths={['M4 5h16v14H4z', 'M15 5v14']} />
        </button>}
    </div>
  )
}
