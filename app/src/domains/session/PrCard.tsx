import { useCallback, useEffect, useState } from 'react'
import type { Agent } from '../../core/types'
import { githubPr, githubPrCreate, openExternal, type PullRequest } from '../../core/native'
import { dispatch } from '../../core/store'
import { useActions, useConductorSelector } from '../../store'
import { confirmAction } from '../../components/Confirm'
import { Switch } from '../../components/ui'
import { fixChecksPrompt, reviewChangesPrompt, summarizeChecks } from './pr-state'

const DEFAULT_BRANCHES = /^(main|master|trunk|develop|development)$/
const STATE: Record<string, [string, string]> = {
  OPEN: ['Open', 'var(--green)'], DRAFT: ['Draft', 'var(--mut)'], MERGED: ['Merged', '#a78bfa'], CLOSED: ['Closed', 'var(--red-soft)'],
}
const REVIEW: Record<string, [string, string]> = {
  APPROVED: ['Approved', 'var(--green)'], CHANGES_REQUESTED: ['Changes requested', 'var(--amber)'], REVIEW_REQUIRED: ['Review required', 'var(--mut)'],
}
const small = { fontSize: 12, padding: '5px 10px' }

/** The branch's pull request: state, checks and review, with the two things
 * people do most (hand a failure to the agent, or let YAAM watch for it). */
export function PrCard({ agent, branch }: { agent: Agent; branch?: string }) {
  const { sendPrompt } = useActions()
  const shell = useConductorSelector(s => s.settings.shell) || 'zsh'
  const busy = !!agent.acpLive?.busy
  const [pr, setPr] = useState<PullRequest | null>()
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  const cwd = agent.cwd
  const load = useCallback(() => {
    if (!cwd) return
    githubPr(cwd, shell).then(p => { setPr(p); setError('') }, e => setError(String(e).replace(/^Error: /, '')))
  }, [cwd, shell])
  useEffect(() => {
    if (busy) return
    load()
    const t = setInterval(load, 120_000)
    return () => clearInterval(t)
  }, [load, busy, branch])

  if (error) return <Section><span style={{ fontSize: 12, color: 'var(--dim)' }}>{error}</span></Section>
  if (pr === undefined) return null
  if (!pr) {
    if (!branch || DEFAULT_BRANCHES.test(branch)) return null
    return <Section>
      <button className="open-btn" disabled={working || busy} style={small} title="Push this branch to origin and open a pull request from its commits"
        onClick={async () => {
          const ok = await confirmAction({ title: 'Push and open a pull request?', detail: `This pushes ${branch} to origin and opens a pull request filled from its commits with gh.`, confirmLabel: 'Push and open' })
          if (!ok || !cwd) return
          setWorking(true)
          try { await githubPrCreate(cwd, shell); load() } catch (e) { setError(String(e).replace(/^Error: /, '')) } finally { setWorking(false) }
        }}>{working ? 'Opening…' : 'Push and open pull request'}</button>
    </Section>
  }
  const checks = summarizeChecks(pr.statusCheckRollup)
  const [stateLabel, stateColor] = STATE[pr.isDraft && pr.state === 'OPEN' ? 'DRAFT' : pr.state] ?? [pr.state, 'var(--mut)']
  const review = pr.reviewDecision ? REVIEW[pr.reviewDecision] : undefined
  const open = pr.state === 'OPEN'
  const ready = !!agent.acpLive?.ready && !busy
  return <Section aside={<span style={{ color: stateColor }}>{stateLabel}</span>}>
    <button className="link-btn" title={pr.url} onClick={() => void openExternal(pr.url)} style={{ textAlign: 'left', fontSize: 12.5, color: 'var(--text)', lineHeight: 1.4 }}>
      <span className="mono" style={{ color: 'var(--mut)' }}>#{pr.number}</span> {pr.title}
    </button>
    {checks.total > 0 && <div className="mono" style={{ display: 'flex', gap: 10, fontSize: 11.5 }}>
      {checks.passed > 0 && <span style={{ color: 'var(--green)' }}>✓ {checks.passed}</span>}
      {checks.failed.length > 0 && <span style={{ color: 'var(--red-soft)' }}>✗ {checks.failed.length}</span>}
      {checks.running > 0 && <span style={{ color: 'var(--amber)' }}>● {checks.running} running</span>}
    </div>}
    {checks.failed.slice(0, 4).map(name => <div key={name} className="mono" title={name} style={{ fontSize: 11, color: 'var(--red-soft)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>✗ {name}</div>)}
    {review && <div style={{ fontSize: 12, color: review[1] }}>{review[0]}</div>}
    {open && checks.failed.length > 0 && <button className="approve-btn" disabled={!ready} style={small}
      title={ready ? 'Send the failing checks to the agent' : 'Wait for the current turn'}
      onClick={() => void sendPrompt(agent.id, fixChecksPrompt(pr, checks.failed))}>Fix failing checks</button>}
    {open && pr.reviewDecision === 'CHANGES_REQUESTED' && <button className="open-btn" disabled={!ready} style={small}
      onClick={() => void sendPrompt(agent.id, reviewChangesPrompt(pr))}>Address the review</button>}
    {open && <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text2)', cursor: 'pointer' }}
      title="Every two minutes, YAAM reads this pull request and wakes the agent when checks fail or a reviewer requests changes">
      <Switch on={!!agent.prWatch} label="Watch and fix automatically" onToggle={() => dispatch(s => ({
        ...s, agents: s.agents.map(a => a.id === agent.id ? { ...a, prWatch: a.prWatch ? undefined : true } : a),
      }))} />
      Watch and fix automatically
    </label>}
  </Section>
}

function Section({ aside, children }: { aside?: React.ReactNode; children: React.ReactNode }) {
  return <section style={{ display: 'grid', gap: 8 }}>
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 11, letterSpacing: .5, color: 'var(--dim)' }}>
      <span style={{ flex: 1 }}>PULL REQUEST</span>{aside}
    </div>
    {children}
  </section>
}
