import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Agent, BoardTask } from '../../core/types'
import { indicatorColor, uiTint } from '../../core/data'
import { sessionState } from '../../core/session-state'
import { readScreen } from '../../core/terminals'
import { brainOn } from '../../llm/client'
import { useConductorSelector } from '../../store'
import { useAppStore } from '../../core/store'
import { sessionWorkStatus } from './session-work-status'
import { RecentRuns, RunBrief } from './RunList'

type PreviewPlacement = 'vertical' | 'right'

function previewLines(agent: Agent): string[] {
  const rendered = readScreen(agent.id, 12)
  if (rendered.length) return dedent(rendered)
  // the prop can lag the store (parents skip re-rendering on output churn), so
  // the log fallback reads the live agent
  const live = useAppStore.getState().agents.find(a => a.id === agent.id) ?? agent
  return dedent(live.log.slice(-12).map(line => line.x).filter(Boolean))
}

/** TUIs pad every row with the same left margin; in a 420px card that margin
 *  is wasted width, so strip what all rows share. */
export function dedent(lines: string[]): string[] {
  const indents = lines.filter(l => l.trim()).map(l => l.length - l.trimStart().length)
  const cut = indents.length ? Math.min(...indents) : 0
  return cut ? lines.map(l => l.slice(cut)) : lines
}

