import { useEffect, useState, type ReactNode } from 'react'
import type { AcpItem, Agent } from '../../core/types'
import { acpGoal, gitDiff, gitStatus } from '../../core/native'
import { guiError } from './acp-events'
import { Icon } from '../../components/ui'
import { PrCard } from './PrCard'
import { BackgroundCard } from './BackgroundCard'
import { detectServers } from './dev-servers'
import { setPreview } from './preview-state'
import type { GuiChild } from '../../core/types'
import { acpChildStop } from '../../core/native'
import { childRunning, childStep, childTokens, childTree } from './child-sessions'
import { openChildView, threadChildren, useElapsed } from './child-view'

const formatTokens = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n)

/** Added and removed lines across a unified diff. */
export function diffStats(diff: string) {
  let add = 0, del = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) add++
    else if (line.startsWith('-') && !line.startsWith('---')) del++
  }
  return { add, del }
}

/** The latest plan as steps, from the feed's ✓ / → / ○ lines. */
export function latestPlan(feed: AcpItem[]) {
  const plan = feed.findLast(i => i.kind === 'plan')
  if (!plan) return undefined
  const steps = plan.text.split('\n').filter(Boolean).map(line => {
    const mark = line.slice(0, 2)
    return { text: line.slice(2), state: mark === '✓ ' ? 'done' : mark === '→ ' ? 'active' : 'todo' } as const
  })
  return steps.length ? steps : undefined
}

function useChanges(cwd: string | undefined, busy: boolean) {
  const [state, setState] = useState<{ cwd: string; branch: string; files: { path: string; status: string }[]; add: number; del: number }>()
  useEffect(() => {
    if (!cwd || busy) return
    let live = true
    Promise.all([gitStatus(cwd), gitDiff(cwd).catch(() => '')]).then(([status, diff]) => {
      if (live) setState({ cwd, branch: status.branch, files: status.files.map(f => ({ path: f.path, status: f.status })), ...diffStats(diff) })
    }).catch(() => { if (live) setState(undefined) })
    return () => { live = false }
  }, [cwd, busy])
  return state?.cwd === cwd ? state : undefined
}

const CardType = Card
function Card({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section style={{ display: 'grid', gap: 8 }}>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 11, letterSpacing: .5, color: 'var(--dim)' }}>
      <span style={{ flex: 1 }}>{title}</span>{aside}
    </div>
    {children}
  </section>
}

const row = { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, fontSize: 12.5, color: 'var(--text2)' } as const
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } as const

const GOAL_STATUS: Record<string, [string, string]> = {
  active: ['Working', 'var(--accent)'], paused: ['Paused', 'var(--mut)'], blocked: ['Blocked', 'var(--amber)'],
  usageLimited: ['Usage limit', 'var(--amber)'], budgetLimited: ['Budget reached', 'var(--amber)'], complete: ['Complete', 'var(--green)'],
}

