// Subagents panel: every helper the agent started. GUI threads list their
// child sessions and threads (running first, nested under their parent);
// opening one shows its own conversation over the thread. Terminal sessions
// list the subagent calls their transcript or hooks recorded, with how each
// ended; their inner steps stay inside the CLI.
import { useEffect, useMemo, useState } from 'react'
import type { Agent } from '../../core/types'
import { childRunning, childTree } from './child-sessions'
import { threadChildren } from './child-view'
import { ChildRow } from './ThreadRail'
import { flowFor, onFlow } from './session-flow'

const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

function Empty({ children }: { children: React.ReactNode }) {
  return <div style={{ padding: '28px 16px', textAlign: 'center', color: 'var(--dim)', fontSize: 12, lineHeight: 1.5 }}>{children}</div>
}

function ThreadSubagents({ agent }: { agent: Agent }) {
  const tree = useMemo(() => childTree(threadChildren(agent)), [agent])
  if (!tree.length) return <Empty>No subagents yet. When the agent hands work to a helper, it shows here while it runs and after it reports back.</Empty>
  const running = tree.filter(t => childRunning(t.child)).length
  return (
    <div style={{ display: 'grid', gap: 12, padding: '10px 12px 16px', alignContent: 'start' }}>
      <span className="mono" style={{ fontSize: 10, color: 'var(--dim)' }}>
        {tree.length} subagent{tree.length === 1 ? '' : 's'}{running ? ` · ${running} running` : ''} · open one to read its conversation
      </span>
      {tree.map(({ child, depth }) => <ChildRow key={child.id} agentId={agent.id} child={child} depth={depth} />)}
    </div>
  )
}

function TerminalSubagents({ agent }: { agent: Agent }) {
  const [, bump] = useState(0)
  useEffect(() => onFlow(agent.id, () => bump(n => n + 1)), [agent.id])
  const calls = flowFor(agent.id).filter(s => s.type === 'tool' && s.kind === 'agent').slice().reverse()
  if (!calls.length) return <Empty>No subagents yet. Subagent calls (Claude&apos;s Task tool) show here as the session records them.</Empty>
  return (
    <div style={{ display: 'grid', gap: 2, padding: '8px 0 14px', alignContent: 'start' }}>
      {calls.map(c => (
        <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 12px', fontSize: 12 }}>
          <span style={{ width: 7, height: 7, borderRadius: 4, flexShrink: 0,
            background: c.status === 'error' ? 'var(--red-soft)' : c.status === 'running' ? 'var(--accent)' : 'var(--green)',
            animation: c.status === 'running' ? 'cpulse 1.1s ease-in-out infinite' : undefined }} title={c.status} />
          <span title={c.label} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: c.status === 'running' ? 'var(--text)' : 'var(--text2)' }}>{c.label}</span>
          <span className="mono" style={{ fontSize: 10, color: 'var(--dim)', flexShrink: 0 }}>{clock(c.at)}</span>
        </div>
      ))}
    </div>
  )
}

export function SubagentsPanel({ agent }: { agent: Agent }) {
  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}>
      {agent.acp ? <ThreadSubagents agent={agent} /> : <TerminalSubagents agent={agent} />}
    </div>
  )
}