const clamp = (n: number) => ({ display: '-webkit-box', WebkitLineClamp: n, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' })
const plain = (md: string) => md.replace(/```[\s\S]*?```/g, '[code]').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim()

/** A GUI thread at a glance: what you asked, what it is doing or waiting
 *  for, and its latest answer. Reads the live agent, not the tab's copy. */
function GuiPreview({ id }: { id: string }) {
  const agent = useConductorSelector(x => x.agents.find(a => a.id === id))
  if (!agent) return null
  const feed = agent.acpFeed ?? []
  const asked = agent.guiDraft ? agent.acpDraft : feed.findLast(i => i.kind === 'user')?.text ?? agent.acpLive?.boot
  const reply = feed.findLast(i => i.kind === 'assistant')?.text
  const pending = agent.acpLive?.pending?.[0]
  const step = agent.acpLive?.busy ? feed.findLast(i => i.kind === 'tool' && !['completed', 'failed'].includes(i.status ?? ''))?.text : undefined
  const plan = feed.findLast(i => i.kind === 'plan')?.text.split('\n').filter(Boolean)
  const usage = agent.acpLive?.usage
  const facts = [
    plan && plan.filter(l => l.startsWith('✓ ')).length + '/' + plan.length + ' plan',
    agent.acpTurnDiff?.files ? agent.acpTurnDiff.files + ' files last turn' : '',
    usage ? Math.round(usage.used / usage.size * 100) + '% context' : '',
  ].filter(Boolean)
  const label = { fontSize: 9, letterSpacing: .55, color: 'var(--dim)' } as const
  return <div style={{ display: 'grid', gap: 9, padding: '10px 12px' }}>
    {agent.guiDraft && <div style={{ fontSize: 11.5, color: 'var(--mut)' }}>Not started · {agent.cwd?.split('/').filter(Boolean).at(-1)}</div>}
    {asked && <div style={{ display: 'grid', gap: 3 }}>
      <span className="mono" style={label}>{agent.guiDraft ? 'DRAFT' : 'YOU'}</span>
      <span style={{ fontSize: 11.5, color: 'var(--text2)', ...clamp(2) }}>{asked}</span>
    </div>}
    {pending && <div style={{ fontSize: 11.5, color: 'var(--amber)', ...clamp(2) }}>Waiting for you · {pending.question}</div>}
    {step && <div className="mono" style={{ fontSize: 11, color: 'var(--accent)', ...clamp(1) }}>{step}</div>}
    {reply && <div style={{ display: 'grid', gap: 3 }}>
      <span className="mono" style={label}>{agent.name.toUpperCase()}</span>
      <span style={{ fontSize: 11.5, lineHeight: 1.45, color: 'var(--text)', ...clamp(5) }}>{plain(reply)}</span>
    </div>}
    {!asked && !reply && !agent.guiDraft && <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>No messages yet.</span>}
    {facts.length > 0 && <div className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>{facts.join(' · ')}</div>}
    <RecentRuns id={id} skipNewest />
  </div>
}

function PreviewCard({ agent, task, anchor, placement }: { agent: Agent; task?: BoardTask; anchor: HTMLElement; placement: PreviewPlacement }) {
  const status = sessionWorkStatus(agent, task)
  const state = sessionState(useAppStore.getState().agents.find(a => a.id === agent.id) ?? agent)
  // watcher/monitor briefs only exist when the Master Brain is enabled AND has
  // credentials (the same gate every runner uses); otherwise the TASK/NOW/NEXT
  // rows are permanent placeholders, so the preview reduces to the live terminal
  const briefsOn = useConductorSelector(x => brainOn(x.settings))
  const card = useRef<HTMLDivElement>(null)
  const [lines, setLines] = useState(() => previewLines(agent))
  const [position, setPosition] = useState({ top: 0, left: 0, ready: false })

  useEffect(() => {
    if (agent.acp) return
    setLines(previewLines(agent))
    const timer = window.setInterval(() => setLines(previewLines(agent)), 700)
    return () => window.clearInterval(timer)
  }, [agent])

  useLayoutEffect(() => {
    const place = () => {
      const box = anchor.getBoundingClientRect()
      const width = Math.min(420, window.innerWidth - 20)
      const height = card.current?.offsetHeight ?? 360
      const rightSide = box.right + 8
      const left = placement === 'right'
        ? Math.max(10, Math.min(rightSide, window.innerWidth - width - 10))
        : Math.max(10, Math.min(box.left, window.innerWidth - width - 10))
      const below = box.bottom + 8
      const top = placement === 'right'
        ? Math.max(10, Math.min(box.top, window.innerHeight - height - 10))
        : below + height <= window.innerHeight - 10
          ? below
          : Math.max(10, box.top - height - 8)
      setPosition({ top, left, ready: true })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [anchor, lines.length, placement])

  return createPortal((
    <div
      ref={card}
      role="tooltip"
      style={{
        position: 'fixed', top: position.top, left: position.left, zIndex: 80,
        width: 'min(420px, calc(100vw - 20px))', pointerEvents: 'none', visibility: position.ready ? 'visible' : 'hidden',
        background: 'var(--panel2)', border: '1px solid var(--line2)', borderRadius: 12,
        boxShadow: '0 18px 48px rgba(0,0,0,.52)', overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid var(--line)' }}>
        <span style={{ width: 8, height: 8, borderRadius: '50%', background: agent.acp ? uiTint(state.color) : indicatorColor(agent), flexShrink: 0 }} />
        <strong style={{ minWidth: 0, flex: 1, fontSize: 12.5, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{agent.name}</strong>
        <span className="mono" style={{ fontSize: 9.5, color: 'var(--dim)', textTransform: 'uppercase' }}>{agent.acp ? state.label : agent.status}</span>
      </div>
      {agent.acp && <GuiPreview id={agent.id} />}
      {!agent.acp && briefsOn && <div style={{ display: 'grid', gap: 7, padding: '10px 12px' }}>
        {([
          ['TASK', status.task, 'var(--accent)'],
          ['NOW', status.current, 'var(--text)'],
          ['NEXT', status.next, agent.actionNeeded || task?.awaitingUser ? 'var(--amber)' : 'var(--green)'],
        ] as const).map(([label, value, color]) => (
          <div key={label} style={{ display: 'grid', gridTemplateColumns: '42px minmax(0, 1fr)', gap: 7, alignItems: 'start' }}>
            <span className="mono" style={{ fontSize: 9, letterSpacing: .55, color: 'var(--dim)', paddingTop: 1 }}>{label}</span>
            <span style={{ fontSize: 11.5, lineHeight: 1.35, color, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{value}</span>
          </div>
        ))}
        {task?.description && (
          <div style={{ marginTop: 1, paddingTop: 8, borderTop: '1px solid var(--line-soft)', fontSize: 10.5, lineHeight: 1.4, color: 'var(--mut)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
            {task.description}
          </div>
        )}
      </div>}
      {!agent.acp && !briefsOn && <div style={{ display: 'grid', gap: 9, padding: '10px 12px' }}>
        <RunBrief id={agent.id} />
        <RecentRuns id={agent.id} skipNewest />
      </div>}
      {!agent.acp && briefsOn && <div style={{ padding: '0 12px 10px' }}><RecentRuns id={agent.id} skipNewest /></div>}
      {!agent.acp && <div style={{ borderTop: '1px solid var(--line)', background: 'var(--bg)', padding: '8px 10px 9px' }}>
        <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 8.5, letterSpacing: .65, color: 'var(--dim)', marginBottom: 6 }}>
          <span style={{ width: 5, height: 5, borderRadius: '50%', background: agent.responding ? 'var(--green)' : 'var(--dim)' }} />
          {briefsOn ? 'LIVE TERMINAL · EVIDENCE' : 'LIVE TERMINAL'}
        </div>
        {/* one terminal row per line, clipped rather than wrapped: TUI rows are
            far wider than the card, and wrapping them shreds box drawing and
            pushes the newest rows out of view. Bottom-anchored so the latest
            output is what stays visible. */}
        <div className="mono" style={{ height: 128, overflow: 'hidden', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', fontSize: 9.5, lineHeight: 1.32, color: 'var(--mut2)' }}>
          {lines.length
            ? lines.map((line, i) => <div key={i} style={{ whiteSpace: 'pre', overflow: 'hidden', textOverflow: 'ellipsis', flexShrink: 0, minHeight: '1.32em' }}>{line}</div>)
            : 'No terminal output yet.'}
        </div>
      </div>}
    </div>
  ), document.body)
}

/** Hover-intent wrapper for tab/sidebar rows. `display: contents` preserves the
 * existing flex/grid layout while the first child remains the placement anchor. */
export function SessionHoverPreview({ agent, task, children, placement = 'vertical' }: {
  agent: Agent
  task?: BoardTask
  children: ReactNode
  placement?: PreviewPlacement
}) {
  const host = useRef<HTMLSpanElement>(null)
  const timer = useRef<number | null>(null)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const cancel = () => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }
  const open = () => {
    cancel()
    timer.current = window.setTimeout(() => {
      const target = host.current?.firstElementChild
      if (target instanceof HTMLElement) setAnchor(target)
    }, 420)
  }
  const close = () => { cancel(); setAnchor(null) }

  useEffect(() => () => cancel(), [])
  return (
    <span ref={host} onMouseEnter={open} onMouseLeave={close} style={{ display: 'contents' }}>
      {children}
      {anchor && <PreviewCard agent={agent} task={task} anchor={anchor} placement={placement} />}
    </span>
  )
}