/** Codex goal mode: the objective, how far it is, and pause, resume or clear. */
function GoalCard({ id, goal, Card }: { id: string; goal: NonNullable<NonNullable<Agent['acpLive']>['goal']>; Card: typeof CardType }) {
  const [label, color] = GOAL_STATUS[goal.status] ?? [goal.status, 'var(--mut)']
  const act = (action: 'pause' | 'resume' | 'clear') => void acpGoal(id, action).catch(err => guiError(id, err))
  const minutes = Math.round(goal.timeUsedSeconds / 60)
  const share = goal.tokenBudget ? Math.min(100, goal.tokensUsed / goal.tokenBudget * 100) : undefined
  return <Card title="GOAL" aside={<span style={{ color }}>{label}</span>}>
    <div style={{ fontSize: 12.5, color: 'var(--text)', lineHeight: 1.45, display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{goal.objective}</div>
    {share != null && <div style={{ height: 4, borderRadius: 2, background: 'var(--line)' }}>
      <div style={{ width: share + '%', height: '100%', borderRadius: 2, background: share >= 90 ? 'var(--amber)' : 'var(--accent)' }} />
    </div>}
    <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
      {formatTokens(goal.tokensUsed)}{goal.tokenBudget ? ' / ' + formatTokens(goal.tokenBudget) : ''} tokens{minutes ? ' · ' + minutes + ' min' : ''}
    </span>
    <div style={{ display: 'flex', gap: 10 }}>
      {goal.status === 'active' && <button className="link-btn" style={{ fontSize: 12, color: 'var(--accent)' }} onClick={() => act('pause')}>Pause</button>}
      {['paused', 'blocked', 'usageLimited'].includes(goal.status) && <button className="link-btn" style={{ fontSize: 12, color: 'var(--accent)' }} onClick={() => act('resume')}>Resume</button>}
      <button className="link-btn" style={{ fontSize: 12, color: 'var(--mut)' }} onClick={() => act('clear')}>Clear</button>
    </div>
  </Card>
}

/** Servers the agent mentioned, with whether they answer right now. */
function ServersCard({ id, feed }: { id: string; feed: AcpItem[] }) {
  const servers = detectServers(feed, 200)
  const key = servers.join(' ')
  const [up, setUp] = useState<Record<string, boolean>>({})
  useEffect(() => {
    let live = true
    for (const url of key ? key.split(' ') : []) {
      fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(2500) })
        .then(() => true, () => false)
        .then(ok => { if (live) setUp(cur => ({ ...cur, [url]: ok })) })
    }
    return () => { live = false }
  }, [key])
  if (!servers.length) return null
  return <Card title="PREVIEW">
    {servers.map(url => <div key={url} style={row}>
      <span style={{ width: 7, height: 7, borderRadius: 4, flex: 'none', background: up[url] ? 'var(--green)' : up[url] === false ? 'var(--faint)' : 'var(--line3)' }}
        title={up[url] ? 'Answering' : up[url] === false ? 'Not answering' : 'Checking'} />
      <span className="mono" style={{ ...ellipsis, fontSize: 11.5, flex: 1 }}>{url.replace('http://', '')}</span>
      <button className="open-btn" style={{ padding: '2px 9px', fontSize: 11.5 }} onClick={() => setPreview(id, url)}>Open</button>
    </div>)}
  </Card>
}

/** One subagent: what it is, how long it has run, what it is doing now. */
function ChildRow({ agentId, child, depth }: { agentId: string; child: GuiChild; depth: number }) {
  const running = childRunning(child)
  const elapsed = useElapsed(child, running)
  const step = childStep(child)
  const used = childTokens(child)
  const meta = [child.role, child.model].filter(Boolean).join(' · ')
  return <div style={{ display: 'grid', gap: 2, paddingLeft: depth * 12 }}>
    <div style={row}>
      <span style={{ width: 7, height: 7, borderRadius: 4, flex: 'none', background: child.status === 'failed' ? 'var(--red-soft)' : running ? 'var(--accent)' : 'var(--green)',
        animation: running ? 'cpulse 1.1s ease-in-out infinite' : undefined }} title={child.status} />
      <button className="link-btn" title={'Open ' + child.name} onClick={() => openChildView(agentId, child.id)}
        style={{ ...ellipsis, flex: 1, textAlign: 'left', fontSize: 12.5, color: running ? 'var(--text)' : 'var(--text2)' }}>{child.name}</button>
      {elapsed && <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', flex: 'none' }}>{elapsed}</span>}
    </div>
    {(meta || used) && <div style={{ ...ellipsis, fontSize: 11, color: 'var(--dim)', paddingLeft: 15 }}>{[meta, used ? formatTokens(used) + ' tokens' : ''].filter(Boolean).join(' · ')}</div>}
    {step && <div className="mono" style={{ ...ellipsis, fontSize: 11, color: 'var(--mut)', paddingLeft: 15 }}>{step}</div>}
    {running && (child.canStop || child.source === 'codex') && <div style={{ paddingLeft: 15 }}>
      <button className="link-btn" style={{ fontSize: 11.5, color: 'var(--red-soft)' }}
        onClick={() => void acpChildStop(agentId, child.id).catch(err => guiError(agentId, err))}>Stop</button>
    </div>}
  </div>
}

/** Every subagent of the thread, running ones first, each under its parent. */
function SubagentsCard({ agent }: { agent: Agent }) {
  const tree = childTree(threadChildren(agent))
  if (!tree.length) return null
  const running = tree.filter(t => childRunning(t.child)).length
  return <Card title="SUBAGENTS" aside={<span className="mono">{running ? running + ' running' : tree.length}</span>}>
    {tree.slice(0, 24).map(({ child, depth }) => <ChildRow key={child.id} agentId={agent.id} child={child} depth={depth} />)}
    {tree.length > 24 && <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>and {tree.length - 24} more</span>}
  </Card>
}

/** What a person checks while an agent works, in one glance: where it runs,
 * what it changed, where it is in its plan, and how much context is left. */
export function ThreadRail({ agent, onReview, onReviewTurn, onHide, onSide, onPast, onFork }: { agent: Agent; onReview: () => void; onReviewTurn: () => void; onHide: () => void; onSide: () => void; onPast: () => void; onFork?: () => void }) {
  const live = agent.acpLive
  const feed = agent.acpFeed ?? []
  const changes = useChanges(agent.machine ? undefined : agent.cwd, !!live?.busy)
  const plan = latestPlan(feed)
  const done = plan?.filter(s => s.state === 'done').length ?? 0
  const usage = live?.usage
  const pct = usage ? Math.min(100, Math.round(usage.used / usage.size * 100)) : undefined
  const model = live?.model?.options.find(o => o.value === live.model?.current)?.name ?? live?.model?.current
  const folder = agent.cwd?.split('/').filter(Boolean).at(-1) ?? agent.cwd

  return <aside className="gui-rail" aria-label="Session details" style={{ width: 264, flex: 'none', borderLeft: '1px solid var(--line)', background: 'var(--panel)',
    overflow: 'auto', padding: '14px 14px 18px', display: 'grid', alignContent: 'start', gap: 20 }}>
    <Card title="SESSION" aside={<button className="icon-btn" aria-label="Hide session details" title="Hide session details" onClick={onHide}
      style={{ width: 22, height: 22, borderRadius: 6 }}><Icon size={13} paths={['M9 6l6 6-6 6']} /></button>}>
      <div style={{ ...row, fontWeight: 600, color: 'var(--text)' }}>
        <span style={{ width: 8, height: 8, borderRadius: 4, background: agent.color, flex: 'none' }} />
        <span style={ellipsis}>{agent.name}</span>
      </div>
      {model && <div style={{ ...row, color: 'var(--mut)' }}><span style={ellipsis}>{model}</span></div>}
      <div className="mono" title={agent.cwd} style={{ ...row, fontSize: 11.5 }}>
        <Icon size={12} paths={['M3 7a2 2 0 012-2h4l2 2h9a1 1 0 011 1v10a2 2 0 01-2 2H5a2 2 0 01-2-2V7z']} />
        <span style={ellipsis}>{folder}</span>
      </div>
      {(agent.worktree || agent.sandbox || live?.mcp?.length) && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
        {agent.worktree && <span className="gui-badge">worktree</span>}
        {agent.sandbox && <span className="gui-badge">sandbox</span>}
        {!!live?.mcp?.length && <span className="gui-badge" title={live.mcp.join(', ')}>{live.mcp.length} MCP</span>}
      </div>}
      <button className="link-btn" onClick={onSide} title="Open a new thread beside this one with a recap, for questions that shouldn't interrupt it (/side)"
        style={{ fontSize: 12, color: 'var(--accent)', textAlign: 'left' }}>Ask on the side ›</button>
      {live?.ready && <button className="link-btn" onClick={onPast} title="Continue one of this agent's past conversations here (/resume)"
        style={{ fontSize: 12, color: 'var(--accent)', textAlign: 'left' }}>Past conversations ›</button>}
      {live?.ready && onFork && <button className="link-btn" onClick={onFork} title="Copy this conversation into a new thread beside it, to try another direction (/fork)"
        style={{ fontSize: 12, color: 'var(--accent)', textAlign: 'left' }}>Fork conversation ›</button>}
    </Card>

    {live?.goal && <GoalCard id={agent.id} goal={live.goal} Card={Card} />}

    {plan && <Card title="PLAN" aside={<span className="mono">{done}/{plan.length}</span>}>
      <div style={{ height: 3, borderRadius: 2, background: 'var(--line)' }}>
        <div style={{ width: (done / plan.length * 100) + '%', height: '100%', borderRadius: 2, background: 'var(--green)' }} />
      </div>
      <ol style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 6 }}>
        {plan.map((step, i) => <li key={i} style={{ display: 'flex', gap: 8, fontSize: 12.5, lineHeight: 1.45,
          color: step.state === 'done' ? 'var(--dim)' : step.state === 'active' ? 'var(--text)' : 'var(--text2)',
          textDecoration: step.state === 'done' ? 'line-through' : undefined, fontWeight: step.state === 'active' ? 600 : undefined }}>
          <span aria-hidden style={{ flex: 'none', width: 12, color: step.state === 'done' ? 'var(--green)' : step.state === 'active' ? 'var(--accent)' : 'var(--faint)' }}>
            {step.state === 'done' ? '✓' : step.state === 'active' ? '›' : '○'}
          </span>
          <span>{step.text}</span>
        </li>)}
      </ol>
    </Card>}

    <SubagentsCard agent={agent} />

    <BackgroundCard agent={agent} Card={Card} />

    {changes && <Card title="CHANGES" aside={changes.files.length ? <span className="mono">{changes.files.length} files</span> : undefined}>
      {changes.files.length ? <>
        <button className="open-btn" onClick={onReview} style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between', padding: '6px 10px', fontSize: 12.5 }}>
          <span className="mono"><span style={{ color: 'var(--green)' }}>+{changes.add}</span> <span style={{ color: 'var(--red-soft)' }}>−{changes.del}</span></span>
          <span>Review</span>
        </button>
        {!!agent.acpTurnDiff?.files && !live?.busy && <button className="link-btn" onClick={onReviewTurn}
          style={{ fontSize: 12, color: 'var(--accent)', textAlign: 'left' }}>
          Last turn changed {agent.acpTurnDiff.files} file{agent.acpTurnDiff.files > 1 ? 's' : ''} ›
        </button>}
        <div style={{ display: 'grid', gap: 4 }}>
          {changes.files.slice(0, 8).map(f => <button key={f.path} className="link-btn mono" title={f.path} onClick={onReview}
            style={{ ...row, fontSize: 11.5, textAlign: 'left' }}>
            <span style={{ width: 14, flex: 'none', color: /\?|A/.test(f.status) ? 'var(--green)' : f.status.includes('D') ? 'var(--red-soft)' : 'var(--amber)' }}>{f.status.trim().slice(0, 1) || 'M'}</span>
            <span style={{ ...ellipsis, direction: 'rtl', textAlign: 'left' }}>{f.path}</span>
          </button>)}
          {changes.files.length > 8 && <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>and {changes.files.length - 8} more</span>}
        </div>
      </> : <span style={{ fontSize: 12.5, color: 'var(--dim)' }}>No uncommitted changes</span>}
    </Card>}

    {!agent.machine && <ServersCard id={agent.id} feed={feed} />}

    {agent.cwd && !agent.machine && <PrCard agent={agent} branch={changes?.branch} />}

    {pct != null && <Card title="CONTEXT" aside={<span className="mono" style={{ color: pct >= 90 ? 'var(--amber)' : undefined }}>{pct}%</span>}>
      <div title={usage!.used.toLocaleString() + ' / ' + usage!.size.toLocaleString() + ' tokens'} style={{ height: 5, borderRadius: 3, background: 'var(--line)' }}>
        <div style={{ width: pct + '%', height: '100%', borderRadius: 3, background: pct >= 90 ? 'var(--amber)' : 'var(--accent)' }} />
      </div>
      {(agent.cost > 0 || agent.used > 0) && <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
        {[agent.cost > 0 && '$' + agent.cost.toFixed(2) + ' this session', agent.used > 0 && formatTokens(agent.used) + ' tokens'].filter(Boolean).join(' · ')}
      </span>}
      {pct >= 80 && <span style={{ fontSize: 11.5, color: 'var(--mut)' }}>
        {live?.commands?.some(c => c.name === 'compact') ? 'Type /compact to free space, or start a /new thread.' : 'Start a /new thread to begin with a clean context.'}
      </span>}
    </Card>}
  </aside>
}
